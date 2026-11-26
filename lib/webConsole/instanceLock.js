// The task store uses in-memory snapshots and must have only one writer per data directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_STALE_MS = 90_000;
const DEFAULT_HEARTBEAT_MS = 15_000;
// 空/半写锁没有任何所有者信息，只能靠短暂宽限期确认写入方已放弃。
const DEFAULT_RECLAIM_GRACE_MS = 5_000;
// 残留的 .reclaim 目录超过该年龄才视为崩溃残留；活跃回收者持锁时间只有几次同步 IO。
const RECLAIM_DIR_STALE_MS = 30_000;
const hostname = os.hostname();
const activeLocks = new Map();
let exitHookInstalled = false;

// state:
// - parsed：可解析的锁内容
// - partial：空文件或无法解析的 JSON（写入中途崩溃）
// - missing：锁文件已消失（EEXIST 与读取之间被释放）
// - unsafe：不是普通文件/unreadable（symlink、权限问题等），一律视为占用
function inspectLock(lockFile) {
  let fd;
  try {
    // Do not follow a symlink and treat unreadable or partial metadata as occupied.
    const linkStat = fs.lstatSync(lockFile);
    if (!linkStat.isFile()) return { state: 'unsafe', owner: null, raw: '', mtimeMs: linkStat.mtimeMs };
    fd = fs.openSync(lockFile, 'r');
    const stat = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd, 'utf8');
    let owner = null;
    try {
      owner = JSON.parse(raw);
    } catch {
      owner = null;
    }
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
      return { state: 'partial', owner: null, raw, mtimeMs: stat.mtimeMs };
    }
    return { state: 'parsed', owner, raw, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing', owner: null, raw: '', mtimeMs: 0 };
    return { state: 'unsafe', owner: null, raw: '', mtimeMs: 0 };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function isProcessDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM and ambiguous failures do not prove that the process has exited.
    return error?.code === 'ESRCH';
  }
}

function isStaleByTime(record, staleMs) {
  const { heartbeatAt, startedAt } = record.owner || {};
  const heartbeatMs = Date.parse(heartbeatAt || startedAt || '');
  const lastAliveMs = Number.isFinite(heartbeatMs)
    ? Math.max(record.mtimeMs, heartbeatMs)
    : record.mtimeMs;
  return Date.now() - lastAliveMs >= staleMs;
}

function canReclaim(record, staleMs, graceMs = DEFAULT_RECLAIM_GRACE_MS) {
  if (!record) return false;
  if (record.state === 'missing') return true;
  if (record.state === 'partial') {
    // 没有 PID/主机信息可用，只能在短宽限期后接管，避免和正在写锁的实例双写。
    return Date.now() - record.mtimeMs >= Math.max(1000, graceMs);
  }
  if (record.state !== 'parsed') return false;
  const { pid, hostname: ownerHost } = record.owner;
  // 明确来自其他主机的锁永远不碰（共享目录场景）。
  if (ownerHost && ownerHost !== hostname) return false;
  if (!Number.isInteger(pid) || pid <= 0) {
    // 内容可解析但缺少可信 PID：无法确认进程状态，只能按陈旧时间回收。
    return isStaleByTime(record, staleMs);
  }
  if (ownerHost !== hostname) {
    // 缺少主机信息的锁无法确认是本机 PID，保守等待陈旧超时。
    return isStaleByTime(record, staleMs);
  }
  // 同主机且 PID 已确认死亡（ESRCH）：无需等待 90 秒，直接允许接管。
  // PID 存活、EPERM 或其他错误都会到这里，一律视为仍被占用。
  return isProcessDead(pid);
}

function createLockedError(lockFile, record, context = {}) {
  const existing = record?.owner;
  const reclaimPending = context.reclaimPending === true;
  const hint = reclaimPending
    ? `检测到回收标记 ${lockFile}.reclaim，可能有实例正在回收锁；请稍后重试。`
    + '若长时间存在，请先确认没有进程使用该目录，再手动清理锁文件和回收标记。'
    : '请关闭另一个实例后重试。如锁仍存在，请先确认没有进程使用该目录，再手动清理锁文件。';
  const error = new Error(
    `同一数据目录已被锁定（PID ${existing?.pid || '未知'}，启动于 ${existing?.startedAt || '未知'}）。${hint}`,
  );
  error.code = 'WEB_CONSOLE_INSTANCE_LOCKED';
  error.details = {
    lockFile,
    pid: existing?.pid || 0,
    hostname: existing?.hostname || '',
    startedAt: existing?.startedAt || '',
    heartbeatAt: record?.mtimeMs ? new Date(record.mtimeMs).toISOString() : '',
    reclaimPending,
  };
  return error;
}

// 清理崩溃残留的 .reclaim 目录：只有目录明显过期、且锁本身仍可回收时才删除。
// 活跃回收者的目录 mtime 很新，或者锁已被替换成存活实例的新锁，都不会误删。
function clearStaleReclaimDir(reclaimFile, lockFile, staleMs, graceMs, logger) {
  let stat;
  try {
    stat = fs.statSync(reclaimFile);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || Date.now() - stat.mtimeMs < RECLAIM_DIR_STALE_MS) return false;
  if (!canReclaim(inspectLock(lockFile), staleMs, graceMs)) return false;
  try {
    fs.rmdirSync(reclaimFile);
    logger?.warn?.(`[webConsole] 已清理过期的实例锁回收标记：${reclaimFile}`);
    return true;
  } catch {
    return false;
  }
}

