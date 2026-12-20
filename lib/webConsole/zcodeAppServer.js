// ZCode app-server 协议客户端：用于能力中心查询 MCP 实时状态、工作流列表/运行历史、
// 子 Agent 与会话投影。任务执行仍然走一次性 `-p --output-format stream-json` 子进程，
// 这里只做只读/管理查询，避免把成熟的任务执行链路改成常驻服务。
//
// 协议：stdin/stdout NDJSON，请求 { id, method, params }，响应 { id, result|error }。
// 启动期间会有大量 startup/storageState 通知，按 id 过滤即可。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import {
  buildBundledZcodeCapabilityEnvironment,
  getBundledZcodeSharedDataRoot,
  getBundledZcodeStateRoot,
  parseZcodeMcpServers,
  registerZcodeStateSession,
  resolveBundledZcodeCommand,
  unregisterZcodeStateSession,
} from './bundledZcodeRuntime.js';
import { readZcodeSessionState } from './zcodeSessionStore.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';

// 单行 JSON 帧上限：session/resume、session/subscribe(includeSnapshot) 会返回整份会话快照，
// 长会话（150+ 消息 / 数百个 part）可超过 1 MiB；上限过低会让响应被静默丢弃并表现成
// 「ZCode app-server 请求超时：session/resume」。放宽到 32 MiB，并为超限行保留显式丢弃逻辑。
const APP_SERVER_MAX_LINE_CHARS = 32 * 1024 * 1024;
const APP_SERVER_MAX_STDERR_CHARS = 8 * 1024;
const APP_SERVER_DEFAULT_TIMEOUT_MS = 30 * 1000;
const APP_SERVER_CLOSE_WAIT_MS = 1500;
const APP_SERVER_POOL_IDLE_MS = 45 * 1000;
const APP_SERVER_POOL_MAX = 4;
// 关闭失败的进程留在 retiringPoolEntries：后台有限次重试，成功即释放状态目录。
const APP_SERVER_POOL_RETRY_MS = 5 * 1000;
const APP_SERVER_POOL_RETRY_MAX = 3;

// 只读查询进程池：同一 workspace / 会话库在短时间内复用同一个 app-server，
// 避免每次刷新都重新启动、重新连接 MCP。空闲 45 秒或进程退出后回收。
const appServerPool = new Map();
// 已移出复用池、但尚未确认退出的进程仍归原状态根所有。
const retiringPoolEntries = new Set();
const closingPoolScopes = new Map();
// 所有尚未确认退出的 app-server 子进程（含池内、一次性查询与会话连接）：
// 宿主退出时统一终止，避免关闭重试/请求进行中的子进程变成 PPID=1 孤儿。
const liveAppServerChildren = new Set();

function normalizeText(value = '') {
  return String(value ?? '').trim();
}

