// 更新备份中心：读取 plugin-update 冲突备份 manifest，预览并恢复冲突本地改动，
// 清理过期备份，以及汇总配置定时备份 / Agent 工作区备份信息。
// 恢复只写工作区文件，不改 Git 提交历史；覆盖/删除当前文件前先把当前文件复制到备份根目录内的隐藏目录 .restore-safety。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650;
const MAX_PREVIEW_ITEMS = 1000;
const MAX_RESTORE_HISTORY = 20;
const RESTORE_HISTORY_FILE = 'restore-history.json';
const SAFETY_ROOT_NAME = '.restore-safety';
const SAFETY_MANIFEST_FILE = 'safety-manifest.json';
const BACKUP_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function fallbackHttpError(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(String(message || 'Internal Server Error'));
  error.statusCode = Math.min(599, Math.max(400, Number(statusCode || 500)));
  if (code) error.code = String(code);
  return error;
}

function normalizeRelPath(value = '') {
  return String(value || '').replace(/\\/g, '/').replace(/^\.?\//, '');
}

function isSafeRestorePath(value = '') {
  if (!value || typeof value !== 'string') return false;
  if (value.includes('\0') || path.isAbsolute(value)) return false;
  const normalized = normalizeRelPath(value);
  if (!normalized) return false;
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return false;
  if (parts[0] === '.git') return false;
  return true;
}

function normalizeId(value = '') {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('.') || !BACKUP_ID_PATTERN.test(raw) || raw.includes('..')) return '';
  return raw;
}

function formatStamp(ms = Date.now()) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function formatIso(value = '') {
  if (value === undefined || value === null || value === '') return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function readLstat(target = '') {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function safeReadJson(file = '') {
  try {
    if (!fs.existsSync(file)) return { exists: false, value: null, error: '' };
    return { exists: true, value: JSON.parse(fs.readFileSync(file, 'utf8')), error: '' };
  } catch (error) {
    return { exists: true, value: null, error: String(error?.message || error) };
  }
}

function writeJsonAtomic(file = '', value = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function measureDirectory(rootDir = '') {
  let bytes = 0;
  let files = 0;
  const stack = [rootDir];
  let visited = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 50000) return { bytes, files, truncated: true };
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(target);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(target);
        bytes += Number(stat.size || 0);
        files += 1;
      } catch {
        // ignore race
      }
    }
  }
  return { bytes, files, truncated: false };
}

