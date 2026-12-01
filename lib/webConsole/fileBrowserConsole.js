import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { createHash, randomBytes } from 'crypto';
import { Worker } from 'worker_threads';

const require = createRequire(import.meta.url);
const hljs = require('highlight.js');

function createHttpErrorFallback(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

// ZIP 的 CRC/deflate/递归遍历是同步 CPU 工作，放到 worker 避免阻塞 bot 主线程。
function runArchiveWorker(type = 'build', payload = {}, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(new URL('./fileArchiveWorker.js', import.meta.url), { type: 'module' });
    const timer = setTimeout(() => {
      const error = new Error('压缩/解压操作超时');
      error.code = 'FILE_ARCHIVE_TIMEOUT';
      finish(error);
    }, timeoutMs);
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      if (error) reject(error);
      else resolve(result);
    };
    worker.once('message', message => {
      if (!message || typeof message !== 'object') {
        finish(new Error('压缩/解压 worker 返回无效结果'));
        return;
      }
      if (message.error) {
        const error = new Error(String(message.error.message || '压缩/解压失败'));
        error.code = message.error.code || '';
        error.statusCode = Number(message.error.statusCode || 0) || undefined;
        finish(error);
        return;
      }
      finish(null, message.result);
    });
    worker.once('error', error => finish(error));
    worker.once('exit', code => {
      if (!settled) {
        const error = new Error(`压缩/解压 worker 提前退出（${code}）`);
        error.code = 'FILE_ARCHIVE_WORKER_EXITED';
        finish(error);
      }
    });
    try {
      worker.postMessage({ type, payload });
    } catch (error) {
      finish(error);
    }
  });
}

function normalizePathForComparison(value = '') {
  const normalized = path.resolve(String(value || ''));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathInsideRoot(targetPath = '', rootPath = '') {
  const normalizedTarget = normalizePathForComparison(targetPath);
  const normalizedRoot = normalizePathForComparison(rootPath);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`);
}

function getRealPathSafe(targetPath = '') {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    try {
      return fs.realpathSync(targetPath);
    } catch {
      return '';
    }
  }
}

// Windows 下 con/nul 等设备名、结尾点/空格、以及 <>:"|?* 都会导致写入失败或
// 落到非预期位置，必须在进入 resolvePath 之前就拒绝。
function isUnsafeNewEntryName(value = '') {
  const name = String(value || '');
  if (!name || name === '.' || name === '..') return true;
  if (/[\\/]/.test(name)) return true;
  if (/[\x00-\x1f\x7f]/.test(name)) return true;
  // 结尾点/空格在 Windows 会被静默裁剪或导致创建失败，跨平台统一拒绝。
  if (/[. ]$/.test(name)) return true;
  if (process.platform === 'win32') {
    if (/[<>:"|?*]/.test(name)) return true;
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(name)) return true;
  }
  return false;
}

// path.posix.join 会把 UNC 的 "//server/share" 折叠成 "/server/share"；
// 目录树和搜索结果必须保留双分隔符，否则子项会被解析到当前盘根目录。
function joinBrowserRelativePath(basePath = '', name = '') {
  const base = String(basePath || '');
  const part = String(name || '');
  const joined = base ? path.posix.join(base, part) : part;
  const normalized = joined.replace(/\\/g, '/');
  if (process.platform === 'win32' && /^\/\/[^/]/.test(base) && !/^\/\//.test(normalized)) {
    return `/${normalized}`;
  }
  return normalized;
}

// 同一目标文件的跨实例保存锁：mtime 最终复核无法和 rename 组合成真正的 CAS，
// 但所有经过本控制台的写入会先抢这个锁，避免两个插件实例互相静默覆盖。
const WRITE_LOCK_STALE_MS = 60 * 1000;
function sameFileIdentity(left, right) {
  if (!left || !right || left.dev !== right.dev) return false;
  // 部分网络盘/FUSE 文件系统把 inode 报成 0；此时只能退化为 dev 比对，
  // 调用方仍需再核对 token，避免把后来重建的锁当成自己的锁。
  if (!left.ino || !right.ino) return true;
  return left.ino === right.ino;
}
function removeOwnedLockFile(filePath, fd, token) {
  try {
    const opened = fs.fstatSync(fd);
    const current = fs.lstatSync(filePath);
    if (!current.isFile() || !sameFileIdentity(opened, current)) return;
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (content !== token) return;
    const latest = fs.lstatSync(filePath);
    if (!sameFileIdentity(opened, latest)) return;
    fs.unlinkSync(filePath);
  } catch {
    // 锁已过期被清理或目录已删除：无需再处理。
  }
}
function writeLockBusyError() {
  return createHttpErrorFallback(409, '文件正在被另一次保存操作占用，请稍后重试', 'FILE_BROWSER_WRITE_BUSY');
}
function lockOwnerIsAlive(lockPath) {
  try {
    const pid = Number(String(fs.readFileSync(lockPath, 'utf8')).trim().split('-')[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM 表示进程存在但当前用户无权发信号，仍视为存活。
      return error?.code === 'EPERM';
    }
  } catch {
    return false;
  }
}
function clearStaleReclaimGuard(reclaimPath) {
  let guardStat = null;
  try {
    guardStat = fs.lstatSync(reclaimPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    return false;
  }
  if (!guardStat.isFile() || Date.now() - guardStat.mtimeMs <= WRITE_LOCK_STALE_MS) return false;
  let guardFd = -1;
  try {
    guardFd = fs.openSync(reclaimPath, 'r');
    const token = fs.readFileSync(reclaimPath, 'utf8').trim();
    removeOwnedLockFile(reclaimPath, guardFd, token);
    return true;
  } catch {
    return false;
  } finally {
    if (guardFd >= 0) {
      try { fs.closeSync(guardFd); } catch { /* ignore */ }
    }
  }
}
function normalizeWriteLockTarget(targetPath = '') {
  const directory = path.dirname(targetPath);
  let realDirectory = directory;
  try {
    realDirectory = fs.realpathSync.native ? fs.realpathSync.native(directory) : fs.realpathSync(directory);
  } catch {
    realDirectory = path.resolve(directory);
  }
  let baseName = path.basename(targetPath);
  if (process.platform === 'win32') {
    // Windows 路径大小写不敏感：同一文件经 README.md/readme.md 访问时必须共用一把锁。
    realDirectory = realDirectory.toLowerCase();
    baseName = baseName.toLowerCase();
  }
  return path.join(realDirectory, baseName);
}
function acquireWriteLock(targetPath = '') {
  const directory = path.dirname(targetPath);
  const key = createHash('sha1').update(normalizeWriteLockTarget(targetPath)).digest('hex').slice(0, 12);
  const lockPath = path.join(directory, `.crystelf-write-${key}.lock`);
  const reclaimPath = `${lockPath}.reclaim`;
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // 过期回收期间先标记 reclaim；其他实例看到标记直接重试，不能一边回收
    // 一边被第三次创建插队。标记只存在极短时间；进程崩溃留下的旧标记可回收。
    let reclaimStat = null;
    try {
      reclaimStat = fs.lstatSync(reclaimPath);
    } catch (reclaimStatError) {
      if (reclaimStatError?.code !== 'ENOENT') throw reclaimStatError;
    }
    if (reclaimStat) {
      if (!clearStaleReclaimGuard(reclaimPath)) throw writeLockBusyError();
      continue;
    }
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, token, 'utf8');
      } catch (error) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        throw error;
      }
      return { fd, path: lockPath, token };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let staleStat = null;
      try {
        staleStat = fs.lstatSync(lockPath);
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
        throw statError;
      }
      if (!staleStat.isFile()
        || Date.now() - staleStat.mtimeMs <= WRITE_LOCK_STALE_MS
        || lockOwnerIsAlive(lockPath)) {
        throw writeLockBusyError();
      }

      // 回收也必须互斥：先抢占 reclaim 文件，抢不到说明另一个实例正在回收。
      let reclaimFd = -1;
      try {
        reclaimFd = fs.openSync(reclaimPath, 'wx', 0o600);
        fs.writeFileSync(reclaimFd, token, 'utf8');
      } catch (reclaimError) {
        if (reclaimFd >= 0) {
          try { fs.closeSync(reclaimFd); } catch { /* ignore */ }
        }
        if (reclaimError?.code === 'EEXIST') throw writeLockBusyError();
        throw reclaimError;
      }
      try {
        // 拿到 reclaim 后重新检查锁：它可能刚被另一个实例替换成新的活锁。
        let latest = null;
        try {
          latest = fs.lstatSync(lockPath);
        } catch (statError) {
          if (statError?.code !== 'ENOENT') throw statError;
        }
        if (latest && (!latest.isFile()
          || Date.now() - latest.mtimeMs <= WRITE_LOCK_STALE_MS
          || lockOwnerIsAlive(lockPath))) {
          throw writeLockBusyError();
        }
        if (latest) {
          fs.unlinkSync(lockPath);
        }
      } finally {
        removeOwnedLockFile(reclaimPath, reclaimFd, token);
        try { fs.closeSync(reclaimFd); } catch { /* ignore */ }
      }
    }
  }
  throw writeLockBusyError();
}
function releaseWriteLock(lock = null) {
  if (!lock) return;
  // 先确认路径仍指向我们打开的 inode，再比对 token；否则过期回收后，
  // 旧持有者可能把另一个实例刚重建的锁删掉。
  removeOwnedLockFile(lock.path, lock.fd, lock.token);
  try { fs.closeSync(lock.fd); } catch { /* ignore */ }
}
function withWriteLock(targetPath, callback) {
  const lock = acquireWriteLock(targetPath);
  try {
    return callback();
  } finally {
    releaseWriteLock(lock);
  }
}

// 同目录临时文件 + fsync + rename：写入过程中崩溃不会留下被截断的正文文件。
// 目录 fsync 在 Windows 上通常不可用，失败时忽略（rename 本身已保证原子可见性）。
function writeFileAtomicSync(targetPath, data, mode = 0o666, expected = {}) {
  const directory = path.dirname(targetPath);
  const lock = acquireWriteLock(targetPath);
  let tempPath = '';
  let fd = -1;
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      tempPath = path.join(directory, `.crystelf-write-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
      try {
        fd = fs.openSync(tempPath, 'wx', mode);
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        tempPath = '';
      }
    }
    if (fd < 0) throw new Error('无法创建临时文件');
    fs.writeFileSync(fd, data, typeof data === 'string' ? 'utf8' : undefined);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    // rename 前最后一次复核：缩小 mtime 检查与实际替换之间的竞态窗口。
    const expectedMtimeMs = Number(expected?.mtimeMs || 0);
    if (Number.isFinite(expectedMtimeMs) && expectedMtimeMs > 0) {
      let currentStat = null;
      try {
        currentStat = fs.statSync(targetPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      const expectedSize = Number(expected?.size);
      const changed = !currentStat
        || Math.abs(Number(currentStat.mtimeMs || 0) - expectedMtimeMs) > 1
        || (Number.isFinite(expectedSize) && currentStat.size !== expectedSize);
      if (changed) {
        throw createHttpErrorFallback(409, '文件已被其他修改，请刷新后确认差异再决定是否覆盖', 'FILE_BROWSER_WRITE_CONFLICT');
      }
    }
    fs.renameSync(tempPath, targetPath);
    tempPath = '';
    try {
      const directoryFd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    } catch {
      // 部分平台/文件系统不支持对目录 fsync。
    }
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (tempPath) {
      try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
    }
    releaseWriteLock(lock);
  }
}

// 有界读取：以打开后的 fstat 大小为准，文件在 stat 后增长也不会整份读入内存。
function readFileBytesLimitedSync(filePath, maxBytes) {
  const limit = Math.max(0, Number(maxBytes) || 0);
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) {
      const error = createHttpErrorFallback(413, '文件超过读取大小上限', 'FILE_BROWSER_FILE_TOO_LARGE');
      throw error;
    }
    const buffer = Buffer.alloc(Number(stat.size || 0));
    let offset = 0;
    while (offset < buffer.length) {
      const bytes = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (bytes <= 0) break;
      offset += bytes;
    }
    return offset === buffer.length ? buffer : buffer.subarray(0, offset);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// 独占创建（O_EXCL）：并发请求不能互相覆盖，失败时清理自己写出的半成品。
function createFileExclusiveSync(targetPath, data, mode = 0o666) {
  return withWriteLock(targetPath, () => {
    let fd = -1;
    let created = false;
    try {
      fd = fs.openSync(targetPath, 'wx', mode);
      created = true;
      fs.writeFileSync(fd, data, typeof data === 'string' ? 'utf8' : undefined);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = -1;
    } catch (error) {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (created) {
        try { fs.unlinkSync(targetPath); } catch { /* ignore */ }
      }
      throw error;
    }
  });
}

// 异步读取 + fstat + 上限校验：stat 与 readFile 之间文件被替换或增长时不会无界读入。
async function readFileBytesLimitedAsync(filePath, maxBytes) {
  const limit = Math.max(0, Number(maxBytes) || 0);
  let handle = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) return null;
    const buffer = Buffer.alloc(Number(stat.size) || 0);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    // fstat 之后文件可能被追加：多读 1 字节即可判定已超出快照大小。
    const probe = Buffer.alloc(1);
    const { bytesRead: extraBytes } = await handle.read(probe, 0, 1, offset);
    if (extraBytes > 0) return null;
    return buffer.subarray(0, offset);
  } finally {
    try { await handle?.close(); } catch { /* ignore */ }
  }
}

