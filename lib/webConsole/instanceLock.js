// The task store uses in-memory snapshots and must have only one writer per data directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readProcessIdentity } from './processIdentity.js';

const DEFAULT_STALE_MS = 90_000;
const DEFAULT_HEARTBEAT_MS = 15_000;
// 空/半写锁没有任何所有者信息，只能靠宽限期确认写入方已放弃；15 秒降低活进程被误抢窗口。
const DEFAULT_RECLAIM_GRACE_MS = 15_000;
// 残留的 .reclaim 目录超过该年龄才视为崩溃残留；活跃回收者持锁时间只有几次同步 IO。
const RECLAIM_DIR_STALE_MS = 30_000;
// 跨主机锁无法检查 PID 状态，也看不到对方的时钟/心跳是否可靠；自动回收会有双写风险，
// 因此只给出提示，要求人工确认对方已停止后清理。
// 回收目录内的 owner 元数据：用于区分「慢 IO 的活跃回收者」和崩溃残留。
const RECLAIM_OWNER_FILE = 'owner.json';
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

// Temporary owner files are never published directly. Remove only files whose
// complete metadata proves the writer exited/reused its PID, or half-writes that
// exceeded the same grace period used for partial final locks. A live legacy
// writer without identity metadata is preserved rather than guessed dead.
function cleanupStaleOwnerTempFiles(lockFile, graceMs, logger) {
  const directory = path.dirname(lockFile);
  const prefix = `${path.basename(lockFile)}.`;
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const tail = name.slice(prefix.length, -4);
    if (!/^\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tail)) continue;
    const tempFile = path.join(directory, name);
    const record = inspectLock(tempFile);
    let stale = record.state === 'partial'
      && Date.now() - record.mtimeMs >= Math.max(1000, graceMs);
    if (record.state === 'parsed') {
      const owner = record.owner;
      const pid = Number(owner?.pid);
      stale = Number.isInteger(pid)
        && pid > 0
        && owner?.hostname === hostname
        && ['exited', 'reused'].includes(classifyOwnerProcess(owner, pid));
    }
    if (!stale) continue;
    try {
      fs.unlinkSync(tempFile);
      removed += 1;
      logger?.warn?.(`[webConsole] 已清理失效的实例锁临时文件：${tempFile}`);
    } catch (error) {
      logger?.warn?.(`[webConsole] 清理实例锁临时文件失败：${tempFile}（${error.message}）`);
    }
  }
  return removed;
}

// kill(pid, 0) alone reports zombies as alive on Linux. /proc state Z/X means the
// owner has exited even if its parent has not reaped it yet. EPERM and unreadable
// identity data remain ambiguous and must not authorize unlinking another lock.
function probeProcess(pid) {
  let identity;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return { status: 'exited', identity: null };
    if (error?.code === 'EPERM' && process.platform === 'linux') {
      identity = readProcessIdentity(pid);
      if (identity.state === 'Z' || identity.state === 'X') return { status: 'exited', identity };
      if (identity.available) {
        return { status: 'alive', identity };
      }
    }
    return { status: 'ambiguous', identity: null };
  }
  identity = readProcessIdentity(pid);
  if (process.platform === 'linux' && (identity.state === 'Z' || identity.state === 'X')) {
    return { status: 'exited', identity };
  }
  if (process.platform === 'linux' && (identity.errorCode === 'ENOENT' || identity.errorCode === 'ESRCH')) {
    return { status: 'exited', identity };
  }
  return {
    status: identity.errorCode ? 'ambiguous' : 'alive',
    identity: identity.available ? identity : null,
  };
}

function classifyOwnerProcess(owner, pid) {
  const probe = probeProcess(pid);
  if (probe.status !== 'alive') return probe.status;
  const identity = probe.identity;
  const recordedTicks = String(owner?.processStartTicks || '');
  const recordedCreationTime = String(owner?.processCreationTime || '');
  if (recordedTicks && identity?.startTicks && recordedTicks !== identity.startTicks) return 'reused';
  if (recordedCreationTime && identity?.creationTime && recordedCreationTime !== identity.creationTime) return 'reused';
  return 'alive';
}