export function createPluginUpdateBackupManager(options = {}) {
  const logger = options.logger || { info: () => {}, warn: () => {}, error: () => {} };
  const createHttpError = typeof options.createHttpError === 'function'
    ? options.createHttpError
    : fallbackHttpError;
  const pluginRoot = path.resolve(options.pluginRoot || process.cwd());
  const backupRoot = path.resolve(options.backupRoot || path.join(pluginRoot, 'backups'));
  const settingsFile = path.resolve(options.settingsFile || path.join(backupRoot, '..', 'plugin-update-backup-settings.json'));
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const runGit = typeof options.runGit === 'function' ? options.runGit : null;
  const getActiveJob = typeof options.getActiveJob === 'function' ? options.getActiveJob : () => null;
  const listScheduledBackups = typeof options.listScheduledBackups === 'function' ? options.listScheduledBackups : () => [];

  function normalizeRetentionDays(value, fallback = DEFAULT_RETENTION_DAYS) {
    const num = Number(value);
    if (!Number.isInteger(num) || num < MIN_RETENTION_DAYS || num > MAX_RETENTION_DAYS) return fallback;
    return num;
  }

  function readSettings() {
    const parsed = safeReadJson(settingsFile);
    const raw = parsed.value && typeof parsed.value === 'object' ? parsed.value.retentionDays : undefined;
    return { retentionDays: normalizeRetentionDays(raw, DEFAULT_RETENTION_DAYS) };
  }

  function updateSettingsPayload(body = {}) {
    const raw = body?.retentionDays;
    const num = Number(raw);
    if (!Number.isInteger(num) || num < MIN_RETENTION_DAYS || num > MAX_RETENTION_DAYS) {
      throw createHttpError(400, `保留天数需为 ${MIN_RETENTION_DAYS}~${MAX_RETENTION_DAYS} 的整数`, 'BACKUP_RETENTION_INVALID');
    }
    const settings = { retentionDays: num };
    try {
      writeJsonAtomic(settingsFile, settings);
    } catch (error) {
      throw createHttpError(500, `保存备份保留策略失败：${error.message || error}`, 'BACKUP_SETTINGS_SAVE_FAILED');
    }
    return { success: true, settings };
  }

  function loadBackupManifest(dir = '', id = '') {
    const file = path.join(dir, 'backup-manifest.json');
    const parsed = safeReadJson(file);
    if (!parsed.exists) {
      throw createHttpError(404, `备份 ${id} 缺少 backup-manifest.json`, 'BACKUP_MANIFEST_MISSING');
    }
    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      throw createHttpError(409, `备份 ${id} 的 manifest 无法解析：${parsed.error || '格式无效'}`, 'BACKUP_MANIFEST_INVALID');
    }
    const manifest = parsed.value;
    const invalidPaths = [];
    const normalizeItems = (list = [], type = 'tracked') => {
      if (!Array.isArray(list)) return [];
      const result = [];
      for (const raw of list) {
        const rawPath = typeof raw === 'string' ? raw : (raw?.path || '');
        const rel = normalizeRelPath(rawPath);
        if (!isSafeRestorePath(rel)) {
          if (rel || rawPath) invalidPaths.push(String(rawPath));
          continue;
        }
        const existed = raw && typeof raw === 'object' ? raw.existed === true : true;
        result.push({
          type,
          path: rel,
          key: `${type}:${rel}`,
          existed,
          status: raw && typeof raw === 'object' ? String(raw.status || '') : '',
        });
      }
      return result;
    };
    const tracked = normalizeItems(manifest.tracked, 'tracked');
    const untracked = normalizeItems(manifest.untracked, 'untracked');
    return {
      raw: manifest,
      jobId: String(manifest.jobId || ''),
      createdAt: formatIso(manifest.createdAt),
      fromHash: String(manifest.fromHash || ''),
      toHash: String(manifest.toHash || ''),
      remote: {
        name: String(manifest.remote?.name || ''),
        url: String(manifest.remote?.url || ''),
      },
      branch: String(manifest.branch || ''),
      patchSaved: manifest.patchSaved === true,
      tracked,
      untracked,
      items: [...tracked, ...untracked],
      invalidPaths,
    };
  }

  function ensureInsideRoot(target = '', root = backupRoot, label = '备份目录') {
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(target);
    if (resolved === resolvedRoot || !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw createHttpError(400, `非法的${label}路径`, 'BACKUP_PATH_INVALID');
    }
    return resolved;
  }

  function ensureTargetParentRealInsidePlugin(targetFile = '') {
    const resolvedRoot = path.resolve(pluginRoot);
    let existingDir = path.dirname(targetFile);
    const visited = new Set();
    while (!visited.has(existingDir)) {
      visited.add(existingDir);
      const stat = readLstat(existingDir);
      if (stat) {
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw createHttpError(400, '目标路径的父级不是普通目录', 'BACKUP_PATH_INVALID');
        }
        try {
          const realRoot = fs.realpathSync(resolvedRoot);
          const realDir = fs.realpathSync(existingDir);
          if (realDir !== realRoot && !realDir.startsWith(`${realRoot}${path.sep}`)) {
            throw createHttpError(400, '目标路径父目录越过插件根目录', 'BACKUP_PATH_INVALID');
          }
        } catch (error) {
          if (error?.statusCode) throw error;
          throw createHttpError(400, '无法解析目标路径父目录', 'BACKUP_PATH_INVALID');
        }
        return;
      }
      const parent = path.dirname(existingDir);
      if (parent === existingDir) break;
      existingDir = parent;
    }
    throw createHttpError(400, '目标路径无效', 'BACKUP_PATH_INVALID');
  }

  function resolveBackupDir(id = '') {
    const safeId = normalizeId(id);
    if (!safeId) {
      throw createHttpError(400, '备份 ID 非法', 'BACKUP_ID_INVALID');
    }
    const root = path.resolve(backupRoot);
    if (!fs.existsSync(root) || !readLstat(root)?.isDirectory()) {
      throw createHttpError(404, `备份 ${safeId} 不存在`, 'BACKUP_NOT_FOUND');
    }
    const dir = ensureInsideRoot(path.join(root, safeId), root);
    const stat = readLstat(dir);
    if (!stat || !stat.isDirectory()) {
      throw createHttpError(404, `备份 ${safeId} 不存在`, 'BACKUP_NOT_FOUND');
    }
    try {
      const realRoot = fs.realpathSync(root);
      const realDir = fs.realpathSync(dir);
      if (realDir === realRoot || !realDir.startsWith(`${realRoot}${path.sep}`)) {
        throw createHttpError(400, '备份路径越界', 'BACKUP_PATH_INVALID');
      }
    } catch (error) {
      if (error?.statusCode) throw error;
      throw createHttpError(404, `备份 ${safeId} 不存在`, 'BACKUP_NOT_FOUND');
    }
    return { id: safeId, dir };
  }

  function readRestoreHistory(dir = '') {
    const parsed = safeReadJson(path.join(dir, RESTORE_HISTORY_FILE));
    if (!Array.isArray(parsed.value)) return [];
    return parsed.value.filter(item => item && typeof item === 'object').slice(0, MAX_RESTORE_HISTORY);
  }

  function summarizeBackupEntry(id = '', dir = '', retentionDays = DEFAULT_RETENTION_DAYS) {
    const stat = readLstat(dir);
    const createdAtFallback = stat?.mtimeMs || nowFn();
    const sizeInfo = measureDirectory(dir);
    let manifest = null;
    let manifestError = '';
    try {
      manifest = loadBackupManifest(dir, id);
    } catch (error) {
      manifestError = String(error?.message || error);
    }
    const createdAt = manifest?.createdAt || new Date(createdAtFallback).toISOString();
    const createdMs = Date.parse(createdAt) || createdAtFallback;
    const retentionMs = retentionDays * DAY_MS;
    const expiresMs = createdMs + retentionMs;
    const restoreHistory = manifest ? readRestoreHistory(dir) : [];
    const lastRestore = restoreHistory[0] || null;
    return {
      id,
      validManifest: Boolean(manifest),
      manifestError,
      jobId: manifest?.jobId || '',
      branch: manifest?.branch || '',
      remote: manifest?.remote || { name: '', url: '' },
      fromHash: manifest?.fromHash || '',
      toHash: manifest?.toHash || '',
      fromShort: (manifest?.fromHash || '').slice(0, 8),
      toShort: (manifest?.toHash || '').slice(0, 8),
      createdAt,
      createdAtMs: createdMs,
      expiresAt: new Date(expiresMs).toISOString(),
      expired: nowFn() > expiresMs,
      retentionDays,
      trackedCount: manifest?.tracked?.length || 0,
      untrackedCount: manifest?.untracked?.length || 0,
      fileCount: (manifest?.tracked?.length || 0) + (manifest?.untracked?.length || 0),
      patchSaved: manifest?.patchSaved === true,
      invalidPathCount: manifest?.invalidPaths?.length || 0,
      sizeBytes: sizeInfo.bytes,
      storedFileCount: sizeInfo.files,
      sizeTruncated: sizeInfo.truncated === true,
      restoreCount: restoreHistory.length,
      lastRestore: lastRestore ? {
        at: formatIso(lastRestore.at),
        restoredCount: Number(lastRestore.restoredCount || (Array.isArray(lastRestore.restored) ? lastRestore.restored.length : 0)),
        deletedCount: Number(lastRestore.deletedCount || (Array.isArray(lastRestore.deleted) ? lastRestore.deleted.length : 0)),
        skippedCount: Number(lastRestore.skippedCount || 0),
        safetyBackupDir: String(lastRestore.safetyBackupDir || ''),
      } : null,
    };
  }

  function listBackupEntries(retentionDays = readSettings().retentionDays) {
    const root = path.resolve(backupRoot);
    if (!fs.existsSync(root) || !readLstat(root)?.isDirectory()) return [];
    let dirents = [];
    try {
      dirents = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const entries = [];
    for (const entry of dirents) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const id = normalizeId(entry.name);
      if (!id) continue;
      const dir = path.join(root, id);
      const manifestFile = path.join(dir, 'backup-manifest.json');
      if (!readLstat(manifestFile)?.isFile()) continue;
      try {
        entries.push(summarizeBackupEntry(id, dir, retentionDays));
      } catch (error) {
        logger.warn?.(`[plugin-update] 读取更新备份 ${id} 失败: ${error?.message || error}`);
      }
    }
    entries.sort((a, b) => b.createdAtMs - a.createdAtMs || a.id.localeCompare(b.id));
    return entries;
  }

  function listSafetyEntries(retentionDays = DEFAULT_RETENTION_DAYS) {
    const safetyRoot = path.join(backupRoot, SAFETY_ROOT_NAME);
    if (!fs.existsSync(safetyRoot) || !readLstat(safetyRoot)?.isDirectory()) {
      return { count: 0, bytes: 0, expired: [], root: safetyRoot, retentionDays };
    }
    const retentionMs = retentionDays * DAY_MS;
    const all = [];
    const expired = [];
    for (const entry of fs.readdirSync(safetyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(safetyRoot, entry.name);
      const stat = readLstat(dir);
      const size = measureDirectory(dir).bytes;
      const createdMs = stat?.mtimeMs || nowFn();
      const item = { id: entry.name, dir, bytes: size, createdAtMs: createdMs, expired: nowFn() - createdMs > retentionMs };
      all.push(item);
      if (item.expired) expired.push(item);
    }
    return {
      count: all.length,
      bytes: all.reduce((sum, item) => sum + item.bytes, 0),
      expired,
      root: safetyRoot,
      retentionDays,
    };
  }

  function normalizeScheduledList() {
    let raw = [];
    try {
      raw = listScheduledBackups();
    } catch (error) {
      logger.warn?.(`[plugin-update] 读取配置定时备份列表失败: ${error?.message || error}`);
      raw = [];
    }
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(item => item && typeof item === 'object' && item.name)
      .map(item => ({
        name: String(item.name || ''),
        time: formatIso(item.time) || new Date(Number(item.time) || 0).toISOString(),
        sizeBytes: Number(item.sizeBytes || 0) || 0,
        hasAgentData: item.hasAgentData === true,
        agentFileCount: Number(item.agentFileCount || 0) || 0,
        agentBytes: Number(item.agentBytes || 0) || 0,
        agentDataDamaged: item.agentDataDamaged === true,
      }))
      .sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0))
      .slice(0, 30);
  }

  function buildCenterPayload() {
    const settings = readSettings();
    const entries = listBackupEntries(settings.retentionDays);
    const safety = listSafetyEntries(settings.retentionDays);
    const scheduledBackups = normalizeScheduledList();
    return {
      success: true,
      generatedAt: new Date(nowFn()).toISOString(),
      settings,
      updateBackups: entries,
      summary: {
        count: entries.length,
        expiredCount: entries.filter(item => item.expired).length,
        totalBytes: entries.reduce((sum, item) => sum + item.sizeBytes, 0),
        validCount: entries.filter(item => item.validManifest).length,
        safetyCount: safety.count,
        safetyBytes: safety.bytes,
      },
      scheduledBackups,
      scheduledSummary: {
        count: scheduledBackups.length,
        totalBytes: scheduledBackups.reduce((sum, item) => sum + item.sizeBytes, 0),
        agentCount: scheduledBackups.filter(item => item.hasAgentData).length,
        agentBytes: scheduledBackups.reduce((sum, item) => sum + item.agentBytes, 0),
        latestAt: scheduledBackups[0]?.time || '',
      },
    };
  }

  function assertNotUpdating() {
    const job = getActiveJob();
    if (job && job.status === 'running') {
      throw createHttpError(409, '版本更新任务正在执行，请等待完成后再操作备份', 'UPDATE_IN_PROGRESS');
    }
  }

  function resolveItemFiles(dir, item) {
    const backupFile = ensureInsideRoot(path.join(dir, item.type, item.path), dir, '备份文件');
    const targetFile = ensureInsideRoot(path.join(pluginRoot, item.path), pluginRoot, '工作区文件');
    ensureTargetParentRealInsidePlugin(targetFile);
    return { backupFile, targetFile };
  }

  async function inspectItem(dir, item) {
    const { backupFile, targetFile } = resolveItemFiles(dir, item);
    const base = {
      type: item.type,
      path: item.path,
      key: item.key,
      existedBeforeUpdate: item.existed,
      status: item.status || '',
      action: 'skip',
      classification: '',
      restorable: true,
      requiresOverwriteConfirm: false,
      requiresDeleteConfirm: false,
      reason: '',
      backupExists: false,
      backupBytes: 0,
      backupHashShort: '',
      currentExists: false,
      currentBytes: 0,
      currentHashShort: '',
      currentIsDirectory: false,
      currentIsSymlink: false,
      headExists: null,
      currentMatchesHead: null,
    };
    if (!item.existed) {
      const stat = readLstat(targetFile);
      if (!stat) {
        return { ...base, action: 'skip', classification: 'already_absent', reason: '该文件原本不存在，当前也不存在，无需操作' };
      }
      if (stat.isSymbolicLink()) {
        return { ...base, action: 'error', classification: 'target_is_symlink', restorable: false, reason: '目标路径是符号链接，拒绝自动删除' };
      }
      if (!stat.isFile()) {
        return { ...base, action: 'error', classification: 'target_is_directory', restorable: false, reason: '目标路径不是普通文件，拒绝自动删除' };
      }
      return {
        ...base,
        action: 'delete',
        classification: 'delete_to_match_original',
        requiresDeleteConfirm: true,
        currentExists: true,
        currentBytes: stat.size,
        currentHashShort: sha256(fs.readFileSync(targetFile)).slice(0, 12),
        reason: '该文件在更新前被本地删除；恢复后将删除当前文件以还原原始本地状态',
      };
    }
    const backupStat = readLstat(backupFile);
    if (!backupStat || backupStat.isSymbolicLink() || !backupStat.isFile()) {
      return { ...base, action: 'error', classification: 'backup_missing', restorable: false, reason: '备份目录中缺少该文件，无法恢复' };
    }
    let backupBuffer;
    try {
      backupBuffer = fs.readFileSync(backupFile);
    } catch (error) {
      return { ...base, action: 'error', classification: 'backup_unreadable', restorable: false, reason: `读取备份文件失败：${error.message || error}` };
    }
    const backupHash = sha256(backupBuffer);
    const withBackup = {
      ...base,
      backupExists: true,
      backupBytes: backupBuffer.length,
      backupHashShort: backupHash.slice(0, 12),
    };
    const currentStat = readLstat(targetFile);
    if (!currentStat) {
      return {
        ...withBackup,
        action: 'create',
        classification: 'restore_missing',
        reason: '当前文件不存在，将写回备份内容',
      };
    }
    if (currentStat.isSymbolicLink()) {
      return { ...withBackup, action: 'error', classification: 'target_is_symlink', restorable: false, reason: '目标路径是符号链接，拒绝自动覆盖' };
    }
    if (!currentStat.isFile()) {
      return { ...withBackup, action: 'error', classification: 'target_is_directory', restorable: false, reason: '目标路径不是普通文件，拒绝自动覆盖' };
    }
    let currentBuffer;
    try {
      currentBuffer = fs.readFileSync(targetFile);
    } catch (error) {
      return { ...withBackup, action: 'error', classification: 'current_unreadable', restorable: false, reason: `读取当前文件失败：${error.message || error}` };
    }
    const currentHash = sha256(currentBuffer);
    const withCurrent = {
      ...withBackup,
      currentExists: true,
      currentBytes: currentBuffer.length,
      currentHashShort: currentHash.slice(0, 12),
    };
    if (currentHash === backupHash) {
      return { ...withCurrent, action: 'skip', classification: 'same_as_backup', reason: '当前内容已与备份一致，无需恢复' };
    }
    if (item.type === 'tracked') {
      let headExists = null;
      let currentMatchesHead = null;
      if (runGit) {
        try {
          const headRes = await runGit(['show', `HEAD:${item.path}`], { trim: false, timeoutMs: 10000 });
          if (headRes?.status === 0) {
            headExists = true;
            const headBuffer = Buffer.from(String(headRes.stdout || ''), 'utf8');
            currentMatchesHead = currentBuffer.equals(headBuffer);
          } else {
            headExists = false;
            currentMatchesHead = false;
          }
        } catch {
          headExists = null;
          currentMatchesHead = null;
        }
      }
      if (currentMatchesHead === true) {
        return {
          ...withCurrent,
          headExists,
          currentMatchesHead,
          action: 'overwrite',
          classification: 'overwrite_clean_head',
          reason: '当前文件与 HEAD 一致，将覆盖为备份的本地改动',
        };
      }
      if (headExists === false) {
        return {
          ...withCurrent,
          headExists,
          currentMatchesHead,
          action: 'overwrite',
          classification: 'overwrite_newer_file',
          requiresOverwriteConfirm: true,
          reason: '当前文件不在 HEAD 中（可能是更新或后续新增），覆盖前需确认',
        };
      }
      return {
        ...withCurrent,
        headExists,
        currentMatchesHead,
        action: 'overwrite',
        classification: 'overwrite_modified',
        requiresOverwriteConfirm: true,
        reason: '当前文件与 HEAD 及备份都不同，覆盖会丢失当前内容，需确认',
      };
    }
    return {
      ...withCurrent,
      action: 'overwrite',
      classification: 'overwrite_untracked_conflict',
      requiresOverwriteConfirm: true,
      reason: '当前路径已存在不同内容（可能是更新后新增或后续写入），覆盖前需确认',
    };
  }

  function summarizePreview(manifest, items, id, requestedKeys = null) {
    const restorable = items.filter(item => item.restorable !== false && item.action !== 'error');
    const warnings = [];
    if (manifest.invalidPaths.length) {
      warnings.push(`manifest 中有 ${manifest.invalidPaths.length} 个不安全路径已忽略`);
    }
    const unrestorable = items.filter(item => item.restorable === false || item.action === 'error');
    if (unrestorable.length) {
      warnings.push(`${unrestorable.length} 个文件无法自动恢复：${unrestorable.slice(0, 5).map(item => item.path).join('、')}${unrestorable.length > 5 ? ' 等' : ''}`);
    }
    const deleteItems = restorable.filter(item => item.action === 'delete');
    const overwriteConfirmItems = restorable.filter(item => item.requiresOverwriteConfirm === true);
    if (deleteItems.length) {
      warnings.push(`${deleteItems.length} 个文件在更新前已被本地删除，恢复时会删除当前文件`);
    }
    if (overwriteConfirmItems.length) {
      warnings.push(`${overwriteConfirmItems.length} 个文件当前内容与备份/HEAD 都不同，恢复会覆盖当前内容`);
    }
    const createCount = restorable.filter(item => item.action === 'create').length;
    const overwriteCount = restorable.filter(item => item.action === 'overwrite').length;
    const skipCount = items.filter(item => item.action === 'skip').length;
    return {
      success: true,
      id,
      filtered: Boolean(requestedKeys),
      manifest: {
        jobId: manifest.jobId,
        createdAt: manifest.createdAt,
        fromHash: manifest.fromHash,
        toHash: manifest.toHash,
        fromShort: manifest.fromHash.slice(0, 8),
        toShort: manifest.toHash.slice(0, 8),
        remote: manifest.remote,
        branch: manifest.branch,
        patchSaved: manifest.patchSaved,
        trackedCount: manifest.tracked.length,
        untrackedCount: manifest.untracked.length,
        note: String(manifest.raw?.note || ''),
      },
      items,
      summary: {
        total: items.length,
        restorableCount: restorable.length,
        unrestorableCount: unrestorable.length,
        createCount,
        overwriteCount,
        deleteCount: deleteItems.length,
        skipCount,
        requiresDeleteConfirm: deleteItems.length > 0,
        requiresOverwriteConfirm: overwriteConfirmItems.length > 0,
        deletePaths: deleteItems.map(item => item.path),
        overwriteConfirmPaths: overwriteConfirmItems.map(item => item.path),
      },
      warnings,
      expiresNote: '恢复只修改工作区文件，不会改写 Git 提交历史；覆盖或删除前会自动保留当前文件的安全副本。',
    };
  }

  async function analyzeRestore({ id = '', paths = null } = {}) {
    const { id: safeId, dir } = resolveBackupDir(id);
    const manifest = loadBackupManifest(dir, safeId);
    if (manifest.items.length > MAX_PREVIEW_ITEMS) {
      throw createHttpError(400, `备份包含过多文件（${manifest.items.length}），超过预览上限 ${MAX_PREVIEW_ITEMS}`, 'BACKUP_TOO_MANY_ITEMS');
    }
    let requestedKeys = null;
    if (Array.isArray(paths)) {
      if (!paths.length) {
        throw createHttpError(400, '至少选择一个要恢复的文件', 'BACKUP_PATHS_EMPTY');
      }
      const byKey = new Map(manifest.items.map(item => [item.key, item]));
      requestedKeys = new Set();
      for (const raw of paths) {
        const key = String(raw || '').trim();
        if (!byKey.has(key)) {
          throw createHttpError(400, `备份中不存在文件条目：${key}`, 'BACKUP_PATH_NOT_FOUND');
        }
        requestedKeys.add(key);
      }
    }
    const selectedItems = requestedKeys
      ? manifest.items.filter(item => requestedKeys.has(item.key))
      : manifest.items;
    const inspected = [];
    for (const item of selectedItems) {
      try {
        inspected.push(await inspectItem(dir, item));
      } catch (error) {
        inspected.push({
          type: item.type,
          path: item.path,
          key: item.key,
          existedBeforeUpdate: item.existed,
          status: item.status || '',
          action: 'error',
          classification: 'inspect_failed',
          restorable: false,
          requiresOverwriteConfirm: false,
          requiresDeleteConfirm: false,
          reason: String(error?.message || error),
          backupExists: false,
          currentExists: false,
        });
      }
    }
    const preview = summarizePreview(manifest, inspected, safeId, requestedKeys);
    return { ...preview, dir, manifest };
  }

  async function previewRestorePayload(body = {}) {
    const { dir, manifest, ...payload } = await analyzeRestore({
      id: body?.id,
      paths: Array.isArray(body?.paths) ? body.paths : null,
    });
    return payload;
  }

  function createSafetyBackup(dir, items) {
    const targets = items.filter(item => item.action === 'create' || item.action === 'overwrite' || item.action === 'delete');
    if (!targets.length) return { dir: '', manifest: null };
    const safetyRoot = path.join(backupRoot, SAFETY_ROOT_NAME);
    fs.mkdirSync(safetyRoot, { recursive: true });
    const safetyId = `${formatStamp(nowFn())}-${crypto.randomBytes(4).toString('hex')}`;
    const safetyDir = ensureInsideRoot(path.join(safetyRoot, safetyId), backupRoot, '安全备份目录');
    fs.mkdirSync(safetyDir, { recursive: true });
    const entries = [];
    try {
      for (const item of targets) {
        const targetFile = ensureInsideRoot(path.join(pluginRoot, item.path), pluginRoot, '工作区文件');
        const stat = readLstat(targetFile);
        const entry = {
          type: item.type,
          path: item.path,
          existed: Boolean(stat && stat.isFile()),
        };
        if (entry.existed) {
          const dest = ensureInsideRoot(path.join(safetyDir, 'files', item.path), safetyDir, '安全备份文件');
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(targetFile, dest);
          entry.bytes = fs.statSync(dest).size;
        }
        entries.push(entry);
      }
      const manifest = {
        createdAt: new Date(nowFn()).toISOString(),
        backupId: path.basename(dir),
        items: entries,
      };
      writeJsonAtomic(path.join(safetyDir, SAFETY_MANIFEST_FILE), manifest);
      return { dir: safetyDir, manifest };
    } catch (error) {
      try { fs.rmSync(safetyDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  function rollbackFromSafety(safetyDir, manifest) {
    const failures = [];
    for (const entry of manifest?.items || []) {
      try {
        const target = ensureInsideRoot(path.join(pluginRoot, entry.path), pluginRoot, '工作区文件');
        if (entry.existed) {
          const src = ensureInsideRoot(path.join(safetyDir, 'files', entry.path), safetyDir, '安全备份文件');
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(src, target);
        } else {
          const stat = readLstat(target);
          if (stat?.isFile()) fs.unlinkSync(target);
        }
      } catch (error) {
        failures.push({ path: entry.path, error: String(error?.message || error) });
      }
    }
    return failures;
  }

  function appendRestoreHistory(dir, record) {
    const history = readRestoreHistory(dir);
    history.unshift(record);
    try {
      writeJsonAtomic(path.join(dir, RESTORE_HISTORY_FILE), history.slice(0, MAX_RESTORE_HISTORY));
    } catch (error) {
      logger.warn?.(`[plugin-update] 写入恢复历史失败: ${error?.message || error}`);
    }
  }

  async function restorePayload(body = {}) {
    if (body?.confirmed !== true) {
      throw createHttpError(428, '恢复备份需要确认（confirmed: true）', 'BACKUP_RESTORE_CONFIRMATION_REQUIRED');
    }
    assertNotUpdating();
    const explicitPaths = Array.isArray(body?.paths) ? body.paths : null;
    const analysis = await analyzeRestore({ id: body?.id, paths: explicitPaths });
    const items = analysis.items;
    const restorable = items.filter(item => item.restorable !== false && item.action !== 'error');
    if (explicitPaths && items.some(item => item.restorable === false || item.action === 'error')) {
      const bad = items.find(item => item.restorable === false || item.action === 'error');
      throw createHttpError(409, `所选文件无法自动恢复：${bad.path}（${bad.reason}）`, 'BACKUP_FILE_UNRESTORABLE');
    }
    if (!restorable.length) {
      const skipped = items.map(item => item.path);
      return {
        success: true,
        id: analysis.id,
        restored: [],
        created: [],
        overwritten: [],
        deleted: [],
        skipped,
        unrestorable: items.filter(item => item.restorable === false).map(item => ({ path: item.path, reason: item.reason })),
        safetyBackupDir: '',
        warnings: analysis.warnings,
        message: '没有需要恢复的文件（当前内容已与备份一致）',
      };
    }
    if (analysis.summary.requiresDeleteConfirm && body?.allowDelete !== true) {
      throw createHttpError(409, `恢复会删除 ${analysis.summary.deleteCount} 个当前文件，请附加 allowDelete: true 确认`, 'BACKUP_DELETE_CONFIRMATION_REQUIRED');
    }
    if (analysis.summary.requiresOverwriteConfirm && body?.allowOverwrite !== true) {
      throw createHttpError(409, `恢复会覆盖 ${analysis.summary.overwriteConfirmPaths.length} 个当前内容不同的文件，请附加 allowOverwrite: true 确认`, 'BACKUP_OVERWRITE_CONFIRMATION_REQUIRED');
    }
    let safety;
    try {
      safety = createSafetyBackup(analysis.dir, restorable);
    } catch (error) {
      throw createHttpError(500, `创建恢复前安全备份失败：${error.message || error}`, 'BACKUP_SAFETY_FAILED');
    }
    const created = [];
    const overwritten = [];
    const deleted = [];
    const skipped = [];
    const warnings = [...analysis.warnings];
    const unrestorable = items
      .filter(item => item.restorable === false || item.action === 'error')
      .map(item => ({ path: item.path, reason: item.reason }));
    try {
      for (const item of items) {
        if (item.restorable === false || item.action === 'error') continue;
        const { backupFile, targetFile } = resolveItemFiles(analysis.dir, item);
        if (item.action === 'skip') {
          skipped.push(item.path);
          continue;
        }
        if (item.action === 'delete') {
          const stat = readLstat(targetFile);
          if (stat?.isFile()) fs.unlinkSync(targetFile);
          deleted.push(item.path);
          continue;
        }
        const buffer = fs.readFileSync(backupFile);
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        const existed = Boolean(readLstat(targetFile)?.isFile());
        fs.writeFileSync(targetFile, buffer);
        try {
          const mode = fs.statSync(backupFile).mode & 0o777;
          if (mode) fs.chmodSync(targetFile, mode);
        } catch { /* ignore chmod failure */ }
        if (existed) overwritten.push(item.path);
        else created.push(item.path);
      }
    } catch (error) {
      const rollbackFailures = safety.manifest ? rollbackFromSafety(safety.dir, safety.manifest) : [];
      if (safety.dir && !safety.manifest) {
        try { fs.rmSync(safety.dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      const suffix = rollbackFailures.length
        ? `；回滚失败：${rollbackFailures.map(item => item.path).join('、')}（安全副本在 ${safety.dir}）`
        : '，已回滚到恢复前状态';
      throw createHttpError(500, `恢复备份失败：${error.message || error}${suffix}`, 'BACKUP_RESTORE_FAILED');
    }
    const restored = [...created, ...overwritten];
    const at = new Date(nowFn()).toISOString();
    appendRestoreHistory(analysis.dir, {
      at,
      restored,
      created,
      overwritten,
      deleted,
      skipped,
      skippedCount: skipped.length + unrestorable.length,
      restoredCount: restored.length,
      deletedCount: deleted.length,
      safetyBackupDir: safety.dir,
      warnings,
    });
    if (unrestorable.length) {
      warnings.push(`${unrestorable.length} 个无法自动恢复的文件已跳过`);
    }
    return {
      success: true,
      id: analysis.id,
      restored,
      created,
      overwritten,
      deleted,
      skipped,
      unrestorable,
      safetyBackupDir: safety.dir,
      warnings,
      message: `已恢复 ${restored.length} 个文件${deleted.length ? `，删除 ${deleted.length} 个文件` : ''}${skipped.length ? `，跳过 ${skipped.length} 个已一致文件` : ''}`,
    };
  }

  async function cleanupPayload(body = {}) {
    if (body?.confirmed !== true) {
      throw createHttpError(428, '清理备份需要确认（confirmed: true）', 'BACKUP_CLEANUP_CONFIRMATION_REQUIRED');
    }
    assertNotUpdating();
    const settings = readSettings();
    let retentionDays = settings.retentionDays;
    if (body?.retentionDays !== undefined && body?.retentionDays !== null && body?.retentionDays !== '') {
      const num = Number(body.retentionDays);
      if (!Number.isInteger(num) || num < MIN_RETENTION_DAYS || num > MAX_RETENTION_DAYS) {
        throw createHttpError(400, `保留天数需为 ${MIN_RETENTION_DAYS}~${MAX_RETENTION_DAYS} 的整数`, 'BACKUP_RETENTION_INVALID');
      }
      retentionDays = num;
    }
    const entries = listBackupEntries(retentionDays);
    const explicitIds = Array.isArray(body?.ids)
      ? Array.from(new Set(body.ids.map(item => normalizeId(item)).filter(Boolean)))
      : [];
    if (Array.isArray(body?.ids) && body.ids.length > 0 && explicitIds.length !== body.ids.length) {
      throw createHttpError(400, '备份 ID 列表包含非法值', 'BACKUP_ID_INVALID');
    }
    const candidates = [];
    const skipped = [];
    if (explicitIds.length) {
      const byId = new Map(entries.map(entry => [entry.id, entry]));
      for (const id of explicitIds) {
        const entry = byId.get(id);
        if (!entry) {
          skipped.push({ id, reason: 'not_found' });
          continue;
        }
        candidates.push(entry);
      }
    } else {
      for (const entry of entries) {
        if (!entry.expired) continue;
        if (!entry.validManifest) {
          skipped.push({ id: entry.id, reason: 'manifest_invalid' });
          continue;
        }
        candidates.push(entry);
      }
    }
    const deleted = [];
    let freedBytes = 0;
    for (const entry of candidates) {
      try {
        const { dir } = resolveBackupDir(entry.id);
        fs.rmSync(dir, { recursive: true, force: true });
        deleted.push({
          id: entry.id,
          createdAt: entry.createdAt,
          sizeBytes: entry.sizeBytes,
          fileCount: entry.fileCount,
        });
        freedBytes += entry.sizeBytes;
      } catch (error) {
        skipped.push({ id: entry.id, reason: `delete_failed: ${error.message || error}` });
      }
    }
    let safetyRemoved = 0;
    let safetyFreedBytes = 0;
    if (!explicitIds.length) {
      const safety = listSafetyEntries(retentionDays);
      for (const item of safety.expired) {
        try {
          fs.rmSync(item.dir, { recursive: true, force: true });
          safetyRemoved += 1;
          safetyFreedBytes += item.bytes;
        } catch (error) {
          skipped.push({ id: `.restore-safety/${item.id}`, reason: `delete_failed: ${error.message || error}` });
        }
      }
    }
    const remaining = listBackupEntries(retentionDays);
    const explicit = explicitIds.length > 0;
    return {
      success: true,
      explicit,
      retentionDays,
      settings,
      deleted,
      skipped,
      freedBytes,
      safetyRemoved,
      safetyFreedBytes,
      totalFreedBytes: freedBytes + safetyFreedBytes,
      remainingCount: remaining.length,
      remainingExpiredCount: remaining.filter(item => item.expired).length,
      message: deleted.length
        ? `已删除 ${deleted.length} 份备份${safetyRemoved ? `与 ${safetyRemoved} 份恢复安全副本` : ''}，释放 ${freedBytes + safetyFreedBytes} 字节`
        : (explicit ? '没有符合条件的备份可删除' : `没有超过 ${retentionDays} 天的过期备份`),
    };
  }

  return {
    buildCenterPayload,
    previewRestorePayload,
    restorePayload,
    cleanupPayload,
    updateSettingsPayload,
    listBackupEntries,
    __internals: {
      backupRoot,
      settingsFile,
      normalizeRetentionDays,
      readSettings,
    },
  };
}
