// ZCode app-server 会话运行时（可选）：用 app-server 的 session/* 协议执行任务，
// 支持实时权限请求、AskUserQuestion、停止与完整事件订阅；失败时由上层回退到 CLI。
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  buildZcodeProtocolMcpServers,
  createAppServerConnection,
} from './zcodeAppServer.js';
import {
  buildBundledZcodeEnvironment,
  clearZcodeTaskOwner,
  createBundledZcodeTaskId,
  describeZcodeProtocolError,
  ensureWorkspaceEnvBlock,
  formatZcodeAppServerUpstreamError,
  getBundledZcodeStateRoot,
  hasOtherZcodeSessionsInWorkspace,
  hasOtherZcodeStateSessions,
  markZcodeSessionWorkspaceBlocks,
  normalizeZcodePathKey,
  readZcodeFailureDiagnostics,
  registerZcodeStateSession,
  resolveBundledZcodeCommand,
  unregisterZcodeStateSession,
} from './bundledZcodeRuntime.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';
import { readZcodeAssistantTextSegments } from './zcodeSessionStore.js';
import { syncZcodeSessionModelSelection } from './zcodeSessionSelection.js';

const SESSION_POLL_MS = 120;
const SESSION_PUSH_WAIT_MS = 250;
const SESSION_PUSH_IDLE_MS = 2000;
const SESSION_PUSH_FALLBACK_POLL_MS = 1000;
const SESSION_EVENTS_RETRY_MS = [200, 600, 1200];
// 运行中回读 projection 的间隔：事件流不带 token 用量，只能靠 session/read 拿
// 真实的 contextUsed。5 秒一次，避免给 app-server 增加过多 RPC 压力。
const SESSION_CONTEXT_POLL_MS = 5000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const PERMISSION_REQUEST_TIMEOUT_MS = 120000;
const QUESTION_REQUEST_TIMEOUT_MS = 300000;
const MAX_EVENT_TEXT = 8000;
const activeAppServerTasks = new Set();
// 已结束但连接尚未确认关闭的任务仍占用状态目录/并发名额；关闭重试期间留在 closing 集合里，
// 只有确认子进程退出（settle）后才释放，避免关闭中的进程被新任务同时打开同一 sqlite。
const closingAppServerTasks = new Set();
// stateRoot -> 槽：active 与 closing 槽都占用各自的状态目录。同一 stateRoot 即使
// maxConcurrent >= 2 也不允许并发；不同 stateRoot 才按总上限放行。
const appServerSlotsByStateRoot = new Map();
const pendingAppServerCloses = new Set();
// 所有活动（未确认退出）的 app-server 连接：宿主退出钩子不能只覆盖 pending close。
const liveAppServerConnections = new Set();
const APP_SERVER_CLOSE_RETRY_MS = 5 * 1000;
const APP_SERVER_CLOSE_RETRY_MAX = 6;

// app-server 反向请求的固定应答：普通任务与分叉共用，避免两条路径行为漂移。
const RUNTIME_PREFERENCES_RESPONSE = Object.freeze({
  nativeSearchEnhancementsEnabled: true,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: false,
  modelContextBudgetStrategy: 'preflight-v1',
});
const PROVIDER_HEADERS_RESPONSE = Object.freeze({
  headersApplied: false,
  errorMessage: 'crystelf headless task uses provider_config.json',
});
const OFFICIAL_MCP_AUTH_RESPONSE = Object.freeze({ ok: false, reason: 'official_auth_unavailable' });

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

// 关闭失败但登记待关闭记录时进程已确认退出（finalize 已完成）：任务仍需报失败，
// 但不能宣称状态被保留，否则工作台会一直阻止重试/清理已不存在的旧进程。
function markAppServerCloseFailureSettled(outcome, closeError) {
  const detail = deepestErrorMessage(closeError, closeError?.message || '未知错误');
  return {
    ...(outcome || {}),
    ok: false,
    error: [outcome?.error, `关闭 ZCode app-server 失败，但进程已确认退出并完成清理：${detail}`]
      .filter(Boolean)
      .join('；'),
    errorCode: outcome?.errorCode || closeError?.code || 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    appServerCloseFailed: true,
    stateRetained: false,
  };
}

function countAppServerSlots() {
  return activeAppServerTasks.size + closingAppServerTasks.size;
}

function createBusyError(maxConcurrent, detail = '') {
  const error = new Error(detail || (
    maxConcurrent === 1
      ? '已有 ZCode app-server 任务在运行，请等待完成后再试'
      : 'ZCode app-server 并发已满，请等待有空位后再试'
  ));
  error.code = 'AGENT_ZCODE_TASK_BUSY';
  return error;
}

function isRetainedConnectionExited(connection) {
  if (!connection) return true;
  if (!connection.pid) return true;
  return connection.exited === true;
}

function trackLiveAppServerConnection(connection) {
  if (connection) liveAppServerConnections.add(connection);
}

function untrackLiveAppServerConnection(connection) {
  if (connection) liveAppServerConnections.delete(connection);
}