function getLastAliveMs(record) {
  const { heartbeatAt, startedAt } = record?.owner || {};
  const heartbeatMs = Date.parse(heartbeatAt || startedAt || '');
  return Number.isFinite(heartbeatMs)
    ? Math.max(record.mtimeMs, heartbeatMs)
    : record.mtimeMs;
}

function isStaleByTime(record, staleMs) {
  return Date.now() - getLastAliveMs(record) >= staleMs;
}

// 正常释放时可能因为另一个回收者持有 guard 而无法 unlink。此时把释放意图写回
// 我们仍打开的锁 inode，下一次 acquire 可以直接回收，不会把本进程自锁到退出。
function isReleasedOwner(owner) {
  if (!owner || typeof owner !== 'object') return false;
  return Number.isFinite(Date.parse(owner.releasedAt || ''));
}

function canReclaim(record, staleMs, graceMs = DEFAULT_RECLAIM_GRACE_MS) {
  if (!record) return false;
  if (record.state === 'missing') return true;
  if (record.state === 'partial') {
    // 没有 PID/主机信息可用，只能在较长的宽限期后接管，避免和正在写锁的实例双写。
    return Date.now() - record.mtimeMs >= Math.max(1000, graceMs);
  }
  if (record.state !== 'parsed') return false;
  // 显式释放标记优先于 PID 存活判断：释放者已经放弃所有权，只是 unlink 被
  // 活跃 guard 挡住了。否则同一进程释放失败后会一直无法重新获取自己的锁。
  if (isReleasedOwner(record.owner)) return true;
  const { pid, hostname: ownerHost } = record.owner;
  // 跨主机锁不自动回收：对方可能时钟慢/挂起，或 futimes 失败导致心跳看起来陈旧；
  // 自动 unlink 会抢走活实例锁并造成双写。错误信息会提示人工确认后清理。
  if (ownerHost && ownerHost !== hostname) return false;
  if (!Number.isInteger(pid) || pid <= 0) {
    // 内容可解析但缺少可信 PID：无法确认进程状态，只能按陈旧时间回收。
    return isStaleByTime(record, staleMs);
  }
  if (ownerHost !== hostname) {
    // 缺少主机信息的锁无法确认是本机 PID，保守等待陈旧超时。
    return isStaleByTime(record, staleMs);
  }
  // 同主机且 PID 已确认死亡（ESRCH 或 Linux Z/X）：无需等待 90 秒，直接允许接管。
  // PID 存活但创建时间/start ticks 与记录不一致：说明 PID 已被系统复用。
  const status = classifyOwnerProcess(record.owner, pid);
  if (status === 'exited' || status === 'reused') return true;
  if (status === 'ambiguous') return false;
  const hasRecordedIdentity = Boolean(record.owner.processStartTicks || record.owner.processCreationTime);
  if (hasRecordedIdentity) return false;
  // Legacy locks predate process identity. A live PID without creation/ticks must
  // not block forever, but only the full stale window can authorize recovery.
  return isStaleByTime(record, staleMs);
}

function createLockedError(lockFile, record, context = {}) {
  const existing = record?.owner;
  const reclaimPending = context.reclaimPending === true;
  const staleMs = Number(context.staleMs) > 0 ? Number(context.staleMs) : DEFAULT_STALE_MS;
  const crossHost = Boolean(existing?.hostname && existing.hostname !== hostname);
  const ageMs = record && record.state !== 'missing' ? Math.max(0, Date.now() - getLastAliveMs(record)) : 0;
  const stale = Boolean(record?.state === 'parsed' && ageMs >= staleMs);
  const ownerText = crossHost ? `，来自其他主机 ${existing.hostname}` : '';
  const ageSeconds = Math.round(ageMs / 1000);
  const hint = reclaimPending
    ? `检测到回收标记 ${lockFile}.reclaim，可能有实例正在回收锁；请稍后重试。`
    + '若长时间存在，请先确认没有进程使用该目录，再手动清理锁文件和回收标记。'
    : crossHost
      ? `该锁来自其他主机，无法检查对方进程状态${stale ? `（心跳已 ${ageSeconds} 秒未更新）` : ''}；`
        + '为避免双写不会自动回收，请确认对方实例已停止后手动清理锁文件。'
      : stale
        ? `锁心跳已 ${ageSeconds} 秒未更新，但持有 PID 仍被判定为存活；为避免双写请关闭该实例后重试。`
          + '若该 PID 实际已被系统复用且没有进程使用该目录，请先确认没有进程使用该目录，再手动清理锁文件和回收标记。'
        : '请关闭另一个实例后重试。如锁仍存在，请先确认没有进程使用该目录，再手动清理锁文件。';
  const error = new Error(
    `同一数据目录已被锁定（PID ${existing?.pid || '未知'}，启动于 ${existing?.startedAt || '未知'}${ownerText}）。${hint}`,
  );
  error.code = 'WEB_CONSOLE_INSTANCE_LOCKED';
  error.details = {
    lockFile,
    pid: existing?.pid || 0,
    hostname: existing?.hostname || '',
    startedAt: existing?.startedAt || '',
    heartbeatAt: record?.mtimeMs ? new Date(record.mtimeMs).toISOString() : '',
    reclaimPending,
    crossHost,
    stale,
    staleAfterMs: staleMs,
    ageMs,
  };
  if (context.reclaimError) {
    error.reclaimError = context.reclaimError.message;
    error.cause = context.reclaimError;
  }
  return error;
}

