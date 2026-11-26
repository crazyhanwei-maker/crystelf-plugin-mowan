// ZCode app-server 会话运行时（可选）：用 app-server 的 session/* 协议执行任务，
// 支持实时权限请求、AskUserQuestion、停止与完整事件订阅；失败时由上层回退到 CLI。
import fs from 'fs';
import path from 'path';
import {
  buildZcodeProtocolMcpServers,
  createAppServerConnection,
} from './zcodeAppServer.js';
import {
  buildBundledZcodeEnvironment,
  clearZcodeTaskOwner,
  ensureWorkspaceEnvBlock,
  resolveBundledZcodeCommand,
} from './bundledZcodeRuntime.js';

const SESSION_POLL_MS = 120;
const SESSION_PUSH_WAIT_MS = 250;
const SESSION_PUSH_IDLE_MS = 2000;
const SESSION_PUSH_FALLBACK_POLL_MS = 1000;
const SESSION_EVENTS_RETRY_MS = [200, 600, 1200];
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const PERMISSION_REQUEST_TIMEOUT_MS = 120000;
const QUESTION_REQUEST_TIMEOUT_MS = 300000;
const MAX_EVENT_TEXT = 8000;
const activeAppServerTasks = new Set();

function normalizeText(value = '') {
  return String(value ?? '').trim();
}

function truncate(value, limit) {
  const text = String(value ?? '');
  return text.length <= limit ? text : `${text.slice(0, limit)}…[已截断 ${text.length - limit} 字符]`;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(20, Number(ms) || 0)));
}

function deepestErrorMessage(error, fallback = '') {
  let node = error;
  let message = fallback;
  const seen = new Set();
  while (node && typeof node === 'object' && !seen.has(node)) {
    seen.add(node);
    if (typeof node.message === 'string' && node.message.trim()) message = node.message.trim();
    node = node.cause;
  }
  return message || fallback;
}

// turn.completed 的 usage 是上游原样透传（可能是 input/output、inputTokens 等），
// 同时提供 tokenCount/cacheStats。这里只补缺失的总量和缓存，具体字段归一仍由任务层完成。
function normalizeTurnUsage(payload = {}) {
  const raw = payload?.usage && typeof payload.usage === 'object' ? { ...payload.usage } : {};
  const tokenCount = Math.max(0, Number(payload?.tokenCount) || 0);
  const rawTotal = Number(raw.total ?? raw.totalTokens ?? raw.total_tokens ?? 0);
  if ((!Number.isFinite(rawTotal) || rawTotal <= 0) && tokenCount > 0) {
    raw.total = tokenCount;
  }
  const cacheRead = Math.max(0, Number(payload?.cacheStats?.cacheReadTokens) || 0);
  if (cacheRead > 0 && !Number(raw.cacheRead) && !Number(raw.cache?.read)) {
    raw.cacheRead = cacheRead;
  }
  return Object.keys(raw).length ? raw : null;
}

