import {
  containsMaskedConfigSecret,
  isSensitiveConfigKeySegment,
  maskConfigSecretSnapshot,
  normalizeSensitiveConfigKeySegment,
  restoreMaskedConfigSecretsWithConflicts,
} from '../config/configControl.js';

// 配置备份、配置预览和历史脱敏共用同一套敏感键规则，避免某个入口漏掉字段。
export { isSensitiveConfigKeySegment, normalizeSensitiveConfigKeySegment };

function createHttpErrorFallback(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

function flattenConfigEntries(obj, prefix = '') {
  const result = {};
  for (const [key, value] of Object.entries(obj || {})) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenConfigEntries(value, nextKey));
    } else {
      result[nextKey] = value;
    }
  }
  return result;
}

function isSensitiveConfigPreviewKey(key = '') {
  return String(key || '').split('.').some(segment => isSensitiveConfigKeySegment(segment));
}

function maskConfigRestorePreviewValue(key = '', value) {
  if (isSensitiveConfigPreviewKey(key)) {
    if (value === undefined || value === null) {
      return value;
    }
    return String(value || '').trim() ? '******' : '';
  }
  // 非敏感路径也可能出现 URL 凭据或 JSON 字符串凭据，预览同样不能泄露。
  return maskConfigSecretSnapshot(value);
}

function normalizeConfigBackupFileKey(key = '', createHttpError = createHttpErrorFallback) {
  const normalized = String(key || '').trim();
  const lower = normalized.toLowerCase();
  if (
    !normalized
    || !/^[a-zA-Z0-9_-]+$/.test(normalized)
    || lower === '__proto__'
    || lower === 'prototype'
    || lower === 'constructor'
  ) {
    throw createHttpError(400, `非法配置文件名: ${normalized || '(empty)'}`, 'CONFIG_BACKUP_INVALID_FILE_KEY');
  }
  return normalized;
}

function normalizeConfigBackupFiles(files = {}, createHttpError = createHttpErrorFallback) {
  const normalizedFiles = {};
  for (const [key, value] of Object.entries(files || {})) {
    const normalizedKey = normalizeConfigBackupFileKey(key, createHttpError);
    if (Object.prototype.hasOwnProperty.call(normalizedFiles, normalizedKey)) {
      throw createHttpError(400, `重复配置文件名: ${normalizedKey}`, 'CONFIG_BACKUP_DUPLICATE_FILE_KEY');
    }
    normalizedFiles[normalizedKey] = value;
  }
  return normalizedFiles;
}