function wrapReclaimFailure(error, lockFile, record, staleMs) {
  if (error?.code === 'WEB_CONSOLE_INSTANCE_LOCKED') return error;
  return createLockedError(lockFile, record || inspectLock(lockFile), {
    reclaimPending: hasReclaimMarker(lockFile),
    reclaimError: error,
    staleMs,
  });
}

// 回收目录上的 owner 元数据：同主机回收者存活时不能仅凭目录年龄清理；
// 元数据缺失（旧版本/写入中途崩溃）才退回年龄阈值。
function readReclaimOwner(reclaimFile) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(reclaimFile, RECLAIM_OWNER_FILE), 'utf8'));
    return owner && typeof owner === 'object' && !Array.isArray(owner) ? owner : null;
  } catch {
    return null;
  }
}

function writeReclaimOwner(reclaimFile, token = '', identity = readProcessIdentity(process.pid)) {
  const ownerToken = token || randomUUID();
  fs.writeFileSync(path.join(reclaimFile, RECLAIM_OWNER_FILE), JSON.stringify({
    pid: process.pid,
    hostname,
    token: ownerToken,
    createdAt: new Date().toISOString(),
    ...(identity.startTicks ? { processStartTicks: identity.startTicks } : {}),
    ...(identity.creationTime ? { processCreationTime: identity.creationTime } : {}),
  }), { mode: 0o600, flag: 'wx' });
  return ownerToken;
}

// 只清理自己创建的回收目录：另一个回收者可能已经接管（我们的目录被当崩溃残留清掉后
// 重建了自己的目录），无 token 校验的删除会误删对方仍在使用的目录。
function removeReclaimDir(reclaimFile, token = '') {
  if ((readReclaimOwner(reclaimFile)?.token || '') !== token) return false;
  // owner 元数据文件也在目录内，必须递归删除。
  fs.rmSync(reclaimFile, { recursive: true, force: true });
  return true;
}

// 清理崩溃残留的 .reclaim 目录：活跃回收者（同主机 PID 存活）的目录永不因年龄被清理；
// 已死回收者可以立即清理；无元数据的旧目录沿用年龄阈值。锁本身仍须可回收才会动标记。
function clearStaleReclaimDir(reclaimFile, lockFile, staleMs, graceMs, logger, options = {}) {
  let stat;
  try {
    stat = fs.statSync(reclaimFile);
  } catch {
    return false;
  }
  if (!stat.isDirectory()) return false;
  const owner = readReclaimOwner(reclaimFile);
  const ageMs = Date.now() - stat.mtimeMs;
  let ownerStatus = '';
  if (owner) {
    const ownerPid = Number(owner.pid);
    const sameHost = !owner.hostname || owner.hostname === hostname;
    if (!sameHost) {
      // 跨主机回收者无法确认存活；自动清理会让两台机器同时回收同一把锁。
      // 这类目录只保留给人工清理（错误信息里会提示 reclaimPending）。
      return false;
    }
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || !owner.hostname) return false;
    ownerStatus = classifyOwnerProcess(owner, ownerPid);
    if (ownerStatus !== 'exited' && ownerStatus !== 'reused') return false;
  } else if (ageMs < RECLAIM_DIR_STALE_MS) {
    return false;
  }
  const deadOwner = ownerStatus === 'exited' || ownerStatus === 'reused';
  if (!canReclaim(inspectLock(lockFile), staleMs, graceMs) && !(options.allowDeadOwner && deadOwner)) return false;
  const observedToken = owner?.token || '';
  // 删除前再读一次：确认目录仍是判定为过期时看到的那一个（token 未变），
  // 避免把另一个回收者刚 handoff 重建的目录删掉。
  const latestOwner = readReclaimOwner(reclaimFile);
  if ((latestOwner?.token || '') !== observedToken) return false;
  try {
    if (!removeReclaimDir(reclaimFile, observedToken)) return false;
    logger?.warn?.(`[webConsole] 已清理过期的实例锁回收标记：${reclaimFile}`);
    return true;
  } catch {
    return false;
  }
}