// 会话收尾清理：provider_config/owner 按 stateRoot 归属；.env/.mcp.json 由
// unregisterZcodeStateSession 按 workspace+kind 的创建者登记清理（最后一个会话结束才删）。
// 只有确认没有其他活动会话（含 pending close、池查询与 CLI 回退）仍在使用时才删除；
// 否则只做本会话的 onSessionClosed/槽释放，把共享文件留给最后一个会话。
function cleanupAppServerSessionArtifacts(options = {}) {
  const {
    bundled,
    plannedStateRoot,
    workspaceDir,
    sessionHandle,
    removeStateOnClose = false,
    logger,
  } = options;
  const stateRoot = bundled?.stateRoot || plannedStateRoot || '';
  const personalConfigPath = bundled?.personalConfigPath
    || (stateRoot ? path.join(stateRoot, 'config', 'provider_config.json') : '');
  const stateShared = stateRoot ? hasOtherZcodeStateSessions(stateRoot, sessionHandle) : false;
  const workspaceShared = hasOtherZcodeSessionsInWorkspace(workspaceDir, sessionHandle);
  if (stateShared) {
    logger?.warn?.(
      `[webConsole] ZCode 状态目录仍被其他会话使用（${stateRoot}），保留 provider_config/owner 供其继续使用`,
    );
    return { stateShared: true, workspaceShared };
  }
  if (personalConfigPath) {
    try { fs.rmSync(personalConfigPath, { force: true }); } catch { /* ignore */ }
  }
  clearZcodeTaskOwner(stateRoot);
  if (removeStateOnClose && stateRoot) {
    try { fs.rmSync(stateRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return { stateShared: false, workspaceShared };
}

// 归属已切换（旧轮次）时的安全回收：即使不能执行完整的 finalize，也要在确认该
// stateRoot 没有其他活动会话后删除旧轮次遗留的明文 provider_config 和 owner——
// 此时旧进程已确认退出，留着只会永久残留。仍有其他会话（新轮次/分叉/CLI 回退）时保留。
function reclaimUnownedSessionArtifacts(options = {}) {
  const { bundled, plannedStateRoot, sessionHandle, logger } = options;
  const stateRoot = bundled?.stateRoot || plannedStateRoot || '';
  if (stateRoot && hasOtherZcodeStateSessions(stateRoot, sessionHandle)) {
    logger?.warn?.(
      `[webConsole] ZCode 状态目录仍被其他会话使用（${stateRoot}），保留旧轮次的 provider_config/owner`,
    );
    return false;
  }
  cleanupAppServerSessionArtifacts({ ...options, removeStateOnClose: false });
  return true;
}

// 清理"已退出但事件丢失/记录残留"的待关闭连接：已退出的连接必须顺手 settle/finalize，
// 不能只释放槽，否则 provider_config/owner/.env 会永久残留。
function releaseExitedPendingAppServerSlots() {
  for (const record of [...pendingAppServerCloses]) {
    if (record.settled) continue;
    if (!isRetainedConnectionExited(record.connection)) continue;
    record.logger?.warn?.(
      `[webConsole] 待关闭的 ZCode app-server 已退出（PID ${record.connection?.pid || '未知'}），执行 finalize 清理`,
    );
    settlePendingAppServerClose(record);
  }
}

// 关闭中的旧槽占满名额时淘汰最老的一个：它仍占用自己的 stateRoot（仍在
// appServerSlotsByStateRoot 里），只是不再计入全局并发，避免一个始终关不掉的进程
// 永久阻断所有其他状态目录。最后一个 active 槽绝不被淘汰。
function evictOldestClosingAppServerSlot() {
  let oldest = null;
  for (const slot of closingAppServerTasks) {
    if (!oldest || slot.createdAt < oldest.createdAt) oldest = slot;
  }
  if (!oldest) return false;
  closingAppServerTasks.delete(oldest);
  oldest.counted = false;
  return true;
}

function acquireAppServerSlot(maxConcurrent, stateRoot = '') {
  releaseExitedPendingAppServerSlots();
  const resolvedRoot = normalizeText(stateRoot) ? path.resolve(String(stateRoot)) : '';
  // 互斥键与状态会话注册表使用同一套归一（realpath + Windows 小写），
  // 避免符号链接/大小写差异让同一 stateRoot 绕过互斥。错误信息仍展示 resolve 路径。
  const normalizedRoot = resolvedRoot ? normalizeZcodePathKey(resolvedRoot) : '';
  if (normalizedRoot) {
    const existing = appServerSlotsByStateRoot.get(normalizedRoot);
    if (existing) {
      throw createBusyError(
        maxConcurrent,
        `同一 ZCode 状态目录已有任务在运行或正在关闭（${resolvedRoot}），请等待其结束后再试`,
      );
    }
  }
  while (countAppServerSlots() >= maxConcurrent) {
    if (!evictOldestClosingAppServerSlot()) {
      throw createBusyError(maxConcurrent);
    }
  }
  const slot = {
    createdAt: Date.now(),
    stateRoot: normalizedRoot,
    closing: false,
    counted: true,
    released: false,
  };
  activeAppServerTasks.add(slot);
  if (normalizedRoot) appServerSlotsByStateRoot.set(normalizedRoot, slot);
  return slot;
}

function moveAppServerSlotToClosing(slot) {
  if (!slot || slot.released) return;
  activeAppServerTasks.delete(slot);
  slot.closing = true;
  slot.closingAt = Date.now();
  slot.counted = true;
  closingAppServerTasks.add(slot);
}

function releaseAppServerSlot(slot) {
  if (!slot) return;
  activeAppServerTasks.delete(slot);
  closingAppServerTasks.delete(slot);
  slot.released = true;
  if (slot.stateRoot && appServerSlotsByStateRoot.get(slot.stateRoot) === slot) {
    appServerSlotsByStateRoot.delete(slot.stateRoot);
  }
}

function releasePendingAppServerSlot(record) {
  if (!record || record.slotReleased) return;
  record.slotReleased = true;
  try {
    record.release?.();
  } catch {
    // 槽位释放失败不影响进程清理。
  }
}

// 会话归属校验：工作台用 isSessionCurrent 判断该 close 记录是否仍属于当前 controller/
// 轮次。回调缺失时视为仍归属；回调抛错按"不归属"处理，宁可少清理也不误删新轮次文件。
function isSessionOwnershipCurrent(record) {
  const callback = record?.isSessionCurrent;
  if (typeof callback !== 'function') return true;
  try {
    return callback() !== false;
  } catch {
    return false;
  }
}

function settlePendingAppServerClose(record) {
  if (!record || record.settled) return;
  record.settled = true;
  if (record.timer) {
    clearTimeout(record.timer);
    record.timer = null;
  }
  if (record.exitListener) {
    try { record.connection?.child?.removeListener?.('exit', record.exitListener); } catch { /* ignore */ }
    record.exitListener = null;
  }
  pendingAppServerCloses.delete(record);
  if (record.connection) liveAppServerConnections.delete(record.connection);
  if (!isSessionOwnershipCurrent(record)) {
    // 旧轮次的连接关闭不能删除新轮次的 provider_config/.env/owner；但若确认该 stateRoot
    // 已无其他活动会话，旧轮次自己遗留的明文配置仍要在进程确认退出后回收，否则永久残留。
    record.logger?.warn?.(
      `[webConsole] ZCode app-server 关闭记录已不属于当前会话（PID ${record.connection?.pid || '未知'}），跳过 finalize 清理`,
    );
    try {
      record.reclaim?.();
    } catch (error) {
      record.logger?.warn?.(`[webConsole] ZCode app-server 旧轮次临时配置回收失败：${error.message}`);
    }
    try {
      record.onSkip?.();
    } catch {
      // 跳过清理时的状态注销失败不影响槽位释放。
    }
    // 进程已确认退出：即使归属已切换，也必须通知任务层解除 appServerCloseFailed 标记，
    // 否则旧任务会永久保留“关闭失败/状态保留”并阻止后续重试。工作台侧在存在
    // running/pending/compacting 兄弟任务时会忽略该回调，不会误清新轮次。
    try {
      record.onSessionClosed?.();
    } catch {
      // 任务层回调失败不能阻止槽位释放。
    }
    releasePendingAppServerSlot(record);
    return;
  }
  try {
    record.finalize?.();
  } catch (error) {
    record.logger?.warn?.(`[webConsole] ZCode app-server 关闭后清理失败：${error.message}`);
  } finally {
    releasePendingAppServerSlot(record);
  }
}

// 待关闭记录统一挂 exit 监听：关闭重试耗尽后进程自行退出（或强制终止异步生效）时，
// 必须走 settle/finalize 清理明文配置并释放槽，而不是只释放槽。
function watchPendingAppServerExit(record) {
  if (!record || record.settled || record.exitListener) return;
  const child = record.connection?.child;
  if (!child || typeof child.once !== 'function') return;
  record.exitListener = () => {
    record.exitListener = null;
    if (record.settled) return;
    if (!isRetainedConnectionExited(record.connection)) return;
    record.logger?.warn?.(
      `[webConsole] ZCode app-server 已退出（PID ${record.connection?.pid || '未知'}），执行迟到的 finalize 清理`,
    );
    settlePendingAppServerClose(record);
  };
  child.once('exit', record.exitListener);
}

function schedulePendingAppServerClose(record) {
  if (!record || record.settled || record.timer || record.exhausted) return;
  if (record.attempts >= record.retryMax) {
    record.exhausted = true;
    const connection = record.connection;
    // 耗尽时先尝试强制终止：只有确认子进程退出后才释放并发槽，
    // 否则同 stateRoot 可能被新任务与旧进程同时打开（sqlite 双进程）。
    try {
      terminateRetainedAppServerConnection(connection);
    } catch { /* best effort */ }
    if (isRetainedConnectionExited(connection)) {
      record.logger?.warn?.(
        `[webConsole] ZCode app-server 后台关闭重试已达上限（PID ${connection?.pid || '未知'}），`
        + '进程已退出，已释放并发槽并清理临时配置',
      );
      settlePendingAppServerClose(record);
      return;
    }
    // 终止是异步的：exit 监听会调用 settle（finalize + 释放槽）；
    // 事件丢失时 acquire 的已退出兜底同样会 settle。
    watchPendingAppServerExit(record);
    record.logger?.warn?.(
      `[webConsole] ZCode app-server 后台关闭重试已达上限（PID ${connection?.pid || '未知'}），`
      + '进程仍存活，保留并发槽；请先确认进程退出或手动结束后再重试',
    );
    return;
  }
  record.attempts += 1;
  record.timer = setTimeout(() => {
    record.timer = null;
    void retryPendingAppServerClose(record);
  }, record.retryMs);
  record.timer.unref?.();
}

async function retryPendingAppServerClose(record) {
  if (!record || record.settled) return;
  try {
    await record.connection.close();
  } catch (error) {
    record.logger?.warn?.(
      `[webConsole] ZCode app-server 后台关闭失败（第 ${record.attempts} 次）：`
      + deepestErrorMessage(error, error?.message || '未知错误'),
    );
    schedulePendingAppServerClose(record);
    return;
  }
  settlePendingAppServerClose(record);
}

/**
 * 工作台停止时调用：有界等待所有待关闭连接完成 close/finalize。
 * 超时返回 { pending, timeout: true }，连接记录与数据目录锁语义由调用方保留；
 * 迟到的 close 成功仍会走 settlePendingAppServerClose 完成清理。
 */
export async function flushRetainedAppServerCloses(timeoutMs = 2000) {
  const waitMs = Math.max(100, Number(timeoutMs) || 2000);
  releaseExitedPendingAppServerSlots();
  const records = [...pendingAppServerCloses].filter(record => !record.settled);
  if (!records.length) return { pending: 0, timeout: false };
  let timer;
  let timedOut = false;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, waitMs);
    timer.unref?.();
  });
  const attempts = records.map(async record => {
    const deadline = Date.now() + waitMs;
    while (!record.settled) {
      try {
        await record.connection.close();
        settlePendingAppServerClose(record);
        return;
      } catch {
        if (Date.now() >= deadline) return;
        // close 失败后小间隔重试；单次 close 自身已包含 kill/wait，避免忙等。
        await new Promise(resolve => {
          const retryTimer = setTimeout(resolve, 100);
          retryTimer.unref?.();
        });
      }
    }
  });
  try {
    await Promise.race([Promise.allSettled(attempts), timeout]);
  } finally {
    clearTimeout(timer);
  }
  // 等待期间进程可能已经自行退出（或 close 成功但事件丢失）：flush 收尾前再
  // 统一 settle 一次，保证 shutdown 路径也能执行 finalize。
  releaseExitedPendingAppServerSlots();
  const pending = pendingAppServerCloses.size;
  if (pending) {
    records[0]?.logger?.warn?.(
      `[webConsole] 仍有 ${pending} 个 ZCode app-server 连接未确认关闭`
      + (timedOut ? `（等待 ${waitMs}ms 超时）` : '') + '；连接保留给后续重试/退出钩子清理',
    );
  }
  return { pending, timeout: timedOut };
}

