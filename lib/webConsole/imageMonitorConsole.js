import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { readJsonLinesFile as readJsonLines } from '../imageMonitor/jsonlStore.js';

const CLEANUP_PATH_FIELDS = ['filePath', 'memeFilePath', 'reviewFilePath'];
const MEME_CLEANUP_PATH_FIELDS = ['filePath', 'memeFilePath'];
// 清理日志必须完整读取以避免截断历史，但仍要有硬上限防止异常大文件拖垮进程；
// 超过上限时 fail-closed 保留原日志和文件，交给人工处理。
const CLEANUP_LOG_MAX_BYTES = 64 * 1024 * 1024;

function createHttpErrorFallback(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

function stripJsonLineInternalFields(item = {}) {
  const rest = { ...item };
  delete rest.__line;
  delete rest.id;
  return rest;
}

function writeJsonLines(filePath, items = []) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = items
    .map(item => JSON.stringify(stripJsonLineInternalFields(item), null, 0))
    .join('\n');
  // 清理操作会截短历史日志；直接覆盖时崩溃会留下半份 JSONL。先写同目录临时
  // 文件并 fsync，再原子替换，读取方永远只能看到完整旧文件或完整新文件。
  const tempFile = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tempFile, 'wx', 0o600);
    fs.writeFileSync(fd, content ? `${content}\n` : '', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempFile, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Preserve the original write error. */ }
    }
    try { fs.unlinkSync(tempFile); } catch { /* Best-effort temp cleanup. */ }
    throw error;
  }
}