// 独占复制并限制实际读取量：源文件在 stat 后增长也不能复制超过上限。
function copyFileLimitedSync(sourcePath, targetPath, maxBytes, mode = 0o666) {
  return withWriteLock(targetPath, () => {
    const limit = Math.max(0, Number(maxBytes) || 0);
    let sourceFd = -1;
    let targetFd = -1;
    let created = false;
    try {
      sourceFd = fs.openSync(sourcePath, 'r');
      const stat = fs.fstatSync(sourceFd);
      if (!stat.isFile() || stat.size > limit) {
        const error = new Error('文件超过复制大小上限');
        error.statusCode = 413;
        error.code = 'FILE_BROWSER_FILE_TOO_LARGE';
        throw error;
      }
      targetFd = fs.openSync(targetPath, 'wx', mode);
      created = true;
      const buffer = Buffer.alloc(64 * 1024);
      let copied = 0;
      while (true) {
        const bytes = fs.readSync(sourceFd, buffer, 0, buffer.length, copied);
        if (bytes <= 0) break;
        copied += bytes;
        if (copied > limit) {
          const error = new Error('文件超过复制大小上限');
          error.statusCode = 413;
          error.code = 'FILE_BROWSER_FILE_TOO_LARGE';
          throw error;
        }
        let written = 0;
        while (written < bytes) {
          const count = fs.writeSync(targetFd, buffer, written, bytes - written);
          if (count <= 0) throw new Error('复制文件时没有进展');
          written += count;
        }
      }
      fs.fsyncSync(targetFd);
      fs.closeSync(targetFd);
      targetFd = -1;
    } catch (error) {
      if (sourceFd >= 0) {
        try { fs.closeSync(sourceFd); } catch { /* ignore */ }
        sourceFd = -1;
      }
      if (targetFd >= 0) {
        try { fs.closeSync(targetFd); } catch { /* ignore */ }
        targetFd = -1;
      }
      if (created) {
        try { fs.unlinkSync(targetPath); } catch { /* ignore */ }
      }
      throw error;
    } finally {
      if (sourceFd >= 0) {
        try { fs.closeSync(sourceFd); } catch { /* ignore */ }
      }
      if (targetFd >= 0) {
        try { fs.closeSync(targetFd); } catch { /* ignore */ }
      }
    }
  });
}