function retainPendingAppServerClose(options = {}) {
  const connection = options.connection;
  if (!connection) return null;
  const retryMaxValue = Number(options.retryMax);
  const record = {
    connection,
    finalize: typeof options.finalize === 'function' ? options.finalize : null,
    // 归属跳过路径也尝试回收旧轮次自己的明文配置（仅在该 stateRoot 无其他活动会话时）。
    reclaim: typeof options.reclaim === 'function' ? options.reclaim : null,
    release: typeof options.release === 'function' ? options.release : null,
    onSkip: typeof options.onSkip === 'function' ? options.onSkip : null,
    // 归属跳过路径也要通知任务层（进程已退出），否则关闭失败标记会永久残留。
    onSessionClosed: typeof options.onSessionClosed === 'function' ? options.onSessionClosed : null,
    isSessionCurrent: typeof options.isSessionCurrent === 'function' ? options.isSessionCurrent : null,
    logger: options.logger,
    retryMs: Math.max(10, Number(options.retryMs) || APP_SERVER_CLOSE_RETRY_MS),
    retryMax: Number.isFinite(retryMaxValue) && retryMaxValue >= 0
      ? Math.floor(retryMaxValue)
      : APP_SERVER_CLOSE_RETRY_MAX,
    attempts: 0,
    timer: null,
    settled: false,
    exhausted: false,
    slotReleased: false,
    exitListener: null,
  };
  pendingAppServerCloses.add(record);
  // 连接在登记前已确认退出（close 失败但进程随后退出）：直接 settle，不再排重试。
  if (isRetainedConnectionExited(connection)) {
    settlePendingAppServerClose(record);
    return record;
  }
  watchPendingAppServerExit(record);
  schedulePendingAppServerClose(record);
  return record;
}

// POSIX 下 createAppServerConnection 使用 detached:true，子进程同时是进程组组长：
// 宿主退出时必须对整个进程组发信号，避免只杀组长而留下 MCP/工具子进程。
// Windows 不支持负 PID 的进程组信号，保持 child.kill。
// 组长已退出时组内子进程仍可能存活：POSIX 只在组长刚退出的短窗口内对 -pid 发信号，
// 超窗后 PID/组 ID 可能被复用，宁可漏杀也不误杀；Windows 组长退出后不再用
// taskkill /PID（同样的 PID 复用风险），此处明确记录该限制。
// 注意 child.killed 只表示"信号已发出"，不代表进程已退出，不能据此跳过进程组/进程树终止。
const APP_SERVER_GROUP_CLEANUP_WINDOW_MS = 10000;