export function createConfigBackupConsole(options = {}) {
  const getAllConfigs = typeof options.getAllConfigs === 'function' ? options.getAllConfigs : () => ({});
  const setMultipleConfigs = typeof options.setMultipleConfigs === 'function' ? options.setMultipleConfigs : async () => {};
  const listConfigHistoryEntries = typeof options.listConfigHistoryEntries === 'function'
    ? options.listConfigHistoryEntries
    : async () => [];
  const rollbackConfigHistoryEntry = typeof options.rollbackConfigHistoryEntry === 'function'
    ? options.rollbackConfigHistoryEntry
    : async () => {
        throw new Error('当前环境不支持配置历史回滚');
      };
  const configRoot = options.configRoot || '';
  const createHttpError = typeof options.createHttpError === 'function' ? options.createHttpError : createHttpErrorFallback;

  function restoreFileSecrets(incoming, current) {
    const { value, conflicts } = restoreMaskedConfigSecretsWithConflicts(incoming, current);
    if (conflicts.length > 0) {
      const error = createHttpError(
        400,
        `配置备份中的凭据无法与当前配置安全匹配，已拒绝恢复：${conflicts.map(item => item.message).filter(Boolean).join('；')}`,
        'CONFIG_BACKUP_CREDENTIAL_CONFLICT',
      );
      error.conflicts = conflicts;
      throw error;
    }
    if (value === undefined || containsMaskedConfigSecret(value)) {
      throw createHttpError(
        400,
        '配置备份内容包含无法安全恢复的凭据，已拒绝写入掩码或未知密钥',
        'CONFIG_BACKUP_CREDENTIAL_CONFLICT',
      );
    }
    return value;
  }

  function buildBackupPayload() {
    const allConfigs = getAllConfigs() || {};
    return {
      exportedAt: new Date().toISOString(),
      source: 'crystelf-web-console-config-backup',
      configRoot,
      files: maskConfigPayloadSecrets(allConfigs),
    };
  }

  function maskConfigPayloadSecrets(value) {
    return maskConfigSecretSnapshot(value);
  }

  function buildRestorePreviewPayload(payload = {}) {
    const files = payload?.files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
      throw new Error('配置备份数据格式不正确，缺少有效的 files 字段');
    }
    const normalizedFiles = normalizeConfigBackupFiles(files, createHttpError);
    const currentFiles = getAllConfigs() || {};
    const currentFlat = flattenConfigEntries(currentFiles);
    const incomingFlat = flattenConfigEntries(normalizedFiles);
    const allKeys = Array.from(new Set([...Object.keys(currentFlat), ...Object.keys(incomingFlat)])).sort();
    const changes = allKeys
      .filter(key => JSON.stringify(currentFlat[key]) !== JSON.stringify(incomingFlat[key]))
      .map(key => ({
        key,
        file: key.split('.')[0] || 'unknown',
        type: key in currentFlat ? (key in incomingFlat ? 'modified' : 'deleted') : 'added',
        current: maskConfigRestorePreviewValue(key, currentFlat[key]),
        next: maskConfigRestorePreviewValue(key, incomingFlat[key]),
        sensitive: isSensitiveConfigPreviewKey(key),
      }));
    const groups = Object.entries(changes.reduce((acc, item) => {
      acc[item.file] ||= [];
      acc[item.file].push(item);
      return acc;
    }, {})).map(([file, items]) => ({ file, count: items.length, items: items.slice(0, 40) }));
    return {
      success: true,
      changedCount: changes.length,
      changedKeys: changes.slice(0, 120),
      restoredKeys: Object.keys(normalizedFiles),
      groups,
    };
  }

  async function restoreBackupPayload(payload = {}) {
    const files = payload?.files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
      throw new Error('配置备份数据格式不正确，缺少有效的 files 字段');
    }
    const normalizedFiles = normalizeConfigBackupFiles(files, createHttpError);
    const currentFiles = getAllConfigs() || {};
    const restoredFiles = Object.fromEntries(Object.entries(normalizedFiles).map(([key, value]) => [
      key,
      restoreFileSecrets(value, currentFiles[key]),
    ]));
    const selectedFiles = Array.isArray(payload?.selectedFiles)
      ? payload.selectedFiles
        .map(item => String(item || '').trim())
        .filter(Boolean)
        .map(item => normalizeConfigBackupFileKey(item, createHttpError))
      : [];
    const selectedFileSet = new Set(selectedFiles);
    const filesToRestore = selectedFiles.length > 0
      ? Object.fromEntries(Object.entries(restoredFiles).filter(([key]) => selectedFileSet.has(key)))
      : restoredFiles;
    if (Object.keys(filesToRestore).length === 0) {
      throw new Error('没有可恢复的配置文件，请检查 selectedFiles 或备份内容');
    }
    await setMultipleConfigs(filesToRestore);
    return {
      success: true,
      restoredKeys: Object.keys(filesToRestore),
      count: Object.keys(filesToRestore).length,
    };
  }

  function maskConfigHistoryChanges(changes = []) {
    return (Array.isArray(changes) ? changes : []).map(item => ({
      ...item,
      before: maskConfigRestorePreviewValue(item.key, item.before),
      after: maskConfigRestorePreviewValue(item.key, item.after),
      sensitive: isSensitiveConfigPreviewKey(item.key),
    }));
  }

  function summarizeConfigHistoryEntry(entry = {}) {
    return {
      id: String(entry.id || ''),
      createdAt: String(entry.createdAt || ''),
      action: String(entry.action || ''),
      source: String(entry.source || ''),
      fileKeys: Array.isArray(entry.fileKeys) ? entry.fileKeys.map(item => String(item || '')).filter(Boolean) : [],
      changedCount: Number(entry.changedCount || 0),
      truncatedChanges: entry.truncatedChanges === true,
      changes: maskConfigHistoryChanges(entry.changes).slice(0, 40),
    };
  }

  async function buildHistoryPayload(options = {}) {
    const limit = Math.max(1, Math.min(100, Number(options.limit || 20) || 20));
    const entries = await listConfigHistoryEntries({ limit });
    return {
      success: true,
      items: (Array.isArray(entries) ? entries : []).map(item => summarizeConfigHistoryEntry(item)),
      limit,
    };
  }

  async function rollbackHistoryPayload(payload = {}) {
    const id = String(payload?.id || '').trim();
    if (!id) {
      throw createHttpError(400, '缺少配置历史记录 ID', 'CONFIG_HISTORY_ID_REQUIRED');
    }
    const result = await rollbackConfigHistoryEntry(id);
    return {
      success: true,
      ...result,
    };
  }

  return {
    buildBackupPayload,
    buildRestorePreviewPayload,
    restoreBackupPayload,
    buildHistoryPayload,
    rollbackHistoryPayload,
    maskConfigPayloadSecrets,
  };
}