// 重命名不能依赖“先检查再 rename”：POSIX rename 会覆盖竞态中新建的目标。
// 普通文件用硬链接原子占位（目标已存在时 link 必然 EEXIST），目录再复核一次。
function renameNoOverwriteSync(sourcePath, targetPath, sourceStat = null) {
  if (sourceStat?.isFile?.()) {
    try {
      fs.linkSync(sourcePath, targetPath);
      try {
        fs.unlinkSync(sourcePath);
      } catch (error) {
        try { fs.unlinkSync(targetPath); } catch { /* ignore */ }
        throw error;
      }
      return;
    } catch (error) {
      if (error?.code === 'EEXIST') throw error;
      if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'].includes(error?.code)) throw error;
      // 跨设备或文件系统不支持硬链接：独占复制后再删源，仍不覆盖目标。
      // 复制量以 rename 前的 fstat 大小为上限，源文件在复制期间被追加也不会无界读取。
      copyFileLimitedSync(sourcePath, targetPath, Math.max(0, Number(sourceStat.size) || 0), Number(sourceStat.mode) & 0o777);
      try {
        fs.unlinkSync(sourcePath);
      } catch (unlinkError) {
        try { fs.unlinkSync(targetPath); } catch { /* ignore */ }
        throw unlinkError;
      }
      return;
    }
  }
  // 目录不能只做 lstat 再 rename：POSIX rename 会静默覆盖竞态中出现的空目录。
  // 先 mkdir 独占占位（EEXIST 就是可靠的目标已存在信号），再让 rename 覆盖自己的空占位。
  try {
    fs.mkdirSync(targetPath);
  } catch (error) {
    if (error?.code === 'EEXIST') throw error;
    throw error;
  }
  try {
    fs.renameSync(sourcePath, targetPath);
  } catch (error) {
    // 清理自己创建的占位；若占位已被他人替换，rmdir 会失败，不会误删非空目录。
    try { fs.rmdirSync(targetPath); } catch { /* ignore */ }
    // Windows 上 rename 通常不能覆盖已存在的目录：删除自己的占位后重试一次。
    // 若此时目标再次被别人创建，rename 同样会失败而不是覆盖。
    if (process.platform === 'win32' && ['EPERM', 'EEXIST', 'EACCES', 'ENOTEMPTY'].includes(error?.code)) {
      fs.renameSync(sourcePath, targetPath);
      return;
    }
    throw error;
  }
}