function canSignalGroupAfterExit(child) {
  const exitedAt = Number(child?.zcodeExitedAt);
  return Number.isFinite(exitedAt) && exitedAt > 0 && Date.now() - exitedAt <= APP_SERVER_GROUP_CLEANUP_WINDOW_MS;
}

export function terminateRetainedAppServerConnection(connection) {
  const child = connection?.child;
  if (!child) {
    if (typeof connection?.kill === 'function') connection.kill();
    return;
  }
  const pid = Number(child.pid);
  const alreadyGone = connection?.exited === true
    || child.exitCode !== null
    || child.signalCode !== null;
  if (alreadyGone) {
    // 组长已退出但可能仍有同组子进程：POSIX 在刚退出窗口内补发组 SIGKILL。
    // 没有退出时间戳（无法确认窗口）时跳过，避免对复用的 PID/组 ID 误杀。
    if (process.platform !== 'win32'
      && Number.isInteger(pid) && pid > 0
      && canSignalGroupAfterExit(child)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* 进程组可能已退出 */ }
    }
    try { child.kill('SIGKILL'); } catch { /* Best effort at process exit. */ }
    return;
  }
  if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    // Windows 没有进程组信号：用 taskkill /T 杀整棵进程树，失败再回退 child.kill。
    try {
      const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      if (!result.error && result.status === 0) return;
    } catch { /* 回退 child.kill。 */ }
  } else if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(-pid, 'SIGTERM'); } catch { /* 组信号失败时回退到 child.kill。 */ }
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 同上。 */ }
  }
  try { child.kill('SIGTERM'); } catch { /* Best effort at process exit. */ }
  try { child.kill('SIGKILL'); } catch { /* Best effort at process exit. */ }
}

// 宿主退出时同步对残留连接发 SIGTERM/SIGKILL，避免只重试到一半或仍在运行的 app-server 变孤儿。
// 记录所有活动连接（不只 pending close），并用 Set 去重防止同一连接被两条路径重复终止。
function terminateRetainedAppServerConnections() {
  const connections = new Set();
  for (const connection of liveAppServerConnections) connections.add(connection);
  for (const record of pendingAppServerCloses) {
    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = null;
    }
    if (record.connection) connections.add(record.connection);
  }
  for (const connection of connections) {
    try {
      terminateRetainedAppServerConnection(connection);
    } catch {
      // Best effort at process exit.
    }
  }
  liveAppServerConnections.clear();
}

if (typeof process.once === 'function') {
  process.once('exit', terminateRetainedAppServerConnections);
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
  const optionKind = option => String(option?.kind || '').trim().toLowerCase();
  // always 优先会话级；ZCode 只在部分工具上提供 allow_session，Bash 默认是项目级且规则带 ruleContent。
  const matched = reply === 'always'
    ? options.find(option => optionKind(option) === 'allow_session')
      || options.find(option => /^(?:allow_always|allow_project|always|permanent)$/i.test(optionKey(option)))
      || options.find(option => /always|permanent|allow_all|allow_project/i.test(optionText(option)))
    : reply === 'reject'
      ? options.find(option => /^(?:reject|deny|decline)$/i.test(optionKey(option)))
        || options.find(option => /reject|deny|decline/i.test(optionText(option)))
      : options.find(option => /^(?:allow_once|once|allow)$/i.test(optionKey(option)))
        || options.find(option => /allow_once|\bonce\b/i.test(optionText(option)));
  if (matched?.response && typeof matched.response === 'object') {
    const response = { ...matched.response };
    // allow_session 的 wire 响应不含 sessionPermissionUpdates；ZCode broker 会按 toolName
    // 合成后交给权限服务。宿主直接回包时必须补上，否则下一次同工具仍会再次询问。
    if (optionKind(matched) === 'allow_session') {
      const toolName = normalizeText(params.toolName);
      if (toolName) {
        response.sessionPermissionUpdates = [{ behavior: 'allow', rules: [{ toolName }], type: 'addRules' }];
      }
    }
    return response;
  }
  // 上游选项形状变化时宁可拒绝，也不能把「允许一次/始终允许」误当成放行。
  return reply === 'reject'
    ? { decision: 'deny', reason: '用户拒绝' }
    : { decision: 'deny', reason: '未识别的权限选项，已自动拒绝' };
}

// 权限卡片必须展示真实的 always 作用域，避免把项目级精确规则说成「本任务全部允许」。
export function resolvePermissionAlwaysScope(params = {}) {
  const options = Array.isArray(params.options) ? params.options : [];
  const kinds = new Set(options.map(option => String(option?.kind || '').trim().toLowerCase()));
  if (kinds.has('allow_session')) return 'session';
  if (kinds.has('allow_always') || kinds.has('allow_project')) return 'project';
  return '';
}

// Plan 审批在 ZCode 协议里复用 interaction/requestUserInput：
// 选项 label 是展示用的 "Approve"，真正要回传的 value 是 "approve"。
// 前端提交的是选项 label，这里必须按原请求的 option.value 映射，否则上游会当成计划反馈拒绝。
export function buildUserInputResponse(params = {}, answers = []) {
  const flat = Array.isArray(answers)
    ? answers.flat().map(item => String(item || '').trim()).filter(Boolean)
    : [String(answers || '').trim()].filter(Boolean);
  let answer = flat.join('\n');
  if (params?.schema?.interaction === 'plan_approval') {
    const options = Array.isArray(params.questions?.[0]?.options) ? params.questions[0].options : [];
    const matched = options.find(option => {
      const label = String(option?.label || '').trim();
      const value = String(option?.value || '').trim();
      return answer === label || (value && answer === value);
    });
    if (matched && String(matched.value || '').trim()) answer = String(matched.value).trim();
  }
  return { action: 'accept', content: { answer } };
}