function acquireMutationGuard(lockFile, staleMs, graceMs, logger, options = {}) {
  const reclaimFile = `${lockFile}.reclaim`;
  const token = randomUUID();
  try {
    fs.mkdirSync(reclaimFile);
    return writeReclaimOwner(reclaimFile, token, options.processIdentity);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    if (!clearStaleReclaimDir(reclaimFile, lockFile, staleMs, graceMs, logger, options)) return '';
    try {
        fs.mkdirSync(reclaimFile);
        return writeReclaimOwner(reclaimFile, token, options.processIdentity);
    } catch (retryError) {
      if (retryError?.code === 'EEXIST') return '';
      throw retryError;
    }
  }
}

function releaseMutationGuard(reclaimFile, token) {
  try {
    removeReclaimDir(reclaimFile, token);
  } catch {
    // The lock create/release path still has O_EXCL and token checks. A stale
    // guard is safer than deleting a replacement guard or publishing unlocked.
  }
}

function reclaimAndPublish(lockFile, tempFile, observed, staleMs, graceMs, logger, processIdentity) {
  if (!canReclaim(observed, staleMs, graceMs)) return { published: false, reclaimed: false };
  const reclaimFile = `${lockFile}.reclaim`;
  const reclaimToken = acquireMutationGuard(lockFile, staleMs, graceMs, logger, { processIdentity });
  if (!reclaimToken) return { published: false, reclaimed: false };
  let reclaimed = false;
  let quarantineFile = '';
  try {
    const latest = inspectLock(lockFile);
    if (latest.state !== 'missing' && (latest.raw !== observed.raw || !canReclaim(latest, staleMs, graceMs))) {
      return { published: false, reclaimed: false };
    }
    if (readReclaimOwner(reclaimFile)?.token !== reclaimToken) return { published: false, reclaimed: false };
    if (latest.state !== 'missing') {
      // Rename the stale inode out of the namespace in one atomic operation
      // instead of unlink-then-publish. A publisher that passed the marker check
      // before this guard can only fill the gap after the rename; it can no
      // longer be mistaken for the observed lock and deleted here.
      quarantineFile = `${lockFile}.${process.pid}.${randomUUID()}.tmp`;
      try {
        fs.renameSync(lockFile, quarantineFile);
      } catch (error) {
        quarantineFile = '';
        // A concurrent release removed the observed lock. Do not touch the path
        // again: a competitor may already have published a new inode.
        if (error?.code !== 'ENOENT') throw error;
      }
      reclaimed = true;
    } else {
      reclaimed = true;
    }
    if (readReclaimOwner(reclaimFile)?.token !== reclaimToken) return { published: false, reclaimed };
    // Keep the mutation guard until our complete owner document is published.
    // Otherwise another acquirer can fill the gap and make the two publishers
    // race outside the protocol.
    const published = publishOwnerTempFile(tempFile, lockFile, logger, { guardHeld: true });
    return { published, reclaimed };
  } finally {
    if (quarantineFile) {
      try {
        fs.unlinkSync(quarantineFile);
      } catch (error) {
        logger?.warn?.(`[webConsole] 清理已回收实例锁失败：${quarantineFile}（${error.message}）`);
      }
    }
    releaseMutationGuard(reclaimFile, reclaimToken);
  }
}