function findNearestExistingParent(targetPath = '') {
  let current = path.resolve(String(targetPath || '.'));
  while (current) {
    if (fs.existsSync(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (!parent || parent === current) {
      return '';
    }
    current = parent;
  }
  return '';
}

export function createFileBrowserConsole(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const blockedNames = options.blockedNames || new Set(['.git', 'node_modules', 'temp']);
  const maxFileBytes = Number(options.maxFileBytes || 2 * 1024 * 1024);
  const maxUploadBytes = Number(options.maxUploadBytes || 30 * 1024 * 1024);
  const maxDirectoryEntries = Number(options.maxDirectoryEntries || 500);
  const maxDirectoryScanEntries = Number(options.maxDirectoryScanEntries || Math.max(maxDirectoryEntries * 20, 2000));
  const maxSearchResults = Number(options.maxSearchResults || 120);
  const maxSearchPreviewLength = Number(options.maxSearchPreviewLength || 180);
  const textExtensions = options.textExtensions || new Set([
    '.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.html', '.css', '.yml', '.yaml', '.toml',
    '.ini', '.conf', '.sh', '.ps1', '.py', '.ts', '.tsx', '.jsx', '.vue', '.sql', '.log',
    '.env', '.gitignore', '.editorconfig', '.prettierrc', '.eslintrc',
  ]);
  const createHttpError = typeof options.createHttpError === 'function' ? options.createHttpError : createHttpErrorFallback;
  const runtimeUserName = (() => {
    try {
      return os.userInfo().username || '';
    } catch {
      return '';
    }
  })();
  let userNameMap = null;
  let groupNameMap = null;

  function readUnixNameMap(filePath = '') {
    if (process.platform === 'win32') {
      return new Map();
    }
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      return new Map(content
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => line.split(':'))
        .filter(parts => parts.length >= 3 && /^\d+$/.test(parts[2]))
        .map(parts => [Number(parts[2]), parts[0]]));
    } catch {
      return new Map();
    }
  }

  function getUserName(uid) {
    if (process.platform === 'win32') {
      return runtimeUserName;
    }
    if (!userNameMap) {
      userNameMap = readUnixNameMap('/etc/passwd');
    }
    return userNameMap.get(Number(uid)) || '';
  }

  function getGroupName(gid) {
    if (process.platform === 'win32') {
      return '';
    }
    if (!groupNameMap) {
      groupNameMap = readUnixNameMap('/etc/group');
    }
    return groupNameMap.get(Number(gid)) || '';
  }

  function formatMode(stat = null) {
    const mode = Number(stat?.mode);
    if (!Number.isFinite(mode)) {
      return '-';
    }
    return (mode & 0o777).toString(8).padStart(3, '0');
  }

  function formatOwner(stat = null) {
    const uid = Number(stat?.uid);
    if (process.platform === 'win32') {
      return runtimeUserName || '-';
    }
    if (!Number.isFinite(uid)) {
      return '-';
    }
    const userName = getUserName(uid);
    return userName ? `${userName} (${uid})` : String(uid);
  }

  function formatGroup(stat = null) {
    const gid = Number(stat?.gid);
    if (process.platform === 'win32') {
      return '-';
    }
    if (!Number.isFinite(gid)) {
      return '-';
    }
    const groupName = getGroupName(gid);
    return groupName ? `${groupName} (${gid})` : String(gid);
  }

  function buildStatMetadata(stat = null) {
    const rawMode = Number(stat?.mode);
    return {
      permission: formatMode(stat),
      modeOctal: Number.isFinite(rawMode) ? (rawMode & 0o777).toString(8).padStart(3, '0') : '',
      owner: formatOwner(stat),
      group: formatGroup(stat),
    };
  }

  function isRootRelativePath(value = '') {
    const normalized = String(value || '').replace(/\\/g, '/');
    if (!normalized || normalized === '/') return true;
    // Windows 盘符根（C:/、D:）以及 UNC 的 server/share 根同样不能整体修改。
    if (process.platform === 'win32' && /^[A-Za-z]:\/?$/.test(normalized)) return true;
    if (normalized.startsWith('//')) {
      return normalized.slice(2).split('/').filter(Boolean).length <= 2;
    }
    return false;
  }

  // 修改权限（chmod）：仅允许 3 位或带前导 0 的 4 位八进制，拒绝 SUID/SGID/sticky。
  function setNodeMode(payload = {}) {
    const target = resolvePath(payload?.path);
    if (isRootRelativePath(target.relativePath)) {
      throw createHttpError(403, '根目录不允许修改权限', 'FILE_BROWSER_ROOT_CHMOD_FORBIDDEN');
    }
    const rawMode = String(payload?.mode || '').trim();
    if (!/^(?:[0-7]{3}|0[0-7]{3})$/.test(rawMode)) {
      throw createHttpError(400, '权限格式无效（应为 3 位八进制或 0 开头的 4 位八进制，如 644、0644）', 'FILE_BROWSER_MODE_INVALID');
    }
    if (!target.stat) {
      throw createHttpError(404, '目标不存在', 'FILE_BROWSER_TARGET_MISSING');
    }
    fs.chmodSync(target.absolutePath, parseInt(rawMode, 8));
    return buildNodePayload(target.relativePath);
  }

  function ensurePathResolvedWithinRoot(targetPath = '', rootPath = '', pathOptions = {}) {
    const allowMissing = pathOptions.allowMissing === true;
    const rootRealPath = getRealPathSafe(rootPath) || path.resolve(rootPath);
    const probePath = fs.existsSync(targetPath)
      ? path.resolve(targetPath)
      : allowMissing
        ? findNearestExistingParent(targetPath)
        : '';
    const resolvedProbePath = probePath
      ? (getRealPathSafe(probePath) || path.resolve(probePath))
      : path.resolve(targetPath);

    if (!isPathInsideRoot(resolvedProbePath, rootRealPath)) {
      throw createHttpError(400, '文件路径越界', 'FILE_BROWSER_PATH_OUT_OF_RANGE');
    }

    return {
      rootRealPath,
      resolvedProbePath,
    };
  }

  function normalizeRelativePath(value = '') {
    // 控制台有口令保护：支持绝对路径与 .. 回溯，浏览范围不再限制在根目录内
    const original = String(value || '').trim();
    if (process.platform === 'win32' && /^[\\/]{2}[^\\/]/.test(original)) {
      // UNC 路径必须保留开头的双分隔符；先转成 posix 形式会被折叠成单斜杠，
      // 随后 path.resolve 会把 \\server\share 错误地拼到当前盘根下。
      return path.win32.normalize(original.replace(/\//g, '\\')).replace(/\\/g, '/');
    }
    const raw = original.replace(/\\/g, '/');
    if (raw.startsWith('/')) {
      const normalizedAbsolute = path.posix.normalize(raw);
      return normalizedAbsolute === '' ? '/' : normalizedAbsolute;
    }
    const normalized = path.posix.normalize(`/${raw}`).replace(/^\/+/, '');
    if (!normalized || normalized === '.') {
      return '';
    }
    return normalized;
  }

  function isBlockedSegment(segment = '') {
    const value = String(segment || '').trim().toLowerCase();
    if (!value) return false;
    if (blockedNames.has(value)) return true;
    return value.startsWith('.');
  }

  function resolvePath(value = '', pathOptions = {}) {
    const normalizedRelativePath = normalizeRelativePath(value);
    const segments = normalizedRelativePath.split('/').filter(Boolean);
    if (segments.some(segment => isBlockedSegment(segment))) {
      throw createHttpError(403, '当前路径不允许在网页控制台中访问', 'FILE_BROWSER_PATH_BLOCKED');
    }

    // 裸根路径 '/'：固定到文件系统根（Windows 下为当前盘根）
    const absolutePath = normalizedRelativePath === '/'
      ? path.parse(process.cwd()).root
      : path.resolve(normalizedRelativePath || '.');

    const allowMissing = pathOptions.allowMissing === true;
    const expectedType = pathOptions.expectedType || 'any';
    let stat = null;


    if (fs.existsSync(absolutePath)) {
      stat = fs.statSync(absolutePath);
    } else if (!allowMissing) {
      throw createHttpError(404, '目标文件不存在', 'FILE_BROWSER_TARGET_NOT_FOUND');
    }

    if (stat) {
      if (expectedType === 'directory' && !stat.isDirectory()) {
        throw createHttpError(400, '目标不是目录', 'FILE_BROWSER_TARGET_NOT_DIRECTORY');
      }
      if (expectedType === 'file' && !stat.isFile()) {
        throw createHttpError(400, '目标不是文件', 'FILE_BROWSER_TARGET_NOT_FILE');
      }
    }

    return {
      rootDir,
      relativePath: normalizedRelativePath,
      absolutePath,
      stat,
    };
  }

  function getDisplayName(relativePath = '') {
    if (!relativePath || relativePath === '/' || (process.platform === 'win32' && /^[A-Za-z]:\/?$/.test(relativePath))) {
      return path.basename(rootDir) || rootDir;
    }
    return path.basename(relativePath);
  }

  function escapeHtml(value = '') {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isLikelyTextFile(filePath = '', buffer = null) {
    const baseName = path.basename(filePath);
    const extension = path.extname(filePath).toLowerCase();
    if (textExtensions.has(extension) || textExtensions.has(baseName.toLowerCase())) {
      return true;
    }
    if (!buffer) {
      return extension === '';
    }
    return !buffer.includes(0);
  }

  function getHighlightLanguage(filePath = '') {
    const extension = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath).toLowerCase();
    const languageMap = {
      '.js': 'javascript',
      '.mjs': 'javascript',
      '.cjs': 'javascript',
      '.json': 'json',
      '.md': 'markdown',
      '.html': 'xml',
      '.css': 'css',
      '.yml': 'yaml',
      '.yaml': 'yaml',
      '.toml': 'toml',
      '.ini': 'ini',
      '.conf': 'ini',
      '.sh': 'bash',
      '.ps1': 'powershell',
      '.py': 'python',
      '.ts': 'typescript',
      '.tsx': 'typescript',
      '.jsx': 'javascript',
      '.vue': 'xml',
      '.sql': 'sql',
      '.log': 'plaintext',
      '.txt': 'plaintext',
      '.env': 'bash',
    };
    const baseNameLanguageMap = {
      '.gitignore': 'plaintext',
      '.editorconfig': 'ini',
      '.prettierrc': 'json',
      '.eslintrc': 'json',
    };
    return languageMap[extension] || baseNameLanguageMap[baseName] || '';
  }

  function buildHighlightPayload(payload = {}) {
    const requestedPath = typeof payload?.path === 'string' ? payload.path : '';
    const hasInlineContent = typeof payload?.content === 'string';
    const target = resolvePath(requestedPath, { expectedType: 'file' });
    let content = '';

    if (hasInlineContent) {
      content = payload.content;
    } else {
      if (Number(target.stat?.size || 0) > maxFileBytes) {
        throw createHttpError(413, `文件过大，仅支持读取不超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB 的文本文件`, 'FILE_BROWSER_FILE_TOO_LARGE');
      }
      content = readFileBytesLimitedSync(target.absolutePath, maxFileBytes).toString('utf8');
    }

    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) {
      throw createHttpError(413, `文件过大，仅支持预览不超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB 的文本文件`, 'FILE_BROWSER_FILE_TOO_LARGE');
    }
    if (!isLikelyTextFile(target.relativePath, Buffer.from(content, 'utf8'))) {
      throw createHttpError(415, '仅支持预览文本文件', 'FILE_BROWSER_UNSUPPORTED_FILE_TYPE');
    }

    const preferredLanguage = getHighlightLanguage(target.relativePath);
    // 前端可在“语言”菜单里强制指定高亮语言（auto = 按扩展名/自动检测）
    const requestedLanguage = typeof payload?.language === 'string' ? payload.language.trim().toLowerCase() : '';
    const overrideLanguage = requestedLanguage && requestedLanguage !== 'auto' && hljs.getLanguage(requestedLanguage)
      ? requestedLanguage
      : '';
    const useLanguage = overrideLanguage || preferredLanguage;
    let highlightResult = null;
    try {
      if (useLanguage && hljs.getLanguage(useLanguage)) {
        highlightResult = hljs.highlight(content, {
          language: useLanguage,
          ignoreIllegals: true,
        });
      } else {
        highlightResult = hljs.highlightAuto(content);
      }
    } catch {
      highlightResult = {
        value: escapeHtml(content),
        language: useLanguage || '',
      };
    }

    return {
      success: true,
      preview: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        language: useLanguage || '',
        detectedLanguage: String(highlightResult?.language || preferredLanguage || 'plaintext'),
        lineCount: content ? content.split(/\r?\n/).length : 1,
        byteLength: Buffer.byteLength(content, 'utf8'),
        html: String(highlightResult?.value || '').replace(/\r\n?/g, '\n'),
        generatedAt: Date.now(),
      },
    };
  }

  function buildTreePayload(pathValue = '') {
    const target = resolvePath(pathValue, { expectedType: 'directory' });
    // 流式读取目录，最多保留 maxDirectoryEntries 个条目；避免超大目录先把
    // 全部 Dirent 读进数组。
    const rawEntries = [];
    let scannedEntries = 0;
    let truncated = false;
    let dirHandle = null;
    try {
      dirHandle = fs.opendirSync(target.absolutePath);
      let entry;
      while ((entry = dirHandle.readSync())) {
        scannedEntries += 1;
        // 总量预算独立于保留数：大量隐藏/黑名单条目也不会被整目录枚举。
        if (scannedEntries > maxDirectoryScanEntries) {
          truncated = true;
          break;
        }
        if (isBlockedSegment(entry.name)) continue;
        if (rawEntries.length >= maxDirectoryEntries) {
          truncated = true;
          break;
        }
        rawEntries.push(entry);
      }
    } finally {
      try { dirHandle?.closeSync?.(); } catch { /* ignore */ }
    }
    const entries = rawEntries
      .map(item => {
        const relativePath = joinBrowserRelativePath(target.relativePath, item.name);
        const absolutePath = path.join(target.absolutePath, item.name);
        let stat = null;
        try {
          stat = fs.statSync(absolutePath);
        } catch {
          // 系统保护条目不可 stat：跳过，不让整个目录列表失败
          return null;
        }
        return {
          name: item.name,
          path: relativePath,
          type: stat.isDirectory() ? 'directory' : 'file',
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          editable: stat.isFile() ? isLikelyTextFile(relativePath) : false,
          ...buildStatMetadata(stat),
        };
      })
      .filter(Boolean)
      .sort((left, right) => {
        if (left.type !== right.type) {
          return left.type === 'directory' ? -1 : 1;
        }
        return left.name.localeCompare(right.name, 'zh-CN');
      });

    return {
      success: true,
      root: {
        path: '',
        name: path.basename(rootDir) || rootDir,
      },
      current: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        type: 'directory',
        size: Number(target.stat?.size || 0),
        mtimeMs: Number(target.stat?.mtimeMs || 0),
        ...buildStatMetadata(target.stat),
      },
      entries,
      truncated,
      scannedEntries,
    };
  }

  function readFile(pathValue = '') {
    const target = resolvePath(pathValue, { expectedType: 'file' });
    if (Number(target.stat?.size || 0) > maxFileBytes) {
      throw createHttpError(413, `文件过大，仅支持读取不超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB 的文本文件`, 'FILE_BROWSER_FILE_TOO_LARGE');
    }

    const buffer = readFileBytesLimitedSync(target.absolutePath, maxFileBytes);
    if (!isLikelyTextFile(target.relativePath, buffer)) {
      throw createHttpError(415, '仅支持读取文本文件', 'FILE_BROWSER_UNSUPPORTED_FILE_TYPE');
    }

    const content = buffer.toString('utf8');
    return {
      success: true,
      file: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        size: buffer.length,
        mtimeMs: Number(target.stat?.mtimeMs || 0),
        content,
        editable: true,
        ...buildStatMetadata(target.stat),
      },
    };
  }

  function writeFile(payload = {}) {
    const pathValue = payload?.path;
    const content = typeof payload?.content === 'string' ? payload.content : '';
    const expectedMtimeMs = Number(payload?.expectedMtimeMs || 0);
    const forceOverwrite = payload?.forceOverwrite === true;
    const target = resolvePath(pathValue, { expectedType: 'file' });
    if (!isLikelyTextFile(target.relativePath)) {
      throw createHttpError(415, '仅支持保存文本文件', 'FILE_BROWSER_UNSUPPORTED_FILE_TYPE');
    }
    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) {
      throw createHttpError(413, `文件过大，仅支持保存不超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB 的文本文件`, 'FILE_BROWSER_FILE_TOO_LARGE');
    }

    if (!forceOverwrite && Number.isFinite(expectedMtimeMs) && expectedMtimeMs > 0) {
      const currentStat = fs.statSync(target.absolutePath);
      const currentMtimeMs = Number(currentStat.mtimeMs || 0);
      if (Math.abs(currentMtimeMs - expectedMtimeMs) > 1) {
        if (Number(currentStat.size || 0) > maxFileBytes) {
          const conflictError = createHttpError(409, '文件已被其他修改且超过可比较大小，请刷新后确认差异再决定是否覆盖', 'FILE_BROWSER_WRITE_CONFLICT');
          conflictError.details = {
            conflict: {
              path: target.relativePath,
              expectedMtimeMs,
              actualMtimeMs: currentMtimeMs,
              currentContent: '',
              truncated: true,
              file: {
                path: target.relativePath,
                name: getDisplayName(target.relativePath),
                size: Number(currentStat.size || 0),
                mtimeMs: currentMtimeMs,
                editable: true,
                ...buildStatMetadata(currentStat),
              },
            },
          };
          throw conflictError;
        }
        let currentBuffer;
        try {
          currentBuffer = readFileBytesLimitedSync(target.absolutePath, maxFileBytes);
        } catch (error) {
          if (error?.code !== 'FILE_BROWSER_FILE_TOO_LARGE') throw error;
          const conflictError = createHttpError(409, '文件已被其他修改且超过可比较大小，请刷新后确认差异再决定是否覆盖', 'FILE_BROWSER_WRITE_CONFLICT');
          conflictError.details = {
            conflict: {
              path: target.relativePath,
              expectedMtimeMs,
              actualMtimeMs: currentMtimeMs,
              currentContent: '',
              truncated: true,
              file: {
                path: target.relativePath,
                name: getDisplayName(target.relativePath),
                size: Number(currentStat.size || 0),
                mtimeMs: currentMtimeMs,
                editable: true,
                ...buildStatMetadata(currentStat),
              },
            },
          };
          throw conflictError;
        }
        if (!isLikelyTextFile(target.relativePath, currentBuffer)) {
          throw createHttpError(415, '仅支持保存文本文件', 'FILE_BROWSER_UNSUPPORTED_FILE_TYPE');
        }
        const currentContent = currentBuffer.toString('utf8');
        if (currentContent !== content) {
          const conflictError = createHttpError(409, '文件已被其他修改，请刷新后确认差异再决定是否覆盖', 'FILE_BROWSER_WRITE_CONFLICT');
          conflictError.details = {
            conflict: {
              path: target.relativePath,
              expectedMtimeMs,
              actualMtimeMs: currentMtimeMs,
              currentContent,
              file: {
                path: target.relativePath,
                name: getDisplayName(target.relativePath),
                size: currentBuffer.length,
                mtimeMs: currentMtimeMs,
                editable: true,
                ...buildStatMetadata(currentStat),
              },
            },
          };
          throw conflictError;
        }

        return {
          success: true,
          file: {
            path: target.relativePath,
            name: getDisplayName(target.relativePath),
            size: currentBuffer.length,
            mtimeMs: currentMtimeMs,
            editable: true,
            ...buildStatMetadata(currentStat),
          },
        };
      }
    }

    const expectedSnapshot = !forceOverwrite && expectedMtimeMs > 0
      ? { mtimeMs: expectedMtimeMs, size: Number(target.stat?.size) }
      : {};
    writeFileAtomicSync(target.absolutePath, content, Number(target.stat?.mode) & 0o777, expectedSnapshot);
    const nextStat = fs.statSync(target.absolutePath);
    return {
      success: true,
      file: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        size: nextStat.size,
        mtimeMs: Number(nextStat.mtimeMs || 0),
        editable: true,
        ...buildStatMetadata(nextStat),
      },
    };
  }

  function createFile(payload = {}) {
    const pathValue = payload?.path;
    const content = typeof payload?.content === 'string' ? payload.content : '';
    const target = resolvePath(pathValue, { allowMissing: true });
    if (!target.relativePath) {
      throw createHttpError(400, '目标文件路径不能为空', 'FILE_BROWSER_TARGET_EMPTY');
    }
    if (isUnsafeNewEntryName(path.basename(target.relativePath))) {
      throw createHttpError(400, '文件名不合法', 'FILE_BROWSER_TARGET_NAME_INVALID');
    }
    if (target.stat) {
      throw createHttpError(409, '目标文件已存在', 'FILE_BROWSER_TARGET_EXISTS');
    }
    if (!isLikelyTextFile(target.relativePath, Buffer.from(content, 'utf8'))) {
      throw createHttpError(415, '仅支持创建文本文件', 'FILE_BROWSER_UNSUPPORTED_FILE_TYPE');
    }
    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) {
      throw createHttpError(413, `文件过大，仅支持创建不超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB 的文本文件`, 'FILE_BROWSER_FILE_TOO_LARGE');
    }

    const parentRelativePath = path.posix.dirname(target.relativePath).replace(/^\.$/, '');
    resolvePath(parentRelativePath, { expectedType: 'directory' });
    try {
      createFileExclusiveSync(target.absolutePath, content);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw createHttpError(409, '目标文件已存在', 'FILE_BROWSER_TARGET_EXISTS');
      }
      throw error;
    }
    const stat = fs.statSync(target.absolutePath);
    return {
      success: true,
      file: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        size: stat.size,
        mtimeMs: Number(stat.mtimeMs || 0),
        editable: true,
        created: true,
        ...buildStatMetadata(stat),
      },
    };
  }

  function uploadFile(payload = {}) {
    const dirValue = payload?.dir;
    const rawName = String(payload?.name || '').trim();
    const data = Buffer.isBuffer(payload?.data) ? payload.data : null;
    const overwrite = payload?.overwrite === true;

    if (!data || data.length === 0) {
      throw createHttpError(400, '上传内容为空', 'FILE_BROWSER_UPLOAD_EMPTY');
    }
    if (isUnsafeNewEntryName(rawName)) {
      throw createHttpError(400, '文件名不合法', 'FILE_BROWSER_UPLOAD_NAME_INVALID');
    }
    if (data.length > maxUploadBytes) {
      throw createHttpError(413, `文件过大，仅支持上传不超过 ${Math.round(maxUploadBytes / 1024 / 1024)}MB 的文件`, 'FILE_BROWSER_FILE_TOO_LARGE');
    }

    const dirTarget = resolvePath(dirValue, { expectedType: 'directory' });
    const target = resolvePath(joinBrowserRelativePath(dirTarget.relativePath, rawName), { allowMissing: true });
    if (target.stat) {
      if (!target.stat.isFile()) {
        throw createHttpError(400, '同名目标不是文件', 'FILE_BROWSER_TARGET_NOT_FILE');
      }
      if (!overwrite) {
        throw createHttpError(409, '目标文件已存在', 'FILE_BROWSER_TARGET_EXISTS');
      }
      writeFileAtomicSync(target.absolutePath, data, Number(target.stat.mode) & 0o777);
    } else {
      try {
        createFileExclusiveSync(target.absolutePath, data);
      } catch (error) {
        if (error?.code === 'EEXIST') {
          throw createHttpError(409, '目标文件已存在', 'FILE_BROWSER_TARGET_EXISTS');
        }
        throw error;
      }
    }
    const stat = fs.statSync(target.absolutePath);
    return {
      success: true,
      file: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        size: stat.size,
        mtimeMs: Number(stat.mtimeMs || 0),
        editable: isLikelyTextFile(target.relativePath, data),
        uploaded: true,
        ...buildStatMetadata(stat),
      },
    };
  }

  function buildNodePayload(pathValue = '') {
    const target = resolvePath(pathValue);
    const isDirectory = target.stat?.isDirectory?.() === true;
    const isFile = target.stat?.isFile?.() === true;
    return {
      success: true,
      node: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        type: isDirectory ? 'directory' : isFile ? 'file' : 'other',
        size: Number(target.stat?.size || 0),
        mtimeMs: Number(target.stat?.mtimeMs || 0),
        editable: isFile ? isLikelyTextFile(target.relativePath) : false,
        ...buildStatMetadata(target.stat),
      },
    };
  }

  function createDirectory(payload = {}) {
    const pathValue = payload?.path;
    const target = resolvePath(pathValue, { allowMissing: true });
    if (!target.relativePath) {
      throw createHttpError(400, '目标目录路径不能为空', 'FILE_BROWSER_TARGET_EMPTY');
    }
    if (isUnsafeNewEntryName(path.basename(target.relativePath))) {
      throw createHttpError(400, '目录名不合法', 'FILE_BROWSER_TARGET_NAME_INVALID');
    }
    if (target.stat) {
      throw createHttpError(409, '目标目录已存在', 'FILE_BROWSER_TARGET_EXISTS');
    }
    fs.mkdirSync(target.absolutePath, { recursive: true });
    const stat = fs.statSync(target.absolutePath);
    return {
      success: true,
      directory: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        type: 'directory',
        size: Number(stat.size || 0),
        mtimeMs: Number(stat.mtimeMs || 0),
        created: true,
        ...buildStatMetadata(stat),
      },
    };
  }

  function renameNode(payload = {}) {
    const sourcePath = payload?.sourcePath;
    const targetPath = payload?.targetPath;
    const source = resolvePath(sourcePath);
    if (isRootRelativePath(source.relativePath)) {
      throw createHttpError(400, '根目录不允许重命名', 'FILE_BROWSER_ROOT_RENAME_FORBIDDEN');
    }

    const target = resolvePath(targetPath, { allowMissing: true });
    if (!target.relativePath) {
      throw createHttpError(400, '目标路径不能为空', 'FILE_BROWSER_TARGET_EMPTY');
    }
    if (isUnsafeNewEntryName(path.basename(target.relativePath))) {
      throw createHttpError(400, '目标文件名不合法', 'FILE_BROWSER_TARGET_NAME_INVALID');
    }
    if (target.stat) {
      throw createHttpError(409, '目标路径已存在', 'FILE_BROWSER_TARGET_EXISTS');
    }
    if (source.absolutePath === target.absolutePath) {
      return buildNodePayload(source.relativePath);
    }

    const targetParentPath = path.posix.dirname(target.relativePath).replace(/^\.$/, '');
    resolvePath(targetParentPath, { expectedType: 'directory' });
    try {
      renameNoOverwriteSync(source.absolutePath, target.absolutePath, source.stat);
    } catch (error) {
      if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') {
        throw createHttpError(409, '目标路径已存在', 'FILE_BROWSER_TARGET_EXISTS');
      }
      throw error;
    }
    return buildNodePayload(target.relativePath);
  }

  function copyFile(payload = {}) {
    const sourcePath = payload?.sourcePath;
    const targetPath = payload?.targetPath;
    const source = resolvePath(sourcePath, { expectedType: 'file' });
    if (isRootRelativePath(source.relativePath)) {
      throw createHttpError(400, '根目录不允许复制', 'FILE_BROWSER_ROOT_COPY_FORBIDDEN');
    }

    const target = resolvePath(targetPath, { allowMissing: true });
    if (!target.relativePath) {
      throw createHttpError(400, '目标文件路径不能为空', 'FILE_BROWSER_TARGET_EMPTY');
    }
    if (isUnsafeNewEntryName(path.basename(target.relativePath))) {
      throw createHttpError(400, '目标文件名不合法', 'FILE_BROWSER_TARGET_NAME_INVALID');
    }
    if (target.stat) {
      throw createHttpError(409, '目标文件已存在', 'FILE_BROWSER_TARGET_EXISTS');
    }

    const sourceSize = Number(source.stat?.size || 0);
    if (sourceSize > maxFileBytes) {
      throw createHttpError(413, `文件过大，仅支持复制不超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB 的文件`, 'FILE_BROWSER_FILE_TOO_LARGE');
    }

    const targetParentPath = path.posix.dirname(target.relativePath).replace(/^\.$/, '');
    resolvePath(targetParentPath, { expectedType: 'directory' });
    copyFileLimitedSync(source.absolutePath, target.absolutePath, maxFileBytes, Number(source.stat?.mode) & 0o777);
    const stat = fs.statSync(target.absolutePath);
    return {
      success: true,
      file: {
        path: target.relativePath,
        name: getDisplayName(target.relativePath),
        size: stat.size,
        mtimeMs: Number(stat.mtimeMs || 0),
        editable: isLikelyTextFile(target.relativePath),
        copied: true,
        sourcePath: source.relativePath,
        ...buildStatMetadata(stat),
      },
    };
  }

  function deleteNode(payload = {}) {
    const targetPath = payload?.path;
    const target = resolvePath(targetPath);
    if (isRootRelativePath(target.relativePath)) {
      throw createHttpError(400, '根目录不允许删除', 'FILE_BROWSER_ROOT_DELETE_FORBIDDEN');
    }

    if (target.stat?.isDirectory?.()) {
      const childEntries = fs.readdirSync(target.absolutePath);
      if (childEntries.length > 0) {
        throw createHttpError(409, '仅允许删除空目录', 'FILE_BROWSER_DIRECTORY_NOT_EMPTY');
      }
      fs.rmdirSync(target.absolutePath);
      return {
        success: true,
        deleted: true,
        node: {
          path: target.relativePath,
          name: getDisplayName(target.relativePath),
          type: 'directory',
        },
      };
    }

    if (target.stat?.isFile?.()) {
      fs.unlinkSync(target.absolutePath);
      return {
        success: true,
        deleted: true,
        node: {
          path: target.relativePath,
          name: getDisplayName(target.relativePath),
          type: 'file',
        },
      };
    }

    throw createHttpError(400, '当前节点不支持删除', 'FILE_BROWSER_DELETE_UNSUPPORTED');
  }

  function relativePosixFromAbsolute(absolutePath = '') {
    const value = path.relative(process.cwd(), absolutePath).replace(/\\/g, '/');
    return value;
  }

  function sanitizeArchiveBaseName(value = '') {
    const cleaned = String(value || '')
      .replace(/[\\/:*?"<>|]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+/, '')
      .trim()
      .slice(0, 80);
    // CON/NUL/COM1、结尾点/空格等在 Windows 上不是普通文件名；归档名同样必须拒绝。
    return cleaned && !isUnsafeNewEntryName(cleaned) ? cleaned : '';
  }

  // 下载：打开并 fstat 后返回同一个 fd，路由层只使用这个句柄发送字节。
  function resolveDownload(pathValue = '') {
    const target = resolvePath(pathValue, { expectedType: 'file' });
    let realPath;
    try {
      realPath = fs.realpathSync.native ? fs.realpathSync.native(target.absolutePath) : fs.realpathSync(target.absolutePath);
    } catch {
      throw createHttpError(404, '目标文件不存在', 'FILE_BROWSER_TARGET_NOT_FOUND');
    }
    const noFollow = process.platform !== 'win32' && Number(fs.constants.O_NOFOLLOW) > 0
      ? fs.constants.O_NOFOLLOW
      : 0;
    let fd = -1;
    try {
      fd = fs.openSync(realPath, fs.constants.O_RDONLY | noFollow);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw createHttpError(400, '下载目标不是文件', 'FILE_BROWSER_TARGET_NOT_FILE');
      }
      // 解析时的 stat 与打开后的 fstat 必须仍是同一个文件；被替换时拒绝发送。
      if (target.stat && !sameFileIdentity(stat, target.stat)) {
        throw createHttpError(409, '目标文件已变化，请刷新后重试', 'FILE_BROWSER_TARGET_CHANGED');
      }
      return {
        fd,
        absolutePath: target.absolutePath,
        relativePath: target.relativePath,
        displayName: getDisplayName(target.relativePath),
        size: Number(stat.size || 0),
        mtimeMs: Number(stat.mtimeMs || 0),
      };
    } catch (error) {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      throw error;
    }
  }

  // 压缩：选中的文件/目录打包为 zip，默认放在第一个选中项的父目录；
  // 打包过程跳过受保护目录（.git/node_modules/temp）与点文件，结果在响应里报告
  function resolveCompressSources(rawPaths = []) {
    const list = Array.isArray(rawPaths) ? rawPaths : [];
    const sources = [];
    for (const rawPath of list.slice(0, 50)) {
      const target = resolvePath(rawPath);
      if (!target.stat) continue;
      sources.push({
        absolutePath: target.absolutePath,
        relativePath: target.relativePath,
        archiveName: getDisplayName(target.relativePath),
      });
    }
    if (!sources.length) {
      throw createHttpError(400, '请选择要压缩的文件或目录', 'FILE_BROWSER_COMPRESS_EMPTY');
    }
    return sources;
  }

  // 批量勾选下载：打包为临时 zip（os.tmpdir，不入浏览树），由路由层流式发送后删除
  async function buildBatchDownloadArchive(payload = {}) {
    const sources = resolveCompressSources(payload?.paths);
    const timestamp = new Date();
    const pad = value => String(value).padStart(2, '0');
    const displayName = `files-${timestamp.getFullYear()}${pad(timestamp.getMonth() + 1)}${pad(timestamp.getDate())}-${pad(timestamp.getHours())}${pad(timestamp.getMinutes())}${pad(timestamp.getSeconds())}.zip`;
    const tempPath = path.join(os.tmpdir(), `crystelf-fb-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.zip`);
    let result;
    try {
      result = await runArchiveWorker('build', {
        sources,
        outputPath: tempPath,
        // 临时 zip 位于共享系统临时目录，只允许当前用户读取。
        outputMode: 0o600,
        skipNames: [...blockedNames],
        skipHidden: true,
      });
    } catch (error) {
      try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      throw error;
    }
    let stat;
    try {
      stat = fs.statSync(tempPath);
    } catch (error) {
      try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      throw error;
    }
    return {
      absolutePath: tempPath,
      displayName,
      size: Number(stat.size || 0),
      fileCount: result.fileCount,
      skippedCount: result.skipped.length,
    };
  }

  async function compressPaths(payload = {}) {
    const sources = resolveCompressSources(payload?.paths);
    const first = sources[0];
    const parentRelative = first.relativePath ? path.posix.dirname(first.relativePath) : '';
    const parentTarget = resolvePath(parentRelative, { expectedType: 'directory' });

    const requestedName = sanitizeArchiveBaseName(payload?.name);
    const timestamp = new Date();
    const pad = value => String(value).padStart(2, '0');
    const defaultBase = sources.length === 1
      ? sanitizeArchiveBaseName(first.archiveName) || '归档'
      : `archive-${timestamp.getFullYear()}${pad(timestamp.getMonth() + 1)}${pad(timestamp.getDate())}-${pad(timestamp.getHours())}${pad(timestamp.getMinutes())}${pad(timestamp.getSeconds())}`;
    const baseName = requestedName || defaultBase;

    let outputPath = '';
    let outputName = '';
    for (let index = 0; index < 100; index += 1) {
      const candidateName = index === 0 ? `${baseName}.zip` : `${baseName}-${index}.zip`;
      const candidatePath = path.join(parentTarget.absolutePath, candidateName);
      if (fs.existsSync(candidatePath)) continue;
      outputPath = candidatePath;
      outputName = candidateName;
      break;
    }
    if (!outputPath) {
      throw createHttpError(409, '压缩包命名冲突，请换个名字', 'FILE_BROWSER_TARGET_EXISTS');
    }

    let result;
    try {
      result = await runArchiveWorker('build', {
        sources,
        outputPath,
        skipNames: [...blockedNames],
        skipHidden: true,
      });
    } catch (error) {
      if (error?.code === 'FILE_ARCHIVE_TIMEOUT' || error?.code === 'FILE_ARCHIVE_WORKER_EXITED') {
        try { fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }
      }
      if (error?.code === 'EEXIST') {
        throw createHttpError(409, '压缩包命名冲突，请换个名字', 'FILE_BROWSER_TARGET_EXISTS');
      }
      if (error?.code === 'FILE_ARCHIVE_OUTPUT_TOO_LARGE') {
        throw createHttpError(413, '压缩包超过大小上限，请减少文件后重试', 'FILE_BROWSER_ARCHIVE_TOO_LARGE');
      }
      throw error;
    }
    const stat = fs.statSync(outputPath);
    return {
      success: true,
      archive: {
        path: relativePosixFromAbsolute(outputPath),
        name: outputName,
        type: 'file',
        size: Number(stat.size || 0),
        mtimeMs: Number(stat.mtimeMs || 0),
        editable: false,
        fileCount: result.fileCount,
        dirCount: result.dirCount,
        skippedCount: result.skipped.length,
        skipped: result.skipped.slice(0, 20),
      },
    };
  }

  // 解压：zip 解到压缩包同级的同名目录（已存在则 -2/-3 递增），绝不覆盖已有文件
  async function decompressArchive(payload = {}) {
    const target = resolvePath(payload?.path, { expectedType: 'file' });
    const displayName = getDisplayName(target.relativePath);
    if (!/\.zip$/i.test(displayName || '')) {
      throw createHttpError(400, '仅支持解压 .zip 文件', 'FILE_BROWSER_NOT_ZIP');
    }
    const baseName = sanitizeArchiveBaseName(displayName).replace(/\.zip$/i, '') || '解压内容';
    const parentAbsolute = path.dirname(target.absolutePath);
    let outputDir = '';
    for (let index = 1; index < 100; index += 1) {
      const candidate = path.join(parentAbsolute, index === 1 ? baseName : `${baseName}-${index}`);
      try {
        // 非 recursive 的 mkdir 是独占创建：并发解压不会共用同一个输出目录。
        fs.mkdirSync(candidate);
        outputDir = candidate;
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    if (!outputDir) {
      throw createHttpError(409, '解压目标目录已存在', 'FILE_BROWSER_TARGET_EXISTS');
    }
    let result = null;
    try {
      result = await runArchiveWorker('extract', {
        archivePath: target.absolutePath,
        outputDir,
        skipNames: [...blockedNames],
        skipHidden: true,
      });
    } catch (error) {
      fs.rmSync(outputDir, { recursive: true, force: true });
      throw createHttpError(400, error.message || '解压失败', 'FILE_BROWSER_EXTRACT_FAILED');
    }
    return {
      success: true,
      directory: {
        path: relativePosixFromAbsolute(outputDir),
        name: path.basename(outputDir),
        type: 'directory',
      },
      fileCount: result.fileCount,
      dirCount: result.dirCount,
      skippedCount: result.skipped.length,
      skipped: result.skipped.slice(0, 20),
    };
  }

  function normalizeSearchLimit(value = 0) {
    const limit = Number(value || 0);
    if (!Number.isFinite(limit) || limit <= 0) {
      return maxSearchResults;
    }
    return Math.min(maxSearchResults, Math.max(1, Math.round(limit)));
  }

  function buildSearchPreview(line = '', matchStart = 0, matchLength = 0) {
    const source = String(line || '').replace(/\t/g, '  ');
    if (!source) {
      return '(empty line)';
    }
    if (source.length <= maxSearchPreviewLength) {
      return source.trim();
    }

    const safeMatchStart = Math.max(0, Number(matchStart || 0));
    const safeMatchLength = Math.max(1, Number(matchLength || 1));
    const center = safeMatchStart + Math.floor(safeMatchLength / 2);
    const halfWindow = Math.floor(maxSearchPreviewLength / 2);
    const sliceStart = Math.max(0, center - halfWindow);
    const sliceEnd = Math.min(source.length, sliceStart + maxSearchPreviewLength);
    const prefix = sliceStart > 0 ? '...' : '';
    const suffix = sliceEnd < source.length ? '...' : '';
    return `${prefix}${source.slice(sliceStart, sliceEnd).trim()}${suffix}`;
  }

  async function searchContent(queryValue = '', searchOptions = {}) {
    const query = String(queryValue || '').trim();
    if (!query) {
      throw createHttpError(400, '搜索关键字不能为空', 'FILE_BROWSER_SEARCH_EMPTY');
    }

    const caseSensitive = searchOptions.caseSensitive === true;
    const limit = normalizeSearchLimit(searchOptions.limit);
    const scope = resolvePath(searchOptions.path || '', { expectedType: 'directory' });
    const stack = [{ relativePath: scope.relativePath, absolutePath: scope.absolutePath }];
    const results = [];
    const normalizedNeedle = caseSensitive ? query : query.toLocaleLowerCase();
    let truncated = false;
    let budgetExhausted = false;
    // 搜索可能从工作区根目录开始：用异步 IO + 时间/条目预算，避免阻塞 bot 主线程。
    const maxScannedEntries = 20000;
    const deadline = Date.now() + 5000;
    let scannedEntries = 0;

    while (stack.length > 0 && results.length < limit) {
      if (Date.now() > deadline || scannedEntries >= maxScannedEntries) {
        truncated = true;
        budgetExhausted = true;
        break;
      }
      const current = stack.pop();
      let entries = [];
      let dirHandle = null;
      try {
        dirHandle = await fs.promises.opendir(current.absolutePath);
        // opendir 流式读取：超大目录不会先构造完整数组再排序。
        for await (const entry of dirHandle) {
          if (Date.now() > deadline || scannedEntries >= maxScannedEntries) {
            truncated = true;
            budgetExhausted = true;
            break;
          }
          scannedEntries += 1;
          if (isBlockedSegment(entry.name)) continue;
          entries.push(entry);
        }
      } catch {
        continue;
      } finally {
        try { await dirHandle?.close?.(); } catch { /* ignore */ }
      }
      entries = entries
        .sort((left, right) => {
          if (left.isDirectory() !== right.isDirectory()) {
            return left.isDirectory() ? -1 : 1;
          }
          return left.name.localeCompare(right.name, 'zh-CN');
        });

      for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (results.length >= limit) {
          truncated = true;
          break;
        }
        if (Date.now() > deadline) {
          truncated = true;
          budgetExhausted = true;
          break;
        }
        const entry = entries[index];
        const relativePath = joinBrowserRelativePath(current.relativePath, entry.name);
        const absolutePath = path.join(current.absolutePath, entry.name);

        if (entry.isDirectory()) {
          stack.push({ relativePath, absolutePath });
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }

        let stat = null;
        try {
          stat = await fs.promises.stat(absolutePath);
        } catch {
          continue;
        }
        if (Number(stat.size || 0) > maxFileBytes) {
          continue;
        }

        let buffer = null;
        try {
          buffer = await readFileBytesLimitedAsync(absolutePath, maxFileBytes);
        } catch {
          continue;
        }
        if (!buffer) {
          continue;
        }
        if (!isLikelyTextFile(relativePath, buffer)) {
          continue;
        }

        const content = buffer.toString('utf8');
        const lines = content.split(/\r?\n/);
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          const line = lines[lineIndex];
          const normalizedLine = caseSensitive ? line : line.toLocaleLowerCase();
          let columnIndex = normalizedLine.indexOf(normalizedNeedle);
          while (columnIndex >= 0) {
            results.push({
              path: relativePath,
              name: getDisplayName(relativePath),
              lineNumber: lineIndex + 1,
              columnNumber: columnIndex + 1,
              matchLength: query.length,
              preview: buildSearchPreview(line, columnIndex, query.length),
            });
            if (results.length >= limit) {
              truncated = true;
              break;
            }
            columnIndex = normalizedLine.indexOf(normalizedNeedle, columnIndex + Math.max(1, normalizedNeedle.length));
          }
          if (results.length >= limit) {
            break;
          }
        }
      }
    }

    return {
      success: true,
      query,
      scopePath: scope.relativePath,
      caseSensitive,
      limit,
      truncated,
      budgetExhausted,
      scannedEntries,
      results,
    };
  }

  return {
    buildHighlightPayload,
    buildTreePayload,
    readFile,
    writeFile,
    createFile,
    uploadFile,
    maxUploadBytes,
    buildNodePayload,
    setNodeMode,
    createDirectory,
    renameNode,
    copyFile,
    deleteNode,
    searchContent,
    resolveDownload,
    compressPaths,
    decompressArchive,
    buildBatchDownloadArchive,
  };
}
