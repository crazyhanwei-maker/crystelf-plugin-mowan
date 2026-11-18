// ZCode app-server 协议客户端：用于能力中心查询 MCP 实时状态、工作流列表/运行历史、
// 子 Agent 与会话投影。任务执行仍然走一次性 `-p --output-format stream-json` 子进程，
// 这里只做只读/管理查询，避免把成熟的任务执行链路改成常驻服务。
//
// 协议：stdin/stdout NDJSON，请求 { id, method, params }，响应 { id, result|error }。
// 启动期间会有大量 startup/storageState 通知，按 id 过滤即可。
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import {
  buildBundledZcodeCapabilityEnvironment,
  parseZcodeMcpServers,
  resolveBundledZcodeCommand,
} from './bundledZcodeRuntime.js';

const APP_SERVER_MAX_LINE_CHARS = 1024 * 1024;
const APP_SERVER_MAX_STDERR_CHARS = 8 * 1024;
const APP_SERVER_DEFAULT_TIMEOUT_MS = 30 * 1000;
const APP_SERVER_CLOSE_WAIT_MS = 1500;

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

function killAppServerTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function waitForExit(child, timeoutMs = APP_SERVER_CLOSE_WAIT_MS) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once('exit', finish);
    child.once('close', finish);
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

/**
 * 在一个 app-server 进程里按顺序执行多个请求。
 * 返回与 requests 等长的 result 数组；任一请求失败会抛错并杀掉进程。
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
  const ownsEnvInfo = !options.envInfo;
  const envInfo = options.envInfo || buildBundledZcodeCapabilityEnvironment(options);
  const env = { ...envInfo.env };
  if (options.sessionDbPath) {
    const dbPath = path.resolve(String(options.sessionDbPath));
    if (!fs.existsSync(dbPath)) {
      if (ownsEnvInfo) envInfo.cleanup?.();
      throw createAppServerError('ZCode 会话库不存在或已被清理', 'AGENT_ZCODE_SESSION_DB_MISSING');
    }
    env.ZCODE_SESSION_DB_PATH = dbPath;
  }
  const timeoutMs = Math.max(3000, Math.min(120000, Number(options.timeoutMs) || APP_SERVER_DEFAULT_TIMEOUT_MS));
  const child = spawn(process.execPath, [resolved.command, 'app-server'], {
    cwd: workspaceDir,
    env,
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let stderr = '';
  let buffer = '';
  let nextId = 1;
  let terminalError = null;
  const pending = new Map();
  const rejectAll = error => {
    terminalError = terminalError || error;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  };
  const send = request => new Promise((resolve, reject) => {
    if (terminalError) {
      reject(terminalError);
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(String(id));
      reject(createAppServerError(`ZCode app-server 请求超时：${request.method}`, 'AGENT_ZCODE_APP_SERVER_TIMEOUT'));
    }, timeoutMs);
    pending.set(String(id), { resolve, reject, timer });
    try {
      child.stdin.write(`${JSON.stringify({ id, method: request.method, params: request.params || {} })}\n`);
    } catch (error) {
      clearTimeout(timer);
      pending.delete(String(id));
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += String(chunk);
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
      buffer = buffer.slice(newlineIndex + 1);
      if (line.trim()) handleLine(line);
      newlineIndex = buffer.indexOf('\n');
    }
    if (buffer.length > APP_SERVER_MAX_LINE_CHARS) buffer = '';
  });
  child.stderr.on('data', chunk => {
    if (stderr.length < APP_SERVER_MAX_STDERR_CHARS) stderr += String(chunk);
  });
  function handleLine(line) {
    if (line.length > APP_SERVER_MAX_LINE_CHARS) return;
    let message = null;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.method === 'startup/storageState' && message.params?.phase === 'failed') {
      terminalError = createAppServerError(
        `ZCode 会话库启动失败：${message.params.errorCode || 'storage_failed'}`,
        'AGENT_ZCODE_APP_SERVER_STORAGE_FAILED',
      );
    }
    if (message.id === undefined || (!('result' in message) && !('error' in message))) return;
    const item = pending.get(String(message.id));
    if (!item) return;
    pending.delete(String(message.id));
    clearTimeout(item.timer);
    if (message.error) {
      const detail = truncateText(message.error.message || JSON.stringify(message.error), 1000);
      item.reject(createAppServerError(detail, 'AGENT_ZCODE_APP_SERVER_REQUEST_FAILED'));
    } else {
      item.resolve(message.result);
    }
  }
  child.once('error', error => rejectAll(error instanceof Error ? error : new Error(String(error))));
  child.once('exit', code => {
    if (pending.size) {
      const detail = truncateText(stderr.trim(), 1200);
      rejectAll(createAppServerError(`ZCode app-server 已退出（${code}）${detail ? `：${detail}` : ''}`, 'AGENT_ZCODE_APP_SERVER_EXITED'));
    }
  });
  try {
    const wrapped = [];
    for (const request of requests) {
      try {
        wrapped.push({ ok: true, result: await send(request) });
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
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    await waitForExit(child);
    if (child.exitCode === null) {
      killAppServerTree(child);
      await waitForExit(child, 1000);
    }
    if (ownsEnvInfo) {
      try { envInfo.cleanup?.(); } catch { /* ignore */ }
    }
  }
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

export async function readBundledZcodeSession(options = {}) {
  const workspaceDir = resolveWorkspaceDir(options.workspaceDir);
  const sessionId = normalizeText(options.sessionId);
  if (!sessionId) throw createAppServerError('缺少 ZCode 会话 ID', 'AGENT_ZCODE_SESSION_ID_REQUIRED');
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
    return parseSessionSnapshot(result || {});
  } catch (error) {
    // 持久化会话在 app-server 里默认不是 active，session/read 会拒绝；
    // 只读查看退回 session/list 的元数据，不触发 resume。
    if (!/Session is not active/i.test(error?.message || '')) throw error;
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
    if (!info) throw error;
    return parseSessionInfo(info);
  }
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
  const results = await queryZcodeAppServer({
    ...options,
    workspaceDir,
    requests,
    continueOnError: true,
  });
  const resultAt = key => (results[slots[key]]?.ok ? results[slots[key]].result : null);
  const errorAt = key => (results[slots[key]]?.ok ? '' : normalizeText(results[slots[key]]?.error?.message || ''));
  const workflowList = resultAt('workflowsList') || {};
  const workflowRuns = resultAt('workflowsRuns') || {};
  const workflows = Array.isArray(workflowList.workflows) ? workflowList.workflows : [];
  const invalid = Array.isArray(workflowList.invalid) ? workflowList.invalid : [];
  const subagents = resultAt('subagents');
  const sessionInfo = Array.isArray(resultAt('session')?.sessions)
    ? resultAt('session').sessions[0]
    : null;
  return {
    workspace: workspaceDir,
    mcp: {
      mode: options.mcpMode === 'status' ? 'status' : 'connect',
      statuses: parseStdioStatuses(resultAt('mcp')?.statuses),
      error: errorAt('mcp'),
    },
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
    },
    subagents: subagents && typeof subagents === 'object'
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
        error: errorAt('subagents'),
      }
      : null,
    session: sessionInfo && typeof sessionInfo === 'object'
      ? { ...parseSessionInfo(sessionInfo), error: errorAt('session') }
      : null,
  };
}

export function getZcodeAppServerRuntimeInfo(options = {}) {
  const resolved = resolveBundledZcodeCommand(options);
  return resolved
    ? { available: true, version: resolved.version, command: resolved.command, nodeSupported: resolved.nodeSupported !== false }
    : { available: false, version: '', command: '', nodeSupported: false };
}