function hasReclaimMarker(lockFile) {
  try {
    return fs.statSync(`${lockFile}.reclaim`).isDirectory();
  } catch {
    return false;
  }
}

function writeOwnerTempFile(lockFile, owner) {
  // The final path must never expose a partial owner document. Write and fsync a
  // unique hard-link source in the same directory, then publish it atomically.
  const tempFile = `${lockFile}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tempFile, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(owner), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    return tempFile;
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Preserve the original write/sync error. */ }
    }
    try { fs.unlinkSync(tempFile); } catch { /* Best-effort temporary-file cleanup. */ }
    throw error;
  }
}

function readDescriptorText(fd) {
  const size = Math.min(64 * 1024, Math.max(0, Number(fs.fstatSync(fd).size) || 0));
  if (size === 0) return '';
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const bytes = fs.readSync(fd, buffer, offset, size - offset, offset);
    if (bytes <= 0) break;
    offset += bytes;
  }
  return buffer.toString('utf8', 0, offset);
}

// 只修改本句柄仍指向的 inode；如果路径已经被竞争者替换，写入不会碰到新锁。
function markLockReleased(fd, owner) {
  if (fd === undefined) return false;
  let current;
  try {
    current = JSON.parse(readDescriptorText(fd));
  } catch {
    return false;
  }
  if (!current || typeof current !== 'object' || Array.isArray(current) || current.token !== owner.token) {
    return false;
  }
  const released = {
    ...current,
    releasedAt: new Date().toISOString(),
  };
  const data = Buffer.from(JSON.stringify(released), 'utf8');
  fs.ftruncateSync(fd, 0);
  let offset = 0;
  while (offset < data.length) {
    const bytes = fs.writeSync(fd, data, offset, data.length - offset, offset);
    if (bytes <= 0) throw new Error('实例锁释放标记写入不完整');
    offset += bytes;
  }
  fs.fsyncSync(fd);
  return true;
}

function removeFileIfPresent(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

const HARDLINK_FALLBACK_CODES = new Set(['EPERM', 'EACCES', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'ENOSYS']);

function writeExclOwnerTempFile(tempFile, lockFile, logger) {
  // Some supported filesystems disable hard links. wx still provides atomic
  // create-if-absent semantics; a concurrent publisher can never be overwritten.
  // The caller holds the mutation guard for the entire write so a partial final
  // file cannot be mistaken for a crashed publisher and reclaimed.
  const raw = fs.readFileSync(tempFile, 'utf8');
  let fd;
  let created = false;
  let createdStat;
  try {
    fd = fs.openSync(lockFile, 'wx', 0o600);
    created = true;
    createdStat = fs.fstatSync(fd);
    fs.writeFileSync(fd, raw, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch (syncError) {
      logger?.warn?.(`[webConsole] 实例锁降级写入 fsync 失败（继续持锁）：${syncError.message}`);
    }
    fs.closeSync(fd);
    fd = undefined;
    return true;
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Preserve the original publish error. */ }
    }
    if (error?.code === 'EEXIST') return false;
    if (created) {
      try {
        const currentStat = fs.lstatSync(lockFile);
        if (currentStat.dev === createdStat?.dev && currentStat.ino === createdStat?.ino) {
          fs.unlinkSync(lockFile);
        }
      } catch { /* Leave ambiguous replacements occupied. */ }
    }
    throw error;
  }
}

function publishOwnerTempFile(tempFile, lockFile, logger, context = {}) {
  // A hard link publishes a complete inode atomically, but it must not fill a
  // gap while another process is reclaiming/publishing under the guard.
  if (!context.guardHeld && hasReclaimMarker(lockFile)) return false;
  try {
    fs.linkSync(tempFile, lockFile);
    return true;
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    if (!HARDLINK_FALLBACK_CODES.has(error?.code)) throw error;
  }

  if (context.guardHeld) return writeExclOwnerTempFile(tempFile, lockFile, logger);
  const reclaimFile = `${lockFile}.reclaim`;
  const guardToken = acquireMutationGuard(
    lockFile,
    context.staleMs || DEFAULT_STALE_MS,
    context.reclaimGraceMs || DEFAULT_RECLAIM_GRACE_MS,
    logger,
    { allowDeadOwner: true, processIdentity: context.processIdentity },
  );
  if (!guardToken) return false;
  try {
    return writeExclOwnerTempFile(tempFile, lockFile, logger);
  } finally {
    releaseMutationGuard(reclaimFile, guardToken);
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
  const startedAt = now;
  const processIdentity = readProcessIdentity(process.pid);
  const owner = Object.freeze({
    pid: process.pid,
    hostname,
    token: randomUUID(),
    startedAt,
    heartbeatAt: now,
    ...(processIdentity.startTicks ? { processStartTicks: processIdentity.startTicks } : {}),
    ...(processIdentity.creationTime ? { processCreationTime: processIdentity.creationTime } : {}),
  });
  const lockFile = path.resolve(requestedPath);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (activeLocks.has(lockFile)) throw createLockedError(lockFile, inspectLock(lockFile), { staleMs });
  cleanupStaleOwnerTempFiles(lockFile, reclaimGraceMs, logger);

  const tempFile = writeOwnerTempFile(lockFile, owner);
  const publishContext = { staleMs, reclaimGraceMs, processIdentity };
  let fd;
  let published = false;
  try {
    published = publishOwnerTempFile(tempFile, lockFile, logger, publishContext);
    if (!published) {
      const observed = inspectLock(lockFile);
      let result;
      try {
        result = reclaimAndPublish(lockFile, tempFile, observed, staleMs, reclaimGraceMs, logger, processIdentity);
      } catch (reclaimError) {
        // 回收目录创建/删除遇到 EPERM/EBUSY 等文件系统错误时，语义仍是"目录被锁定"，
        // 不要让调用方收到无法识别的未知错误。
        throw wrapReclaimFailure(reclaimError, lockFile, observed, staleMs);
      }
      if (!result.published) {
        throw createLockedError(lockFile, inspectLock(lockFile) || observed, {
          reclaimPending: hasReclaimMarker(lockFile),
          staleMs,
        });
      }
      published = true;
      if (result.reclaimed) {
        logger?.warn?.(`[webConsole] 已回收失效实例锁：${lockFile}（PID ${observed.owner?.pid || '未知'}）`);
      }
    }

    // Reopen the published inode for heartbeat updates. Verify its owner token
    // before keeping the descriptor so a replacement can never become ours.
    fd = fs.openSync(lockFile, 'r+', 0o600);
    const publishedOwner = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (publishedOwner?.token !== owner.token) {
      throw createLockedError(lockFile, inspectLock(lockFile), {
        reclaimPending: hasReclaimMarker(lockFile),
        staleMs,
      });
    }
    removeFileIfPresent(tempFile);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Best-effort descriptor cleanup. */ }
    }
    if (published) {
      // Only remove the final path when it still carries our token. A publisher
      // that replaced us during reopen must remain untouched.
      try {
        if (inspectLock(lockFile)?.owner?.token === owner.token) fs.unlinkSync(lockFile);
      } catch { /* Leave ambiguous replacements occupied. */ }
    }
    try { removeFileIfPresent(tempFile); } catch { /* Preserve the original error. */ }
    throw error;
  }

  let released = false;
  function inspectOwnership() {
    const record = inspectLock(lockFile);
    if (record.state === 'missing') return 'missing';
    if (record.state === 'unsafe') return 'unreadable';
    if (record.state !== 'parsed') return 'mismatch';
    return record.owner?.token === owner.token ? 'owned' : 'mismatch';
  }
  function closeDescriptor() {
    if (fd === undefined) return;
    const descriptor = fd;
    fd = undefined;
    fs.closeSync(descriptor);
  }
  function closeDescriptorBestEffort() {
    try {
      closeDescriptor();
    } catch (error) {
      logger?.warn?.(`[webConsole] 释放实例锁 fd 失败：${error.message}`);
    }
  }
  function markReleasedForRecovery(reason) {
    let marked = false;
    try {
      marked = markLockReleased(fd, owner);
    } catch (error) {
      logger?.warn?.(`[webConsole] 写入实例锁释放标记失败：${lockFile}（${error.message}）`);
      return false;
    }
    if (marked) {
      logger?.warn?.(`[webConsole] 实例锁未能立即删除，已写入释放标记：${lockFile}（${reason}）`);
    } else {
      logger?.warn?.(`[webConsole] 实例锁未能立即删除，且无法写入释放标记：${lockFile}（${reason}）`);
    }
    return marked;
  }
  function loseLock(reason, { recover = false } = {}) {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    if (activeLocks.get(lockFile) === handle) activeLocks.delete(lockFile);
    // 连续 unreadable 可能只是权限/占用抖动；在关闭 fd 前把本进程仍持有的
    // inode 标记为已释放，否则恢复后同一进程会因 PID 仍存活而无法重新加锁。
    if (recover) markReleasedForRecovery(reason);
    try {
      closeDescriptor();
    } catch (error) {
      logger?.warn?.(`[webConsole] 实例锁所有权失效后关闭 fd 失败：${error.message}`);
    }
    logger?.warn?.(`[webConsole] 实例锁所有权令牌已丢失：${lockFile}（${reason}），已停止心跳并释放本进程句柄`);
    if (typeof options.onLost === 'function') {
      try {
        const result = options.onLost(reason);
        if (result && typeof result.then === 'function') {
          void Promise.resolve(result).catch(error => {
            logger?.warn?.(`[webConsole] 实例锁失锁回调失败：${error.message}`);
          });
        }
      } catch (error) {
        logger?.warn?.(`[webConsole] 实例锁失锁回调失败：${error.message}`);
      }
    }
  }
  let unreadableHeartbeats = 0;
  const heartbeat = setInterval(() => {
    const ownership = inspectOwnership();
    if (ownership === 'owned') {
      unreadableHeartbeats = 0;
      try {
        const time = new Date();
        fs.futimesSync(fd, time, time);
      } catch (error) {
        logger?.warn?.(`[webConsole] 实例锁心跳更新失败：${error.message}`);
      }
      return;
    }
    if (ownership === 'unreadable') {
      unreadableHeartbeats += 1;
      // EACCES/EBUSY 等读取失败可能只是文件系统瞬时抖动；连续三次仍无法读取
      // 才按失锁处理，避免一次临时错误触发误导性的关停回调。
      if (unreadableHeartbeats < 3) {
        logger?.warn?.(
          `[webConsole] 实例锁心跳暂时无法读取锁文件（第 ${unreadableHeartbeats}/3 次），保留锁：${lockFile}`,
        );
        return;
      }
      loseLock('心跳连续无法读取锁文件', { recover: true });
      return;
    }
    loseLock('心跳复查发现 token 不匹配或锁文件已消失');
  }, heartbeatMs);
  heartbeat.unref?.();

  const handle = {
    lockFile,
    owner,
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      if (activeLocks.get(lockFile) === handle) activeLocks.delete(lockFile);
      const ownership = inspectOwnership();
      if (ownership === 'missing' || ownership === 'mismatch') {
        closeDescriptorBestEffort();
        return;
      }
      const reclaimFile = `${lockFile}.reclaim`;
      let guardToken = '';
      try {
        guardToken = acquireMutationGuard(lockFile, staleMs, reclaimGraceMs, logger, {
          allowDeadOwner: true,
          processIdentity,
        });
      } catch (error) {
        logger?.warn?.(`[webConsole] 释放实例锁 guard 创建失败，将写入释放标记：${error.message}`);
      }
      if (!guardToken) {
        // 活跃回收者、残留 guard 或文件系统错误都不应该让同一进程永久自锁。
        // 保留 fd 指向的 inode，把释放意图写回锁内容；下一次 acquire 可立即回收。
        markReleasedForRecovery('guard 不可用');
        closeDescriptorBestEffort();
        return;
      }
      try {
        // Recheck under the same guard used by reclaim/publish. A replacement
        // publisher or reclaimer cannot slip between this check and unlink.
        const latest = inspectOwnership();
        if (latest === 'owned') {
          try {
            fs.unlinkSync(lockFile);
          } catch (error) {
            if (error?.code !== 'ENOENT') {
              logger?.warn?.(`[webConsole] 释放实例锁失败：${error.message}`);
              markReleasedForRecovery('unlink 失败');
            }
          }
        } else if (latest === 'unreadable') {
          markReleasedForRecovery('锁文件暂时不可读');
        }
      } finally {
        try {
          releaseMutationGuard(reclaimFile, guardToken);
        } finally {
          closeDescriptorBestEffort();
        }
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