function truncateText(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…[已截断 ${text.length - limit} 字符]`;
}

function createAppServerError(message, code = 'AGENT_ZCODE_APP_SERVER_FAILED') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function resolveWorkspaceDir(value = '') {
  const workspaceDir = path.resolve(normalizeText(value));
  if (!workspaceDir || !fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) {
    throw createAppServerError(`工作目录不存在或不是目录：${workspaceDir}`, 'AGENT_ZCODE_WORKSPACE_INVALID');
  }
  return workspaceDir;
}

function buildWorkspaceRef(workspaceDir, identity = '') {
  const workspacePath = path.resolve(workspaceDir);
  const workspaceIdentity = normalizeText(identity).slice(0, 500);
  return {
    workspacePath,
    workspaceKey: workspaceIdentity || workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
}

function normalizeKeyValueEntries(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value)
    .slice(0, 80)
    .map(([name, entryValue]) => ({ name: String(name).slice(0, 200), value: String(entryValue ?? '').slice(0, 4000) }))
    .filter(item => item.name);
}

function normalizeCommandArgs(config = {}) {
  const commandValue = Array.isArray(config.command) ? config.command : [config.command];
  const command = normalizeText(commandValue[0]);
  const args = [
    ...commandValue.slice(1),
    ...(Array.isArray(config.args) ? config.args : []),
  ]
    .map(item => String(item ?? ''))
    .filter(Boolean)
    .slice(0, 200);
  return { command, args };
}

function normalizeMcpServerType(config = {}) {
  const raw = normalizeText(config.type || (config.url ? 'http' : 'stdio')).toLowerCase();
  if (raw === 'sse') return 'sse';
  if (raw === 'http' || raw === 'streamable-http' || raw === 'streamable_http') return 'http';
  return 'stdio';
}

// 把工作台保存的 { mcpServers: { name: config } } 转成 app-server 的协议数组。
// app-server 对 stdio 要求 args/env 必填；HTTP/SSE 要求 headers 必填。
export function buildZcodeProtocolMcpServers(raw = '') {
  const parsed = typeof raw === 'string' ? parseZcodeMcpServers(raw) : raw;
  const servers = parsed && typeof parsed === 'object'
    ? (parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : parsed)
    : null;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  const result = [];
  for (const [name, config] of Object.entries(servers).slice(0, 50)) {
    if (!config || typeof config !== 'object') continue;
    const type = normalizeMcpServerType(config);
    if (type === 'stdio') {
      const { command, args } = normalizeCommandArgs(config);
      if (!command) continue;
      result.push({
        name: String(name).slice(0, 200),
        command,
        args,
        env: normalizeKeyValueEntries(config.env),
        ...(config.timeoutMs ? { timeoutMs: Math.max(1000, Math.min(300000, Number(config.timeoutMs) || 0)) } : {}),
      });
      continue;
    }
    const url = normalizeText(config.url);
    if (!/^https?:\/\/[^\s]+$/i.test(url)) continue;
    result.push({
      name: String(name).slice(0, 200),
      type,
      url,
      headers: normalizeKeyValueEntries(config.headers),
      ...(config.timeoutMs ? { timeoutMs: Math.max(1000, Math.min(300000, Number(config.timeoutMs) || 0)) } : {}),
    });
  }
  return result;
}

function hasChildExited(child) {
  return !child.pid || child.exitCode !== null || child.signalCode !== null;
}

// 组长退出后同组子进程仍可能存活。POSIX 组 ID = 组长 PID，只在刚退出的短窗口内
// 可安全对 -pid 发信号（超窗后 PID/组 ID 可能被复用）；Windows 组长退出后再用
// taskkill /PID 有同样的 PID 复用误杀风险，明确不做（见文档「已知限制」）。
const APP_SERVER_GROUP_CLEANUP_WINDOW_MS = 10000;

function markAppServerChildExited(child) {
  if (!child || child.zcodeExitedAt) return;
  child.zcodeExitedAt = Date.now();
}

function canSignalAppServerGroupAfterExit(child) {
  const exitedAt = Number(child?.zcodeExitedAt);
  return Number.isFinite(exitedAt) && exitedAt > 0 && Date.now() - exitedAt <= APP_SERVER_GROUP_CLEANUP_WINDOW_MS;
}

function killAppServerTree(child) {
  if (!child) return;
  if (hasChildExited(child)) {
    const pid = Number(child.pid);
    if (process.platform !== 'win32' && Number.isInteger(pid) && pid > 0 && canSignalAppServerGroupAfterExit(child)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* 进程组可能已退出 */ }
    }
    return;
  }
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`taskkill 失败（${result.status ?? result.signal ?? '未知状态'}）`);
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch (error) {
    try {
      child.kill('SIGKILL');
    } catch (fallbackError) {
      return new AggregateError([error, fallbackError], 'ZCode app-server 终止失败');
    }
    return error;
  }
}

function waitForExit(child, timeoutMs = APP_SERVER_CLOSE_WAIT_MS) {
  if (hasChildExited(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    const onExit = () => finish(true);
    const finish = exited => {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const timer = setTimeout(() => finish(hasChildExited(child)), timeoutMs);
    child.once('exit', onExit);
  });
}

function parseStdioStatuses(statuses) {
  if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) return [];
  return Object.entries(statuses)
    .map(([name, status]) => ({
      name: String(name).slice(0, 200),
      status: normalizeText(status?.status || 'unknown').slice(0, 40),
      transport: normalizeText(status?.transport || '').slice(0, 20),
      toolCount: Math.max(0, Math.round(Number(status?.toolCount) || 0)),
      error: truncateText(status?.error || '', 600),
      failureKind: normalizeText(status?.failureKind || '').slice(0, 80),
      updatedAt: normalizeText(status?.updatedAt || '').slice(0, 80),
      authorizationUrl: normalizeText(status?.authorization?.authorizationUrl || '').slice(0, 2000),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function parseWorkflowEntry(entry = {}) {
  return {
    name: normalizeText(entry.name || '').slice(0, 200),
    path: normalizeText(entry.path || '').slice(0, 1000),
    scope: normalizeText(entry.scope || '').slice(0, 40),
    description: normalizeText(entry.description || entry.meta?.description || '').slice(0, 1000),
    argumentHint: normalizeText(entry.argumentHint || entry.meta?.argumentHint || '').slice(0, 300),
  };
}

function parseWorkflowRun(run = {}) {
  return {
    runId: normalizeText(run.runId || '').slice(0, 200),
    name: normalizeText(run.name || '').slice(0, 200),
    status: normalizeText(run.status || 'unknown').slice(0, 40),
    stopReason: normalizeText(run.stopReason || '').slice(0, 40),
    createdAt: Math.max(0, Number(run.createdAt) || 0),
    updatedAt: Math.max(0, Number(run.updatedAt) || 0),
    spentTokens: Math.max(0, Number(run.spentTokens) || 0),
    parentSessionId: normalizeText(run.parentSessionId || '').slice(0, 200),
    cwd: normalizeText(run.cwd || '').slice(0, 1000),
    artifacts: Array.isArray(run.artifacts)
      ? run.artifacts.slice(0, 8).map(artifact => ({
        id: normalizeText(artifact?.id || '').slice(0, 120),
        kind: normalizeText(artifact?.kind || '').slice(0, 40),
        title: normalizeText(artifact?.title || '').slice(0, 200),
        version: Math.max(0, Number(artifact?.version) || 0),
      }))
      : [],
  };
}

function parseSubagent(item = {}, ended = false) {
  return {
    childSessionId: normalizeText(item.childSessionId || '').slice(0, 200),
    agentId: normalizeText(item.agentId || '').slice(0, 120),
    toolCallId: normalizeText(item.toolCallId || '').slice(0, 120),
    subagentType: normalizeText(item.subagentType || '').slice(0, 120),
    title: normalizeText(item.title || '子 Agent').slice(0, 200),
    summary: truncateText(item.summary || '', 1000),
    status: normalizeText(item.status || (ended ? 'ended' : 'running')).slice(0, 40),
    startedAt: Math.max(0, Number(item.startedAt) || 0),
    endedAt: Math.max(0, Number(item.endedAt) || 0),
  };
}

function parseSessionInfo(info = {}) {
  return {
    sessionId: normalizeText(info.sessionId || '').slice(0, 200),
    title: normalizeText(info.title || '').slice(0, 300),
    status: normalizeText(info.status || '').slice(0, 40),
    mode: normalizeText(info.mode || '').slice(0, 40),
    createdAt: Math.max(0, Number(info.createdAt) || 0),
    updatedAt: Math.max(0, Number(info.updatedAt) || 0),
    todos: [],
    messageCount: 0,
  };
}

function parseSessionSnapshot(snapshot = {}) {
  const projection = snapshot.projection && typeof snapshot.projection === 'object' ? snapshot.projection : {};
  const todos = Array.isArray(snapshot.todos) ? snapshot.todos : [];
  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  return {
    sessionId: normalizeText(snapshot.session?.sessionId || snapshot.session?.id || '').slice(0, 200),
    title: normalizeText(snapshot.session?.title || '').slice(0, 300),
    status: normalizeText(projection.status || '').slice(0, 40),
    mode: normalizeText(projection.mode || '').slice(0, 40),
    turnCount: Math.max(0, Number(projection.turnCount) || 0),
    totalTokenCount: Math.max(0, Number(projection.totalTokenCount) || 0),
    contextUsed: Math.max(0, Number(projection.contextUsed) || 0),
    contextWindow: Math.max(0, Number(projection.contextWindow) || 0),
    lastError: projection.lastError && typeof projection.lastError === 'object'
      ? {
        type: normalizeText(projection.lastError.type || '').slice(0, 80),
        code: normalizeText(projection.lastError.code || '').slice(0, 80),
        message: truncateText(projection.lastError.message || '', 1000),
      }
      : null,
    todos: todos.slice(0, 50).map(item => ({
      content: truncateText(item?.content || '', 500),
      status: normalizeText(item?.status || 'pending').slice(0, 40),
      priority: normalizeText(item?.priority || 'medium').slice(0, 40),
    })),
    messageCount: messages.length,
  };
}

function mergeRuntimeOwnerEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  // 宿主环境可能带着旧进程的 owner 标记；先清除，再只保留本次进程的身份。
  delete env.CRYSTELF_RUNTIME_OWNER_PID;
  delete env.CRYSTELF_RUNTIME_OWNER_STARTED_AT;
  return { ...env, ...buildRuntimeOwnerEnv() };
}

export function createAppServerConnection(options = {}) {
  const timeoutMs = Math.max(3000, Math.min(120000, Number(options.timeoutMs) || APP_SERVER_DEFAULT_TIMEOUT_MS));
  const maxLineChars = Math.max(1024, Number(options.maxLineChars) || APP_SERVER_MAX_LINE_CHARS);
  const warnLog = (...args) => {
    try {
      (options.logger || globalThis.logger)?.warn?.(...args);
    } catch { /* ignore logger failures */ }
  };
  const child = spawn(process.execPath, [options.command, 'app-server'], {
    cwd: options.workspaceDir,
    env: mergeRuntimeOwnerEnv(options.env || process.env),
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  liveAppServerChildren.add(child);
  child.once('exit', () => {
    // 记录退出时间：宿主退出钩子在组长刚退出时仍可对 POSIX 进程组补发信号。
    markAppServerChildExited(child);
    liveAppServerChildren.delete(child);
  });
  let stderr = '';
  let buffer = '';
  let nextId = 1;
  let terminalError = null;
  let childError = null;
  let alive = true;
  let closeAttempt = null;
  let closed = false;
  const pending = new Map();
  const rejectAll = error => {
    terminalError = terminalError || error;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  };
  const finish = error => {
    if (!alive) return;
    alive = false;
    rejectAll(error);
    try { options.onExit?.(error); } catch { /* ignore */ }
  };
  const fatalStreamError = error => {
    const normalized = error instanceof Error ? error : new Error(String(error));
    finish(createAppServerError(`ZCode app-server 管道异常：${normalized.message}`, 'AGENT_ZCODE_APP_SERVER_PIPE_ERROR'));
    if (!closeAttempt) killAppServerTree(child);
  };
  // stdin 的 EPIPE 是异步事件，request 里的同步 try/catch 抓不到；统一走 writeFrame，
  // 并在 stdio 上挂 error 监听，避免未处理流错误把宿主进程带崩。
  const writeFrame = frame => {
    if (!alive || child.stdin.destroyed || child.stdin.writableEnded) return false;
    try {
      child.stdin.write(String(frame), error => {
        if (error) fatalStreamError(error);
      });
      return true;
    } catch (error) {
      fatalStreamError(error);
      return false;
    }
  };
  const request = (method, params = {}, requestTimeoutMs = timeoutMs) => new Promise((resolve, reject) => {
    if (!alive || closeAttempt || terminalError) {
      reject(terminalError || createAppServerError('ZCode app-server 已关闭', 'AGENT_ZCODE_APP_SERVER_CLOSED'));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(String(id));
      reject(createAppServerError(`ZCode app-server 请求超时：${method}`, 'AGENT_ZCODE_APP_SERVER_TIMEOUT'));
    }, Math.max(3000, Math.min(120000, Number(requestTimeoutMs) || timeoutMs)));
    pending.set(String(id), { resolve, reject, timer });
    if (!writeFrame(`${JSON.stringify({ id, method, params })}\n`)) {
      clearTimeout(timer);
      pending.delete(String(id));
      reject(terminalError || createAppServerError('ZCode app-server 管道已关闭', 'AGENT_ZCODE_APP_SERVER_CLOSED'));
    }
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  // 当前未完成的行超过上限时，不能直接清空 buffer（残余行尾会被当成下一条消息解析）；
  // 进入「丢弃到下一个换行」状态，把这一整行吞掉后再恢复正常解析。
  let discardingOversizedLine = false;
  child.stdout.on('data', chunk => {
    buffer += String(chunk);
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
      buffer = buffer.slice(newlineIndex + 1);
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        warnLog(`[webConsole] ZCode app-server 响应行超过上限（${maxLineChars} 字符），已整行丢弃`);
      } else if (line.trim()) {
        handleLine(line);
      }
      newlineIndex = buffer.indexOf('\n');
    }
    if (buffer.length > maxLineChars) {
      if (!discardingOversizedLine) {
        warnLog(`[webConsole] ZCode app-server 响应行超过上限（${maxLineChars} 字符），已丢弃并等待换行`);
      }
      discardingOversizedLine = true;
      buffer = '';
    }
  });
  child.stderr.on('data', chunk => {
    if (stderr.length < APP_SERVER_MAX_STDERR_CHARS) stderr += String(chunk);
  });
  child.stdin.on('error', fatalStreamError);
  child.stdout.on('error', fatalStreamError);
  child.stderr.on('error', fatalStreamError);
  function handleLine(line) {
    if (line.length > maxLineChars) {
      warnLog(`[webConsole] ZCode app-server 响应行超过上限（${line.length} > ${maxLineChars} 字符），已丢弃`);
      return;
    }
    let message = null;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && message.id !== null && typeof message.method === 'string') {
      const requestId = message.id;
      const respond = payload => {
        if (!alive) return;
        const frame = payload?.error
          ? { id: requestId, error: payload.error }
          : { id: requestId, result: payload?.result ?? payload ?? {} };
        writeFrame(`${JSON.stringify(frame)}\n`);
      };
      if (typeof options.onServerRequest !== 'function') {
        respond({ result: {} });
        return;
      }
      Promise.resolve(options.onServerRequest(message, respond))
        .then(result => { if (result !== undefined) respond(result); })
        .catch(error => respond({ error: { code: -32603, message: error?.message || 'Server request failed' } }));
      return;
    }
    if (message.method === 'startup/storageState' && message.params?.phase === 'failed') {
      terminalError = createAppServerError(
        `ZCode 会话库启动失败：${message.params.errorCode || 'storage_failed'}`,
        'AGENT_ZCODE_APP_SERVER_STORAGE_FAILED',
      );
      // 存储失败后进程继续留着只会让后续请求全部失败；立即收口并杀掉。
      finish(terminalError);
      if (!closeAttempt) killAppServerTree(child);
    }
    // JSON-RPC 通知（无 id）：app-server 通过 session/event 推送订阅到的事件，
    // 任务运行时优先消费推送，session/events 仅做补拉兜底。
    if ((message.id === undefined || message.id === null) && typeof message.method === 'string') {
      try { options.onNotification?.(message); } catch { /* ignore */ }
      return;
    }
    if (message.id === undefined || message.id === null || (!('result' in message) && !('error' in message))) return;
    const item = pending.get(String(message.id));
    if (!item) return;
    pending.delete(String(message.id));
    clearTimeout(item.timer);
    if (message.error) {
      const detail = truncateText(message.error.message || JSON.stringify(message.error), 1000);
      const error = createAppServerError(detail, 'AGENT_ZCODE_APP_SERVER_REQUEST_FAILED');
      if (Number(message.error.code) === -32601 || /Method not found/i.test(detail)) {
        error.code = 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED';
        error.methodNotFound = true;
      } else if (Number(message.error.code) === -32602 || /Invalid params/i.test(detail)) {
        // 附件/参数形状不被当前 app-server 接受：调用方据此回退 CLI。
        error.code = 'AGENT_ZCODE_APP_SERVER_INVALID_PARAMS';
      }
      item.reject(error);
    } else {
      item.resolve(message.result);
    }
  }
  child.on('error', error => {
    childError = error instanceof Error ? error : new Error(String(error));
    finish(childError);
  });
  child.once('exit', (code, signal) => {
    const detail = truncateText(stderr.trim(), 1200);
    finish(createAppServerError(`ZCode app-server 已退出（${code ?? signal}）${detail ? `：${detail}` : ''}`, 'AGENT_ZCODE_APP_SERVER_EXITED'));
    try { options.onChildExit?.(); } catch { /* ignore */ }
  });
  const close = () => {
    if (closeAttempt) return closeAttempt;
    if (closed) return Promise.resolve();
    closeAttempt = Promise.resolve().then(async () => {
      const firstAttempt = !child.stdin.writableEnded;
      let exited = hasChildExited(child);
      if (!exited && firstAttempt) {
        try { child.stdin.end(); } catch { /* Continue to forced termination. */ }
        exited = await waitForExit(child);
      }
      if (!exited) {
        childError = null;
        const killError = killAppServerTree(child);
        if (!await waitForExit(child, 1000)) {
          const error = createAppServerError(`未能确认 ZCode app-server 已退出（PID ${child.pid}）`, 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED');
          if (killError || childError) error.cause = killError && childError
            ? new AggregateError([killError, childError], 'ZCode app-server 终止失败')
            : killError || childError;
          finish(error);
          throw error;
        }
      }
      finish(createAppServerError('ZCode app-server 已关闭', 'AGENT_ZCODE_APP_SERVER_CLOSED'));
      // Windows 上进程退出后，cwd/stdio 句柄可能还会短暂占用资源。
      if (process.platform === 'win32') await new Promise(resolve => setTimeout(resolve, 30));
      closed = true;
    }).finally(() => { closeAttempt = null; });
    return closeAttempt;
  };
  const kill = () => {
    try { child.stdin.end(); } catch { /* ignore */ }
    killAppServerTree(child);
  };
  return {
    request,
    close,
    kill,
    get alive() { return alive && !closeAttempt && !hasChildExited(child); },
    // 关闭失败后仍被保留的会话/池条目需要能判断子进程是否真的退出，
    // 并在宿主退出钩子里直接对子进程发信号。
    get exited() { return hasChildExited(child); },
    get child() { return child; },
    get pid() { return child.pid; },
    get stderr() { return stderr; },
    get terminalError() { return terminalError; },
  };
}

// 宿主进程退出时同步杀掉所有未确认退出的 app-server（池内 + 一次性查询 + 会话连接），
// 避免 Windows 下残留进程占用会话库、或 POSIX 下 detached 子进程留成孤儿。
if (typeof process.once === 'function') {
  process.once('exit', () => {
    const children = new Set(liveAppServerChildren);
    for (const entry of [...appServerPool.values(), ...retiringPoolEntries]) {
      if (entry.connection?.child) children.add(entry.connection.child);
    }
    for (const child of children) {
      try { killAppServerTree(child); } catch { /* Best effort at process exit. */ }
    }
    liveAppServerChildren.clear();
  });
}

async function runAppServerRequests(connection, requests = [], options = {}) {
  const wrapped = [];
  for (const request of requests) {
    try {
      wrapped.push({
        ok: true,
        result: await connection.request(request.method, request.params || {}, options.requestTimeoutMs),
      });
    } catch (error) {
      if (!options.continueOnError) throw error;
      wrapped.push({ ok: false, error });
    }
  }
  if (options.continueOnError) return wrapped;
  return wrapped.map(item => {
    if (!item.ok) throw item.error;
    return item.result;
  });
}

function disposePoolEntry(entry) {
  if (!entry) return;
  try { entry.envInfo?.cleanup?.(); } catch { /* ignore */ }
}

function finishPoolEntry(entry) {
  if (!entry) return;
  clearTimeout(entry.retryTimer);
  entry.retryTimer = null;
  // 池条目持有可能指向任务 sqlite 的会话库，并占用工作区 cwd：注销注册表后，
  // 最后一个工作区会话（任务收尾）才允许删除 .env/.mcp.json。
  try {
    unregisterZcodeStateSession(entry.stateSession);
  } catch {
    // 注销失败不影响进程清理
  }
  entry.stateSession = null;
  if (retiringPoolEntries.delete(entry)) disposePoolEntry(entry);
}

function isPoolEntryProcessDead(entry) {
  const connection = entry?.connection;
  if (!connection) return true;
  if (!connection.pid) return true;
  return connection.exited === true;
}

function schedulePoolEntryRetry(entry, options = {}) {
  if (!entry || entry.retryTimer || !retiringPoolEntries.has(entry)) return;
  const configuredMax = Number(options.retryMax);
  const maxRetries = Number.isFinite(configuredMax) && configuredMax >= 0
    ? Math.floor(configuredMax)
    : APP_SERVER_POOL_RETRY_MAX;
  if ((entry.retryCount || 0) >= maxRetries) {
    entry.retryExhausted = true;
    const pid = entry.connection?.pid || '未知';
    if (isPoolEntryProcessDead(entry)) {
      // 进程已退出但关闭确认失败：不再占用池键，允许同 key 重建。
      finishPoolEntry(entry);
      options.logger?.warn?.(`[webConsole] ZCode app-server 自动关闭重试已达上限，进程已退出（PID ${pid}），已释放池条目`);
      return;
    }
    // 进程仍存活时继续占用池键，避免同状态目录双写；错误信息里给出手动清理提示。
    options.logger?.warn?.(
      `[webConsole] ZCode app-server 自动关闭重试已达上限（PID ${pid}），进程仍存活；`
      + '请手动结束该进程或重启宿主后再重试关闭',
    );
    return;
  }
  const retryMs = Math.max(10, Number(options.retryMs) || APP_SERVER_POOL_RETRY_MS);
  entry.retryCount = Math.max(0, Number(entry.retryCount) || 0) + 1;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    if (!retiringPoolEntries.has(entry)) return;
    void closePoolEntry(entry, { ...options, backgroundRetry: true }).catch(() => {
      // 下一次重试由 closePoolEntry 的失败钩子按上限重新调度。
    });
  }, retryMs);
  entry.retryTimer.unref?.();
}

function closePoolEntry(entry, retryOptions = {}) {
  if (!entry) return Promise.resolve();
  if (entry.closeAttempt) return entry.closeAttempt;
  if (appServerPool.get(entry.key) === entry) appServerPool.delete(entry.key);
  clearTimeout(entry.idleTimer);
  retiringPoolEntries.add(entry);
  // 显式关闭（生命周期/断开/池满回收）视为新一轮尝试：重置耗尽标记，
  // 避免 retryExhausted 让后续显式关闭被短路。
  if (retryOptions.backgroundRetry !== true) {
    entry.retryExhausted = false;
    entry.retryCount = 0;
  }
  entry.closeAttempt = entry.connection.close()
    .then(() => finishPoolEntry(entry))
    .catch(error => {
      schedulePoolEntryRetry(entry, retryOptions);
      throw error;
    })
    .finally(() => { entry.closeAttempt = null; });
  return entry.closeAttempt;
}

function retirePoolEntry(entry) {
  // 后台关闭失败时保留进程，供显式断开、生命周期关闭或宿主退出时再尝试。
  void closePoolEntry(entry).catch(() => {});
}

function touchPoolEntry(entry) {
  entry.lastUsedAt = Date.now();
  clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    if (entry.inFlight === 0 && appServerPool.get(entry.key) === entry) retirePoolEntry(entry);
  }, APP_SERVER_POOL_IDLE_MS);
  entry.idleTimer.unref?.();
}

function buildPoolKey(workspaceDir, sessionDbPath, command) {
  return crypto.createHash('sha1')
    .update([command, workspaceDir, sessionDbPath || ''].join('\n'))
    .digest('hex');
}

function acquirePoolEntry(options = {}) {
  const workspaceDir = options.workspaceDir;
  const sessionDbPath = options.sessionDbPath || '';
  const resolved = options.resolved;
  const poolStateRoot = getBundledZcodeStateRoot(options);
  if (closingPoolScopes.has('') || closingPoolScopes.has(poolStateRoot)) {
    throw createAppServerError('ZCode app-server 池正在关闭，请稍后重试', 'AGENT_ZCODE_APP_SERVER_BUSY');
  }
  const stateKey = buildPoolKey(workspaceDir, sessionDbPath, resolved.command);
  const key = path.join(poolStateRoot, 'app-server', stateKey);
  const existing = appServerPool.get(key);
  if (existing?.connection?.alive && !existing.connection.terminalError) {
    touchPoolEntry(existing);
    return existing;
  }
  if (existing && existing.inFlight === 0) retirePoolEntry(existing);
  // 同一池键共享状态目录，旧子进程未退出时不能启动替代进程。
  // 但已退出、只是关闭确认失败的残留条目（例如自动重试耗尽后事件丢失）不能永久占用池键。
  for (const entry of [...retiringPoolEntries]) {
    if (entry.key !== key) continue;
    if (!entry.closeAttempt && isPoolEntryProcessDead(entry)) finishPoolEntry(entry);
  }
  const blocking = existing || [...retiringPoolEntries].find(entry => entry.key === key);
  if (blocking) {
    const pid = blocking.connection?.pid || '未知';
    throw createAppServerError(
      `上一个 ZCode app-server 尚未关闭（PID ${pid}），请稍后重试`
      + (blocking.retryExhausted === true
        ? '；自动关闭重试已耗尽，请手动结束该进程或重启宿主后再试'
        : ''),
      'AGENT_ZCODE_APP_SERVER_BUSY',
    );
  }
  if (appServerPool.size >= APP_SERVER_POOL_MAX) {
    const oldest = Array.from(appServerPool.values())
      .filter(entry => Number(entry.inFlight || 0) <= 0)
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
    if (!oldest) {
      throw createAppServerError(
        'ZCode app-server 池已满且全部繁忙，请稍后重试',
        'AGENT_ZCODE_APP_SERVER_BUSY',
      );
    }
    retirePoolEntry(oldest);
  }
  const envInfo = buildBundledZcodeCapabilityEnvironment({
    ...options,
    stateRoot: key,
    // 状态检查进程和任务沙箱共用 MCP OAuth/ZCode 登录凭证，避免授权两次
    sharedDataRoot: getBundledZcodeSharedDataRoot(options),
    keepState: true,
  });
  const env = { ...envInfo.env };
  if (sessionDbPath) env.ZCODE_SESSION_DB_PATH = sessionDbPath;
  const entry = {
    key,
    workspaceDir,
    sessionDbPath,
    poolStateRoot,
    envInfo,
    connection: null,
    idleTimer: null,
    lastUsedAt: Date.now(),
    inFlight: 0,
    closeAttempt: null,
    retryTimer: null,
    retryCount: 0,
    retryExhausted: false,
  };
  entry.connection = createAppServerConnection({
    workspaceDir,
    env,
    command: resolved.command,
    timeoutMs: options.timeoutMs,
    onExit: () => {
      if (appServerPool.get(key) === entry) retirePoolEntry(entry);
    },
    onChildExit: () => {
      if (!entry.closeAttempt) finishPoolEntry(entry);
    },
  });
  // 池查询进程同样持有会话库/工作区 cwd：登记只读状态会话，避免任务收尾时
  // 删除它仍在使用的 .env/.mcp.json（最后一个会话结束时统一清理）。
  entry.stateSession = registerZcodeStateSession({
    stateRoot: key,
    workspaceDir,
    kind: 'app-server-pool',
  });
  appServerPool.set(key, entry);
  touchPoolEntry(entry);
  return entry;
}

/**
 * 在一个 app-server 进程里按顺序执行多个请求。
 * 默认复用短生命周期进程池；reuse:false 或传入 envInfo 时使用一次性进程（测试/隔离场景）。
 * 返回与 requests 等长的 result 数组；continueOnError 时返回 {ok,result|error} 数组。
 */
export async function queryZcodeAppServer(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const requests = (Array.isArray(options.requests) ? options.requests : [])
    .filter(item => item && typeof item.method === 'string' && item.method);
  if (!requests.length) return [];
  const resolved = resolveBundledZcodeCommand(options);
  if (!resolved) {
    throw createAppServerError('内置 ZCode 运行时缺失或不完整，请先在控制台构建运行时', 'AGENT_ZCODE_RUNTIME_MISSING');
  }
  if (resolved.nodeSupported === false) {
    throw createAppServerError(`宿主 Node 版本过低（${process.versions.node}），内置 ZCode 要求 Node ${resolved.nodeRequirement}`, 'AGENT_ZCODE_NODE_UNSUPPORTED');
  }
  let sessionDbPath = '';
  if (options.sessionDbPath) {
    sessionDbPath = path.resolve(String(options.sessionDbPath));
    if (!fs.existsSync(sessionDbPath)) {
      throw createAppServerError('ZCode 会话库不存在或已被清理', 'AGENT_ZCODE_SESSION_DB_MISSING');
    }
  }
  const timeoutMs = Math.max(3000, Math.min(120000, Number(options.timeoutMs) || APP_SERVER_DEFAULT_TIMEOUT_MS));
  const reuse = options.reuse !== false && !options.envInfo;
  if (!reuse) {
    const ownsEnvInfo = !options.envInfo;
    const envInfo = options.envInfo || buildBundledZcodeCapabilityEnvironment(options);
    const env = { ...envInfo.env };
    if (sessionDbPath) env.ZCODE_SESSION_DB_PATH = sessionDbPath;
    const connection = createAppServerConnection({
      workspaceDir,
      env,
      command: resolved.command,
      timeoutMs,
    });
    let requestError = null;
    try {
      return await runAppServerRequests(connection, requests, {
        continueOnError: options.continueOnError,
        requestTimeoutMs: timeoutMs,
      });
    } catch (error) {
      requestError = error;
      throw error;
    } finally {
      // 保留原请求错误；关闭失败时把错误附加到原错误上，且不清理可能仍被占用的环境目录。
      const closeError = await connection.close().then(() => null, error => (
        error instanceof Error ? error : new Error(String(error))
      ));
      if (closeError) {
        closeError.stateRetained = true;
        if (requestError && typeof requestError === 'object') {
          requestError.closeError = closeError;
          requestError.stateRetained = true;
          requestError.message = `${requestError.message}；关闭 ZCode app-server 失败：${closeError.message}`;
        } else if (!requestError) {
          throw closeError;
        }
      } else if (ownsEnvInfo) {
        try { envInfo.cleanup?.(); } catch { /* ignore */ }
      }
    }
  }
  const entry = acquirePoolEntry({
    ...options,
    workspaceDir,
    sessionDbPath,
    resolved,
    timeoutMs,
  });
  entry.inFlight = Math.max(0, Number(entry.inFlight || 0)) + 1;
  try {
    return await runAppServerRequests(entry.connection, requests, {
      continueOnError: options.continueOnError,
      requestTimeoutMs: timeoutMs,
    });
  } finally {
    entry.inFlight = Math.max(0, Number(entry.inFlight || 0) - 1);
    if (entry.connection.alive) touchPoolEntry(entry);
  }
}

function getPoolEntries() {
  return [...appServerPool.values(), ...retiringPoolEntries];
}

async function closePoolEntries(entries, options = {}) {
  const results = await Promise.allSettled(entries.map(entry => closePoolEntry(entry, options)));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

// 断开指定 workspace / 会话库上的检查进程；MCP 连接随 app-server 一起释放。
// 传入 stateRoot 时按池状态根过滤，避免误伤其他工作台的进程。
export async function disconnectZcodeAppServerPool(options = {}) {
  const workspaceDir = path.resolve(String(options.workspaceDir || ''));
  const sessionDbPath = options.sessionDbPath ? path.resolve(String(options.sessionDbPath)) : '';
  const stateRoot = options.stateRoot ? getBundledZcodeStateRoot(options) : '';
  const entries = getPoolEntries()
    .filter(entry => entry.workspaceDir === workspaceDir
      && (!sessionDbPath || entry.sessionDbPath === sessionDbPath)
      && (!stateRoot || entry.poolStateRoot === stateRoot));
  await closePoolEntries(entries, options);
  return { closed: entries.length };
}

export async function closeZcodeAppServerPool(options = {}) {
  const stateRoot = options.stateRoot ? getBundledZcodeStateRoot(options) : '';
  const existing = closingPoolScopes.get(stateRoot);
  if (existing) return existing;
  const entries = getPoolEntries().filter(entry => !stateRoot || entry.poolStateRoot === stateRoot);
  const attempt = closePoolEntries(entries, options).finally(() => { closingPoolScopes.delete(stateRoot); });
  closingPoolScopes.set(stateRoot, attempt);
  return attempt;
}

export async function inspectBundledZcodeMcp(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const workspace = buildWorkspaceRef(workspaceDir, options.workspaceIdentity);
  const mcpServers = buildZcodeProtocolMcpServers(options.mcpServers || '');
  const mode = options.mode === 'status' ? 'status' : 'connect';
  const [result] = await queryZcodeAppServer({
    ...options,
    workspaceDir,
    requests: [{
      method: 'mcp/list',
      params: {
        workspace,
        ...(mcpServers.length ? { mcpServers } : {}),
        mode,
      },
    }],
  });
  return {
    workspace: workspaceDir,
    mode,
    statuses: parseStdioStatuses(result?.statuses),
  };
}

export async function inspectBundledZcodeWorkflows(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const workspace = buildWorkspaceRef(workspaceDir, options.workspaceIdentity);
  const limit = Math.max(1, Math.min(50, Math.round(Number(options.limit) || 20)));
  const requests = [
    { method: 'workflows/list', params: { workspace } },
    { method: 'workflows/runs', params: { workspace, limit } },
  ];
  const [listResult, runsResult] = await queryZcodeAppServer({
    ...options,
    workspaceDir,
    requests,
  });
  const workflows = Array.isArray(listResult?.workflows) ? listResult.workflows : [];
  const invalid = Array.isArray(listResult?.invalid) ? listResult.invalid : [];
  return {
    workspace: workspaceDir,
    dir: normalizeText(listResult?.dir || '').slice(0, 1000),
    workflows: workflows.slice(0, 100).map(parseWorkflowEntry).filter(item => item.name),
    invalid: invalid.slice(0, 50).map(item => ({
      name: normalizeText(item?.name || '').slice(0, 200),
      reason: normalizeText(item?.reason || '').slice(0, 120),
      detail: truncateText(item?.detail || '', 500),
    })),
    runs: (Array.isArray(runsResult?.runs) ? runsResult.runs : []).slice(0, 50).map(parseWorkflowRun),
    runsTruncated: runsResult?.truncated === true,
  };
}

export async function inspectBundledZcodeSubagents(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const sessionId = normalizeText(options.sessionId);
  if (!sessionId) throw createAppServerError('缺少 ZCode 会话 ID', 'AGENT_ZCODE_SESSION_ID_REQUIRED');
  const [result] = await queryZcodeAppServer({
    ...options,
    workspaceDir,
    requests: [{
      method: 'session/subagents',
      params: {
        sessionId,
        endedLimit: Math.max(1, Math.min(100, Math.round(Number(options.endedLimit) || 20))),
      },
    }],
  });
  return {
    revision: Math.max(0, Number(result?.revision) || 0),
    childSessionIds: (Array.isArray(result?.childSessionIds) ? result.childSessionIds : [])
      .slice(0, 100)
      .map(item => normalizeText(item).slice(0, 200)),
    running: (Array.isArray(result?.running) ? result.running : []).slice(0, 100).map(item => parseSubagent(item, false)),
    ended: {
      total: Math.max(0, Number(result?.ended?.total) || 0),
      items: (Array.isArray(result?.ended?.items) ? result.ended.items : []).slice(0, 100).map(item => parseSubagent(item, true)),
      nextCursor: normalizeText(result?.ended?.nextCursor || '').slice(0, 200),
    },
  };
}

async function readSqliteSessionState(options = {}, sessionId = '') {
  if (!sessionId || !options.sessionDbPath) return null;
  const dbPath = path.resolve(String(options.sessionDbPath));
  if (!fs.existsSync(dbPath)) return null;
  try {
    return await readZcodeSessionState({
      dbPath,
      sessionId,
      messageLimit: options.messageLimit || 20,
    });
  } catch {
    return null;
  }
}

function mergeSqliteSession(base = {}, sqliteState = null) {
  if (!sqliteState) return base;
  const sqliteSession = sqliteState.session || null;
  return {
    ...base,
    sessionId: base.sessionId || sqliteSession?.sessionId || '',
    title: base.title || sqliteSession?.title || '',
    createdAt: Number(base.createdAt || sqliteSession?.createdAt || 0),
    updatedAt: Number(base.updatedAt || sqliteSession?.updatedAt || 0),
    todos: Array.isArray(sqliteState.todos) && sqliteState.todos.length ? sqliteState.todos : (base.todos || []),
    messages: Array.isArray(sqliteState.messages) ? sqliteState.messages.slice(-20) : (base.messages || []),
    usage: sqliteState.usage || base.usage || null,
    context: sqliteState.usage
      ? {
        turns: sqliteState.usage.turns,
        totalTokens: sqliteState.usage.total,
        inputTokens: sqliteState.usage.input,
        outputTokens: sqliteState.usage.output,
      }
      : (base.context || null),
    messageCount: Array.isArray(sqliteState.messages) && sqliteState.messages.length
      ? sqliteState.messages.length
      : Number(base.messageCount || 0),
    sqliteSession,
  };
}

export async function readBundledZcodeSession(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const sessionId = normalizeText(options.sessionId);
  if (!sessionId) throw createAppServerError('缺少 ZCode 会话 ID', 'AGENT_ZCODE_SESSION_ID_REQUIRED');
  const sqliteState = await readSqliteSessionState(options, sessionId);
  try {
    const [result] = await queryZcodeAppServer({
      ...options,
      workspaceDir,
      requests: [{
        method: 'session/read',
        params: {
          sessionId,
          messageLimit: Math.max(1, Math.min(100, Math.round(Number(options.messageLimit) || 30))),
        },
      }],
    });
    return mergeSqliteSession(parseSessionSnapshot(result || {}), sqliteState);
  } catch (error) {
    const unavailable = /Session is not active/i.test(error?.message || '')
      || error?.methodNotFound === true
      || error?.code === 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED';
    if (!unavailable) throw error;
    // 持久化会话在 app-server 里默认不是 active，session/read 会拒绝；
    // 只读查看退回 session/list 的元数据；若方法本身不受支持，直接用 SQLite 元数据。
    let base = null;
    if (!error?.methodNotFound && error?.code !== 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED') {
      try {
        const workspace = buildWorkspaceRef(workspaceDir, options.workspaceIdentity);
        const [result] = await queryZcodeAppServer({
          ...options,
          workspaceDir,
          requests: [{
            method: 'session/list',
            params: { workspace, sessionIds: [sessionId], limit: 1 },
          }],
        });
        const info = Array.isArray(result?.sessions) ? result.sessions[0] : null;
        if (info) base = parseSessionInfo(info);
      } catch {
        base = null;
      }
    }
    if (!base && sqliteState?.session) {
      base = {
        sessionId: sqliteState.session.sessionId,
        title: sqliteState.session.title,
        status: '',
        mode: '',
        createdAt: sqliteState.session.createdAt,
        updatedAt: sqliteState.session.updatedAt,
        todos: [],
        messageCount: 0,
      };
    }
    if (!base) throw error;
    return mergeSqliteSession(base, sqliteState);
  }
}

export async function getBundledZcodeWorkflow(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const workspace = buildWorkspaceRef(workspaceDir, options.workspaceIdentity);
  const name = normalizeText(options.name);
  if (!name) throw createAppServerError('缺少工作流名称', 'AGENT_ZCODE_WORKFLOW_NAME_REQUIRED');
  const [result] = await queryZcodeAppServer({
    ...options,
    workspaceDir,
    requests: [{
      method: 'workflows/get',
      params: {
        workspace,
        name,
        ...(options.scope === 'global' ? { scope: 'global' } : {}),
      },
    }],
  });
  if (!result?.ok) {
    return {
      ok: false,
      name,
      reason: normalizeText(result?.reason || 'read_error').slice(0, 80),
      detail: truncateText(result?.detail || '', 1000),
    };
  }
  return {
    ok: true,
    name: normalizeText(result.name || name),
    path: normalizeText(result.path || '').slice(0, 1000),
    scope: normalizeText(result.scope || 'project').slice(0, 40),
    meta: result.meta && typeof result.meta === 'object' ? result.meta : {},
    script: truncateText(result.script || '', 30000),
  };
}

export async function manageBundledZcodeWorkflow(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const workspace = buildWorkspaceRef(workspaceDir, options.workspaceIdentity);
  const name = normalizeText(options.name);
  if (!name) throw createAppServerError('缺少工作流名称', 'AGENT_ZCODE_WORKFLOW_NAME_REQUIRED');
  const action = ['delete', 'move', 'updateMeta', 'runs'].includes(String(options.action || ''))
    ? String(options.action)
    : 'runs';
  const scope = options.scope === 'global' ? 'global' : 'project';
  let method = 'workflows/runs';
  let params = {
    workspace,
    name,
    limit: Math.max(1, Math.min(50, Math.round(Number(options.limit) || 20))),
    ...(scope === 'global' ? { scope } : {}),
  };
  if (action === 'delete') {
    method = 'workflows/delete';
    params = { workspace, name, ...(scope === 'global' ? { scope } : {}) };
  } else if (action === 'move') {
    method = 'workflows/move';
    params = { workspace, name };
  } else if (action === 'updateMeta') {
    method = 'workflows/updateMeta';
    params = { workspace, name, meta: options.meta || {}, ...(scope === 'global' ? { scope } : {}) };
  }
  const [result] = await queryZcodeAppServer({
    ...options,
    workspaceDir,
    requests: [{ method, params }],
  });
  if (action === 'delete' || action === 'move' || action === 'updateMeta') {
    return {
      action,
      name,
      ok: result?.ok === true,
      reason: normalizeText(result?.reason || '').slice(0, 80),
      path: normalizeText(result?.path || '').slice(0, 1000),
      from: normalizeText(result?.from || '').slice(0, 1000),
      to: normalizeText(result?.to || '').slice(0, 1000),
    };
  }
  return {
    action,
    name,
    runs: (Array.isArray(result?.runs) ? result.runs : []).slice(0, 50).map(parseWorkflowRun),
    truncated: result?.truncated === true,
  };
}

// 一次 app-server 进程内取齐运行状态：工作流列表/运行历史、子 Agent、会话投影、MCP 状态。
// MCP 连接放最后，避免慢连接阻塞前面的只读查询；单个请求失败不影响其它结果。
export async function inspectBundledZcodeOverview(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const workspace = buildWorkspaceRef(workspaceDir, options.workspaceIdentity);
  const sessionId = normalizeText(options.sessionId);
  const hasSessionDb = Boolean(options.sessionDbPath && fs.existsSync(path.resolve(String(options.sessionDbPath))));
  const requests = [];
  const slots = {};
  slots.workflowsList = requests.length;
  requests.push({ method: 'workflows/list', params: { workspace } });
  slots.workflowsRuns = requests.length;
  requests.push({
    method: 'workflows/runs',
    params: { workspace, limit: Math.max(1, Math.min(50, Math.round(Number(options.limit) || 20))) },
  });
  if (sessionId && hasSessionDb) {
    slots.subagents = requests.length;
    requests.push({
      method: 'session/subagents',
      params: {
        sessionId,
        endedLimit: Math.max(1, Math.min(100, Math.round(Number(options.endedLimit) || 20))),
      },
    });
    slots.session = requests.length;
    // session/read 只会读取当前 app-server 进程里已活跃的会话；只读查询用 session/list，
    // 直接读持久化会话元数据，不触发 resume/模型加载。
    requests.push({
      method: 'session/list',
      params: {
        workspace,
        sessionIds: [sessionId],
        limit: 1,
      },
    });
  }
  const includeMcp = options.includeMcp === true;
  if (includeMcp) {
    const mcpServers = buildZcodeProtocolMcpServers(options.mcpServers || '');
    slots.mcp = requests.length;
    requests.push({
      method: 'mcp/list',
      params: {
        workspace,
        ...(mcpServers.length ? { mcpServers } : {}),
        mode: options.mcpMode === 'status' ? 'status' : 'connect',
      },
    });
  }
  const results = await queryZcodeAppServer({
    ...options,
    workspaceDir,
    requests,
    continueOnError: true,
  });
  const resultAt = key => (results[slots[key]]?.ok ? results[slots[key]].result : null);
  const errorInfoAt = key => {
    const error = results[slots[key]]?.ok ? null : results[slots[key]]?.error;
    return {
      message: normalizeText(error?.message || ''),
      unsupported: error?.methodNotFound === true || error?.code === 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED',
    };
  };
  const errorAt = key => errorInfoAt(key).message;
  const workflowList = resultAt('workflowsList') || {};
  const workflowRuns = resultAt('workflowsRuns') || {};
  const workflows = Array.isArray(workflowList.workflows) ? workflowList.workflows : [];
  const invalid = Array.isArray(workflowList.invalid) ? workflowList.invalid : [];
  const subagents = resultAt('subagents');
  const sessionInfo = Array.isArray(resultAt('session')?.sessions)
    ? resultAt('session').sessions[0]
    : null;
  let sqliteState = null;
  if (sessionId && hasSessionDb) {
    try {
      sqliteState = await readZcodeSessionState({
        dbPath: path.resolve(String(options.sessionDbPath)),
        sessionId,
        messageLimit: options.messageLimit || 20,
      });
    } catch {
      sqliteState = null;
    }
  }
  const sqliteSession = sqliteState?.session || null;
  const sessionBase = sessionInfo && typeof sessionInfo === 'object'
    ? parseSessionInfo(sessionInfo)
    : sqliteSession
      ? {
        sessionId: sqliteSession.sessionId,
        title: sqliteSession.title,
        status: '',
        mode: '',
        createdAt: sqliteSession.createdAt,
        updatedAt: sqliteSession.updatedAt,
        todos: [],
        messageCount: 0,
      }
      : null;
  const sessionError = errorInfoAt('session');
  const subagentError = errorInfoAt('subagents');
  const subagentsValue = subagents && typeof subagents === 'object'
    ? {
      revision: Math.max(0, Number(subagents.revision) || 0),
      childSessionIds: (Array.isArray(subagents.childSessionIds) ? subagents.childSessionIds : [])
        .slice(0, 100)
        .map(item => normalizeText(item).slice(0, 200)),
      running: (Array.isArray(subagents.running) ? subagents.running : []).slice(0, 100).map(item => parseSubagent(item, false)),
      ended: {
        total: Math.max(0, Number(subagents.ended?.total) || 0),
        items: (Array.isArray(subagents.ended?.items) ? subagents.ended.items : []).slice(0, 100).map(item => parseSubagent(item, true)),
        nextCursor: normalizeText(subagents.ended?.nextCursor || '').slice(0, 200),
      },
      error: subagentError.message,
      supported: !subagentError.unsupported,
    }
    : (sessionId && hasSessionDb && subagentError.unsupported
      ? {
        revision: 0,
        childSessionIds: [],
        running: [],
        ended: { total: 0, items: [], nextCursor: '' },
        error: subagentError.message,
        supported: false,
      }
      : null);
  const sessionValue = sessionBase
    ? {
      ...sessionBase,
      title: sessionBase.title || sqliteSession?.title || '',
      todos: Array.isArray(sqliteState?.todos) && sqliteState.todos.length ? sqliteState.todos : sessionBase.todos || [],
      messages: Array.isArray(sqliteState?.messages) ? sqliteState.messages.slice(-20) : [],
      usage: sqliteState?.usage || null,
      context: sqliteState?.usage
        ? {
          turns: sqliteState.usage.turns,
          totalTokens: sqliteState.usage.total,
          inputTokens: sqliteState.usage.input,
          outputTokens: sqliteState.usage.output,
        }
        : null,
      messageCount: Array.isArray(sqliteState?.messages) && sqliteState.messages.length
        ? sqliteState.messages.length
        : sessionBase.messageCount,
      error: sqliteSession ? '' : sessionError.message,
      supported: Boolean(sqliteSession) || !sessionError.unsupported,
    }
    : (sessionId && hasSessionDb && sessionError.unsupported
      ? {
        sessionId,
        title: '',
        status: '',
        mode: '',
        createdAt: 0,
        updatedAt: 0,
        todos: [],
        messages: [],
        messageCount: 0,
        error: sessionError.message,
        supported: false,
      }
      : null);
  return {
    workspace: workspaceDir,
    runtimeVersion: normalizeText(resolveBundledZcodeCommand(options)?.version || '').slice(0, 80),
    ...(includeMcp ? {
      mcp: {
        mode: options.mcpMode === 'status' ? 'status' : 'connect',
        statuses: parseStdioStatuses(resultAt('mcp')?.statuses),
        error: errorAt('mcp'),
        supported: !errorInfoAt('mcp').unsupported,
      },
    } : {}),
    workflows: {
      dir: normalizeText(workflowList.dir || '').slice(0, 1000),
      workflows: workflows.slice(0, 100).map(parseWorkflowEntry).filter(item => item.name),
      invalid: invalid.slice(0, 50).map(item => ({
        name: normalizeText(item?.name || '').slice(0, 200),
        reason: normalizeText(item?.reason || '').slice(0, 120),
        detail: truncateText(item?.detail || '', 500),
      })),
      runs: (Array.isArray(workflowRuns.runs) ? workflowRuns.runs : []).slice(0, 50).map(parseWorkflowRun),
      runsTruncated: workflowRuns.truncated === true,
      error: errorAt('workflowsList') || errorAt('workflowsRuns'),
      supported: !errorInfoAt('workflowsList').unsupported && !errorInfoAt('workflowsRuns').unsupported,
    },
    subagents: subagentsValue,
    session: sessionValue,
  };
}

export function getZcodeAppServerRuntimeInfo(options = {}) {
  const resolved = resolveBundledZcodeCommand(options);
  return resolved
    ? { available: true, version: resolved.version, command: resolved.command, nodeSupported: resolved.nodeSupported !== false }
    : { available: false, version: '', command: '', nodeSupported: false };
}
