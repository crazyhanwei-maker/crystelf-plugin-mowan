// 控制台文件管理的 ZIP 打包/解压（零依赖实现）。
// deflate 借助内置 zlib，压不小就回退存储模式；只覆盖常规场景：普通文件 + 目录条目、
// UTF-8 文件名（置 general-purpose flag bit 11）。不支持 zip64，超出上限直接报错，
// 因此 total/entries 上限必须留足余量（都远小于 4GB/65535 的 zip32 边界）。
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const CRC32_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let value = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC32_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ -1) >>> 0;
}

function toDosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}

function writeUint16(buffer, offset, value) {
  buffer.writeUInt16LE(value & 0xffff, offset);
}

function writeUint32(buffer, offset, value) {
  buffer.writeUInt32LE(value >>> 0, offset);
}

function isPathInsideRoot(targetPath = '', rootPath = '') {
  const resolveSafe = value => {
    const resolved = path.resolve(String(value || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = resolveSafe(targetPath);
  const root = resolveSafe(rootPath);
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function sameFileIdentity(left, right) {
  if (!left || !right || left.dev !== right.dev) return false;
  if (left.ino && right.ino) return left.ino === right.ino;
  // inode 不可用的文件系统退化为大小 + mtime；比直接放行更安全。
  return Number(left.size) === Number(right.size)
    && Math.abs(Number(left.mtimeMs) - Number(right.mtimeMs)) <= 1;
}

// 按打开时的 fstat 大小读取快照：文件在收集后被追加时也只读取有界的前 N 字节，
// 不会因为旧 lstat 大小而把新增长的内容整体读进内存。
function readFileSnapshot(filePath = '', maxBytes = 0, expected = null) {
  const limit = Math.max(0, Number(maxBytes) || 0);
  // POSIX 上用 O_NOFOLLOW 防止收集后被替换成符号链接；Windows 没有该标志，
  // 由下面的 dev/ino 快照比对保证打开的是收集时看到的那个文件。
  const noFollow = process.platform !== 'win32' && Number(fs.constants.O_NOFOLLOW) > 0
    ? fs.constants.O_NOFOLLOW
    : 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile()) return null;
    // O_NOFOLLOW 在部分文件系统上不生效时，inode 比对仍能发现替换后的文件；
    // inode 不可用（0）时退化为大小比对，至少阻止追加/截断后的内容混入归档。
    if (expected) {
      if (openedStat.dev !== expected.dev) return null;
      if (expected.ino && openedStat.ino) {
        if (openedStat.ino !== expected.ino) return null;
      } else if (Number.isFinite(Number(expected.size)) && openedStat.size !== Number(expected.size)) {
        return null;
      }
    }
    const size = Number(openedStat.size || 0);
    if (size > limit) return null;
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const bytes = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (bytes <= 0) break;
      offset += bytes;
    }
    return offset === size ? buffer : buffer.subarray(0, offset);
  } finally {
    try { fs.closeSync(fd); } catch { /* preserve read error */ }
  }
}

export const FILE_ARCHIVE_DEFAULT_LIMITS = {
  // 输出 zip 上限必须高于源内容总上限：每个条目还有 local/central header、
  // EOCD 与文件名开销，若两者相等，合法的大目录会永远卡在“生成包超限”。
  maxArchiveBytes: 640 * 1024 * 1024,
  maxSourceTotalBytes: 512 * 1024 * 1024, // 压缩源内容总字节上限
  maxSourceFileBytes: 256 * 1024 * 1024, // 单个源文件上限（超限跳过并报告）
  maxExtractFileBytes: 256 * 1024 * 1024, // 单个条目解压上限，限制 worker 峰值内存
  maxExtractTotalBytes: 512 * 1024 * 1024, // 解压产出总字节上限
  maxEntries: 20000, // 条目数上限（zip32 硬边界 65535，留余量）
  // 把隐藏项也算进去的扫描预算：避免海量 .git/隐藏文件绕过 maxEntries。
  maxScanEntries: 200000,
};

function normalizeLimits(limits = {}) {
  return { ...FILE_ARCHIVE_DEFAULT_LIMITS, ...(limits || {}) };
}

// 迭代收集目录条目；shouldSkipSegment 命中的目录/文件名整支跳过（如 .git、node_modules）。
// 迭代而不是递归可以避免深目录一直持有父目录 fd，也避免调用栈耗尽。
function collectSources(sources = [], { shouldSkipSegment, limits, skipped }) {
  const files = [];
  const directories = [];
  let totalBytes = 0;
  let entryCount = 0;
  let scannedEntries = 0;
  const maxScanEntries = Math.max(
    Number(limits.maxScanEntries) || 0,
    Number(limits.maxEntries) || 0,
  );
  // 多选源文件可能重名：归档内名字自动加 -2/-3 后缀去重
  const usedArchiveNames = new Set();
  const uniquifyArchiveName = (name) => {
    if (!usedArchiveNames.has(name)) {
      usedArchiveNames.add(name);
      return name;
    }
    const extension = path.extname(name);
    const stem = name.slice(0, name.length - extension.length);
    for (let index = 2; ; index += 1) {
      const candidate = `${stem}-${index}${extension}`;
      if (!usedArchiveNames.has(candidate)) {
        usedArchiveNames.add(candidate);
        return candidate;
      }
    }
  };
  const directoryMatches = (absolutePath, expected) => {
    try {
      const current = fs.lstatSync(absolutePath);
      if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== expected.dev) return false;
      if (expected.ino && current.ino) return current.ino === expected.ino;
      return true;
    } catch {
      return false;
    }
  };

  const pending = [];
  for (let index = sources.length - 1; index >= 0; index -= 1) {
    const source = sources[index];
    const archiveName = String(source.archiveName || path.basename(source.absolutePath)).replace(/\\/g, '/');
    if (shouldSkipSegment(path.basename(archiveName))) {
      skipped.push({ name: source.archiveName, reason: '目标不允许打包' });
      continue;
    }
    pending.push({ absolutePath: source.absolutePath, rawArchiveName: archiveName });
  }

  while (pending.length) {
    const { absolutePath, rawArchiveName, parent } = pending.pop();
    if (parent && !directoryMatches(parent.absolutePath, parent.stat)) {
      skipped.push({ name: rawArchiveName, reason: '父目录已变化' });
      continue;
    }
    if (entryCount >= limits.maxEntries) {
      skipped.push({ name: rawArchiveName, reason: '条目数超出上限' });
      continue;
    }
    const archiveName = uniquifyArchiveName(rawArchiveName);
    let stat = null;
    try {
      stat = fs.lstatSync(absolutePath);
    } catch {
      skipped.push({ name: archiveName, reason: '无法读取' });
      continue;
    }
    if (stat.isSymbolicLink()) {
      skipped.push({ name: archiveName, reason: '跳过符号链接' });
      continue;
    }
    if (stat.isDirectory()) {
      entryCount += 1;
      directories.push({ absolutePath, archiveName });
      const childNames = [];
      let dirHandle = null;
      let scanExhausted = false;
      let entryLimitReached = false;
      try {
        dirHandle = fs.opendirSync(absolutePath);
        let child;
        while ((child = dirHandle.readSync())) {
          if (entryCount >= limits.maxEntries) {
            entryLimitReached = true;
            break;
          }
          if (scannedEntries >= maxScanEntries) {
            scanExhausted = true;
            break;
          }
          scannedEntries += 1;
          if (shouldSkipSegment(child.name)) continue;
          childNames.push(child.name);
        }
      } catch {
        skipped.push({ name: archiveName, reason: '目录无法读取' });
        continue;
      } finally {
        try { dirHandle?.closeSync?.(); } catch { /* ignore */ }
      }
      // opendir 是按路径打开的；读完后再核对目录 inode，防止 lstat 与 opendir
      // 之间目录被替换成指向根外的符号链接。
      if (!directoryMatches(absolutePath, stat)) {
        skipped.push({ name: archiveName, reason: '目录在扫描时发生变化' });
        continue;
      }
      if (entryLimitReached) {
        skipped.push({ name: archiveName, reason: '条目数超出上限' });
      } else if (scanExhausted) {
        skipped.push({ name: archiveName, reason: '扫描条目超出上限' });
      }
      for (let index = childNames.length - 1; index >= 0; index -= 1) {
        const childName = childNames[index];
        pending.push({
          absolutePath: path.join(absolutePath, childName),
          rawArchiveName: `${archiveName}/${childName}`,
          parent: { absolutePath, stat },
        });
      }
      continue;
    }
    if (!stat.isFile()) {
      skipped.push({ name: archiveName, reason: '不支持的文件类型' });
      continue;
    }
    if (stat.size > limits.maxSourceFileBytes) {
      skipped.push({ name: archiveName, reason: '文件超过单文件上限' });
      continue;
    }
    if (totalBytes + stat.size > limits.maxSourceTotalBytes) {
      skipped.push({ name: archiveName, reason: '总大小超出上限' });
      continue;
    }
    if (entryCount >= limits.maxEntries) {
      skipped.push({ name: archiveName, reason: '条目数超出上限' });
      continue;
    }
    entryCount += 1;
    totalBytes += stat.size;
    files.push({
      absolutePath,
      archiveName,
      size: stat.size,
      mtime: stat.mtime,
      mtimeMs: stat.mtimeMs,
      dev: stat.dev,
      ino: stat.ino,
    });
  }

  return { files, directories, totalBytes, entryCount, scannedEntries, skipped };
}

