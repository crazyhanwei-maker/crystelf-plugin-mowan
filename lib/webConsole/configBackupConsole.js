import { isDeepStrictEqual } from 'node:util';
import { findForbiddenConfigPath } from '../config/configValidation.js';
import {
  containsMaskedConfigSecret,
  isSensitiveConfigKeySegment,
  isSensitiveConfigPath,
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

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function isPlainConfigObject(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function flattenConfigEntries(value, masked, parts, entries = new Map()) {
  // 先在完整文件中脱敏。拆开 key/value、凭据描述或命令参数后，就无法再判断凭据的上下文。
  if (isPlainConfigObject(value) && isPlainConfigObject(masked) && Object.keys(value).length > 0) {
    for (const [key, child] of Object.entries(value)) {
      flattenConfigEntries(child, masked[key], [...parts, key], entries);
    }
  } else {
    // 用路径段作比较标识，避免真实嵌套键和含点号的字面键互相覆盖。
    entries.set(JSON.stringify(parts), { parts, value, masked });
  }
  return entries;
}

function maskConfigHistoryValue(key = '', value, snapshot) {
  if (value === undefined || value === null) return value;
  const [, ...path] = String(key || '').split('.');
  if (snapshot !== undefined) {
    let masked = snapshot;
    for (const segment of path) {
      if (masked === '******') return masked;
      masked = masked != null && hasOwn(masked, segment) ? masked[segment] : undefined;
    }
    if (masked !== undefined) return masked;
  }
  const parentKey = path.at(-1) || '';
  // 旧历史可能只保留了独立变更项。重建可用的父级上下文，数组按原容器名脱敏。
  if (Array.isArray(value) && !isSensitiveConfigPath(key)) {
    return maskConfigSecretSnapshot(value, parentKey);
  }
  const wrapped = path.reduceRight((child, segment) => ({ [segment]: child }), value);
  const masked = path.reduce((child, segment) => child?.[segment], maskConfigSecretSnapshot(wrapped));
  if (isSensitiveConfigPath(key) && (masked === undefined || (!Array.isArray(value) && isDeepStrictEqual(masked, value)))) {
    // 路径中的数组索引或用户名描述可能缺少同组字段，单独展示时保守掩码。
    return value === '' ? '' : '******';
  }
  return masked;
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

// 备份是整文件快照。只校验存在的已知字段，不套用编辑表单的必填/启用规则，
// 这样旧备份与尚未配置凭据的新安装都能恢复，也能保留扩展字段。
const isString = value => typeof value === 'string';
const isBoolean = value => typeof value === 'boolean';
const isNumber = value => (typeof value === 'number' || (isString(value) && value.trim() !== ''))
  && Number.isFinite(Number(value));
const isGroupList = value => Array.isArray(value) && value.every(item => isString(item) || typeof item === 'number');
const isObjectList = value => Array.isArray(value) && value.every(isPlainConfigObject);
const isStringList = value => Array.isArray(value) && value.every(isString);
const isPort = value => isNumber(value) && Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 65535;
const providerShape = { baseApi: isString, apiKey: isString, model: isString, enabled: isBoolean };
const sdWebUiShape = { baseApi: isString, username: isString, password: isString };
const imageShape = {
  ...providerShape, jimengApiUrl: isString, imageMode: isString, modalities: isStringList,
  webSearch: isBoolean, sdWebUi: sdWebUiShape,
};
const imageConfigShape = { ...imageShape, fallbackApi: imageShape };
const apiBaseShape = { apiBase: isString, apiKey: isString, model: isString, enabled: isBoolean };
const authGroupShape = {
  enable: isBoolean,
  carbon: { enable: isBoolean },
  autoApprove: {
    enable: isBoolean, commentKeywords: isStringList, blockedKeywords: isStringList,
    customRules: isObjectList, risk: { enabled: isBoolean },
  },
};
const toolsShape = {
  search: {
    enabled: isBoolean, apiMode: isString, apiKey: isString,
    deepseek: { baseUrl: isString, apiKey: isString }, fallbackApi: { apiKey: isString }, openReach: {},
  },
  tts: { enabled: isBoolean, fallbackApi: { enabled: isBoolean } },
  webAgent: { enabled: isBoolean },
  logDiagnosis: { enabled: isBoolean },
  commandBridge: { policies: isObjectList },
  agentAuto: { allowedGroups: isGroupList },
  agentWorkbench: { providers: {}, customApi: {}, writableWorkspaces: {}, modelProviders: isObjectList },
};
const CONFIG_FILE_SHAPES = new Map(Object.entries({
  ai: {
    ...providerShape, mode: isString, modelType: isString, apiProtocol: isString,
    timeout: isNumber, fallbackApi: { ...providerShape, modelType: isString },
    blockGroup: isGroupList, whiteGroup: isGroupList, modelProviders: isObjectList,
    dailyGroupSummary: { enabled: isBoolean, enabledGroups: isGroupList, blockedGroups: isGroupList },
    imageConfig: imageConfigShape, memeConfig: { availableEmotions: isStringList, fallbackApi: apiBaseShape },
    pseudoHuman: { groups: {} }, personality: { states: isStringList }, replyStyle: { multipleStyles: isStringList },
    affinity: { toneByLevel: {} }, userProfile: {}, followUp: {}, codeRenderer: {}, markdownRenderer: {},
    planner: {}, memory: {}, topic: {}, typo: {}, expression: {}, dynamicDelay: {},
  },
  auth: { url: isString, default: authGroupShape, groups: {} },
  '60s': { url: isString },
  config: {
    webConsolePort: isPort, webConsoleHost: isString, webConsoleToken: isString, webConsole: isBoolean,
    webConsoleReadOnly: isBoolean, imageMonitor: isBoolean, ai: isBoolean, privateAiSafety: { enabled: isBoolean },
    privateAiWhitelist: isGroupList, privateAiBlacklist: isGroupList,
  },
  coreconfig: { tools: toolsShape, usageControl: {}, imageConfig: imageConfigShape, modelProviders: isObjectList },
  imageMonitor: {
    ...apiBaseShape, fallbackApi: apiBaseShape, allowedGroups: isGroupList, blockedGroups: isGroupList,
    saveMemeCharacters: isStringList, saveMemeKeywords: isStringList,
  },
  groupTitle: { allowedGroups: isGroupList, blockedGroups: isGroupList, aiReview: { enabled: isBoolean } },
  music: { urls: isStringList, quality: isString },
  skills: { definitions: isObjectList },
  'help-diy': { slots: {}, miaoStyle: {} },
}).map(([key, shape]) => [key.toLowerCase(), shape]));
const CONFIG_ARRAY_FILES = new Map([
  ['feeds', { url: isString }],
  ['help-diy-history', { id: isString, savedAt: isString, note: isString, payload: {} }],
]);

function findInvalidConfigShape(value, shape, path) {
  if (typeof shape === 'function') return shape(value) ? '' : path;
  if (!isPlainConfigObject(value)) return path;
  for (const [key, childShape] of Object.entries(shape)) {
    if (!hasOwn(value, key)) continue;
    const invalidPath = findInvalidConfigShape(value[key], childShape, `${path}.${key}`);
    if (invalidPath) return invalidPath;
  }
  return '';
}

function getInvalidConfigShape(value, fileKey) {
  const key = fileKey.toLowerCase();
  const itemShape = CONFIG_ARRAY_FILES.get(key);
  if (itemShape) {
    if (!Array.isArray(value)) return fileKey;
    for (const [index, item] of value.entries()) {
      const invalidPath = findInvalidConfigShape(item, itemShape, `${fileKey}.${index}`);
      if (invalidPath) return invalidPath;
    }
    return '';
  }
  const invalidPath = findInvalidConfigShape(value, CONFIG_FILE_SHAPES.get(key) || {}, fileKey);
  if (invalidPath) return invalidPath;
  if (key === 'ai' && !Object.keys(value).some(field => !field.startsWith('?') && !field.startsWith('//'))) {
    return fileKey;
  }
  return '';
}

function assertRestorableConfigFileValue(value, key, createHttpError) {
  const expectsArray = CONFIG_ARRAY_FILES.has(key.toLowerCase());
  const validRoot = expectsArray ? Array.isArray(value) : isPlainConfigObject(value);
  const invalidPath = getInvalidConfigShape(value, key);
  if (invalidPath || findForbiddenConfigPath(value)) {
    const message = validRoot
      ? `配置文件内容无效: ${invalidPath || key}`
      : `配置文件 ${key} 的内容必须是${expectsArray ? '数组' : '对象'}`;
    throw createHttpError(400, message, 'CONFIG_BACKUP_INVALID_FILE_VALUE');
  }
}

function normalizeConfigBackupFiles(files, createHttpError) {
  const normalizedFiles = {};
  const seenKeys = new Set();
  for (const [key, value] of Object.entries(files)) {
    const normalizedKey = normalizeConfigBackupFileKey(key, createHttpError);
    // 备份可在不同系统间转移，同名文件在任何平台都不能依赖大小写区分。
    const dedupeKey = normalizedKey.toLowerCase();
    if (seenKeys.has(dedupeKey)) {
      throw createHttpError(400, `重复配置文件名: ${normalizedKey}`, 'CONFIG_BACKUP_DUPLICATE_FILE_KEY');
    }
    seenKeys.add(dedupeKey);
    normalizedFiles[normalizedKey] = value;
  }
  return normalizedFiles;
}

function sanitizeCredentialRecords(records = [], fileKey = '') {
  return (Array.isArray(records) ? records : []).map(item => ({
    file: String(fileKey || ''),
    path: [fileKey, item?.path].filter(Boolean).join('.'),
    code: String(item?.code || ''),
    message: String(item?.message || ''),
  }));
}

function flattenFile(file, value) {
  return value === undefined ? new Map() : flattenConfigEntries(value, maskConfigSecretSnapshot(value), [file]);
}

function pathMatches(path, key) {
  return path === key || path.startsWith(`${key}.`) || key.startsWith(`${path}.`);
}

function entryHasRealSecret(entry) {
  return entry !== undefined && !isDeepStrictEqual(entry.value, entry.masked);
}

function buildRestorePreviewChanges(file, incoming, current, restored, conflicts, omitted) {
  const incomingFlat = flattenFile(file, incoming);
  const currentFlat = flattenFile(file, current);
  const restoredFlat = flattenFile(file, restored);
  const changes = [];
  for (const id of new Set([...currentFlat.keys(), ...incomingFlat.keys()])) {
    const before = currentFlat.get(id);
    const after = incomingFlat.get(id);
    const result = restoredFlat.get(id);
    const key = (after || before).parts.join('.');
    const retained = Boolean(before && !after && result && isDeepStrictEqual(before.value, result.value));
    const beforeHasSecret = entryHasRealSecret(before);
    const afterHasSecret = entryHasRealSecret(after);
    const afterHasMask = after && (containsMaskedConfigSecret(after.value, key) || after.value === '******');
    const emptySensitive = before && (before.value === '' || before.value == null) && isSensitiveConfigPath(key);
    const sensitive = Boolean(beforeHasSecret || afterHasSecret || emptySensitive);
    let credentialStatus = '';
    // 即使原值相同，或缺失字段触发了地址冲突，也优先展示恢复演练的实际诊断。
    // 明文备份中的真实新值也需脱敏展示，但它不是沿用当前凭据。
    if (conflicts.some(item => pathMatches(item.path, key))) credentialStatus = 'conflict';
    else if (omitted.some(item => pathMatches(item.path, key))) credentialStatus = 'omitted';
    else if (afterHasMask && entryHasRealSecret(result)) credentialStatus = 'reuse';
    else if (retained && beforeHasSecret) credentialStatus = 'reuse';
    else if (retained && emptySensitive) credentialStatus = 'empty';
    if (before && after && isDeepStrictEqual(before.value, after.value) && !credentialStatus) continue;
    if (retained && !credentialStatus) continue;
    changes.push({
      key,
      file,
      type: before ? (after ? 'modified' : 'deleted') : 'added',
      current: before?.masked,
      next: after?.masked,
      sensitive,
      retained,
      credentialStatus,
    });
  }
  return changes.sort((a, b) => a.key.localeCompare(b.key));
}

export function createConfigBackupConsole(options = {}) {
  const getAllConfigs = typeof options.getAllConfigs === 'function' ? options.getAllConfigs : () => ({});
  const updateMultipleConfigs = typeof options.updateMultipleConfigs === 'function' ? options.updateMultipleConfigs : null;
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

  function planFileRestore(incoming, current, fileKey) {
    const { value, conflicts, omitted } = restoreMaskedConfigSecretsWithConflicts(incoming, current);
    if (conflicts.length === 0) {
      if (value === undefined || containsMaskedConfigSecret(value, fileKey)) {
        throw createHttpError(
          400,
          '配置备份内容包含无法安全恢复的凭据，已拒绝写入掩码或未知密钥',
          'CONFIG_BACKUP_CREDENTIAL_CONFLICT',
        );
      }
      // 凭据省略也可能让恢复结果失去必要结构，例如只有掩码密钥的 AI 文件。
      assertRestorableConfigFileValue(value, fileKey, createHttpError);
    }
    return {
      value,
      conflicts: sanitizeCredentialRecords(conflicts, fileKey),
      omitted: sanitizeCredentialRecords(omitted, fileKey),
    };
  }

  function assertNoCredentialConflicts({ conflicts, omitted }) {
    if (conflicts.length === 0) return;
    const error = createHttpError(
      409,
      `配置备份中的凭据无法与当前配置安全匹配，已拒绝恢复：${conflicts.map(item => item.message).filter(Boolean).join('；')}`,
      'CONFIG_BACKUP_CREDENTIAL_CONFLICT',
    );
    error.statusCode = 409;
    error.conflicts = conflicts;
    error.details = { conflicts, omitted };
    throw error;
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

  // 缺省 selectedFiles 表示全量恢复；显式空数组表示“一个都不选”，必须拒绝而不是退回全量。
  function normalizeSelectedBackupFiles(payload) {
    if (!hasOwn(payload, 'selectedFiles')) return null;
    if (!Array.isArray(payload.selectedFiles) || payload.selectedFiles.some(item => !isString(item) || !item.trim())) {
      throw createHttpError(400, 'selectedFiles 必须是配置文件键数组', 'CONFIG_BACKUP_INVALID_SELECTION');
    }
    const keys = payload.selectedFiles.map(item => normalizeConfigBackupFileKey(item, createHttpError));
    if (new Set(keys.map(key => key.toLowerCase())).size !== keys.length) {
      throw createHttpError(400, 'selectedFiles 包含重复配置文件名', 'CONFIG_BACKUP_DUPLICATE_FILE_KEY');
    }
    return keys;
  }

  function getRestoreInputs(payload, currentFiles) {
    if (!isPlainConfigObject(payload?.files)) {
      throw createHttpError(400, '配置备份数据格式不正确，缺少有效的 files 字段', 'CONFIG_BACKUP_INVALID_PAYLOAD');
    }
    const allFiles = normalizeConfigBackupFiles(payload.files, createHttpError);
    const selection = normalizeSelectedBackupFiles(payload);
    const allFileKeys = Object.keys(allFiles);
    const selectedFiles = selection === null
      ? allFiles
      : Object.fromEntries(Object.entries(allFiles).filter(([key]) => selection.includes(key)));
    if (Object.keys(selectedFiles).length === 0) {
      throw createHttpError(400, '没有可恢复的配置文件，请检查 selectedFiles 或备份内容', 'CONFIG_BACKUP_EMPTY_SELECTION');
    }
    if (selection !== null && selection.some(key => !hasOwn(allFiles, key))) {
      throw createHttpError(400, 'selectedFiles 包含备份中不存在的配置文件', 'CONFIG_BACKUP_INVALID_SELECTION');
    }
    const currentKeys = new Map(Object.keys(currentFiles).map(key => [key.toLowerCase(), key]));
    for (const [key, value] of Object.entries(selectedFiles)) {
      const existingKey = currentKeys.get(key.toLowerCase());
      if (existingKey && existingKey !== key) {
        throw createHttpError(400, `重复配置文件名: ${key}（与当前 ${existingKey} 大小写冲突）`, 'CONFIG_BACKUP_DUPLICATE_FILE_KEY');
      }
      assertRestorableConfigFileValue(value, key, createHttpError);
    }
    return { allFileKeys, selectedFiles, currentFiles, mode: selection === null ? 'all' : 'selected' };
  }

  function buildRestorePreviewPayload(payload = {}) {
    const { allFileKeys, selectedFiles, currentFiles, mode } = getRestoreInputs(payload, getAllConfigs() || {});
    const credentialConflicts = [];
    const credentialOmitted = [];
    const groups = [];
    const changes = [];
    for (const [file, incoming] of Object.entries(selectedFiles)) {
      const current = hasOwn(currentFiles, file) ? currentFiles[file] : undefined;
      const { value, conflicts, omitted } = planFileRestore(incoming, current, file);
      credentialConflicts.push(...conflicts);
      credentialOmitted.push(...omitted);
      const items = buildRestorePreviewChanges(file, incoming, current, value, conflicts, omitted);
      if (items.length) groups.push({ file, count: items.length, items: items.slice(0, 40) });
      changes.push(...items);
    }
    changes.sort((a, b) => a.key.localeCompare(b.key));
    return {
      success: true,
      changedCount: changes.length,
      changedKeys: changes.slice(0, 120),
      restoredKeys: Object.keys(selectedFiles),
      keptFileKeys: Object.keys(currentFiles).filter(key => !hasOwn(selectedFiles, key)),
      previewScope: {
        mode,
        fileKeys: Object.keys(selectedFiles),
        allFileKeys,
        skippedFileKeys: allFileKeys.filter(key => !hasOwn(selectedFiles, key)),
      },
      groups,
      credentialConflictCount: credentialConflicts.length,
      credentialOmittedCount: credentialOmitted.length,
      credentialReusedCount: changes.filter(item => item.credentialStatus === 'reuse').length,
      credentialConflicts,
      credentialOmitted,
    };
  }

  async function restoreBackupPayload(payload = {}) {
    if (!updateMultipleConfigs) throw createHttpError(500, '当前环境不支持配置恢复事务', 'CONFIG_BACKUP_TRANSACTION_REQUIRED');
    // A preview is advisory: credential matching and case checks must use the same
    // queued snapshot that will be replaced by the write.
    const writeResult = await updateMultipleConfigs(current => {
      const { selectedFiles, currentFiles } = getRestoreInputs(payload, current || {});
      const files = {};
      const omittedSecrets = [];
      for (const [key, incoming] of Object.entries(selectedFiles)) {
        const previous = hasOwn(currentFiles, key) ? currentFiles[key] : undefined;
        const restored = planFileRestore(incoming, previous, key);
        assertNoCredentialConflicts(restored);
        files[key] = restored.value;
        omittedSecrets.push(...restored.omitted);
      }
      return { files, result: { restoredKeys: Object.keys(files), omittedSecrets } };
    });
    const { restoredKeys, omittedSecrets } = writeResult.result;
    const omittedPaths = omittedSecrets.map(item => item.path).filter(Boolean);
    return {
      success: true,
      restoredKeys,
      count: restoredKeys.length,
      omittedSecrets,
      omittedSecretCount: omittedSecrets.length,
      warnings: omittedSecrets.length > 0
        ? [`${omittedSecrets.length} 个凭据/字段未恢复，请按下列原因手动处理：${omittedPaths.join('、')}`]
        : [],
      historyPersisted: !writeResult || writeResult.historyPersisted !== false,
      historyWarning: writeResult?.historyPersisted === false ? String(writeResult.historyWarning || '') : '',
    };
  }

  function maskConfigHistoryChanges(changes = [], files = {}) {
    const snapshots = new Map();
    return (Array.isArray(changes) ? changes : []).map(item => {
      const file = item.file || String(item.key || '').split('.')[0];
      if (!snapshots.has(file)) {
        const snapshot = files && hasOwn(files, file) ? files[file] : undefined;
        snapshots.set(file, {
          before: maskConfigSecretSnapshot(snapshot?.before),
          after: maskConfigSecretSnapshot(snapshot?.after),
        });
      }
      const snapshot = snapshots.get(file);
      const before = maskConfigHistoryValue(item.key, item.before, snapshot.before);
      const after = maskConfigHistoryValue(item.key, item.after, snapshot.after);
      return {
        ...item,
        before,
        after,
        sensitive: isSensitiveConfigPath(item.key)
          || !isDeepStrictEqual(before, item.before)
          || !isDeepStrictEqual(after, item.after)
          || containsMaskedConfigSecret(before, item.key)
          || containsMaskedConfigSecret(after, item.key),
      };
    });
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
      changes: maskConfigHistoryChanges(entry.changes, entry.files).slice(0, 40),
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