function reclaim(lockFile, observed, staleMs, graceMs, logger) {
  if (!canReclaim(observed, staleMs, graceMs)) return false;
  // Serialize stale unlinks. Without this guard two reclaimers can both verify
  // the old lock, then the later unlink can remove the first one's new lock.
  const reclaimFile = `${lockFile}.reclaim`;
  const ensureReclaimDir = () => {
    try {
      fs.mkdirSync(reclaimFile);
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (!clearStaleReclaimDir(reclaimFile, lockFile, staleMs, graceMs, logger)) return false;
      try {
        fs.mkdirSync(reclaimFile);
        return true;
      } catch (retryError) {
        if (retryError?.code === 'EEXIST') return false;
        throw retryError;
      }
    }
  };
  if (!ensureReclaimDir()) return false;
  try {
    const latest = inspectLock(lockFile);
    if (latest.state !== 'missing' && (latest.raw !== observed.raw || !canReclaim(latest, staleMs, graceMs))) {
      return false;
    }
    if (latest.state !== 'missing') fs.unlinkSync(lockFile);
    return true;
  } finally {
    try {
      fs.rmdirSync(reclaimFile);
    } catch {
      // 过期目录可能已被另一个回收者清理；锁创建仍由 O_EXCL 保证互斥。
    }
  }
}

function hasReclaimMarker(lockFile) {
  try {
    return fs.statSync(`${lockFile}.reclaim`).isDirectory();
  } catch {
    return false;
  }
}

export function acquireInstanceLock(options = {}) {
  const requestedPath = String(options.lockFile || '').trim();
  if (!requestedPath) throw new Error('实例锁缺少 lockFile');
  const staleMs = Math.max(1000, Number(options.staleMs) || DEFAULT_STALE_MS);
  const heartbeatMs = Math.max(1000, Number(options.heartbeatMs) || DEFAULT_HEARTBEAT_MS);
  const reclaimGraceMs = Math.max(1000, Number(options.reclaimGraceMs) || DEFAULT_RECLAIM_GRACE_MS);
  const logger = options.logger;
  const now = new Date().toISOString();
  const owner = Object.freeze({ pid: process.pid, hostname, token: randomUUID(), startedAt: now, heartbeatAt: now });
  const lockFile = path.resolve(requestedPath);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (activeLocks.has(lockFile)) throw createLockedError(lockFile, inspectLock(lockFile));

  let fd;
  try {
    fd = fs.openSync(lockFile, 'wx', 0o600);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const observed = inspectLock(lockFile);
    if (!reclaim(lockFile, observed, staleMs, reclaimGraceMs, logger)) {
      throw createLockedError(lockFile, inspectLock(lockFile) || observed, {
        reclaimPending: hasReclaimMarker(lockFile),
      });
    }
    logger?.warn?.(`[webConsole] 已回收失效实例锁：${lockFile}（PID ${observed.owner?.pid || '未知'}）`);
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
    } catch (retryError) {
      if (retryError?.code !== 'EEXIST') throw retryError;
      throw createLockedError(lockFile, inspectLock(lockFile), {
        reclaimPending: hasReclaimMarker(lockFile),
      });
    }
  }

  try {
    fs.writeFileSync(fd, JSON.stringify(owner), 'utf8');
    // 锁内容即使遇到宿主机崩溃也应落盘；fsync 失败不阻塞获取（部分文件系统不支持）。
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
  } catch (error) {
    fs.closeSync(fd);
    try { fs.unlinkSync(lockFile); } catch { /* Leave ambiguous files occupied. */ }
    throw error;
  }

  function ownsLock() {
    return inspectLock(lockFile)?.owner?.token === owner.token;
  }
  const heartbeat = setInterval(() => {
    if (!ownsLock()) {
      clearInterval(heartbeat);
      return;
    }
    try {
      const time = new Date();
      fs.futimesSync(fd, time, time);
    } catch (error) {
      logger?.warn?.(`[webConsole] 实例锁心跳更新失败：${error.message}`);
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  let released = false;
  const handle = {
    lockFile,
    owner,
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      activeLocks.delete(lockFile);
      fs.closeSync(fd);
      if (!ownsLock()) return;
      try {
        fs.unlinkSync(lockFile);
      } catch (error) {
        if (error?.code !== 'ENOENT') logger?.warn?.(`[webConsole] 释放实例锁失败：${error.message}`);
      }
    },
  };
  activeLocks.set(lockFile, handle);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const lock of activeLocks.values()) {
        try { lock.release(); } catch { /* Exit cleanup is best-effort. */ }
      }
    });
  }
  return handle;
}

export function isInstanceLockHeld(lockFile = '') {
  return Boolean(lockFile && activeLocks.has(path.resolve(lockFile)));
}