// 分叉没有交互 UI；反向请求按普通任务的固定应答处理，权限/问答一律拒绝，
// 避免真实 app-server 因缺少 handler 卡在 session/resume。
function handleForkServerRequest(message = {}) {
  const method = message.method;
  const params = message.params && typeof message.params === 'object' ? message.params : {};
  if (method === 'session/requestRuntimePreferences') return { ...RUNTIME_PREFERENCES_RESPONSE };
  if (method === 'interaction/requestPermission') return buildPermissionResponse(params, 'reject');
  if (method === 'interaction/requestUserInput') return { action: 'decline' };
  if (method === 'interaction/requestProviderRuntimeHeaders') return { ...PROVIDER_HEADERS_RESPONSE };
  if (method === 'interaction/requestOfficialMcpAuthHeaders') return { ...OFFICIAL_MCP_AUTH_RESPONSE };
  return { error: { code: -32601, message: `Unsupported app-server request: ${method}` } };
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
  const maxConcurrent = Math.max(1, Math.min(3, Math.round(Number(options.maxConcurrent) || 1)));
  const taskId = normalizeText(options.taskId) || createBundledZcodeTaskId();
  const plannedStateRoot = path.join(getBundledZcodeStateRoot(options), 'tasks', taskId);
  // 分叉同样走模型/会话协议，必须与普通任务共享并发槽，并按 stateRoot 互斥：
  // 同一状态目录（父任务 taskId 被沿用）即使 maxConcurrent >= 2 也必须 BUSY。
  // 在创建 per-task 状态目录前占槽，BUSY 时不会留下无人清理的配置。
  const activeSlot = acquireAppServerSlot(maxConcurrent, plannedStateRoot);
  let pendingCloseRecord = null;
  let connection = null;
  let stopped = false;
  let stopAttempt = null;
  let bundled;
  let runtime;
  let envBlockCreated = false;
  let sessionHandle = null;
  try {
    // 先登记 stateRoot 占用再写 provider_config：清理路径用注册表判断文件是否仍被共享。
    sessionHandle = registerZcodeStateSession({
      stateRoot: plannedStateRoot,
      workspaceDir,
      kind: 'app-server-fork',
    });
    bundled = buildBundledZcodeEnvironment({
      ...options,
      taskId,
      vision: false,
    });
    runtime = bundled.runtime || resolveBundledZcodeCommand(options);
    envBlockCreated = ensureWorkspaceEnvBlock(workspaceDir);
    // 工作区 .env 由本会话创建时登记创建者：同一工作区的兄弟会话先结束时不会误删，
    // 最后一个会话结束时由注册表清理（工作区原有 .env 不登记也不删除）。
    markZcodeSessionWorkspaceBlocks(sessionHandle, { env: envBlockCreated });
  } catch (error) {
    try {
      cleanupAppServerSessionArtifacts({
        bundled,
        plannedStateRoot,
        workspaceDir,
        envBlockCreated,
        sessionHandle,
        logger: options.logger,
      });
    } finally {
      unregisterZcodeStateSession(sessionHandle);
      releaseAppServerSlot(activeSlot);
    }
    throw error;
  }
  const timeoutMs = Math.max(30000, Math.min(30 * 60 * 1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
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
        // 前台重试成功时同步完成后台待关闭记录的清理并释放并发槽。
        settlePendingAppServerClose(pendingCloseRecord);
      })().finally(() => { stopAttempt = null; });
      return stopAttempt;
    },
  };
  try {
    options.onSessionCreated?.(controller);
  } catch (error) {
    try {
      cleanupAppServerSessionArtifacts({
        bundled,
        plannedStateRoot,
        workspaceDir,
        envBlockCreated,
        sessionHandle,
        logger: options.logger,
      });
    } finally {
      unregisterZcodeStateSession(sessionHandle);
      releaseAppServerSlot(activeSlot);
    }
    throw error;
  }
  try {
    connection = createAppServerConnection({
      workspaceDir,
      env: { ...bundled.env, ...buildRuntimeOwnerEnv() },
      command: runtime.command,
      timeoutMs,
      onServerRequest: handleForkServerRequest,
    });
    trackLiveAppServerConnection(connection);
  } catch (error) {
    try {
      options.onSessionClosed?.();
    } catch {
      // onSessionClosed 失败不能阻止临时配置清理。
    }
    try {
      cleanupAppServerSessionArtifacts({
        bundled,
        plannedStateRoot,
        workspaceDir,
        envBlockCreated,
        sessionHandle,
        logger: options.logger,
      });
    } finally {
      unregisterZcodeStateSession(sessionHandle);
      releaseAppServerSlot(activeSlot);
    }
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
    const finalize = () => {
      try {
        options.onSessionClosed?.();
      } finally {
        try {
          // 分叉任务与父任务共享状态库；成功/失败都保留 stateRoot，仅删除含明文 key 的临时配置。
          // 若同一 stateRoot 仍有其他活动会话（父任务/CLI 回退），保留 provider_config/owner。
          cleanupAppServerSessionArtifacts({
            bundled,
            plannedStateRoot,
            workspaceDir,
            envBlockCreated,
            sessionHandle,
            removeStateOnClose: false,
            logger: options.logger,
          });
        } finally {
          unregisterZcodeStateSession(sessionHandle);
        }
      }
    };
    const closeError = await closeAppServerConnection(connection);
    if (closeError) {
      // 进程可能仍在运行并占用 personal 配置/状态；保留现场并安排后台有限重试。
      options.logger?.warn?.(`[webConsole] ZCode app-server 分叉任务关闭失败：${deepestErrorMessage(closeError, closeError.message)}`);
      // 先移入 closing，再登记待关闭记录：若重试上限为 0，登记时会同步释放槽，
      // 顺序反了会把刚释放的槽又加回 closing。
      moveAppServerSlotToClosing(activeSlot);
      pendingCloseRecord = retainPendingAppServerClose({
        connection,
        finalize,
        // 归属跳过时仍尝试回收旧轮次自己的明文配置（无其他活动会话时）。
        reclaim: () => reclaimUnownedSessionArtifacts({
          bundled,
          plannedStateRoot,
          workspaceDir,
          sessionHandle,
          logger: options.logger,
        }),
        onSkip: () => unregisterZcodeStateSession(sessionHandle),
        onSessionClosed: options.onSessionClosed,
        release: () => releaseAppServerSlot(activeSlot),
        isSessionCurrent: options.isSessionCurrent,
        logger: options.logger,
        retryMs: options.closeRetryMs,
        retryMax: options.closeRetryMax,
      });
      outcome = pendingCloseRecord?.settled
        ? markAppServerCloseFailureSettled(outcome, closeError)
        : markAppServerCloseFailure(outcome, closeError);
    } else {
      untrackLiveAppServerConnection(connection);
      try {
        if (isSessionOwnershipCurrent(options)) {
          finalize();
        } else {
          // 关闭完成时已不属于当前会话/轮次：不能删除新轮次的明文配置与 owner。
          // 但确认该 stateRoot 无其他活动会话时，旧轮次遗留的明文配置仍要回收。
          options.logger?.warn?.('[webConsole] ZCode app-server 会话已被新轮次接管，跳过 finalize 清理');
          reclaimUnownedSessionArtifacts({ bundled, plannedStateRoot, workspaceDir, sessionHandle, logger: options.logger });
          unregisterZcodeStateSession(sessionHandle);
        }
      } finally {
        // onSessionClosed/finalize 回调抛错也必须释放并发槽，避免后续任务永久 BUSY。
        releaseAppServerSlot(activeSlot);
      }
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
  const maxConcurrent = Math.max(1, Math.min(3, Math.round(Number(options.maxConcurrent) || 1)));
  const taskId = normalizeText(options.taskId) || createBundledZcodeTaskId();
  const plannedStateRoot = path.join(getBundledZcodeStateRoot(options), 'tasks', taskId);
  // 在写 provider_config/.env/owner 之前先占并发槽：BUSY 时不能把明文配置落到磁盘。
  // 槽按 stateRoot 互斥：同一 taskId 的续接/分叉任务即使 maxConcurrent >= 2 也必须串行，
  // 避免两个 app-server 同时打开同一 sqlite。
  const activeSlot = acquireAppServerSlot(maxConcurrent, plannedStateRoot);
  let bundled;
  let runtime;
  let envBlockCreated = false;
  let sessionHandle = null;
  try {
    // 先登记 stateRoot 占用再写 provider_config：清理路径用注册表判断文件是否仍被共享。
    sessionHandle = registerZcodeStateSession({
      stateRoot: plannedStateRoot,
      workspaceDir,
      kind: 'app-server',
    });
    bundled = buildBundledZcodeEnvironment({
      ...options,
      taskId,
      vision: options.vision === true,
    });
    runtime = bundled.runtime || resolveBundledZcodeCommand(options);
    envBlockCreated = ensureWorkspaceEnvBlock(workspaceDir);
    // 工作区 .env 由本会话创建时登记创建者：同一工作区的兄弟会话先结束时不会误删，
    // 最后一个会话结束时由注册表清理（工作区原有 .env 不登记也不删除）。
    markZcodeSessionWorkspaceBlocks(sessionHandle, { env: envBlockCreated });
  } catch (error) {
    try {
      cleanupAppServerSessionArtifacts({
        bundled,
        plannedStateRoot,
        workspaceDir,
        envBlockCreated,
        sessionHandle,
        logger: options.logger,
      });
    } finally {
      unregisterZcodeStateSession(sessionHandle);
      releaseAppServerSlot(activeSlot);
    }
    throw error;
  }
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
  let finalOutput = '';
  let finalProcessSegments = [];
  const assistantMessageIds = new Set();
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
  let pendingCloseRecord = null;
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
        // 前台重试成功时同步完成后台待关闭记录的清理并释放并发槽。
        settlePendingAppServerClose(pendingCloseRecord);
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
      return resolvePendingRequest('question', requestId, buildUserInputResponse(
        pendingServerRequests.get(`question:${requestId}`)?.params || {},
        answers,
      ));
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
        scope: resolvePermissionAlwaysScope(params),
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
      return { ...RUNTIME_PREFERENCES_RESPONSE };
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
      return { ...PROVIDER_HEADERS_RESPONSE };
    }
    if (method === 'interaction/requestOfficialMcpAuthHeaders') {
      // 官方 MCP OAuth 只存在于桌面宿主；工作台任务使用用户配置的 MCP headers。
      return { ...OFFICIAL_MCP_AUTH_RESPONSE };
    }
    // 其他反向请求（browser-use 等）当前不参与无头任务。返回协议错误，让上游按能力缺失降级，
    // 而不是返回空对象触发 schema 校验失败。
    return { error: { code: -32601, message: `Unsupported app-server request: ${method}` } };
  };

  // 会话创建/恢复阶段就可能开始等待模型或权限；先把控制器交给任务层，
  // 这样用户在这段时间点停止也能关闭连接，而不是等整轮跑完。
  try {
    options.onSessionCreated?.(controller);
  } catch (error) {
    // 回调抛错时主生命周期 finally 尚未生效：补做早期清理，避免明文配置/owner 残留。
    try {
      cleanupAppServerSessionArtifacts({
        bundled,
        plannedStateRoot,
        workspaceDir,
        envBlockCreated,
        sessionHandle,
        logger: options.logger,
      });
    } finally {
      unregisterZcodeStateSession(sessionHandle);
      releaseAppServerSlot(activeSlot);
    }
    throw error;
  }
  try {
    connection = createAppServerConnection({
      workspaceDir,
      env: { ...bundled.env, ...buildRuntimeOwnerEnv() },
      command: runtime.command,
      timeoutMs,
      onServerRequest: handleServerRequest,
      onNotification: handleAppServerNotification,
    });
    trackLiveAppServerConnection(connection);
  } catch (error) {
    try {
      options.onSessionClosed?.();
    } catch {
      // onSessionClosed 失败不能阻止临时配置清理。
    }
    // 连接都没建立时主生命周期 finally 尚未生效：这里补一次明文配置/owner/.env 清理。
    try {
      cleanupAppServerSessionArtifacts({
        bundled,
        plannedStateRoot,
        workspaceDir,
        envBlockCreated,
        sessionHandle,
        logger: options.logger,
      });
    } finally {
      unregisterZcodeStateSession(sessionHandle);
      releaseAppServerSlot(activeSlot);
    }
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
    // 协议附件结构（zcodePromptAttachmentSchema）：{ kind, filename, mimeType, sizeBytes?, dataBase64?, localPath? }。
    // 注意不是 { type, content } —— 字段名不对会被 mapProtocolPromptAttachment 静默过滤掉，
    // 表现为任务成功但模型说"没有收到图片"（回归：2026-12-22 端到端实测）。
    if (requestedAttachments.some(item => !/^image\//i.test(String(item?.mime || ''))
      || !/^data:image\//i.test(String(item?.url || '')))) {
      const error = new Error('app-server 原生附件目前只支持图片 data URL，已回退 CLI 兼容模式');
      error.code = 'AGENT_ZCODE_ATTACHMENT_MATERIALIZE_FAILED';
      throw error;
    }
    const attachmentRecords = requestedAttachments.map(item => {
      const url = String(item.url || '');
      const mimeType = String(item.mime || '').split(';')[0].trim().toLowerCase();
      const filename = normalizeText(item.name) || 'attachment';
      // dataBase64 要裸 base64：上游自己拼 `data:${mimeType};base64,${dataBase64}`，
      // 传整条 data URL 会把前缀再拼一遍导致解码失败。
      const dataBase64 = url.slice(url.indexOf(',') + 1);
      return {
        kind: 'image',
        filename,
        mimeType,
        sizeBytes: Math.max(0, Math.round((dataBase64.length * 3) / 4)),
        dataBase64,
      };
    });
    const syncWarnings = [];

    if (sessionId) {
      // 续接轮次：上游 resume 会从会话库读回上一次的 modelSelection
      // （restorePersistedModelSelection），只改 provider_config 的 defaultModelSelection
      // 和 setModel 都不够——会话库里的旧选型若指向已不存在的 provider，本轮会在
      // model_creation 阶段抛「Provider Registry 中不存在 Provider: xxx」。
      // CLI 模式一直有这一步同步，app-server 之前漏了（回归：2026-12-22 用户实测）。
      // 同步失败不能整轮失败：降级为警告，让 setModel 再试一次。
      try {
        await syncZcodeSessionModelSelection({
          dbPath: bundled?.env?.ZCODE_SESSION_DB_PATH || '',
          sessionId,
          selection,
        });
      } catch (error) {
        syncWarnings.push(`未能同步会话模型/思考档位，本轮可能沿用会话库中的旧选型：${normalizeText(error?.message)}`);
      }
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
        // setModel 失败不能静默：它决定本轮用哪个 provider，吞掉会让任务带着旧选型
        // 启动，然后在 model_creation 阶段报一句看不懂的 Registry 错误。
        try {
          await request('session/setModel', { sessionId, model: selection }, 15000);
        } catch (error) {
          syncWarnings.push(`模型选型同步失败，本轮可能沿用旧选型：${normalizeText(error?.message)}`);
        }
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
      // app-server 的 text_start/text_end 偶发缺失；按 assistantMessageId/partId
      // 变化补边界，避免一轮多段正文在控制台被拼成一整块。
      textStreamState: { open: false, messageId: '' },
      // 本轮实际流式出现过的 assistantMessageId，收尾时只从 session/read
      // 取这些消息的正文，避免把历史回复或重复推送拼进最终答案。
      assistantMessageIds,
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
    // 上下文占用回读水位（与事件补拉分开计时，互不影响）
    let lastContextPollAt = 0;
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
      // 运行中实时上下文占用：事件流（session/event）不带 projection，token 用量只能
      // 周期性 session/read 拿。读失败或会话已结束都不影响本轮，静默跳过即可。
      if (!isTerminal() && !stopped && Date.now() - lastContextPollAt >= SESSION_CONTEXT_POLL_MS) {
        lastContextPollAt = Date.now();
        try {
          const liveRead = await request('session/read', { sessionId, messageLimit: 1 }, 8000);
          const liveUsed = Math.max(0, Number(liveRead?.projection?.contextUsed) || 0);
          const liveWindow = Math.max(0, Number(liveRead?.projection?.contextWindow) || 0);
          if (liveWindow > 0) contextWindow = liveWindow;
          // 只在拿到正值时更新：读失败返回 0 会把已有占用清零，界面上表现为数字突然归零
          if (liveUsed > 0 && liveUsed !== contextUsed) {
            contextUsed = liveUsed;
            await emit({ type: 'context_usage', contextUsed, contextWindow });
          }
        } catch {
          // 读取失败不影响任务；收尾时 finalRead 仍会补齐最终值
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

    // 流式推送可能重复投递同一条 text_delta，导致 outputText 翻倍。收尾时以
    // session/read 的持久化消息为准，按本轮 assistant 消息重建最终回复与过程分段。
    const collectAssistantTextSegments = useSeenIds => {
      const seenIds = eventContext.assistantMessageIds || new Set();
      const segments = [];
      for (const message of Array.isArray(finalRead?.messages) ? finalRead.messages : []) {
        if (message?.role !== 'assistant') continue;
        const messageId = normalizeText(message.id);
        if (useSeenIds && seenIds.size) {
          if (!messageId || !seenIds.has(messageId)) continue;
        } else {
          const createdAt = Number(message?.time?.created) || 0;
          if (!createdAt || createdAt < startedAt) continue;
        }
        for (const part of Array.isArray(message.parts) ? message.parts : []) {
          if (part?.type !== 'text') continue;
          const text = String(part.text || '').trim();
          if (text) segments.push(text);
        }
      }
      return segments;
    };
    let assistantSegments = collectAssistantTextSegments(true);
    if (!assistantSegments.length) assistantSegments = collectAssistantTextSegments(false);
    if (assistantSegments.length) {
      finalOutput = assistantSegments[assistantSegments.length - 1];
      finalProcessSegments = assistantSegments.slice(0, -1);
    }
    // session/read 在轮次结束后可能因会话失活而失败；SQLite 是持久化的最终来源。
    // 终态事件与最终消息落库可能有一小段竞态，短暂重试后再放弃。
    let sqliteSegments = [];
    for (let attempt = 0; attempt < 4 && !sqliteSegments.length; attempt += 1) {
      if (attempt) await delay(attempt * 200);
      sqliteSegments = await readZcodeAssistantTextSegments({
        dbPath: bundled?.env?.ZCODE_SESSION_DB_PATH || '',
        sessionId,
        messageLimit: 20,
        maxTextChars: 20000,
      });
    }
    if (sqliteSegments.length) {
      const seenIds = eventContext.assistantMessageIds || new Set();
      let filtered = seenIds.size ? sqliteSegments.filter(item => seenIds.has(item.id)) : [];
      if (!filtered.length) filtered = sqliteSegments.filter(item => item.createdAt >= startedAt);
      if (filtered.length) {
        assistantSegments = filtered.map(item => item.text);
        finalOutput = assistantSegments[assistantSegments.length - 1];
        finalProcessSegments = assistantSegments.slice(0, -1);
      }
    }
    // turn.completed.response 只在没有持久化正文时兜底；它可能包含重复的流式累计文本。
    const completedResponse = String(turnCompleted?.response || '').trim();
    if (completedResponse && !finalOutput) {
      finalOutput = completedResponse;
      const finalIndex = assistantSegments.lastIndexOf(completedResponse);
      finalProcessSegments = finalIndex >= 0
        ? assistantSegments.slice(0, finalIndex)
        : assistantSegments;
    }

    if (turnCompleted && !outputText.trim()) {
      outputText = normalizeText(turnCompleted.response);
      if (outputText) await emit({ type: 'text', text: outputText });
    }
    const resultType = normalizeText(turnCompleted?.resultType || '');
    const failed = Boolean(turnFailure) || timedOut || (resultType && resultType !== 'success' && resultType !== 'cancelled');
    const canceled = stopped || resultType === 'cancelled';
    // 失败要给出能定位的原因：事件流里的 turn.failed 常只有通用文案
    // （"Provider authentication failed."），真实 401/403/503 在协议错误的
    // underlyingErrorMessage/detail 与运行日志里，两者都要读。
    let upstreamError = '';
    let upstreamErrorDetail = '';
    let errorMessage = timedOut
      ? `ZCode 任务超时（${Math.round(timeoutMs / 1000)} 秒）`
      : failed
        ? `ZCode 任务失败：${resultType}`
        : canceled
          ? '任务已取消'
          : '';
    if (turnFailure) {
      const logDiagnostics = readZcodeFailureDiagnostics(bundled?.env?.ZCODE_LOG_DIR, startedAt);
      upstreamError = formatZcodeAppServerUpstreamError(turnFailure.error, logDiagnostics);
      const described = describeZcodeProtocolError(turnFailure.error, 'ZCode 任务失败');
      // 任务级错误文案：原文 + 可读解释。用户看到「Provider Registry 中不存在 Provider: xxx」
      // 不知道该做什么，附上"重新选模型"的指引才有意义。
      errorMessage = [upstreamError || described.message || 'ZCode 任务失败', described.hint]
        .filter(Boolean)
        .join('；');
      const detailBlocks = [];
      if (described.detail) detailBlocks.push(described.detail);
      if (logDiagnostics) detailBlocks.push(JSON.stringify(logDiagnostics, null, 2));
      upstreamErrorDetail = detailBlocks.join('\n\n').slice(0, 8000);
    }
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
      output: finalOutput || outputText,
      finalOutput,
      processSegments: finalProcessSegments,
      error: errorMessage || null,
      upstreamError,
      upstreamErrorDetail,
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
      output: finalOutput || outputText,
      finalOutput,
      processSegments: finalProcessSegments,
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
    for (const entry of pendingServerRequests.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingServerRequests.clear();
    // 清理步骤抽成 finalize：关闭成功立即执行；关闭失败时交给后台重试，
    // 只有进程确认退出后才删除 personal 配置/owner/会话目录。
    const removeStateOnClose = options.keepStateOnSuccess !== true && !turnFailure && !timedOut;
    const finalize = () => {
      try {
        options.onSessionClosed?.();
      } finally {
        try {
          // 同一 stateRoot 仍被其他会话（分叉兄弟/CLI 回退/待关闭记录）使用时只做本会话收尾，
          // 明文配置与 owner 留给最后一个会话删除，避免误删“后来者”的文件。
          cleanupAppServerSessionArtifacts({
            bundled,
            plannedStateRoot,
            workspaceDir,
            envBlockCreated,
            sessionHandle,
            removeStateOnClose,
            logger: options.logger,
          });
        } finally {
          unregisterZcodeStateSession(sessionHandle);
        }
      }
    };
    const closeError = await closeAppServerConnection(connection);
    if (closeError) {
      // 进程可能仍在运行；保留 personal 配置、owner 标记与状态目录，供停止/重建工作台时重试，
      // 不能把仍在使用的目录删掉；后台有限重试成功或进程随后退出时再执行 finalize。
      options.logger?.warn?.(`[webConsole] ZCode app-server 任务关闭失败：${deepestErrorMessage(closeError, closeError.message)}`);
      // 先移入 closing，再登记待关闭记录：若重试上限为 0，登记时会同步释放槽，
      // 顺序反了会把刚释放的槽又加回 closing。
      moveAppServerSlotToClosing(activeSlot);
      pendingCloseRecord = retainPendingAppServerClose({
        connection,
        finalize,
        // 归属跳过时仍尝试回收旧轮次自己的明文配置（无其他活动会话时）。
        reclaim: () => reclaimUnownedSessionArtifacts({
          bundled,
          plannedStateRoot,
          workspaceDir,
          sessionHandle,
          logger: options.logger,
        }),
        onSkip: () => unregisterZcodeStateSession(sessionHandle),
        onSessionClosed: options.onSessionClosed,
        release: () => releaseAppServerSlot(activeSlot),
        isSessionCurrent: options.isSessionCurrent,
        logger: options.logger,
        retryMs: options.closeRetryMs,
        retryMax: options.closeRetryMax,
      });
      outcome = pendingCloseRecord?.settled
        ? markAppServerCloseFailureSettled(outcome, closeError)
        : markAppServerCloseFailure(outcome, closeError);
    } else {
      untrackLiveAppServerConnection(connection);
      try {
        if (isSessionOwnershipCurrent(options)) {
          finalize();
        } else {
          // 关闭完成时已不属于当前会话/轮次：不能删除新轮次的明文配置与 owner。
          // 但确认该 stateRoot 无其他活动会话时，旧轮次遗留的明文配置仍要回收。
          options.logger?.warn?.('[webConsole] ZCode app-server 会话已被新轮次接管，跳过 finalize 清理');
          reclaimUnownedSessionArtifacts({ bundled, plannedStateRoot, workspaceDir, sessionHandle, logger: options.logger });
          unregisterZcodeStateSession(sessionHandle);
        }
      } finally {
        // onSessionClosed/finalize 回调抛错也必须释放并发槽，避免后续任务永久 BUSY。
        releaseAppServerSlot(activeSlot);
      }
    }
  }
  // app-server 关闭后再读一次 SQLite：运行中可能被写锁挡住，关闭后才是稳定的最终正文。
  try {
    if (sessionId) {
      let segments = [];
      for (let attempt = 0; attempt < 4 && !segments.length; attempt += 1) {
        if (attempt) await delay(attempt * 150);
        segments = await readZcodeAssistantTextSegments({
          dbPath: bundled?.env?.ZCODE_SESSION_DB_PATH || '',
          sessionId,
          messageLimit: 20,
          maxTextChars: 20000,
        });
      }
      if (segments.length) {
        let filtered = assistantMessageIds.size
          ? segments.filter(item => assistantMessageIds.has(item.id))
          : [];
        if (!filtered.length) filtered = segments.filter(item => item.createdAt >= startedAt);
        if (filtered.length) {
          const texts = filtered.map(item => item.text);
          outcome.finalOutput = texts[texts.length - 1];
          outcome.processSegments = texts.slice(0, -1);
          outcome.output = outcome.finalOutput;
        }
      }
    }
  } catch {
    // 读不到 SQLite 时保留流式结果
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
    const textState = context.textStreamState || (context.textStreamState = { open: false, messageId: '' });
    const beginText = async messageId => {
      // 同一 assistantMessageId 的重复 text_start 不再开新段；ID 变化时先收口上一段。
      if (textState.open && messageId && textState.messageId && messageId !== textState.messageId) {
        textState.open = false;
        textState.messageId = '';
        await context.emit({ type: 'text_end' });
      }
      if (!textState.open) {
        textState.open = true;
        textState.messageId = messageId;
        await context.emit({ type: 'text_start' });
      } else if (messageId && !textState.messageId) {
        textState.messageId = messageId;
      }
    };
    const endText = async () => {
      if (!textState.open) return;
      textState.open = false;
      textState.messageId = '';
      await context.emit({ type: 'text_end' });
    };
    const assistantMessageId = normalizeText(payload.assistantMessageId);
    if (assistantMessageId) context.assistantMessageIds?.add(assistantMessageId);
    const messageId = assistantMessageId || normalizeText(payload.partId);
    if (kind === 'text_start') await beginText(messageId);
    else if (kind === 'text_end') await endText();
    else if (kind === 'reasoning_end') await context.emit({ type: 'reasoning_end' });
    else if (kind === 'text_delta' && payload.delta) {
      // 上游可能只推 text_delta 而漏掉 text_start：按消息 ID 变化补段边界，
      // 否则一轮里多个 assistant 回复会在控制台堆成一整段。
      await beginText(messageId);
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
    // 实时界面也要能定位：协议错误的 underlyingErrorMessage / detail 比外层 message 具体
    const described = describeZcodeProtocolError(payload.error, 'ZCode 轮次失败');
    const message = [described.message, described.detail ? `详情：${described.detail.slice(0, 400)}` : '']
      .filter(Boolean)
      .join(' ');
    await context.emit({ type: 'warn', message });
    return;
  }
  if (type === 'session.closed') {
    context.setTurnFailure({ error: { message: normalizeText(payload.reason) || 'ZCode 会话已关闭' } });
  }
}