// sources: [{ absolutePath, archiveName }]；输出 zip 到 outputPath（须不存在）
export function buildZipArchive({ sources = [], outputPath = '', shouldSkipSegment = null, limits = {}, outputMode = 0o666 } = {}) {
  const effectiveLimits = normalizeLimits(limits);
  const skip = typeof shouldSkipSegment === 'function' ? shouldSkipSegment : () => false;
  const skipped = [];
  const collected = collectSources(sources, { shouldSkipSegment: skip, limits: effectiveLimits, skipped });

  if (!collected.files.length && !collected.directories.length) {
    throw new Error('没有可打包的内容（全部被跳过）');
  }
  if (collected.entryCount > effectiveLimits.maxEntries) {
    throw new Error('打包条目数超出上限');
  }

  // 逐条写盘，避免把所有源文件、压缩结果和最终 zip 同时堆在内存里。
  // 'wx' 保证绝不覆盖已有文件；中途失败时清理半成品。
  let fd = -1;
  const centralBlocks = [];
  let offset = 0;
  const maxOutputBytes = Number(effectiveLimits.maxArchiveBytes);
  const outputLimit = Math.min(
    Number.isFinite(maxOutputBytes) && maxOutputBytes > 0 ? maxOutputBytes : FILE_ARCHIVE_DEFAULT_LIMITS.maxArchiveBytes,
    0xffffffff,
  );
  const writeAll = (buffer) => {
    if (offset + buffer.length > outputLimit) {
      const error = new Error('生成的压缩包超过大小上限');
      error.code = 'FILE_ARCHIVE_OUTPUT_TOO_LARGE';
      error.statusCode = 413;
      throw error;
    }
    let written = 0;
    while (written < buffer.length) {
      const bytes = fs.writeSync(fd, buffer, written, buffer.length - written);
      if (bytes <= 0) throw new Error('写入压缩包时没有进展');
      written += bytes;
    }
    offset += buffer.length;
  };

  const writeEntry = ({ name, method, crc, payload = null, compressedSize, uncompressedSize, dosTime, dosDate, isDirectory }) => {
    const nameBuffer = Buffer.from(name, 'utf8');
    const flags = 0x0800; // UTF-8 文件名
    const localHeader = Buffer.alloc(30 + nameBuffer.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    writeUint16(localHeader, 4, 20); // version needed
    writeUint16(localHeader, 6, flags);
    writeUint16(localHeader, 8, method);
    writeUint16(localHeader, 10, dosTime);
    writeUint16(localHeader, 12, dosDate);
    writeUint32(localHeader, 14, crc);
    writeUint32(localHeader, 18, compressedSize);
    writeUint32(localHeader, 22, uncompressedSize);
    writeUint16(localHeader, 26, nameBuffer.length);
    writeUint16(localHeader, 28, 0); // extra len
    nameBuffer.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuffer.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    writeUint16(centralHeader, 4, 20); // version made by
    writeUint16(centralHeader, 6, 20); // version needed
    writeUint16(centralHeader, 8, flags);
    writeUint16(centralHeader, 10, method);
    writeUint16(centralHeader, 12, dosTime);
    writeUint16(centralHeader, 14, dosDate);
    writeUint32(centralHeader, 16, crc);
    writeUint32(centralHeader, 20, compressedSize);
    writeUint32(centralHeader, 24, uncompressedSize);
    writeUint16(centralHeader, 28, nameBuffer.length);
    writeUint16(centralHeader, 30, 0); // extra
    writeUint16(centralHeader, 32, 0); // comment
    writeUint16(centralHeader, 34, 0); // disk start
    writeUint16(centralHeader, 36, 0); // internal attrs
    writeUint32(centralHeader, 38, isDirectory ? 0x10 : 0); // external attrs
    writeUint32(centralHeader, 42, offset);
    nameBuffer.copy(centralHeader, 46);

    writeAll(localHeader);
    if (payload && payload.length) writeAll(payload);
    centralBlocks.push(centralHeader);
  };

  const outputDir = path.dirname(outputPath);
  let createdOutput = false;
  let actualSourceBytes = 0;
  let writtenFileCount = 0;
  try {
    fs.mkdirSync(outputDir, { recursive: true });
    fd = fs.openSync(outputPath, 'wx', outputMode);
    createdOutput = true;

    for (const directory of collected.directories) {
      let mtime = new Date();
      try {
        mtime = fs.statSync(directory.absolutePath).mtime;
      } catch {
        // 目录已被删除时使用当前时间，仍保留归档内的目录条目。
      }
      const { dosTime, dosDate } = toDosDateTime(mtime);
      writeEntry({
        name: `${directory.archiveName}/`,
        method: 0,
        crc: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        dosTime,
        dosDate,
        isDirectory: true,
      });
    }

    for (const file of collected.files) {
      // 用打开后的 fstat 大小读取快照，防止收集后文件被追加导致越过单文件/总量上限。
      let content = null;
      try {
        content = readFileSnapshot(file.absolutePath, effectiveLimits.maxSourceFileBytes, {
          dev: file.dev,
          ino: file.ino,
          size: file.size,
          mtimeMs: file.mtimeMs,
        });
      } catch {
        content = null;
      }
      if (!content) {
        skipped.push({ name: file.archiveName, reason: '文件已变化或超过单文件上限' });
        continue;
      }
      if (actualSourceBytes + content.length > effectiveLimits.maxSourceTotalBytes) {
        skipped.push({ name: file.archiveName, reason: '总大小超出上限' });
        continue;
      }
      actualSourceBytes += content.length;
      const crc = crc32(content);
      const { dosTime, dosDate } = toDosDateTime(file.mtime);
      let method = 0; // stored
      let payload = content;
      if (content.length > 0) {
        try {
          const deflated = zlib.deflateRawSync(content, { level: 6 });
          if (deflated.length < content.length) {
            method = 8; // deflate
            payload = deflated;
          }
        } catch {
          // deflate 失败回退存储模式
        }
      }
      writeEntry({
        name: file.archiveName,
        method,
        crc,
        payload,
        compressedSize: payload.length,
        uncompressedSize: content.length,
        dosTime,
        dosDate,
        isDirectory: false,
      });
      writtenFileCount += 1;
    }

    const centralSize = centralBlocks.reduce((sum, block) => sum + block.length, 0);
    const centralOffset = offset;
    for (const block of centralBlocks) writeAll(block);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    writeUint16(eocd, 8, centralBlocks.length);
    writeUint16(eocd, 10, centralBlocks.length);
    writeUint32(eocd, 12, centralSize);
    writeUint32(eocd, 16, centralOffset);
    eocd.writeUInt16LE(0, 20);
    writeAll(eocd);

    try {
      fs.fsyncSync(fd);
    } catch {
      // 文件系统不支持 fsync 时仍保留已完整写入的归档。
    }
    fs.closeSync(fd);
    fd = -1;

    return {
      sizeBytes: offset,
      fileCount: writtenFileCount,
      dirCount: collected.directories.length,
      totalUncompressedBytes: actualSourceBytes,
      skipped,
    };
  } catch (error) {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (createdOutput) {
      try { fs.unlinkSync(outputPath); } catch { /* ignore */ }
    }
    throw error;
  }
}

// 解压 zip 到 outputDir（必须已存在且为空目录语义由调用方保证）。
// 防护：zip-slip 路径校验、拒绝绝对路径/盘符、跳过 shouldSkipSegment 命中的条目、
// 已存在的文件一律跳过（永不覆盖）、CRC 校验失败跳过并报告。
function readArchiveRange(fd, length, position) {
  const size = Math.max(0, Math.floor(Number(length) || 0));
  const start = Math.max(0, Math.floor(Number(position) || 0));
  if (size === 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const bytes = fs.readSync(fd, buffer, offset, size - offset, start + offset);
    if (bytes <= 0) break;
    offset += bytes;
  }
  return offset === size ? buffer : null;
}

export function extractZipArchive({ archivePath = '', outputDir = '', shouldSkipSegment = null, limits = {} } = {}) {
  const effectiveLimits = normalizeLimits(limits);
  const skip = typeof shouldSkipSegment === 'function' ? shouldSkipSegment : () => false;
  let archiveFd = -1;
  try {
    archiveFd = fs.openSync(archivePath, 'r');
    const archiveStat = fs.fstatSync(archiveFd);
    const archiveSize = Number(archiveStat.size || 0);
    if (!archiveStat.isFile()) {
      throw new Error('压缩包不是普通文件');
    }
    if (archiveSize > effectiveLimits.maxArchiveBytes) {
      throw new Error('压缩包大小超出解压上限');
    }
    if (archiveSize < 22) {
      throw new Error('不是有效的 ZIP 文件（文件过短）');
    }

    // 只读取 EOCD 尾部和中央目录：正文按条目从 fd 读取，避免整包 Buffer 占用。
    const tailLength = Math.min(archiveSize, 22 + 65535);
    const tail = readArchiveRange(archiveFd, tailLength, archiveSize - tailLength);
    if (!tail || tail.length < 22) {
      throw new Error('不是有效的 ZIP 文件（文件过短）');
    }
    let eocdOffset = -1;
    for (let index = tail.length - 22; index >= 0; index -= 1) {
      if (tail.readUInt32LE(index) === 0x06054b50) {
        eocdOffset = index;
        break;
      }
    }
    if (eocdOffset < 0) {
      throw new Error('不是有效的 ZIP 文件（未找到目录结束标记）');
    }
    const entryCount = tail.readUInt16LE(eocdOffset + 10);
    if (entryCount > effectiveLimits.maxEntries) {
      throw new Error(`压缩包条目数超出上限（${effectiveLimits.maxEntries}）`);
    }
    const centralSize = tail.readUInt32LE(eocdOffset + 12);
    const centralDirectoryOffset = tail.readUInt32LE(eocdOffset + 16);
    if (centralDirectoryOffset + centralSize > archiveSize) {
      throw new Error('压缩包中央目录超出安全上限');
    }
    // 中央目录按条目逐段读取，不再整段读入内存；这样合法的大目录不会因为
    // 固定 64MB 阈值被拒绝，同时单次内存只受文件名/头部长度限制。
    let centralOffset = 0;

  const decodedName = (raw, flags) => (flags & 0x0800 ? raw.toString('utf8') : raw.toString('latin1'));
  const normalizeEntryPath = (name) => {
    const normalized = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (/^[a-zA-Z]:/.test(normalized)) {
      return { unsafe: true, value: normalized };
    }
    const segments = normalized.split('/').filter(Boolean);
    const unsafeSegment = segments.some(segment => {
      // 只拒绝真正的 .. 路径段；release..zip、a..b 等合法文件名不能误伤。
      if (segment === '..') return true;
      if (/[\x00-\x1f\x7f]/.test(segment)) return true;
      if (process.platform !== 'win32') return false;
      return /[<>:"|?*]/.test(segment)
        || /[. ]$/.test(segment)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment);
    });
    if (unsafeSegment) return { unsafe: true, value: normalized };
    return { unsafe: false, value: path.posix.normalize(normalized) };
  };

  const outputRealPath = (() => {
    try {
      return fs.realpathSync.native ? fs.realpathSync.native(outputDir) : fs.realpathSync(outputDir);
    } catch {
      return path.resolve(outputDir);
    }
  })();
  // 词法路径在 outputDir 内不代表父目录没有指向外部：写入前对最近已存在的父目录
  // 做 realpath 校验，避免解压目录内被预置/替换的目录符号链接把文件带到外面。
  const isSafeExtractionParent = (targetPath = '') => {
    let probe = path.dirname(targetPath);
    while (true) {
      try {
        fs.lstatSync(probe);
        break;
      } catch (error) {
        if (error?.code !== 'ENOENT') return false;
        const parent = path.dirname(probe);
        if (!parent || parent === probe) return false;
        probe = parent;
      }
    }
    try {
      const realProbe = fs.realpathSync.native ? fs.realpathSync.native(probe) : fs.realpathSync(probe);
      return isPathInsideRoot(realProbe, outputRealPath);
    } catch {
      return false;
    }
  };
  const isSafeExistingPath = (targetPath = '') => {
    try {
      const realPath = fs.realpathSync.native ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
      return isPathInsideRoot(realPath, outputRealPath);
    } catch {
      return false;
    }
  };
  // 逐段创建目录，每段创建前后都校验 realpath。不能用 recursive mkdir：
  // 父目录在检查后被换成符号链接时，recursive 会先在根外把整条路径建出来。
  const ensureExtractionDir = (targetDir = '') => {
    const relative = path.relative(outputDir, targetDir);
    if (!relative) return isSafeExistingPath(outputDir);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return false;
    }
    let current = path.resolve(outputDir);
    for (const segment of relative.split(path.sep)) {
      if (!segment) continue;
      current = path.join(current, segment);
      let currentStat = null;
      try {
        currentStat = fs.lstatSync(current);
      } catch (error) {
        if (error?.code !== 'ENOENT') return false;
      }
      if (currentStat) {
        if (currentStat.isSymbolicLink() || !currentStat.isDirectory() || !isSafeExistingPath(current)) {
          return false;
        }
        continue;
      }
      if (!isSafeExtractionParent(current)) return false;
      let created = false;
      try {
        fs.mkdirSync(current);
        created = true;
      } catch (error) {
        if (['EEXIST', 'ENOTDIR'].includes(error?.code)) return false;
        throw error;
      }
      if (!isSafeExistingPath(current)) {
        if (created) {
          try { fs.rmdirSync(current); } catch { /* ignore */ }
        }
        return false;
      }
    }
    return true;
  };

  let fileCount = 0;
  let dirCount = 0;
  let totalExtractedBytes = 0;
  const skipped = [];
  const maxExtractFileBytes = Number(effectiveLimits.maxExtractFileBytes) > 0
    ? Number(effectiveLimits.maxExtractFileBytes)
    : FILE_ARCHIVE_DEFAULT_LIMITS.maxExtractFileBytes;
  // 清理我们刚创建的文件时先核对 inode，避免父目录在竞态中被替换后误删他人文件。
  const removeCreatedFile = (filePath, fd) => {
    try {
      const opened = fs.fstatSync(fd);
      const current = fs.lstatSync(filePath);
      if (sameFileIdentity(opened, current)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // 文件已被移走或无法核对：保留现场。
    }
  };

  for (let index = 0; index < entryCount; index += 1) {
    if (centralOffset + 46 > centralSize) {
      skipped.push({ name: `#${index}`, reason: '目录损坏' });
      break;
    }
    const centralHeader = readArchiveRange(archiveFd, 46, centralDirectoryOffset + centralOffset);
    if (!centralHeader || centralHeader.length < 46 || centralHeader.readUInt32LE(0) !== 0x02014b50) {
      skipped.push({ name: `#${index}`, reason: '目录损坏' });
      break;
    }
    const flags = centralHeader.readUInt16LE(8);
    const method = centralHeader.readUInt16LE(10);
    const expectedCrc = centralHeader.readUInt32LE(16);
    const compressedSize = centralHeader.readUInt32LE(20);
    const uncompressedSize = centralHeader.readUInt32LE(24);
    const nameLength = centralHeader.readUInt16LE(28);
    const extraLength = centralHeader.readUInt16LE(30);
    const commentLength = centralHeader.readUInt16LE(32);
    const localOffset = centralHeader.readUInt32LE(42);
    const centralEntryLength = 46 + nameLength + extraLength + commentLength;
    if (centralOffset + centralEntryLength > centralSize) {
      skipped.push({ name: `#${index}`, reason: '目录损坏' });
      break;
    }
    const nameBuffer = nameLength > 0
      ? readArchiveRange(archiveFd, nameLength, centralDirectoryOffset + centralOffset + 46)
      : Buffer.alloc(0);
    if (!nameBuffer) {
      skipped.push({ name: `#${index}`, reason: '目录损坏' });
      break;
    }
    const name = decodedName(nameBuffer, flags);
    centralOffset += centralEntryLength;

    const entryPath = normalizeEntryPath(name);
    if (entryPath.unsafe || !entryPath.value) {
      skipped.push({ name, reason: '不安全的压缩路径' });
      continue;
    }
    const segments = entryPath.value.split('/').filter(Boolean);
    if (segments.some(segment => skip(segment))) {
      skipped.push({ name: entryPath.value, reason: '包含受保护目录或隐藏文件' });
      continue;
    }
    const isDirectory = entryPath.value.endsWith('/') || (flags & 0x10) !== 0;
    const targetPath = path.resolve(outputDir, ...segments);
    if (!isPathInsideRoot(targetPath, outputDir)) {
      skipped.push({ name: entryPath.value, reason: '解压路径越界' });
      continue;
    }

    if (isDirectory) {
      if (!ensureExtractionDir(targetPath)) {
        skipped.push({ name: entryPath.value, reason: '目标目录冲突或父目录符号链接越界' });
        continue;
      }
      try {
        const dirStat = fs.lstatSync(targetPath);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !isSafeExistingPath(targetPath)) {
          skipped.push({ name: entryPath.value, reason: '目标目录冲突或父目录符号链接越界' });
          continue;
        }
      } catch {
        skipped.push({ name: entryPath.value, reason: '目标无法读取' });
        continue;
      }
      dirCount += 1;
      continue;
    }

    if (fs.existsSync(targetPath)) {
      skipped.push({ name: entryPath.value, reason: '目标已存在，未覆盖' });
      continue;
    }
    if (!isSafeExtractionParent(targetPath)) {
      skipped.push({ name: entryPath.value, reason: '解压父目录符号链接越界' });
      continue;
    }
    if (uncompressedSize > maxExtractFileBytes) {
      skipped.push({ name: entryPath.value, reason: '解压单文件超出上限' });
      continue;
    }
    const remainingBudget = effectiveLimits.maxExtractTotalBytes - totalExtractedBytes;
    if (uncompressedSize > remainingBudget) {
      skipped.push({ name: entryPath.value, reason: '解压总大小超出上限' });
      continue;
    }
    // 先拒绝不支持的算法和必然超预算的存储条目，再读取压缩数据，避免为
    // 一个最终会被跳过的条目临时分配最多 256MB。
    if (method !== 0 && method !== 8) {
      skipped.push({ name: entryPath.value, reason: '不支持的压缩算法' });
      continue;
    }
    if (compressedSize > maxExtractFileBytes) {
      skipped.push({ name: entryPath.value, reason: '压缩数据超出单文件上限' });
      continue;
    }
    if (method === 0 && compressedSize > remainingBudget) {
      skipped.push({ name: entryPath.value, reason: '解压总大小超出上限' });
      continue;
    }
    if (localOffset + 30 > archiveSize) {
      skipped.push({ name: entryPath.value, reason: '本地文件头损坏' });
      continue;
    }
    const localHeader = readArchiveRange(archiveFd, 30, localOffset);
    if (!localHeader || localHeader.length < 30) {
      skipped.push({ name: entryPath.value, reason: '本地文件头损坏' });
      continue;
    }
    const localNameLength = localHeader.readUInt16LE(26);
    const localExtraLength = localHeader.readUInt16LE(28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > archiveSize) {
      skipped.push({ name: entryPath.value, reason: '压缩数据越界' });
      continue;
    }
    let content = null;
    const compressed = compressedSize > 0
      ? readArchiveRange(archiveFd, compressedSize, dataStart)
      : Buffer.alloc(0);
    if (!compressed) {
      skipped.push({ name: entryPath.value, reason: '压缩数据读取不完整' });
      continue;
    }
    if (method === 0) {
      content = compressed;
    } else {
      // 关键防护：inflate 的输出上限取“声明大小”“剩余预算”和单文件上限的较小值。
      // 恶意 zip 可以把 central directory 的 uncompressedSize 改小，让旧实现
      // 在限额检查通过后解压出数 GB 数据；maxOutputLength 会在超限时抛错。
      const maxOutputLength = Math.max(1, Math.min(remainingBudget, uncompressedSize || 1, maxExtractFileBytes));
      try {
        content = zlib.inflateRawSync(compressed, { maxOutputLength });
      } catch (error) {
        const tooLarge = error?.code === 'ERR_BUFFER_TOO_LARGE' || error?.code === 'ERR_OUT_OF_RANGE';
        skipped.push({
          name: entryPath.value,
          reason: tooLarge ? '解压大小与声明不符或超出上限' : '解压数据损坏',
        });
        continue;
      }
    }
    // 声明大小必须与实际完全一致：不信任任何一侧，避免“声明 10 字节、实际数 MB”
    // 的条目绕过总额限制，也避免 CRC 通过但大小撒谎的归档写入磁盘。
    if (content.length !== uncompressedSize || content.length > remainingBudget) {
      skipped.push({ name: entryPath.value, reason: '解压大小与声明不符' });
      continue;
    }
    if (crc32(content) !== expectedCrc) {
      skipped.push({ name: entryPath.value, reason: 'CRC 校验失败' });
      continue;
    }
    const parentPath = path.dirname(targetPath);
    if (!ensureExtractionDir(parentPath)) {
      skipped.push({ name: entryPath.value, reason: '目标父目录冲突或符号链接越界' });
      continue;
    }
    // 重新校验父目录真实路径后，用已经打开的 fd 写入：即使路径在检查后被替换，
    // 数据也只会落到打开瞬间解析到的文件，不会再按新路径重定向。
    if (!isSafeExtractionParent(targetPath)) {
      skipped.push({ name: entryPath.value, reason: '解压父目录符号链接越界' });
      continue;
    }
    let fd = -1;
    let created = false;
    let writeError = null;
    let parentUnsafe = false;
    try {
      fd = fs.openSync(targetPath, 'wx');
      created = true;
      let openedStat = null;
      let currentStat = null;
      try { openedStat = fs.fstatSync(fd); } catch { /* handled below */ }
      try { currentStat = fs.lstatSync(targetPath); } catch { /* handled below */ }
      // fd 与路径必须仍指向同一个 inode：父目录在检查后被替换再换回时，
      // 路径可能落在解压根内，而 fd 已经指向外部目标。
      const sameOpenedFile = sameFileIdentity(openedStat, currentStat);
      if (!sameOpenedFile || !isSafeExtractionParent(targetPath)) {
        parentUnsafe = true;
        removeCreatedFile(targetPath, fd);
      } else {
        let written = 0;
        while (written < content.length) {
          const bytes = fs.writeSync(fd, content, written, content.length - written);
          if (bytes <= 0) throw new Error('写入解压文件时没有进展');
          written += bytes;
        }
        try {
          fs.fsyncSync(fd);
        } catch {
          // 网络盘/FUSE 等文件系统可能不支持 fsync；数据已写入，继续完成解压。
        }
        // 写入后再校验一次父目录；若期间被替换到根外，删除刚写出的文件。
        if (!isSafeExtractionParent(targetPath)) {
          parentUnsafe = true;
          removeCreatedFile(targetPath, fd);
        }
      }
    } catch (error) {
      writeError = error;
      if (created && fd >= 0) {
        removeCreatedFile(targetPath, fd);
      }
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    if (parentUnsafe) {
      skipped.push({ name: entryPath.value, reason: '解压父目录符号链接越界' });
      continue;
    }
    if (writeError) {
      if (writeError?.code === 'EEXIST') {
        skipped.push({ name: entryPath.value, reason: '目标已存在，未覆盖' });
        continue;
      }
      throw writeError;
    }
    totalExtractedBytes += content.length;
    fileCount += 1;
  }

  return { fileCount, dirCount, totalExtractedBytes, skipped };
  } finally {
    if (archiveFd >= 0) {
      try { fs.closeSync(archiveFd); } catch { /* ignore */ }
    }
  }
}