// 关闭失败不能静默：返回错误供调用方保留状态并重试，成功返回 null。
async function closeAppServerConnection(connection) {
  if (!connection) return null;
  try {
    await connection.close();
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

// 关闭失败时把任务结果标记为失败，同时保留原始结果字段，避免上层误判成功。
function markAppServerCloseFailure(outcome, closeError) {
  const detail = deepestErrorMessage(closeError, closeError?.message || '未知错误');
  return {
    ...(outcome || {}),
    ok: false,
    error: [outcome?.error, `关闭 ZCode app-server 失败，已保留运行状态和临时配置：${detail}`]
      .filter(Boolean)
      .join('；'),
    errorCode: outcome?.errorCode || closeError?.code || 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    appServerCloseFailed: true,
    stateRetained: true,
  };
}

function resolveWorkspace(workspaceDir) {
  const resolved = path.resolve(normalizeText(workspaceDir));
  if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    const error = new Error(`工作目录不存在或不是目录：${resolved}`);
    error.code = 'AGENT_ZCODE_WORKSPACE_INVALID';
    throw error;
  }
  return resolved;
}

export function mapMode(permissionMode = '') {
  if (permissionMode === 'full') return 'yolo';
  if (permissionMode === 'build') return 'edit';
  return 'plan';
}

export function buildToolDenylist(permissionMode = '', allowNetwork = false, allowTerminal = false) {
  // 与 CLI 运行时的 deny 规则保持一致；差别在 Bash：app-server 有交互审批面，
  // 受控终端开启时不在 build 档硬禁用，而是交给 permission ask 由用户逐次批准。
  if (permissionMode === 'full') return [];
  if (permissionMode === 'build') {
    return [
      'WebFetch',
      'WebSearch',
      ...(allowTerminal === true ? [] : ['Bash']),
    ];
  }
  return allowNetwork ? ['WebSearch', 'Agent', 'Task'] : ['WebSearch', 'WebFetch', 'Agent', 'Task'];
}

function toolInputText(input) {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  try { return JSON.stringify(input); } catch { return String(input); }
}

function toolResultText(result) {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result;
  try { return JSON.stringify(result); } catch { return String(result); }
}

export function buildPermissionResponse(params = {}, reply = '') {
  const options = Array.isArray(params.options) ? params.options : [];
  const optionText = option => `${option?.optionId || ''} ${option?.kind || ''} ${option?.name || ''}`.trim();
  const optionKey = option => `${option?.optionId || ''} ${option?.kind || ''}`.trim();
  const matched = reply === 'always'
    ? options.find(option => /^(?:allow_always|allow_project|always|permanent)$/i.test(optionKey(option)))
      || options.find(option => /always|permanent|allow_all|allow_project/i.test(optionText(option)))
    : reply === 'reject'
      ? options.find(option => /^(?:reject|deny|decline)$/i.test(optionKey(option)))
        || options.find(option => /reject|deny|decline/i.test(optionText(option)))
      : options.find(option => /^(?:allow_once|once|allow)$/i.test(optionKey(option)))
        || options.find(option => /allow_once|\bonce\b/i.test(optionText(option)));
  if (matched?.response && typeof matched.response === 'object') return matched.response;
  // 上游选项形状变化时宁可拒绝，也不能把「允许一次/始终允许」误当成放行。
  return reply === 'reject'
    ? { decision: 'deny', reason: '用户拒绝' }
    : { decision: 'deny', reason: '未识别的权限选项，已自动拒绝' };
}

function normalizeForkTarget(checkpointId = '') {
  const id = normalizeText(checkpointId);
  return id && id !== 'latest'
    ? { kind: 'checkpoint', checkpointId: id }
    : { kind: 'latestCheckpoint' };
}

// 原生 session/fork：续接父会话后直接让 app-server 建分叉，避免再走 CLI 维护命令。
export async function runZcodeAppServerForkTask(options = {}) {
  const workspaceDir = resolveWorkspace(options.workspaceDir);
  const sessionId = normalizeText(options.resumeSessionId);
  if (!sessionId) {
    const error = new Error('分叉需要已有的 ZCode 会话 ID');
    error.code = 'AGENT_ZCODE_SESSION_ID_REQUIRED';
    throw error;
  }
  const bundled = buildBundledZcodeEnvironment({
    ...options,
    taskId: options.taskId,
    vision: false,
  });
  const runtime = bundled.runtime || resolveBundledZcodeCommand(options);
  const envBlockCreated = ensureWorkspaceEnvBlock(workspaceDir);
  const timeoutMs = Math.max(30000, Math.min(30 * 60 * 1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  let connection = null;
  let stopped = false;
  let stopAttempt = null;
  const controller = {
    get sessionId() { return sessionId; },
    async stop() {
      stopped = true;
      const current = connection;
      if (!current) return;
      // 关闭失败后允许再次 stop 重试；并发 stop 仍共享同一次尝试。
      if (stopAttempt) return stopAttempt;
      stopAttempt = (async () => {
        await current.request('session/stop', { sessionId }, 10000).catch(() => {});
        await current.close?.();
      })().finally(() => { stopAttempt = null; });
      return stopAttempt;
    },
  };
  options.onSessionCreated?.(controller);
  try {
    connection = createAppServerConnection({
      workspaceDir,
      env: bundled.env,
      command: runtime.command,
      timeoutMs,
    });
  } catch (error) {
    options.onSessionClosed?.();
    throw error;
  }
  let outcome = null;
  try {
    if (stopped) {
      const error = new Error('任务已取消');
      error.code = 'AGENT_ZCODE_TASK_CANCELED';
      throw error;
    }
    const workspace = { workspacePath: workspaceDir, workspaceKey: workspaceDir };
    const mcpServers = buildZcodeProtocolMcpServers(options.zcodeMcpServers || '');
    const toolDenylist = buildToolDenylist(options.permissionMode, options.allowNetwork === true, options.allowTerminal === true);
    await connection.request('session/resume', {
      sessionId,
      workspace,
      ...(mcpServers.length ? { mcpServers } : {}),
      ...(toolDenylist.length ? { toolDenylist } : {}),
    }, 60000);
    const result = await connection.request('session/fork', {
      sessionId,
      target: normalizeForkTarget(options.targetCheckpointId),
    }, 60000);
    const forkedSessionId = normalizeText(result?.forkedSessionId);
    if (!forkedSessionId) {
      const error = new Error('ZCode app-server 没有返回分叉会话 ID');
      error.code = 'AGENT_ZCODE_FORK_SESSION_MISSING';
      throw error;
    }
    const response = normalizeText(result?.response);
    const restoredFileCount = Math.max(0, Number(/restored\s+(\d+)\s+file/i.exec(response)?.[1]) || 0);
    outcome = {
      ok: true,
      canceled: false,
      timedOut: false,
      sessionId,
      taskId: bundled.taskId,
      stateRoot: bundled.stateRoot,
      forkedSessionId,
      parentSessionId: normalizeText(result?.parentSessionId || sessionId),
      targetMessageId: normalizeText(result?.targetMessageId),
      targetCheckpointId: normalizeText(result?.targetCheckpointId),
      restoredFileCount,
      output: response,
      error: null,
      usage: null,
      durationMs: 0,
      filesChanged: [],
      command: ['zcode', 'app-server', 'session/fork', '[TARGET]'],
    };
  } catch (error) {
    outcome = {
      ok: false,
      canceled: stopped,
      timedOut: false,
      sessionId,
      taskId: bundled.taskId,
      stateRoot: bundled.stateRoot,
      forkedSessionId: '',
      output: '',
      error: stopped ? '任务已取消' : deepestErrorMessage(error, error?.message || 'ZCode app-server 分叉失败'),
      errorCode: stopped ? 'AGENT_ZCODE_TASK_CANCELED' : (error?.code || ''),
      usage: null,
      filesChanged: [],
      command: ['zcode', 'app-server', 'session/fork', '[TARGET]'],
    };
  } finally {
    const closeError = await closeAppServerConnection(connection);
    if (closeError) {
      // 进程可能仍在运行并占用 personal 配置/状态；保留现场并交给上层停止/重启时重试。
      options.logger?.warn?.(`[webConsole] ZCode app-server 分叉任务关闭失败：${deepestErrorMessage(closeError, closeError.message)}`);
      outcome = markAppServerCloseFailure(outcome, closeError);
    } else {
      options.onSessionClosed?.();
      if (envBlockCreated) {
        try { fs.rmSync(path.join(workspaceDir, '.env'), { force: true }); } catch { /* ignore */ }
      }
      // 分叉任务与父任务共享状态库；成功/失败都保留 stateRoot，仅删除含明文 key 的临时配置。
      try { fs.rmSync(bundled.personalConfigPath, { force: true }); } catch { /* ignore */ }
    }
  }
  return outcome;
}

export async function runZcodeAppServerTask(options = {}) {
  const workspaceDir = resolveWorkspace(options.workspaceDir);
  const nativeControl = options.nativeControl && typeof options.nativeControl === 'object'
    ? options.nativeControl
    : null;
  const prompt = normalizeText(options.prompt);
  if (!prompt && !nativeControl) {
    const error = new Error('prompt 不能为空');
    error.code = 'AGENT_ZCODE_PROMPT_EMPTY';
    throw error;
  }
  const bundled = buildBundledZcodeEnvironment({
    ...options,
    vision: options.vision === true,
  });
  const runtime = bundled.runtime || resolveBundledZcodeCommand(options);
  const envBlockCreated = ensureWorkspaceEnvBlock(workspaceDir);
  const startedAt = Date.now();
  const timeoutMs = Math.max(30000, Math.min(2 * 60 * 60 * 1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const pendingServerRequests = new Map();
  const toolCalls = new Map();
  const filesChanged = new Set();
  let sessionId = normalizeText(options.resumeSessionId);
  // afterSeq 只随补拉结果前进：推送事件可能丢行，若推送也推进水位，丢失的 seq 永远补不回来。
  let afterSeq = 0;
  let lastPushSeq = 0;
  const processedEventSeqs = new Set();
  let snapshot = null;
  let outputText = '';
  let turnCompleted = null;
  let turnFailure = null;
  let compactCompleted = null;
  let stopped = false;
  let timedOut = false;
  let forkedSessionId = '';
  let contextUsed = 0;
  let contextWindow = 0;
  // app-server 通过无 id 的 session/event 通知实时推送事件；先入队，由主循环与
  // session/events 补拉结果统一去重处理。推送只负责低延迟，不推进补拉水位。
  const pushedSessionEvents = [];
  let pushWake = null;
  let lastPushAt = 0;
  const handleAppServerNotification = message => {
    if (message?.method !== 'session/event') return;
    const event = message.params && typeof message.params === 'object' ? message.params : null;
    if (!event) return;
    const eventSessionId = normalizeText(event.sessionId);
    if (eventSessionId && sessionId && eventSessionId !== sessionId) return;
    pushedSessionEvents.push(event);
    if (pushedSessionEvents.length > 2000) pushedSessionEvents.shift();
    const seq = Number(event?.seq);
    if (Number.isFinite(seq) && seq > 0) lastPushSeq = Math.max(lastPushSeq, Math.floor(seq));
    lastPushAt = Date.now();
    const wake = pushWake;
    pushWake = null;
    if (wake) wake();
  };
  const waitForPushedEvent = ms => {
    if (pushedSessionEvents.length) return Promise.resolve();
    return new Promise(resolve => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (pushWake === wake) pushWake = null;
        resolve();
      }, Math.max(50, Number(ms) || SESSION_PUSH_WAIT_MS));
      timer.unref?.();
      const wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pushWake === wake) pushWake = null;
        resolve();
      };
      pushWake = wake;
    });
  };
  let connection = null;
  let stopAttempt = null;
  const emit = async event => {
    try {
      await options.onEvent?.(event);
    } catch {
      // 事件回调失败不影响会话运行
    }
  };

  const request = (method, params = {}, requestTimeoutMs) => connection.request(method, params, requestTimeoutMs);

  const permissionTimeoutMs = Math.max(1000, Math.min(10 * 60 * 1000, Number(options.permissionRequestTimeoutMs) || PERMISSION_REQUEST_TIMEOUT_MS));
  const questionTimeoutMs = Math.max(1000, Math.min(30 * 60 * 1000, Number(options.questionRequestTimeoutMs) || QUESTION_REQUEST_TIMEOUT_MS));

  const resolvePendingRequest = (kind, requestId, response) => {
    const key = `${kind}:${requestId}`;
    const entry = pendingServerRequests.get(key);
    if (!entry) return false;
    pendingServerRequests.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(response);
    return true;
  };

  // 其他客户端已经处理了反向请求：本地只解除等待，不再回写响应（resolve(undefined)
  // 会被传输层忽略），避免超时后补发一个迟到的 deny。
  const discardPendingRequest = (kind, requestId) => {
    const key = `${kind}:${requestId}`;
    const entry = requestId ? pendingServerRequests.get(key) : null;
    if (!entry) return;
    pendingServerRequests.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(undefined);
  };

  const controller = {
    get sessionId() { return sessionId; },
    async stop() {
      stopped = true;
      const current = connection;
      if (!current) return;
      // 关闭失败后允许再次 stop 重试；并发 stop 仍共享同一次尝试。
      if (stopAttempt) return stopAttempt;
      stopAttempt = (async () => {
        if (sessionId) {
          await current.request('session/stop', { sessionId }, 10000).catch(() => {});
        }
        await current.close?.();
      })().finally(() => { stopAttempt = null; });
      return stopAttempt;
    },
    replyPermission(requestId, reply) {
      return resolvePendingRequest('permission', requestId, buildPermissionResponse(
        pendingServerRequests.get(`permission:${requestId}`)?.params || {},
        reply,
      ));
    },
    replyQuestion(requestId, answers) {
      const flat = Array.isArray(answers)
        ? answers.flat().map(item => String(item || '').trim()).filter(Boolean)
        : [String(answers || '').trim()].filter(Boolean);
      return resolvePendingRequest('question', requestId, { action: 'accept', content: { answer: flat.join('\n') } });
    },
    rejectQuestion(requestId) {
      return resolvePendingRequest('question', requestId, { action: 'decline' });
    },
  };

  const handleServerRequest = (message, respond) => {
    const method = message.method;
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    if (method === 'interaction/requestPermission') {
      const requestId = normalizeText(params.requestId) || String(message.id);
      const key = `permission:${requestId}`;
      const existing = pendingServerRequests.get(key);
      if (existing) return existing.promise;
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      const item = {
        id: requestId,
        action: normalizeText(params.toolName || 'ZCode 工具'),
        resources: [],
        autoRejectAfterMs: permissionTimeoutMs,
        expiresAt: new Date(Date.now() + permissionTimeoutMs).toISOString(),
        metadata: truncate(JSON.stringify({
          reason: params.reason || '',
          riskLevel: params.riskLevel || '',
          input: params.input,
          options: params.options,
        }, null, 2), 8000),
      };
      const timer = setTimeout(() => {
        const entry = pendingServerRequests.get(key);
        if (!entry) return;
        pendingServerRequests.delete(key);
        entry.resolve(buildPermissionResponse(entry.params, 'reject'));
        options.onPermissionExpired?.(item);
      }, permissionTimeoutMs);
      timer.unref?.();
      pendingServerRequests.set(key, { promise, resolve, params, serverId: message.id, timer, requestId, kind: 'permission' });
      options.onPermissionRequest?.(item);
      return promise;
    }
    if (method === 'session/requestRuntimePreferences') {
      // app-server 会在会话创建/恢复阶段索要运行时偏好；缺字段会让整次 session/create 失败。
      return {
        nativeSearchEnhancementsEnabled: true,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
        modelContextBudgetStrategy: 'preflight-v1',
      };
    }
    if (method === 'interaction/requestUserInput') {
      const requestId = normalizeText(params.requestId) || String(message.id);
      const key = `question:${requestId}`;
      const existing = pendingServerRequests.get(key);
      if (existing) return existing.promise;
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      const questions = Array.isArray(params.questions) && params.questions.length
        ? params.questions.map(question => ({
          header: normalizeText(question.header || 'ZCode'),
          question: normalizeText(question.question || params.prompt || ''),
          multiple: question.multiSelect === true,
          custom: true,
          options: (Array.isArray(question.options) ? question.options : []).map(option => ({
            label: normalizeText(option.label || option.value || ''),
            description: normalizeText(option.description || ''),
          })),
        }))
        : [{
          header: 'ZCode',
          question: normalizeText(params.prompt || '请输入回答'),
          multiple: false,
          custom: true,
          options: [],
        }];
      const item = {
        id: requestId,
        questions,
        autoRejectAfterMs: questionTimeoutMs,
        expiresAt: new Date(Date.now() + questionTimeoutMs).toISOString(),
      };
      const timer = setTimeout(() => {
        const entry = pendingServerRequests.get(key);
        if (!entry) return;
        pendingServerRequests.delete(key);
        entry.resolve({ action: 'decline' });
        options.onQuestionExpired?.(item);
      }, questionTimeoutMs);
      timer.unref?.();
      pendingServerRequests.set(key, { promise, resolve, params, serverId: message.id, timer, requestId, kind: 'question' });
      options.onQuestionRequest?.(item);
      return promise;
    }
    if (method === 'interaction/requestProviderRuntimeHeaders') {
      // 无头任务已把供应商 key 写进 per-task provider_config.json，不需要宿主再注入运行时请求头。
      return { headersApplied: false, errorMessage: 'crystelf headless task uses provider_config.json' };
    }
    if (method === 'interaction/requestOfficialMcpAuthHeaders') {
      // 官方 MCP OAuth 只存在于桌面宿主；工作台任务使用用户配置的 MCP headers。
      return { ok: false, reason: 'official_auth_unavailable' };
    }
    // 其他反向请求（browser-use 等）当前不参与无头任务。返回协议错误，让上游按能力缺失降级，
    // 而不是返回空对象触发 schema 校验失败。
    return { error: { code: -32601, message: `Unsupported app-server request: ${method}` } };
  };

  const maxConcurrent = Math.max(1, Math.min(3, Math.round(Number(options.maxConcurrent) || 1)));
  if (activeAppServerTasks.size >= maxConcurrent) {
    const error = new Error(maxConcurrent === 1 ? '已有 ZCode app-server 任务在运行，请等待完成后再试' : 'ZCode app-server 并发已满，请等待有空位后再试');
    error.code = 'AGENT_ZCODE_TASK_BUSY';
    throw error;
  }
  const activeSlot = Symbol('zcode-app-server-task');
  activeAppServerTasks.add(activeSlot);
  // 会话创建/恢复阶段就可能开始等待模型或权限；先把控制器交给任务层，
  // 这样用户在这段时间点停止也能关闭连接，而不是等整轮跑完。
  options.onSessionCreated?.(controller);
  try {
    connection = createAppServerConnection({
      workspaceDir,
      env: bundled.env,
      command: runtime.command,
      timeoutMs,
      onServerRequest: handleServerRequest,
      onNotification: handleAppServerNotification,
    });
  } catch (error) {
    activeAppServerTasks.delete(activeSlot);
    options.onSessionClosed?.();
    // 连接都没建立时主生命周期 finally 尚未生效：这里补一次明文配置/owner 清理。
    try { fs.rmSync(bundled.personalConfigPath, { force: true }); } catch { /* ignore */ }
    clearZcodeTaskOwner(bundled.stateRoot);
    throw error;
  }

  let outcome = null;
  try {
    if (stopped) {
      const error = new Error('任务已取消');
      error.code = 'AGENT_ZCODE_TASK_CANCELED';
      throw error;
    }
    const workspace = { workspacePath: workspaceDir, workspaceKey: workspaceDir };
    const selection = bundled.config?.config?.defaultModelSelection || null;
    const thoughtLevel = normalizeText(selection?.options?.reasoningLevel);
    const mode = mapMode(options.permissionMode);
    const mcpServers = buildZcodeProtocolMcpServers(options.zcodeMcpServers || '');
    const toolDenylist = buildToolDenylist(options.permissionMode, options.allowNetwork === true, options.allowTerminal === true);
    const requestedAttachments = Array.isArray(options.attachments) ? options.attachments : [];
    // 图片以 data URL content 传入：app-server 会自行缩放并写入会话 artifact，
    // 不需要额外文件系统路径，也不会把用户附件留在任务状态目录。
    if (requestedAttachments.some(item => !/^image\//i.test(String(item?.mime || ''))
      || !/^data:image\//i.test(String(item?.url || '')))) {
      const error = new Error('app-server 原生附件目前只支持图片 data URL，已回退 CLI 兼容模式');
      error.code = 'AGENT_ZCODE_ATTACHMENT_MATERIALIZE_FAILED';
      throw error;
    }
    const attachmentRecords = requestedAttachments.map(item => ({
      type: 'image',
      content: String(item.url),
    }));
    const syncWarnings = [];

    if (sessionId) {
      await request('session/resume', {
        sessionId,
        workspace,
        ...(mcpServers.length ? { mcpServers } : {}),
        ...(toolDenylist.length ? { toolDenylist } : {}),
        ...(options.dynamicWorkflowEnabled === true || options.enableWorkflow === true
          ? { dynamicWorkflowEnabled: true }
          : {}),
      });
      if (selection) {
        await request('session/setModel', { sessionId, model: selection }, 15000).catch(error => {
          syncWarnings.push(`模型选型同步失败，沿用旧选型：${normalizeText(error?.message)}`);
        });
      }
      if (thoughtLevel) {
        await request('session/setThoughtLevel', { sessionId, thoughtLevel }, 15000).catch(error => {
          syncWarnings.push(`思考档位同步失败，沿用旧档位：${normalizeText(error?.message)}`);
        });
      }
      await request('session/setMode', { sessionId, mode }, 15000).catch(error => {
        syncWarnings.push(`会话模式同步失败，继续使用会话当前模式：${normalizeText(error?.message)}`);
      });
    } else {
      snapshot = await request('session/create', {
        workspace,
        mode,
        ...(selection ? { model: selection } : {}),
        ...(thoughtLevel ? { thoughtLevel } : {}),
        ...(mcpServers.length ? { mcpServers } : {}),
        ...(toolDenylist.length ? { toolDenylist } : {}),
        ...(options.dynamicWorkflowEnabled === true || options.enableWorkflow === true
          ? { dynamicWorkflowEnabled: true }
          : {}),
        persistence: 'immediate',
      }, Math.min(timeoutMs, 120000));
      sessionId = normalizeText(snapshot?.session?.sessionId);
      if (!sessionId) throw new Error('ZCode app-server 没有返回会话 ID');
      contextUsed = Math.max(0, Number(snapshot?.projection?.contextUsed) || 0);
      contextWindow = Math.max(0, Number(snapshot?.projection?.contextWindow) || 0);
    }

    const subscribed = await request('session/subscribe', {
      sessionId,
      deliveryKind: 'web-remote-replayable',
      includeSnapshot: true,
    }, 30000);
    afterSeq = Math.max(0, Number(subscribed?.eventSeq) || 0);
    if (subscribed?.snapshot) snapshot = subscribed.snapshot;
    await emit({ type: 'session_ready', sessionId });
    for (const message of syncWarnings) {
      if (message) await emit({ type: 'warn', message });
    }

    let nativeControlResult = null;
    if (nativeControl?.type === 'goal') {
      nativeControlResult = await request('session/goal', {
        sessionId,
        action: nativeControl.action || 'show',
        ...(nativeControl.objective ? { objective: nativeControl.objective } : {}),
      }, 30000);
      if (nativeControlResult?.startedTurn !== true) {
        turnCompleted = {
          response: normalizeText(nativeControlResult?.response),
          resultType: 'success',
          toolCallCount: 0,
          usage: null,
        };
      }
    } else if (nativeControl?.type === 'compact') {
      nativeControlResult = await request('session/compact', {
        sessionId,
        ...(nativeControl.instructions ? { instructions: nativeControl.instructions } : {}),
      }, 30000);
    } else {
      await request('session/send', {
        sessionId,
        content: prompt,
        ...(selection ? { modelSelection: selection } : {}),
        ...(attachmentRecords.length ? { attachments: attachmentRecords } : {}),
      }, 30000);
    }

    const eventContext = {
      emit,
      toolCalls,
      filesChanged,
      getOutput: () => outputText,
      setOutput: value => { outputText = value; },
      setTurnCompleted: value => { turnCompleted = value; },
      setTurnFailure: value => { turnFailure = value; },
      // 只有显式 /compact 任务才把压缩终态当作任务结束；普通轮次和 goal 轮次
      // 内部也可能触发自动压缩，误判会提前关闭会话并中断正在执行的轮次。
      expectCompact: nativeControl?.type === 'compact',
      setCompactCompleted: value => { compactCompleted = value; },
      setForkedSessionId: value => { forkedSessionId = value; },
      onPermissionResolved: payload => {
        discardPendingRequest('permission', normalizeText(payload?.requestId));
        options.onPermissionResolved?.(payload);
      },
      onQuestionResolved: payload => {
        discardPendingRequest('question', normalizeText(payload?.requestId));
        options.onQuestionResolved?.(payload);
      },
    };
    const deadline = startedAt + timeoutMs;
    let lastPollAt = 0;
    const isTerminal = () => Boolean(turnCompleted || turnFailure || compactCompleted);
    const processSessionEvent = async (event, { fromPoll = false } = {}) => {
      const rawSeq = Number(event?.seq);
      const seq = Number.isFinite(rawSeq) && rawSeq > 0 ? Math.floor(rawSeq) : 0;
      if (seq) {
        // afterSeq 是“补拉已覆盖到”的水位；推送可能已处理过同一 seq，用集合去重。
        if (seq <= afterSeq) {
          processedEventSeqs.delete(seq);
          return false;
        }
        if (processedEventSeqs.has(seq)) {
          if (fromPoll) {
            afterSeq = Math.max(afterSeq, seq);
            for (const seen of processedEventSeqs) {
              if (seen <= afterSeq) processedEventSeqs.delete(seen);
            }
          }
          return false;
        }
      }
      await handleSessionEvent(event, eventContext);
      if (seq) {
        processedEventSeqs.add(seq);
        if (fromPoll) {
          afterSeq = Math.max(afterSeq, seq);
          for (const seen of processedEventSeqs) {
            if (seen <= afterSeq) processedEventSeqs.delete(seen);
          }
        }
      }
      return isTerminal();
    };
    while (!isTerminal() && !stopped) {
      if (Date.now() >= deadline) {
        timedOut = true;
        await request('session/stop', { sessionId }, 10000).catch(() => {});
        break;
      }
      while (pushedSessionEvents.length && !isTerminal() && !stopped) {
        if (await processSessionEvent(pushedSessionEvents.shift())) break;
      }
      if (isTerminal() || stopped) break;
      const now = Date.now();
      const pushActive = lastPushAt > 0 && now - lastPushAt < SESSION_PUSH_IDLE_MS;
      // 有推送时只低频补拉，避免漏事件；没有推送（旧版服务端）则保持 120ms 轮询。
      if (!pushActive || now - lastPollAt >= SESSION_PUSH_FALLBACK_POLL_MS) {
        let events = [];
        let eventsError = null;
        for (let attempt = 0; attempt <= SESSION_EVENTS_RETRY_MS.length; attempt += 1) {
          try {
            const result = await request('session/events', {
              sessionId,
              afterSeq,
              limit: 200,
            }, 15000);
            events = Array.isArray(result?.events) ? result.events : [];
            eventsError = null;
            break;
          } catch (error) {
            eventsError = error;
            if (stopped || Date.now() >= deadline) break;
            if (attempt < SESSION_EVENTS_RETRY_MS.length) {
              await delay(SESSION_EVENTS_RETRY_MS[attempt]);
            }
          }
        }
        lastPollAt = Date.now();
        if (stopped) break;
        if (Date.now() >= deadline) {
          timedOut = true;
          await request('session/stop', { sessionId }, 10000).catch(() => {});
          break;
        }
        if (eventsError) {
          turnFailure = { error: { message: eventsError?.message || '读取 ZCode 会话事件失败' } };
          break;
        }
        for (const event of events) {
          if (await processSessionEvent(event, { fromPoll: true })) break;
        }
      }
      if (isTerminal() || stopped) break;
      await waitForPushedEvent(pushActive ? SESSION_PUSH_WAIT_MS : SESSION_POLL_MS);
    }

    // 终态可能通过推送先到，而它前面某条推送丢了：退出前从补拉水位追赶到
    // 最后一条已推送 seq，补齐正文/工具事件；补拉失败不覆盖已经拿到的终态。
    if (isTerminal() && !stopped && lastPushSeq > afterSeq) {
      for (let attempt = 0; attempt < 3 && lastPushSeq > afterSeq; attempt += 1) {
        try {
          const result = await request('session/events', {
            sessionId,
            afterSeq,
            limit: 200,
          }, 15000);
          const events = Array.isArray(result?.events) ? result.events : [];
          if (!events.length) break;
          for (const event of events) {
            await processSessionEvent(event, { fromPoll: true });
          }
        } catch {
          break;
        }
      }
    }

    if (compactCompleted && !turnCompleted && !turnFailure) {
      const compactStatus = normalizeText(compactCompleted.status).toLowerCase();
      const postTokens = Math.max(0, Number(compactCompleted.postCompactTokenCount) || 0);
      if (postTokens > 0) contextUsed = postTokens;
      if (compactStatus === 'failed' || compactStatus === 'interrupted') {
        turnFailure = { error: { message: normalizeText(compactCompleted.reason) || 'ZCode 上下文压缩失败' } };
      } else {
        turnCompleted = {
          response: '',
          resultType: 'success',
          toolCallCount: 0,
          usage: null,
        };
      }
    }

    // 读取最终投影，补齐上下文占用，并用完整消息部件补齐工具入参/输出。
    // 只回填本轮已经出现过的 toolCallId，避免把历史轮次的工具重复塞进当前助手消息。
    let finalRead = null;
    try {
      finalRead = await request('session/read', { sessionId, messageLimit: 20 }, 15000);
      if (finalRead?.projection) {
        contextUsed = Math.max(contextUsed, Number(finalRead.projection.contextUsed) || 0);
        contextWindow = Math.max(contextWindow, Number(finalRead.projection.contextWindow) || 0);
      }
    } catch {
      // ignore
    }
    for (const message of Array.isArray(finalRead?.messages) ? finalRead.messages : []) {
      for (const part of Array.isArray(message?.parts) ? message.parts : []) {
        if (part?.type !== 'tool') continue;
        const toolCallId = normalizeText(part.callID || part.callId || part.id);
        if (!toolCallId || !toolCalls.has(toolCallId)) continue;
        await handleSessionEvent({ type: 'part.upserted', payload: { part } }, eventContext);
      }
    }

    if (turnCompleted && !outputText.trim()) {
      outputText = normalizeText(turnCompleted.response);
      if (outputText) await emit({ type: 'text', text: outputText });
    }
    const resultType = normalizeText(turnCompleted?.resultType || '');
    const failed = Boolean(turnFailure) || timedOut || (resultType && resultType !== 'success' && resultType !== 'cancelled');
    const canceled = stopped || resultType === 'cancelled';
    const errorMessage = turnFailure
      ? deepestErrorMessage(turnFailure.error, normalizeText(turnFailure.error?.message) || 'ZCode 任务失败')
      : timedOut
        ? `ZCode 任务超时（${Math.round(timeoutMs / 1000)} 秒）`
        : failed
          ? `ZCode 任务失败：${resultType}`
          : canceled
            ? '任务已取消'
            : '';
    if (turnFailure) {
      await emit({ type: 'error', message: errorMessage });
    }
    const command = nativeControl?.type === 'goal'
      ? ['zcode', 'app-server', 'session/goal', '[GOAL]']
      : nativeControl?.type === 'compact'
        ? ['zcode', 'app-server', 'session/compact', '[INSTRUCTIONS]']
        : ['zcode', 'app-server', 'session/send', '[PROMPT]'];
    outcome = {
      ok: !failed && !canceled,
      canceled,
      timedOut,
      sessionId,
      taskId: bundled.taskId,
      stateRoot: bundled.stateRoot,
      output: outputText,
      error: errorMessage || null,
      usage: normalizeTurnUsage(turnCompleted || {}),
      toolCallCount: Math.max(0, Number(turnCompleted?.toolCallCount) || toolCalls.size),
      durationMs: Date.now() - startedAt,
      filesChanged: Array.from(filesChanged),
      contextUsed,
      reportedContextWindow: contextWindow,
      forkedSessionId,
      command,
    };
  } catch (error) {
    outcome = {
      ok: false,
      canceled: stopped,
      timedOut,
      sessionId,
      taskId: bundled.taskId,
      stateRoot: bundled.stateRoot,
      output: outputText,
      error: deepestErrorMessage(error, error?.message || 'ZCode app-server 任务失败'),
      errorCode: error?.code || '',
      usage: null,
      durationMs: Date.now() - startedAt,
      filesChanged: Array.from(filesChanged),
      contextUsed,
      reportedContextWindow: contextWindow,
      command: nativeControl?.type === 'goal'
        ? ['zcode', 'app-server', 'session/goal', '[GOAL]']
        : nativeControl?.type === 'compact'
          ? ['zcode', 'app-server', 'session/compact', '[INSTRUCTIONS]']
          : ['zcode', 'app-server', 'session/send', '[PROMPT]'],
    };
  } finally {
    activeAppServerTasks.delete(activeSlot);
    for (const entry of pendingServerRequests.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingServerRequests.clear();
    const closeError = await closeAppServerConnection(connection);
    if (closeError) {
      // 进程可能仍在运行；保留 personal 配置、owner 标记与状态目录，供停止/重建工作台时重试，
      // 不能把仍在使用的目录删掉。
      options.logger?.warn?.(`[webConsole] ZCode app-server 任务关闭失败：${deepestErrorMessage(closeError, closeError.message)}`);
      outcome = markAppServerCloseFailure(outcome, closeError);
    } else {
      options.onSessionClosed?.();
      if (envBlockCreated) {
        try { fs.rmSync(path.join(workspaceDir, '.env'), { force: true }); } catch { /* ignore */ }
      }
      // personal 配置内含明文 key：进程确认退出后，无论成功/失败/超时/取消都删除；
      // 会话库按 keepStateOnSuccess 决定是否保留。
      try { fs.rmSync(bundled.personalConfigPath, { force: true }); } catch { /* ignore */ }
      clearZcodeTaskOwner(bundled.stateRoot);
      if (options.keepStateOnSuccess !== true && !turnFailure && !timedOut) {
        try { fs.rmSync(bundled.stateRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }
  return outcome;
}

async function handleSessionEvent(event, context) {
  const type = normalizeText(event?.type);
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
  if (type === 'permission.resolved') {
    const requestId = normalizeText(payload.requestId);
    if (requestId) await context.onPermissionResolved?.({ requestId, ...payload });
    return;
  }
  if (type === 'userInput.resolved') {
    const requestId = normalizeText(payload.requestId);
    if (requestId) await context.onQuestionResolved?.({ requestId, ...payload });
    return;
  }
  if (type === 'model.streaming') {
    const kind = normalizeText(payload.kind);
    if (kind === 'text_start') await context.emit({ type: 'text_start' });
    else if (kind === 'text_end') await context.emit({ type: 'text_end' });
    else if (kind === 'reasoning_end') await context.emit({ type: 'reasoning_end' });
    else if (kind === 'text_delta' && payload.delta) {
      context.setOutput(`${context.getOutput()}${payload.delta}`);
      await context.emit({ type: 'text', text: truncate(payload.delta, MAX_EVENT_TEXT) });
    } else if (kind === 'reasoning_delta' && payload.delta) {
      await context.emit({ type: 'reasoning', text: truncate(payload.delta, MAX_EVENT_TEXT) });
    }
    return;
  }
  if (type === 'part.upserted' || type === 'part.started') {
    const part = payload.part && typeof payload.part === 'object' ? payload.part : null;
    if (!part || part.type !== 'tool') return;
    const toolCallId = normalizeText(part.callID || part.callId || part.id);
    const toolName = normalizeText(part.tool || part.name || '工具');
    const state = part.state && typeof part.state === 'object' ? part.state : {};
    const status = normalizeText(state.status);
    const input = toolInputText(state.input);
    if (status === 'pending' || status === 'running') {
      context.toolCalls.set(toolCallId, { ...(context.toolCalls.get(toolCallId) || {}), name: toolName, input });
      if ((toolName === 'Write' || toolName === 'Edit') && state.input && typeof state.input === 'object') {
        const file = normalizeText(state.input.file_path || state.input.path);
        if (file) context.filesChanged.add(file);
      }
      await context.emit({ type: 'tool_call', toolName, input: truncate(input, MAX_EVENT_TEXT), toolCallId });
      return;
    }
    if (status === 'completed' || status === 'error') {
      const existing = context.toolCalls.get(toolCallId) || {};
      if (input && !existing.input) {
        context.toolCalls.set(toolCallId, { ...existing, name: toolName, input });
        await context.emit({ type: 'tool_call', toolName, input: truncate(input, MAX_EVENT_TEXT), toolCallId });
      }
      if (existing.output) return;
      const output = status === 'completed' ? state.output : state.error;
      const summary = truncate(toolResultText(output), MAX_EVENT_TEXT);
      context.toolCalls.set(toolCallId, { ...existing, name: toolName, input, output: summary, ok: status === 'completed' });
      await context.emit({
        type: 'tool_result',
        toolName,
        toolCallId,
        ok: status === 'completed',
        summary,
      });
    }
    return;
  }
  if (type === 'tool.updated') {
    const kind = normalizeText(payload.kind);
    const toolCallId = normalizeText(payload.toolCallId);
    const toolName = normalizeText(payload.toolName || context.toolCalls.get(toolCallId)?.name || '工具');
    if (kind === 'scheduled') {
      const input = toolInputText(payload.input);
      context.toolCalls.set(toolCallId, { name: toolName, input });
      if ((toolName === 'Write' || toolName === 'Edit') && payload.input && typeof payload.input === 'object') {
        const file = normalizeText(payload.input.file_path || payload.input.path);
        if (file) context.filesChanged.add(file);
      }
      await context.emit({ type: 'tool_call', toolName, input: truncate(input, MAX_EVENT_TEXT), toolCallId });
      return;
    }
    if (kind === 'result' || kind === 'error') {
      const summary = kind === 'error'
        ? deepestErrorMessage(payload.error, '工具执行失败')
        : toolResultText(payload.result);
      context.toolCalls.set(toolCallId, {
        ...(context.toolCalls.get(toolCallId) || { name: toolName }),
        name: toolName,
        output: summary,
        ok: kind !== 'error',
      });
      await context.emit({
        type: 'tool_result',
        toolName,
        toolCallId,
        ok: kind !== 'error',
        summary: truncate(summary, MAX_EVENT_TEXT),
      });
    }
    return;
  }
  if (type === 'checkpoint.created') {
    await context.emit({
      type: 'checkpoint',
      checkpoint: {
        id: normalizeText(payload.checkpointId),
        scope: normalizeText(payload.scope),
        fileCount: Math.max(0, Number(payload.fileCount) || 0),
        messageId: normalizeText(payload.messageId),
        targetMessageId: normalizeText(payload.targetMessageId),
        createdAt: Number(event.timestamp) || Date.now(),
      },
    });
    return;
  }
  if (type === 'rewind.triggered') {
    await context.emit({
      type: 'rewind',
      rewindId: normalizeText(payload.rewindId),
      scope: normalizeText(payload.scope),
      strategy: normalizeText(payload.strategy),
      targetCheckpointId: normalizeText(payload.targetCheckpointId),
      targetMessageId: normalizeText(payload.targetMessageId),
      reason: normalizeText(payload.reason),
      createdAt: Number(event.timestamp) || Date.now(),
    });
    return;
  }
  if (type === 'session.titleUpdated') {
    const title = normalizeText(payload.title);
    if (title) await context.emit({ type: 'title', title, source: normalizeText(payload.source) });
    return;
  }
  if (type === 'session.updated' && payload.operationId
    && (payload.preCompactTokenCount !== undefined || payload.postCompactTokenCount !== undefined)) {
    // 普通轮次里的自动压缩不是任务完成信号，继续等待 turn.completed。
    if (context.expectCompact !== true) return;
    const status = normalizeText(payload.status).toLowerCase();
    if (['completed', 'failed', 'skipped', 'interrupted'].includes(status)) {
      context.setCompactCompleted(payload);
      await context.emit({
        type: 'compact',
        status,
        operationId: normalizeText(payload.operationId),
        postCompactTokenCount: Math.max(0, Number(payload.postCompactTokenCount) || 0),
      });
    }
    return;
  }
  if (type === 'session.updated' && payload.forkedSessionId) {
    context.setForkedSessionId(normalizeText(payload.forkedSessionId));
    await context.emit({
      type: 'forked',
      forkedSessionId: normalizeText(payload.forkedSessionId),
      parentSessionId: normalizeText(payload.parentSessionId || payload.originalSessionId),
      targetMessageId: normalizeText(payload.targetMessageId),
      targetCheckpointId: normalizeText(payload.targetCheckpointId),
      restoredFileCount: Math.max(0, Number(payload.restoredFileCount) || 0),
    });
    return;
  }
  if (type === 'session.updated' || type === 'target_changed') {
    const action = normalizeText(payload.action);
    if (payload.target !== undefined || action === 'clear') {
      await context.emit({ type: 'goal', action, target: payload.target || null });
    }
    return;
  }
  if (type === 'workflow.run.progress' || type === 'dynamic_workflow_run_progress') {
    const workflowPayload = payload.payload && typeof payload.payload === 'object' ? payload.payload : payload;
    const runId = normalizeText(payload.runId || workflowPayload.runId);
    if (runId) {
      await context.emit({
        type: 'workflow',
        workflow: {
          runId,
          eventType: normalizeText(payload.eventType || workflowPayload.eventType),
          payload: workflowPayload,
          timestamp: Number(event?.timestamp) || Date.now(),
        },
      });
    }
    return;
  }
  if (type === 'turn.completed') {
    context.setTurnCompleted(payload);
    return;
  }
  if (type === 'turn.failed') {
    context.setTurnFailure(payload);
    await context.emit({
      type: 'warn',
      message: deepestErrorMessage(payload.error, 'ZCode 轮次失败'),
    });
    return;
  }
  if (type === 'session.closed') {
    context.setTurnFailure({ error: { message: normalizeText(payload.reason) || 'ZCode 会话已关闭' } });
  }
}