function isPathInsideDir(targetPath = '', baseDir = '') {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  const relative = path.relative(resolvedBase, resolvedTarget);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function normalizeMatcherList(value) {
  const items = Array.isArray(value)
    ? value
    : String(value || '').split(/[\n,，;；]/);
  return items.map(item => String(item || '').trim()).filter(Boolean);
}

function textIncludesToken(value = '', token = '') {
  const text = String(value || '').trim().toLowerCase();
  const keyword = String(token || '').trim().toLowerCase();
  return Boolean(text && keyword && text.includes(keyword));
}

export function createImageMonitorConsole(options = {}) {
  const imageMonitorDir = options.imageMonitorDir || '';
  const reviewLogFile = options.reviewLogFile || path.join(imageMonitorDir, 'review-log.jsonl');
  const memeIndexFile = options.memeIndexFile || path.join(imageMonitorDir, 'meme-index.jsonl');
  const memeDir = options.memeDir || path.join(imageMonitorDir, 'memes');
  const createHttpError = typeof options.createHttpError === 'function' ? options.createHttpError : createHttpErrorFallback;
  const getRealPathSafe = typeof options.getRealPathSafe === 'function' ? options.getRealPathSafe : value => path.resolve(value);
  const getImageMonitorConfig = typeof options.getImageMonitorConfig === 'function' ? options.getImageMonitorConfig : () => ({});
  const getPageSize = typeof options.getPageSize === 'function' ? options.getPageSize : () => 20;
  const paginateItems = typeof options.paginateItems === 'function'
    ? options.paginateItems
    : ((items = []) => ({ items: Array.isArray(items) ? items : [] }));
  const sendJson = typeof options.sendJson === 'function' ? options.sendJson : null;
  const sendBinary = typeof options.sendBinary === 'function' ? options.sendBinary : null;
  const pendingCleanupFile = path.join(imageMonitorDir, '.cleanup-pending.json');

  function resolveCandidatePath(filePath = '') {
    const rawPath = String(filePath || '').trim();
    if (!rawPath) {
      return '';
    }
    const resolvedPath = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(imageMonitorDir, rawPath);
    if (!isPathInsideDir(resolvedPath, imageMonitorDir)) {
      return '';
    }
    return resolvedPath;
  }

  function normalizeCleanupPath(value = '') {
    const resolved = resolveCandidatePath(value) || '';
    // Windows 文件系统大小写不敏感：待删清单、保留引用和日志引用必须使用
    // 同一个比较键，否则同一文件的 Shared.PNG / shared.png 会被当成两个。
    return resolved && process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  function collectCleanupPaths(entries = [], fields = CLEANUP_PATH_FIELDS) {
    const paths = new Set();
    for (const entry of entries) {
      for (const field of fields) {
        const target = normalizeCleanupPath(entry?.[field]);
        if (target) paths.add(target);
      }
    }
    return [...paths];
  }

  // 清理会整文件重写日志，必须完整读取并拒绝损坏行：默认的尾部窗口读取
  // 只用于展示，拿它的结果回写会把更早的记录永久截掉。
  function readCleanupSourceEntries(filePath, label) {
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > CLEANUP_LOG_MAX_BYTES) {
        throw new Error(`日志超过 ${Math.round(CLEANUP_LOG_MAX_BYTES / 1024 / 1024)}MB 安全读取上限`);
      }
      return readJsonLines(filePath, {
        strict: true,
        maxBytes: CLEANUP_LOG_MAX_BYTES,
        maxLines: CLEANUP_LOG_MAX_BYTES,
      });
    } catch (error) {
      throw createHttpError(
        500,
        `${label}读取失败，已取消清理并保留原日志：${error.message}`,
        'IMAGE_MONITOR_CLEANUP_LOG_READ_FAILED',
      );
    }
  }

  function readPendingCleanupPaths() {
    try {
      if (!fs.existsSync(pendingCleanupFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(pendingCleanupFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : parsed?.paths;
      return Array.isArray(list) ? list.map(normalizeCleanupPath).filter(Boolean) : [];
    } catch {
      try {
        fs.renameSync(pendingCleanupFile, `${pendingCleanupFile}.corrupt-${Date.now()}`);
      } catch { /* best-effort */ }
      return [];
    }
  }

  function writePendingCleanupPaths(paths = []) {
    const unique = [...new Set((Array.isArray(paths) ? paths : []).map(normalizeCleanupPath).filter(Boolean))];
    if (unique.length === 0) {
      try {
        fs.rmSync(pendingCleanupFile, { force: true });
      } catch { /* best-effort */ }
      return;
    }
    const dir = path.dirname(pendingCleanupFile);
    const tempFile = path.join(dir, `.${path.basename(pendingCleanupFile)}.${process.pid}.${randomUUID()}.tmp`);
    let fd;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fd = fs.openSync(tempFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({
        updatedAt: new Date().toISOString(),
        paths: unique,
      }, null, 2), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tempFile, pendingCleanupFile);
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* preserve original error */ }
      }
      try { fs.unlinkSync(tempFile); } catch { /* best-effort temp cleanup */ }
      throw error;
    }
  }

  function readCleanupLogEntries(filePath) {
    if (!fs.existsSync(filePath)) return [];
    if (fs.statSync(filePath).size > CLEANUP_LOG_MAX_BYTES) {
      const error = new Error(`日志超过 ${Math.round(CLEANUP_LOG_MAX_BYTES / 1024 / 1024)}MB 安全读取上限`);
      error.code = 'IMAGE_MONITOR_CLEANUP_JOURNAL_UNSAFE';
      throw error;
    }
    return fs.readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map((line, index) => {
        try {
          return JSON.parse(line);
        } catch {
          const error = new Error(`清理日志第 ${index + 1} 行不是有效 JSON`);
          error.code = 'IMAGE_MONITOR_CLEANUP_JOURNAL_UNSAFE';
          throw error;
        }
      });
  }

  function retryPendingCleanup() {
    const paths = readPendingCleanupPaths();
    if (paths.length === 0) return { deleted: 0, remainingPaths: [] };
    // 只删除日志已不再引用的路径。清单可能在“写清单后、写日志前”崩溃，
    // 此时旧日志仍引用文件，必须保留而不是误删。日志读取失败时宁可不删。
    let reviewLogEntries;
    let memeLogEntries;
    try {
      reviewLogEntries = readCleanupLogEntries(reviewLogFile);
      memeLogEntries = readCleanupLogEntries(memeIndexFile);
    } catch (error) {
      throw createHttpError(500, `待删清单无法确认日志引用，已保留文件：${error.message}`, error.code || 'IMAGE_MONITOR_CLEANUP_JOURNAL_UNSAFE');
    }
    const reviewReferenced = new Set(collectCleanupPaths(reviewLogEntries));
    const memeReferenced = new Set(collectCleanupPaths(memeLogEntries));
    const resolvedMemeDir = path.resolve(memeDir);
    const remainingPaths = [];
    let deleted = 0;
    for (const target of paths) {
      // 表情包文件删除后审核日志仍会保留 memeFilePath 引用（表情包索引才是
      // 归属来源）；这类路径只按索引判定，否则失败的删除永远无法重试。
      const isMemeFile = isPathInsideDir(path.resolve(target), resolvedMemeDir);
      const stillReferenced = isMemeFile
        ? memeReferenced.has(target)
        : (reviewReferenced.has(target) || memeReferenced.has(target));
      if (stillReferenced) continue;
      const result = deleteLocalFile(target);
      if (result.deleted) deleted += 1;
      else if (result.failed) remainingPaths.push(target);
    }
    writePendingCleanupPaths(remainingPaths);
    return { deleted, remainingPaths };
  }

  function getLocalImageContentType(filePath = '') {
    const extension = path.extname(String(filePath || '')).toLowerCase();
    const contentTypes = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.bmp': 'image/bmp',
      '.avif': 'image/avif',
    };
    const contentType = contentTypes[extension];
    if (!contentType) {
      throw createHttpError(415, 'Unsupported local image type.', 'IMAGE_MONITOR_LOCAL_IMAGE_UNSUPPORTED_TYPE');
    }
    return contentType;
  }

  function pushPathCandidate(candidates, filePath = '') {
    const normalized = String(filePath || '').trim();
    if (normalized) {
      candidates.push(normalized);
    }
  }

  function pushJoinedPathCandidate(candidates, ...segments) {
    const normalizedSegments = segments.map(segment => String(segment || '').trim()).filter(Boolean);
    if (normalizedSegments.length === segments.length) {
      candidates.push(path.join(...normalizedSegments));
    }
  }

  function findMemeEntryByHash(hash = '', memeEntries = []) {
    const normalizedHash = String(hash || '').trim();
    if (!normalizedHash || !Array.isArray(memeEntries)) {
      return null;
    }
    return memeEntries.find(item => String(item.hash || '').trim() === normalizedHash) || null;
  }

  function buildLocalPathCandidates(entry = {}, type = 'review', memeEntries = []) {
    const candidates = [];
    const targetType = String(type || 'review').trim();
    const appendMemeEntryCandidates = memeEntry => {
      if (!memeEntry) {
        return;
      }
      pushPathCandidate(candidates, memeEntry.filePath);
      pushJoinedPathCandidate(candidates, memeDir, memeEntry.relativeDir, memeEntry.fileName);
      pushJoinedPathCandidate(
        candidates,
        memeDir,
        memeEntry.character || memeEntry.folder,
        memeEntry.emotion || 'default',
        memeEntry.fileName,
      );
      pushJoinedPathCandidate(candidates, memeDir, memeEntry.folder, memeEntry.fileName);
    };

    if (targetType === 'meme') {
      appendMemeEntryCandidates(entry);
      return candidates;
    }

    pushPathCandidate(candidates, entry.reviewFilePath);
    pushJoinedPathCandidate(candidates, imageMonitorDir, entry.reviewRelativePath);
    pushJoinedPathCandidate(candidates, imageMonitorDir, 'reviews', entry.reviewFileName);
    const reviewDate = String(entry.reviewedAt || '').slice(0, 10);
    const reviewGroupId = String(entry.groupId || 'unknown').trim() || 'unknown';
    if (entry.hash && reviewDate) {
      for (const ext of ['jpg', 'png', 'gif', 'webp', 'avif', 'bmp']) {
        pushJoinedPathCandidate(candidates, imageMonitorDir, 'reviews', reviewDate, reviewGroupId, `${String(entry.hash).slice(0, 16)}.${ext}`);
      }
    }
    pushPathCandidate(candidates, entry.memeFilePath);
    pushPathCandidate(candidates, entry.filePath);
    appendMemeEntryCandidates(findMemeEntryByHash(entry.hash, memeEntries));
    pushJoinedPathCandidate(candidates, memeDir, entry.memeCharacter, entry.memeEmotion || 'default', entry.memeFileName);
    pushJoinedPathCandidate(candidates, memeDir, entry.memeCharacter, entry.memeFileName);
    return candidates;
  }

  function resolveLocalImagePath(entry = {}, type = 'review', memeEntries = []) {
    const candidates = buildLocalPathCandidates(entry, type, memeEntries);
    for (const candidate of candidates) {
      const resolvedPath = resolveCandidatePath(candidate);
      if (!resolvedPath) {
        continue;
      }
      try {
        if (!fs.existsSync(resolvedPath)) {
          continue;
        }
        const realPath = getRealPathSafe(resolvedPath) || resolvedPath;
        const realBasePath = getRealPathSafe(imageMonitorDir) || path.resolve(imageMonitorDir);
        if (!isPathInsideDir(realPath, realBasePath)) {
          continue;
        }
        const stat = fs.statSync(realPath);
        if (stat.isFile()) {
          return realPath;
        }
      } catch {
        // Try the next candidate.
      }
    }
    return '';
  }

  function buildLocalImageUrl(type = 'review', entryId = '') {
    const targetType = String(type || 'review').trim() === 'meme' ? 'meme' : 'review';
    const id = String(entryId || '').trim();
    if (!id) {
      return '';
    }
    return `/api/logs/image-monitor/local-image?type=${encodeURIComponent(targetType)}&id=${encodeURIComponent(id)}`;
  }

  function getOriginalImageUrl(entry = {}, type = 'review') {
    return String(type === 'meme' ? entry.sourceUrl || entry.imageUrl || '' : entry.imageUrl || entry.sourceUrl || '').trim();
  }

  function decorateLogEntry(entry = {}, type = 'review', memeEntries = []) {
    const targetType = String(type || 'review').trim() === 'meme' ? 'meme' : 'review';
    const id = String(entry.id || entry.entryId || entry.__line || '').trim();
    const localPath = resolveLocalImagePath(entry, targetType, memeEntries);
    const localImageUrl = localPath ? buildLocalImageUrl(targetType, id) : '';
    const originalImageUrl = getOriginalImageUrl(entry, targetType);
    const remotePreviewUrl = originalImageUrl ? `/api/image-proxy?url=${encodeURIComponent(originalImageUrl)}` : '';
    return {
      ...entry,
      localImageAvailable: Boolean(localImageUrl),
      localImagePath: localPath ? path.relative(imageMonitorDir, localPath).replace(/\\/g, '/') : '',
      originalImageUrl,
      previewUrl: localImageUrl || remotePreviewUrl,
      openImageUrl: localImageUrl || originalImageUrl,
    };
  }

  function findRawLogEntry(type, entryId) {
    const targetType = String(type || 'review').trim();
    const targetId = String(entryId || '').trim();
    if (!targetId) {
      return null;
    }
    const items = readJsonLines(targetType === 'meme' ? memeIndexFile : reviewLogFile)
      .map(item => ({
        ...item,
        id: String(item.entryId || item.__line || ''),
      }))
    return items.find(item => item.id === targetId || String(item.entryId || '') === targetId
      || String(item.__line || '') === targetId) || null;
  }

  function serveLocalImage(res, type, entryId) {
    if (!sendJson || !sendBinary) {
      throw createHttpError(500, '图片监控本地图片服务未完成初始化', 'IMAGE_MONITOR_CONSOLE_NOT_READY');
    }
    const targetType = String(type || 'review').trim() === 'meme' ? 'meme' : 'review';
    const entry = findRawLogEntry(targetType, entryId);
    if (!entry) {
      return sendJson(res, { success: false, error: 'Not found' }, 404);
    }
    const memeEntries = targetType === 'review' ? readJsonLines(memeIndexFile) : [];
    const filePath = resolveLocalImagePath(entry, targetType, memeEntries);
    if (!filePath) {
      return sendJson(res, { success: false, error: 'Local image not found' }, 404);
    }
    const contentType = getLocalImageContentType(filePath);
    let fd;
    let buffer;
    try {
      // 校验与读取之间仍可能发生替换：尽量用 O_NOFOLLOW 打开最终路径，
      // 并从已打开的文件句柄读取，避免再按路径跟随一次 symlink。
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        return sendJson(res, { success: false, error: 'Local image not found' }, 404);
      }
      buffer = fs.readFileSync(fd);
    } catch (error) {
      if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error?.code)) {
        return sendJson(res, { success: false, error: 'Local image not found' }, 404);
      }
      throw error;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* Best-effort descriptor cleanup. */ }
      }
    }
    return sendBinary(res, buffer, 200, {
      'Content-Type': contentType,
      'Content-Length': buffer.length,
    });
  }

  function deleteLocalFile(filePath = '') {
    const targetPath = String(filePath || '').trim();
    if (!targetPath) {
      return { skipped: true, reason: 'empty_path' };
    }
    const resolvedPath = path.resolve(targetPath);
    if (!isPathInsideDir(resolvedPath, imageMonitorDir)) {
      return { skipped: true, reason: 'outside_image_monitor_dir', filePath: resolvedPath };
    }
    let realBase;
    let realTarget;
    try {
      // 词法路径在 base 内不代表真实文件在 base 内：目录 symlink 可以把
      // unlink 指到数据目录外。删除前用 realpath 对实际 inode 再校验一次。
      realBase = fs.realpathSync.native ? fs.realpathSync.native(imageMonitorDir) : fs.realpathSync(imageMonitorDir);
      realTarget = fs.realpathSync.native ? fs.realpathSync.native(resolvedPath) : fs.realpathSync(resolvedPath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { skipped: true, reason: 'not_found', filePath: resolvedPath };
      }
      return { failed: true, filePath: resolvedPath, error: error.message };
    }
    if (!isPathInsideDir(realTarget, realBase)) {
      return { skipped: true, reason: 'outside_image_monitor_dir', filePath: resolvedPath, realPath: realTarget };
    }
    try {
      if (fs.lstatSync(resolvedPath).isSymbolicLink()) {
        return { skipped: true, reason: 'symlink', filePath: resolvedPath };
      }
      const stat = fs.statSync(realTarget);
      if (!stat.isFile()) {
        return { skipped: true, reason: 'not_file', filePath: resolvedPath };
      }
      fs.unlinkSync(realTarget);
      return { deleted: true, filePath: resolvedPath };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { skipped: true, reason: 'not_found', filePath: resolvedPath };
      }
      return { failed: true, filePath: resolvedPath, error: error.message };
    }
  }

  function cleanupEmptyDirectories(rootDir = '') {
    const root = path.resolve(rootDir);
    if (!fs.existsSync(root)) {
      return { removedDirs: 0, failedDirs: 0 };
    }
    let removedDirs = 0;
    let failedDirs = 0;

    const visit = dirPath => {
      const resolvedDir = path.resolve(dirPath);
      if (resolvedDir !== root && !isPathInsideDir(resolvedDir, root)) {
        return false;
      }
      let entries = [];
      try {
        entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
      } catch {
        failedDirs += 1;
        return false;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          visit(path.join(resolvedDir, entry.name));
        }
      }
      if (resolvedDir === root) {
        return false;
      }
      try {
        if (fs.readdirSync(resolvedDir).length === 0) {
          fs.rmdirSync(resolvedDir);
          removedDirs += 1;
          return true;
        }
      } catch {
        failedDirs += 1;
      }
      return false;
    };

    visit(root);
    return { removedDirs, failedDirs };
  }

  function matchesMemeSaveFilter(entry = {}, cfg = {}) {
    const allowedCharacters = normalizeMatcherList(cfg.saveMemeCharacters);
    const allowedKeywords = normalizeMatcherList(cfg.saveMemeKeywords);
    if (allowedCharacters.length === 0 && allowedKeywords.length === 0) {
      return true;
    }
    const character = String(entry.character || entry.memeCharacter || entry.folder || '').trim();
    const emotion = String(entry.emotion || entry.memeEmotion || '').trim();
    const searchFields = [
      character,
      emotion,
      entry.summary,
      entry.fileName,
      entry.relativeDir,
      ...(Array.isArray(entry.memeTags) ? entry.memeTags : []),
      ...(Array.isArray(entry.keywords) ? entry.keywords : []),
      ...(Array.isArray(entry.memeKeywords) ? entry.memeKeywords : []),
    ].filter(Boolean);
    return allowedCharacters.some(item => textIncludesToken(character, item))
      || allowedKeywords.some(keyword => searchFields.some(value => textIncludesToken(value, keyword)));
  }

  function cleanupNonMemePayload() {
    const pending = retryPendingCleanup();
    const reviewEntries = readCleanupSourceEntries(reviewLogFile, '图片审核日志');
    const memeEntries = readCleanupSourceEntries(memeIndexFile, '表情包索引');
    const memeHashes = new Set(
      reviewEntries
        .filter(item => item.isMeme === true && item.hash)
        .map(item => String(item.hash)),
    );
    const nonMemeEntries = reviewEntries.filter(item => item.isMeme === false);
    const nonMemeHashes = new Set(
      nonMemeEntries
        .filter(item => item.hash && !memeHashes.has(String(item.hash)))
        .map(item => String(item.hash)),
    );
    const keptReviewEntries = reviewEntries.filter(item => item.isMeme !== false);
    const removedMemeEntries = memeEntries.filter(item => item.hash && nonMemeHashes.has(String(item.hash)));
    const keptMemeEntries = memeEntries.filter(item => !(item.hash && nonMemeHashes.has(String(item.hash))));
    // 同一张图可能被多次审核：保留记录仍引用同一文件时不能因为旧记录被删就删除文件。
    const keptPaths = new Set(collectCleanupPaths([...keptReviewEntries, ...keptMemeEntries]));
    const cleanupPaths = [...new Set(
      [
        ...pending.remainingPaths,
        ...collectCleanupPaths([...nonMemeEntries, ...removedMemeEntries]),
      ].filter(target => !keptPaths.has(target)),
    )];
    writePendingCleanupPaths(cleanupPaths);

    // 先提交日志，再删除文件：日志写失败时保留全部文件，避免出现
    // “文件已不可逆删除、日志仍保留记录”的半清理状态。
    if (keptReviewEntries.length !== reviewEntries.length) {
      writeJsonLines(reviewLogFile, keptReviewEntries);
    }
    if (keptMemeEntries.length !== memeEntries.length) {
      writeJsonLines(memeIndexFile, keptMemeEntries);
    }

    const failedCleanupPaths = [];
    const fileResults = [];
    for (const item of [...nonMemeEntries, ...removedMemeEntries]) {
      for (const filePath of [item.filePath, item.memeFilePath, item.reviewFilePath]) {
        const normalizedPath = normalizeCleanupPath(filePath);
        if (normalizedPath && keptPaths.has(normalizedPath)) {
          fileResults.push({ skipped: true, reason: 'referenced_by_kept_entry', filePath: normalizedPath });
          continue;
        }
        const result = deleteLocalFile(filePath);
        if (result.failed) failedCleanupPaths.push(result.filePath || filePath);
        if (!result.skipped || result.reason !== 'empty_path') {
          fileResults.push(result);
        }
      }
    }
    writePendingCleanupPaths([...pending.remainingPaths, ...failedCleanupPaths]);

    const emptyDirResult = cleanupEmptyDirectories(memeDir);

    return {
      success: true,
      scannedReviewRecords: reviewEntries.length,
      removedReviewRecords: nonMemeEntries.length,
      keptReviewRecords: keptReviewEntries.length,
      scannedMemeRecords: memeEntries.length,
      removedMemeRecords: removedMemeEntries.length,
      deletedFiles: fileResults.filter(item => item.deleted).length,
      skippedFiles: fileResults.filter(item => item.skipped).length,
      failedFiles: fileResults.filter(item => item.failed).length,
      removedEmptyDirs: emptyDirResult.removedDirs,
      failedEmptyDirs: emptyDirResult.failedDirs,
      fileResults: fileResults.slice(0, 50),
    };
  }

  function cleanupUnmatchedMemePayload() {
    const pending = retryPendingCleanup();
    const imageMonitorConfig = getImageMonitorConfig() || {};
    const allowedCharacters = normalizeMatcherList(imageMonitorConfig.saveMemeCharacters);
    const allowedKeywords = normalizeMatcherList(imageMonitorConfig.saveMemeKeywords);
    if (allowedCharacters.length === 0 && allowedKeywords.length === 0) {
      return {
        success: true,
        skipped: true,
        reason: 'no_save_filter',
        message: '未配置入库角色或关键词白名单，跳过清理',
        removedMemeRecords: 0,
        deletedFiles: 0,
        removedEmptyDirs: 0,
      };
    }

    const memeEntries = readCleanupSourceEntries(memeIndexFile, '表情包索引');
    const keptMemeEntries = memeEntries.filter(item => matchesMemeSaveFilter(item, imageMonitorConfig));
    const removedMemeEntries = memeEntries.filter(item => !matchesMemeSaveFilter(item, imageMonitorConfig));
    const keptPaths = new Set(collectCleanupPaths(keptMemeEntries, MEME_CLEANUP_PATH_FIELDS));
    const cleanupPaths = [...new Set([
      ...pending.remainingPaths,
      ...collectCleanupPaths(removedMemeEntries, MEME_CLEANUP_PATH_FIELDS),
    ].filter(target => !keptPaths.has(target)))];
    writePendingCleanupPaths(cleanupPaths);

    // 同 cleanupNonMemePayload：先把索引落盘，成功后再删除图片文件。
    if (keptMemeEntries.length !== memeEntries.length) {
      writeJsonLines(memeIndexFile, keptMemeEntries);
    }

    const failedCleanupPaths = [];
    const fileResults = [];
    for (const item of removedMemeEntries) {
      // 表情包文件可能落在 filePath 或旧版 memeFilePath；两者都要处理，
      // 但不能碰仍被保留记录引用的同一文件。
      for (const filePath of [item.filePath, item.memeFilePath]) {
        const normalizedPath = normalizeCleanupPath(filePath);
        if (normalizedPath && keptPaths.has(normalizedPath)) {
          fileResults.push({ skipped: true, reason: 'referenced_by_kept_entry', filePath: normalizedPath });
          continue;
        }
        const result = deleteLocalFile(filePath);
        if (result.failed) failedCleanupPaths.push(result.filePath || filePath);
        if (!result.skipped || result.reason !== 'empty_path') {
          fileResults.push(result);
        }
      }
    }
    writePendingCleanupPaths([...pending.remainingPaths, ...failedCleanupPaths]);

    const emptyDirResult = cleanupEmptyDirectories(memeDir);

    return {
      success: true,
      scannedMemeRecords: memeEntries.length,
      removedMemeRecords: removedMemeEntries.length,
      keptMemeRecords: keptMemeEntries.length,
      deletedFiles: fileResults.filter(item => item.deleted).length,
      skippedFiles: fileResults.filter(item => item.skipped).length,
      failedFiles: fileResults.filter(item => item.failed).length,
      removedEmptyDirs: emptyDirResult.removedDirs,
      failedEmptyDirs: emptyDirResult.failedDirs,
      fileResults: fileResults.slice(0, 50),
    };
  }

  function buildLogPayload(filters = {}) {
    const query = String(filters.query || '').trim().toLowerCase();
    const type = String(filters.type || 'review').trim();
    const risk = String(filters.risk || '').trim().toLowerCase();
    const isMeme = String(filters.isMeme || '').trim().toLowerCase();
    const groupId = String(filters.groupId || '').trim();
    const userId = String(filters.userId || '').trim();
    const alerted = String(filters.alerted || '').trim().toLowerCase();
    const recalled = String(filters.recalled || '').trim().toLowerCase();
    const startAt = String(filters.startAt || '').trim();
    const endAt = String(filters.endAt || '').trim();
    const startMs = startAt ? Date.parse(startAt) : NaN;
    const endMs = endAt ? Date.parse(endAt) : NaN;
    const page = Number(filters.page || 1);
    const pageSize = Number(filters.pageSize || getPageSize());
    const targetType = type === 'meme' ? 'meme' : 'review';
    const memeEntries = targetType === 'review' ? readJsonLines(memeIndexFile) : [];
    const raw = readJsonLines(targetType === 'meme' ? memeIndexFile : reviewLogFile)
      .map(item => ({
        ...item,
        id: String(item.entryId || item.__line || ''),
      }))
      .filter(item => {
        if (groupId && String(item.groupId || '') !== groupId) {
          return false;
        }
        if (userId && String(item.userId || '') !== userId) {
          return false;
        }
        const itemTime = Date.parse(String(item.reviewedAt || item.savedAt || ''));
        if (Number.isFinite(startMs) && (!Number.isFinite(itemTime) || itemTime < startMs)) {
          return false;
        }
        if (Number.isFinite(endMs) && (!Number.isFinite(itemTime) || itemTime > endMs)) {
          return false;
        }
        if (targetType !== 'meme' && risk && String(item.riskLevel || '').trim().toLowerCase() !== risk) {
          return false;
        }
        if (targetType !== 'meme' && isMeme) {
          const flag = item.isMeme === true;
          if (isMeme === 'true' && !flag) return false;
          if (isMeme === 'false' && flag) return false;
        }
        if (targetType !== 'meme' && alerted) {
          const flag = item.alerted === true;
          if (alerted === 'true' && !flag) return false;
          if (alerted === 'false' && flag) return false;
        }
        if (targetType !== 'meme' && recalled) {
          const flag = item.recalled === true;
          if (recalled === 'true' && !flag) return false;
          if (recalled === 'false' && flag) return false;
        }
        if (!query) return true;
        return [
          item.groupId,
          item.userId,
          item.messageId,
          item.summary,
          item.memeCharacter,
          item.memeEmotion,
          item.character,
          item.emotion,
          item.relativeDir,
          ...(item.memeKeywords || []),
          ...(item.keywords || []),
          ...(item.memeTags || []),
          ...(item.riskCategories || []),
          item.error,
          item.fileName,
          item.memeFileName,
          item.memeSaveReason,
        ]
          .some(value => String(value || '').toLowerCase().includes(query));
      })
      .sort((a, b) => String(b.reviewedAt || b.savedAt || '').localeCompare(String(a.reviewedAt || a.savedAt || '')));
    const payload = paginateItems(raw, page, pageSize);
    return {
      ...payload,
      items: payload.items.map(item => decorateLogEntry(item, targetType, memeEntries)),
    };
  }

  function findLogEntry(type, entryId) {
    const targetType = String(type || 'review').trim() === 'meme' ? 'meme' : 'review';
    const item = findRawLogEntry(targetType, entryId);
    if (!item) {
      return null;
    }
    const memeEntries = targetType === 'review' ? readJsonLines(memeIndexFile) : [];
    return decorateLogEntry(item, targetType, memeEntries);
  }

  return {
    buildLogPayload,
    cleanupNonMemePayload,
    cleanupUnmatchedMemePayload,
    findLogEntry,
    serveLocalImage,
  };
}
