import Path from '../../constants/path.js';
import path from 'path';
import fs from 'fs';
import { isIP } from 'net';
import fc from '../../components/json.js';

const fsp = fs.promises;
const pluginConfigPath = Path.defaultConfigPath;
const dataConfigPath = Path.config;
const configFile = path.join(dataConfigPath, 'config.json');
const configHistoryFile = path.join(dataConfigPath, 'config-history.jsonl');
const configMigrationFile = path.join(Path.data, 'config-migration.json');
const CONFIG_SCHEMA_VERSION = 1;
const CONFIG_HISTORY_LIMIT = 80;
const CONFIG_HISTORY_CHANGE_PREVIEW_LIMIT = 200;
let configCache = {};
let watchers = [];
let configOperationQueue = Promise.resolve();
let lastMigrationReport = {
  schemaVersion: CONFIG_SCHEMA_VERSION,
  migratedAt: '',
  changedFileCount: 0,
  changedCount: 0,
  files: [],
};
const logger = globalThis.logger || {
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  mark: (...args) => console.log(...args),
};

const REMOVED_CORE_URL_KEYS = new Set(['coreUrl', '?coreUrl']);
const LEGACY_JIMENG_API_URLS = new Set([
  'http://165.99.42.28:985',
  'https://165.99.42.28:985',
]);
const AI_PLACEHOLDER_BASE_APIS = new Set([
  'https://xx.xx.com/v1',
  'http://xx.xx.com/v1',
  'https://xx.xx.com',
  'http://xx.xx.com',
]);
const AI_PLACEHOLDER_API_KEYS = new Set([
  '',
  'your api key',
  'your-api-key',
  'your_api_key',
]);
const AI_PLACEHOLDER_MODELS = new Set([
  '',
  'gpt-5.2',
]);

function normalizeConfigKey(key) {
  const normalized = String(key || '').trim();
  const lower = normalized.toLowerCase();
  if (
    !normalized
    || !/^[a-zA-Z0-9_-]+$/.test(normalized)
    || lower === '__proto__'
    || lower === 'prototype'
    || lower === 'constructor'
  ) {
    throw new Error(`非法配置文件名: ${normalized || '(empty)'}`);
  }
  return normalized;
}

function cloneConfigValue(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

// 配置历史必须能解释“改了什么”，但不能把 API Key/Token 再复制几十份到磁盘。
// 落盘前把敏感键替换为哨兵；回滚时只从身份和地址均匹配的当前配置取密钥。
const SENSITIVE_CONFIG_KEY_SEGMENTS = new Set([
  'apikey',
  'apikeys',
  'token',
  'tokens',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'bearertoken',
  'authorization',
  'password',
  'passwords',
  'passwd',
  'secret',
  'secrets',
  'credential',
  'credentials',
  'privatekey',
  'privatekeyid',
  'accesskey',
  'accesskeys',
  'accesskeyid',
  'secretkey',
  'secretid',
  'clientsecret',
  'authkey',
  'smtpuser',
  'smtppass',
  // sdWebUI 使用 Basic 认证，用户名同样属于凭据。
  'username',
  'cookie',
  'cookies',
  'sessdata',
  'sessionid',
]);
// 这些前缀/上下文里的 token(s) 表示数量或限制，不是凭据，避免误伤 maxTokens 等字段。
const NON_SECRET_TOKEN_COUNT_PREFIXES = new Set([
  'max',
  'min',
  'num',
  'total',
  'limit',
  'used',
  'remaining',
  'reserved',
  'daily',
  'monthly',
  'hourly',
  'input',
  'output',
  'prompt',
  'completion',
]);
const MASKED_CONFIG_SECRET = '******';
const CONFIG_HISTORY_CREDENTIAL_CONFLICT = 'CONFIG_HISTORY_CREDENTIAL_CONFLICT';
const CONFIG_ADDRESS_KEYS = new Set(['baseapi', 'apibase', 'endpoint', 'baseendpoint', 'apiendpoint']);
const URL_SECRET_QUERY_KEYS = new Set([
  'key',
  'apikey',
  'auth',
  'authorization',
  'username',
  'user',
  'pass',
  'password',
  'pwd',
  'sig',
  'sign',
  'signature',
  'xamzsignature',
  'xgoogsignature',
  'token',
  'accesstoken',
  'refreshtoken',
  'cookie',
  'sessdata',
  'session',
  'sessionid',
  'ticket',
  'secret',
  'clientsecret',
  'credential',
  'credentials',
]);
const CONFIG_URL_PREFIX = /^(?:https?:|[a-z][a-z\d+.-]*:[/\\]|\/\/)/i;

function normalizeSensitiveConfigKeySegment(segment = '') {
  return String(segment || '')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '')
    .toLowerCase();
}

function isSensitiveTokenCountKey(normalized = '') {
  const suffix = normalized.endsWith('tokens') ? 'tokens' : (normalized.endsWith('token') ? 'token' : '');
  if (!suffix) return false;
  return Array.from(NON_SECRET_TOKEN_COUNT_PREFIXES)
    .some(prefix => normalized.startsWith(prefix));
}

function isSensitiveConfigKeySegment(segment = '') {
  const raw = String(segment || '').trim();
  if (!raw || raw.startsWith('?')) return false;
  const normalized = normalizeSensitiveConfigKeySegment(raw);
  if (!normalized) return false;
  if (SENSITIVE_CONFIG_KEY_SEGMENTS.has(normalized)) return true;
  if ((normalized.endsWith('token') || normalized.endsWith('tokens')) && isSensitiveTokenCountKey(normalized)) {
    return false;
  }
  return normalized.endsWith('apikey')
    || normalized.endsWith('apikeys')
    || normalized.endsWith('authtoken')
    || normalized.endsWith('accesstoken')
    || normalized.endsWith('refreshtoken')
    || normalized.endsWith('idtoken')
    || normalized.endsWith('bearertoken')
    || normalized.endsWith('authorization')
    || normalized.endsWith('password')
    || normalized.endsWith('passwords')
    || normalized.endsWith('passwd')
    || normalized.endsWith('secret')
    || normalized.endsWith('secrets')
    || normalized.endsWith('secretkey')
    || normalized.endsWith('secretid')
    || normalized.endsWith('credential')
    || normalized.endsWith('credentials')
    || normalized.endsWith('privatekey')
    || normalized.endsWith('privatekeyid')
    || normalized.endsWith('accesskey')
    || normalized.endsWith('accesskeys')
    || normalized.endsWith('accesskeyid')
    || normalized.endsWith('clientsecret')
    || normalized.endsWith('smtpuser')
    || normalized.endsWith('smtppass')
    || normalized.endsWith('username')
    || normalized.endsWith('token')
    || normalized.endsWith('tokens');
}

function isSensitiveConfigPath(key = '') {
  return String(key || '').split('.').some(segment => isSensitiveConfigKeySegment(segment));
}

function isMaskedConfigSecret(value) {
  return typeof value === 'string' && value.trim() === MASKED_CONFIG_SECRET;
}

function maskConfigSecretValue(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') return value.trim() ? MASKED_CONFIG_SECRET : '';
  if (Array.isArray(value)) return value.length ? MASKED_CONFIG_SECRET : [];
  if (typeof value === 'object') return Object.keys(value).length ? MASKED_CONFIG_SECRET : {};
  return MASKED_CONFIG_SECRET;
}

function isConfigObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownConfigValue(value, key) {
  return isConfigObject(value) && Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

function isConfigAddressKey(key) {
  if (key.trim().startsWith('?')) return false;
  const normalized = normalizeSensitiveConfigKeySegment(key);
  return CONFIG_ADDRESS_KEYS.has(normalized) || normalized.endsWith('url');
}

function parseConfigUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!CONFIG_URL_PREFIX.test(text)) return null;
  try {
    return new URL(text.startsWith('//') ? `https:${text}` : text);
  } catch {
    return null;
  }
}

function isSensitiveUrlQueryKey(key) {
  return URL_SECRET_QUERY_KEYS.has(normalizeSensitiveConfigKeySegment(key)) || isSensitiveConfigKeySegment(key);
}

function maskUrlParams(params) {
  let changed = false;
  const masked = new URLSearchParams();
  for (const [key, value] of params) {
    const sensitive = isSensitiveUrlQueryKey(key);
    masked.append(key, sensitive ? MASKED_CONFIG_SECRET : value);
    changed ||= sensitive;
  }
  return changed ? masked.toString() : null;
}

function getUrlFragmentQuery(url) {
  const fragment = url.hash.slice(1);
  const queryStart = fragment.indexOf('?') + 1;
  return {
    prefix: fragment.slice(0, queryStart),
    params: new URLSearchParams(fragment.slice(queryStart)),
  };
}

function maskConfigUrl(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  const url = parseConfigUrl(text);
  if (!url) {
    // 无法解析的地址也可能包含认证信息，不能把原值留在历史里。
    return CONFIG_URL_PREFIX.test(text) && /[@?#]/.test(text)
      ? MASKED_CONFIG_SECRET
      : value;
  }
  const params = maskUrlParams(url.searchParams);
  const fragmentQuery = getUrlFragmentQuery(url);
  const fragment = maskUrlParams(fragmentQuery.params);
  const hasUserInfo = Boolean(url.username || url.password);
  if (!hasUserInfo && params === null && fragment === null) return value;
  if (hasUserInfo) {
    url.username = MASKED_CONFIG_SECRET;
    url.password = '';
  }
  if (params !== null) url.search = params;
  if (fragment !== null) url.hash = fragmentQuery.prefix + fragment;
  return text.startsWith('//') ? url.href.slice('https:'.length) : url.href;
}

function hasMaskedUrlCredentials(value) {
  const url = parseConfigUrl(value);
  return Boolean(url && (
    isMaskedConfigSecret(url.username) || isMaskedConfigSecret(url.password)
    || [...url.searchParams, ...getUrlFragmentQuery(url).params]
      .some(([key, item]) => isSensitiveUrlQueryKey(key) && isMaskedConfigSecret(item))
  ));
}

// 部分配置把整段 MCP/服务定义保存为 JSON 字符串；其中同样可能有 env Token、URL 凭据。
// 只对能解析成对象/数组的字符串做结构化脱敏，普通文本保持原样。
function parseConfigJsonObjectString(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(text);
    return isConfigObject(parsed) || Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function maskConfigJsonString(value) {
  const parsed = parseConfigJsonObjectString(value);
  if (!parsed) return null;
  const masked = maskConfigSecretSnapshot(parsed);
  return stringifyConfigComparable(masked) === stringifyConfigComparable(parsed)
    ? value
    : JSON.stringify(masked);
}

function maskConfigSecretSnapshot(value) {
  if (Array.isArray(value)) {
    return value.map(item => maskConfigSecretSnapshot(item));
  }
  if (!isConfigObject(value)) {
    if (typeof value === 'string') {
      const maskedJson = maskConfigJsonString(value);
      if (maskedJson !== null) return maskedJson;
    }
    return maskConfigUrl(value);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    isSensitiveConfigKeySegment(key) ? maskConfigSecretValue(item) : maskConfigSecretSnapshot(item),
  ]));
}

function maskConfigHistoryChanges(changes = []) {
  return (Array.isArray(changes) ? changes : []).map(item => {
    const maskValue = isSensitiveConfigPath(item?.key) ? maskConfigSecretValue : maskConfigSecretSnapshot;
    return { ...item, before: maskValue(item?.before), after: maskValue(item?.after) };
  });
}

function isValidConfigUrl(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!/^https?:\/\/[^/?#]/i.test(text) || /[\s\\\u0000-\u001f\u007f]/.test(text)) return false;
  const url = parseConfigUrl(text);
  return Boolean(url && isValidConfigHost(url.hostname.replace(/^\[|\]$/g, '')) && !hasMaskedUrlCredentials(text));
}

function sameConfigUrl(incoming, current) {
  if (!isValidConfigUrl(current)) return false;
  if (hasMaskedUrlCredentials(incoming)) return incoming === maskConfigUrl(current);
  return isValidConfigUrl(incoming) && incoming.trim() === current.trim();
}

function isEmptyConfigAddress(value) {
  return value == null || (typeof value === 'string' && !value.trim());
}

function hasUnchangedConfigUrls(incoming, current) {
  const keys = new Set([...Object.keys(incoming), ...Object.keys(current || {})].filter(isConfigAddressKey));
  let matched = false;
  for (const key of keys) {
    const before = ownConfigValue(incoming, key);
    const now = ownConfigValue(current, key);
    if (isEmptyConfigAddress(before) && isEmptyConfigAddress(now)) continue;
    if (!sameConfigUrl(before, now)) return false;
    matched = true;
  }
  return matched;
}

function getImageCredentialAddress(config, image) {
  const mode = String(ownConfigValue(image, 'imageMode') || '').trim();
  if (mode === 'jimeng') return ownConfigValue(image, 'jimengApiUrl');
  if (mode.toLowerCase() === 'sd-webui') return undefined;
  return ownConfigValue(image, 'baseApi') || ownConfigValue(config, 'baseApi');
}

function shouldRejectInheritedImageKey(incoming, current, restored) {
  const restoredImage = ownConfigValue(restored, 'imageConfig');
  if (!isConfigObject(restoredImage) || ownConfigValue(restoredImage, 'apiKey')) return false;
  const mode = String(restoredImage.imageMode || '').trim();
  // jimeng 使用 imageConfig.apiKey，sd-webui 使用 Basic 认证，都不会继承顶层聊天密钥。
  if (mode === 'jimeng' || mode.toLowerCase() === 'sd-webui') return false;
  const incomingAddress = getImageCredentialAddress(incoming, ownConfigValue(incoming, 'imageConfig'));
  const currentAddress = getImageCredentialAddress(current, ownConfigValue(current, 'imageConfig'));
  // 图像接口地址没有变化时，顶层密钥仍只用于原来的端点。
  if (sameConfigUrl(incomingAddress, currentAddress)) return false;
  // 回滚后图像接口指向当前聊天接口自己的地址时，顶层密钥本来就在该地址使用，不算外泄。
  return !sameConfigUrl(incomingAddress, ownConfigValue(current, 'baseApi'));
}

function isValidConfigHost(host) {
  if (typeof host !== 'string' || !host.trim()) return false;
  const text = host.trim();
  return Boolean(isIP(text)) || (text.length <= 253 && text.replace(/\.$/, '').split('.')
    .every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)));
}

function parseConfigPort(value, fallback) {
  if (isEmptyConfigAddress(value)) return fallback;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))) return Number(value);
  return NaN;
}

function hasUnchangedSmtpAddress(incoming, current) {
  const host = ownConfigValue(incoming, 'smtpHost');
  const currentHost = ownConfigValue(current, 'smtpHost');
  if (!isValidConfigHost(host) || !isValidConfigHost(currentHost) || host.trim() !== currentHost.trim()) return false;
  const beforePort = parseConfigPort(ownConfigValue(incoming, 'smtpPort'), 465);
  if (!Number.isInteger(beforePort) || beforePort < 1 || beforePort > 65535
    || beforePort !== parseConfigPort(ownConfigValue(current, 'smtpPort'), 465)) return false;
  const secure = value => typeof value === 'boolean' ? value : beforePort === 465;
  return secure(ownConfigValue(incoming, 'smtpSecure')) === secure(ownConfigValue(current, 'smtpSecure'));
}

function getConfigArrayIdentity(item) {
  // 有 ID 就按 ID 匹配，否则仅接受唯一且未变化的名称；地址和下标都不是身份。
  for (const key of ['id', 'name']) {
    const value = ownConfigValue(item, key);
    if (typeof value === 'string' && value.trim() && !isMaskedConfigSecret(value)
      && maskConfigUrl(value) === value && !hasMaskedUrlCredentials(value)) return `${key}:string:${value.trim()}`;
    if (key === 'id' && Number.isSafeInteger(value)) return `${key}:number:${value}`;
  }
  return '';
}

function indexConfigArray(items) {
  const index = new Map();
  for (const item of items) {
    const identity = getConfigArrayIdentity(item);
    if (identity) index.set(identity, index.has(identity) ? null : item);
  }
  return index;
}

function containsMaskedConfigSecret(value) {
  if (typeof value === 'string') {
    if (isMaskedConfigSecret(value) || hasMaskedUrlCredentials(value)) return true;
    const parsed = parseConfigJsonObjectString(value);
    return parsed ? containsMaskedConfigSecret(parsed) : false;
  }
  if (Array.isArray(value)) return value.some(item => containsMaskedConfigSecret(item));
  if (isConfigObject(value)) return Object.values(value).some(item => containsMaskedConfigSecret(item));
  return false;
}

function restoreMaskedJsonConfigString(incoming, current) {
  const incomingParsed = parseConfigJsonObjectString(incoming);
  if (!incomingParsed) return { handled: false };
  if (!containsMaskedConfigSecret(incomingParsed)) return { handled: true, value: incoming };
  const currentParsed = parseConfigJsonObjectString(current);
  // 当前值本身也带掩码或不是同一种结构化字符串时，不能把哨兵或未知凭据写回配置。
  if (!currentParsed || containsMaskedConfigSecret(currentParsed)) return { handled: true, conflict: true };
  const maskedCurrent = maskConfigSecretSnapshot(currentParsed);
  if (stringifyConfigComparable(maskedCurrent) !== stringifyConfigComparable(incomingParsed)) {
    return { handled: true, conflict: true };
  }
  return { handled: true, value: current };
}

function pushConfigRestoreConflict(conflicts, pathKey, message) {
  if (!Array.isArray(conflicts)) return;
  conflicts.push({
    code: CONFIG_HISTORY_CREDENTIAL_CONFLICT,
    path: String(pathKey || ''),
    message: String(message || ''),
  });
}

function restoreConfigSnapshot(incoming, current, parentIncoming, parentCurrent, conflicts, pathKey = '') {
  if (Array.isArray(incoming)) {
    const incomingIndex = indexConfigArray(incoming);
    const currentIndex = indexConfigArray(Array.isArray(current) ? current : []);
    const restoredItems = [];
    incoming.forEach((item, index) => {
      const identity = getConfigArrayIdentity(item);
      const peer = incomingIndex.get(identity) ? currentIndex.get(identity) : undefined;
      const restored = restoreConfigSnapshot(
        item,
        peer,
        undefined,
        undefined,
        conflicts,
        `${pathKey ? `${pathKey}.` : ''}${index}`,
      );
      // 无法安全恢复的元素直接省略；绝不能把 null 或掩码哨兵写进配置数组。
      if (restored !== undefined) restoredItems.push(restored);
    });
    return restoredItems;
  }
  if (!isConfigObject(incoming)) {
    if (isMaskedConfigSecret(incoming)) return undefined;
    const restoredJson = restoreMaskedJsonConfigString(incoming, current);
    if (restoredJson.handled) {
      if (restoredJson.conflict) {
        pushConfigRestoreConflict(
          conflicts,
          pathKey,
          '结构化 JSON 配置中的凭据无法与当前值安全匹配，已拒绝回滚，避免写入掩码或把密钥发往未知地址。',
        );
      }
      return restoredJson.value;
    }
    if (hasMaskedUrlCredentials(incoming)) return sameConfigUrl(incoming, current) ? current : undefined;
    return incoming;
  }
  const unchangedUrls = hasUnchangedConfigUrls(incoming, current);
  const entries = [];
  const keys = new Set([...Object.keys(incoming), ...Object.keys(current || {}).filter(isSensitiveConfigKeySegment)]);
  for (const key of keys) {
    const item = ownConfigValue(incoming, key);
    const currentItem = ownConfigValue(current, key);
    const normalizedKey = normalizeSensitiveConfigKeySegment(key);
    const childPath = pathKey ? `${pathKey}.${key}` : key;
    if (isSensitiveConfigKeySegment(key)) {
      if (normalizedKey === 'webconsoletoken') {
        // 控制台口令与监听地址/公网地址无关：始终沿用当前口令，旧快照缺少 token 时也不能清掉当前值。
        if (!isMaskedConfigSecret(currentItem) && !isEmptyConfigAddress(currentItem)) {
          entries.push([key, cloneConfigValue(currentItem)]);
        } else if (item !== undefined && !isMaskedConfigSecret(item)) {
          entries.push([key, item]);
        }
        continue;
      }
      let canReuse = unchangedUrls;
      if (normalizedKey === 'smtpuser' || normalizedKey === 'smtppass') {
        canReuse = hasUnchangedSmtpAddress(incoming, current);
      } else if (normalizedKey === 'apikey' && parentIncoming?.imageConfig === incoming) {
        canReuse = parentCurrent?.imageConfig === current && sameConfigUrl(
          getImageCredentialAddress(parentIncoming, incoming),
          getImageCredentialAddress(parentCurrent, current),
        );
      } else if (normalizedKey === 'password'
        && isEmptyConfigAddress(incoming.baseApi) && isEmptyConfigAddress(current?.baseApi)
        && parentIncoming?.sdWebUi === incoming && parentCurrent?.sdWebUi === current) {
        canReuse = sameConfigUrl(ownConfigValue(parentIncoming, 'baseApi'), ownConfigValue(parentCurrent, 'baseApi'));
      }
      // 旧历史中的空值也不能清掉仍与当前地址绑定的密钥。
      const maskedCurrent = maskConfigSecretValue(currentItem);
      if (canReuse && isMaskedConfigSecret(maskedCurrent) && !isMaskedConfigSecret(currentItem)) {
        entries.push([key, cloneConfigValue(currentItem)]);
      } else if (item !== undefined && !isMaskedConfigSecret(item)) {
        entries.push([key, item]);
      }
      continue;
    }
    const restored = restoreConfigSnapshot(item, currentItem, incoming, current, conflicts, childPath);
    if (restored !== undefined) entries.push([key, restored]);
  }
  const restored = Object.fromEntries(entries);
  // 顶层聊天 Key 不因图像地址变化被删除；若它会随回滚被图像接口继承到已变化的地址，则报告冲突由调用方拒绝。
  if (restored.apiKey && shouldRejectInheritedImageKey(incoming, current, restored)) {
    const currentApiKey = ownConfigValue(current, 'apiKey');
    const reusesCurrentKey = !isMaskedConfigSecret(currentApiKey)
      && !isEmptyConfigAddress(currentApiKey)
      && stringifyConfigComparable(restored.apiKey) === stringifyConfigComparable(currentApiKey);
    if (reusesCurrentKey) {
      pushConfigRestoreConflict(
        conflicts,
        pathKey ? `${pathKey}.apiKey` : 'apiKey',
        '回滚会把当前顶层 API Key 继承到地址已变化的图像接口，已拒绝以避免密钥发往旧地址。',
      );
    }
  }
  return restored;
}

function restoreMaskedConfigSecretsWithConflicts(incoming, current) {
  const conflicts = [];
  const value = restoreConfigSnapshot(maskConfigSecretSnapshot(incoming), current, undefined, undefined, conflicts, '');
  return { value, conflicts };
}

function restoreMaskedConfigSecrets(incoming, current) {
  return restoreMaskedConfigSecretsWithConflicts(incoming, current).value;
}

// 旧版本历史（升级前写入）可能带明文密钥：读取时统一脱敏并回写，避免历史文件长期留档。
function maskConfigHistoryEntry(entry = {}) {
  if (!isConfigObject(entry)) return entry;
  return {
    ...entry,
    files: isConfigObject(entry.files)
      ? Object.fromEntries(Object.entries(entry.files).map(([key, snapshot]) => [key, maskConfigSecretSnapshot(snapshot)]))
      : entry.files,
    changes: maskConfigHistoryChanges(entry.changes),
  };
}

function stringifyConfigComparable(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function flattenConfigEntries(value, prefix = '') {
  if (Array.isArray(value)) {
    if (value.some(item => item && typeof item === 'object')) {
      const entries = value.flatMap((item, index) => Object.entries(flattenConfigEntries(item, `${prefix}.${index}`)));
      return entries.length > 0 ? Object.fromEntries(entries) : { [prefix || '(root)']: [] };
    }
    return { [prefix || '(root)']: value };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0 && prefix) {
      return { [prefix]: {} };
    }
    return entries.reduce((acc, [key, item]) => {
      const nextKey = prefix ? `${prefix}.${key}` : key;
      Object.assign(acc, flattenConfigEntries(item, nextKey));
      return acc;
    }, {});
  }
  return { [prefix || '(root)']: value };
}

function buildConfigChangePreview(fileKey, beforeExists, beforeValue, afterExists, afterValue) {
  const beforeFlat = beforeExists ? flattenConfigEntries(beforeValue) : {};
  const afterFlat = afterExists ? flattenConfigEntries(afterValue) : {};
  const keys = Array.from(new Set([...Object.keys(beforeFlat), ...Object.keys(afterFlat)])).sort();
  return keys
    .filter(key => stringifyConfigComparable(beforeFlat[key]) !== stringifyConfigComparable(afterFlat[key]))
    .map(key => ({
      file: fileKey,
      key: key === '(root)' ? fileKey : `${fileKey}.${key}`,
      type: Object.prototype.hasOwnProperty.call(beforeFlat, key)
        ? (Object.prototype.hasOwnProperty.call(afterFlat, key) ? 'modified' : 'deleted')
        : 'added',
      before: beforeFlat[key],
      after: afterFlat[key],
    }));
}

// 所有历史读取（含旧记录脱敏回写）和配置写入共用此队列，避免回滚计划失效或并发覆盖历史。
function queueConfigOperation(operation) {
  const result = configOperationQueue.then(operation);
  configOperationQueue = result.catch(() => {});
  return result;
}

async function readConfigHistory() {
  let text;
  try {
    text = await fsp.readFile(configHistoryFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { entries: [], needsRewrite: false };
    throw error;
  }
  const raw = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(item => isConfigObject(item) && item.id);
  const entries = raw.map(maskConfigHistoryEntry);
  return { entries, needsRewrite: stringifyConfigComparable(entries) !== stringifyConfigComparable(raw) };
}

async function rewriteLegacyConfigHistory({ entries, needsRewrite }) {
  if (!needsRewrite) return;
  // 升级前写入的历史含明文密钥：读取一次就回写脱敏版本。
  await writeConfigHistoryEntries(entries).catch(error => {
    logger.warn(`[crystelf-plugin] 配置历史脱敏回写失败: ${error.message}`);
  });
}

async function readConfigHistoryEntries() {
  const history = await readConfigHistory();
  await rewriteLegacyConfigHistory(history);
  return history.entries;
}

async function writeConfigHistoryEntries(entries = []) {
  await fsp.mkdir(dataConfigPath, { recursive: true });
  const safeEntries = entries.slice(-CONFIG_HISTORY_LIMIT);
  const text = safeEntries.map(item => JSON.stringify(item)).join('\n');
  const tmpPath = `${configHistoryFile}.tmp`;
  await fsp.writeFile(tmpPath, text ? `${text}\n` : '', 'utf8');
  await fsp.rename(tmpPath, configHistoryFile);
}

function buildConfigHistoryEntry(beforeFiles = {}, afterFiles = {}, options = {}) {
  const beforeKeys = Object.keys(beforeFiles);
  const afterKeys = Object.keys(afterFiles);
  const fileKeys = Array.from(new Set([...beforeKeys, ...afterKeys])).sort();
  const files = {};
  const changes = [];

  for (const key of fileKeys) {
    const beforeExists = Object.prototype.hasOwnProperty.call(beforeFiles, key);
    const afterExists = Object.prototype.hasOwnProperty.call(afterFiles, key);
    const beforeValue = beforeFiles[key];
    const afterValue = afterFiles[key];
    if (beforeExists === afterExists && stringifyConfigComparable(beforeValue) === stringifyConfigComparable(afterValue)) {
      continue;
    }
    files[key] = {
      beforeExists,
      afterExists,
      before: beforeExists ? cloneConfigValue(beforeValue) : undefined,
      after: afterExists ? cloneConfigValue(afterValue) : undefined,
    };
    changes.push(...buildConfigChangePreview(key, beforeExists, beforeValue, afterExists, afterValue));
  }

  const changedFiles = Object.keys(files);
  if (changedFiles.length === 0) {
    return null;
  }

  const createdAt = new Date().toISOString();
  // 落盘前统一脱敏：文件快照与变更预览都不能出现明文密钥。
  return maskConfigHistoryEntry({
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt,
    action: String(options.action || (changedFiles.length > 1 ? 'config_set_multiple' : 'config_set')),
    source: String(options.source || 'runtime'),
    files,
    fileKeys: changedFiles,
    changedCount: changes.length,
    changes: changes.slice(0, CONFIG_HISTORY_CHANGE_PREVIEW_LIMIT),
    truncatedChanges: changes.length > CONFIG_HISTORY_CHANGE_PREVIEW_LIMIT,
  });
}

async function appendConfigHistory(beforeFiles = {}, afterFiles = {}, options = {}, history) {
  if (options.recordHistory === false) {
    return null;
  }
  const entry = buildConfigHistoryEntry(beforeFiles, afterFiles, options);
  if (!entry) {
    if (history) await rewriteLegacyConfigHistory(history);
    return null;
  }
  try {
    const { entries } = history || await readConfigHistory();
    await writeConfigHistoryEntries([...entries, entry]);
  } catch (error) {
    logger.warn(`[crystelf-plugin] 配置历史记录写入失败: ${error.message}`);
  }
  return entry;
}

function sanitizeMigrationChanges(changes = []) {
  return (Array.isArray(changes) ? changes : []).map(item => ({
    key: String(item?.key || ''),
    file: String(item?.file || ''),
    type: String(item?.type || ''),
  }));
}

function buildMigrationReportFile(fileKey = '', beforeData, afterData, reasons = []) {
  const changes = buildConfigChangePreview(fileKey, true, beforeData, true, afterData);
  if (changes.length === 0) return null;
  return {
    file: fileKey,
    reasons: Array.from(new Set((Array.isArray(reasons) ? reasons : []).map(item => String(item || '').trim()).filter(Boolean))),
    changedCount: changes.length,
    changes: sanitizeMigrationChanges(changes).slice(0, CONFIG_HISTORY_CHANGE_PREVIEW_LIMIT),
    truncatedChanges: changes.length > CONFIG_HISTORY_CHANGE_PREVIEW_LIMIT,
  };
}

async function readMigrationReport() {
  try {
    const data = JSON.parse(await fsp.readFile(configMigrationFile, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('invalid migration report');
    }
    return {
      schemaVersion: Number(data.schemaVersion || CONFIG_SCHEMA_VERSION),
      migratedAt: String(data.migratedAt || ''),
      changedFileCount: Number(data.changedFileCount || 0),
      changedCount: Number(data.changedCount || 0),
      files: Array.isArray(data.files) ? data.files : [],
    };
  } catch {
    return {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      migratedAt: '',
      changedFileCount: 0,
      changedCount: 0,
      files: [],
    };
  }
}

async function writeMigrationReport(files = []) {
  const safeFiles = (Array.isArray(files) ? files : []).filter(Boolean);
  const report = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    migratedAt: new Date().toISOString(),
    changedFileCount: safeFiles.length,
    changedCount: safeFiles.reduce((sum, item) => sum + Number(item.changedCount || 0), 0),
    files: safeFiles,
  };
  await fsp.mkdir(path.dirname(configMigrationFile), { recursive: true });
  await fsp.writeFile(configMigrationFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  lastMigrationReport = report;
  return report;
}

async function writeRuntimeConfigFile(configKey, value) {
  const filePath = path.join(dataConfigPath, `${configKey}.json`);
  await fsp.mkdir(dataConfigPath, { recursive: true });
  await fc.writeJSON(filePath, value);
}

async function deleteRuntimeConfigFile(configKey) {
  const filePath = path.join(dataConfigPath, `${configKey}.json`);
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
}

function normalizeConfigText(value) {
  return String(value || '').trim();
}

function isPlaceholderAiBaseApi(value) {
  const text = normalizeConfigText(value).replace(/\/+$/, '').toLowerCase();
  return AI_PLACEHOLDER_BASE_APIS.has(text) || text.includes('xx.xx.com');
}

function isPlaceholderAiApiKey(value) {
  return AI_PLACEHOLDER_API_KEYS.has(normalizeConfigText(value).toLowerCase());
}

function isPlaceholderAiModel(value) {
  return AI_PLACEHOLDER_MODELS.has(normalizeConfigText(value).toLowerCase());
}

function normalizeAiBaseApiComparable(value) {
  return normalizeConfigText(value).replace(/\/+$/, '').toLowerCase();
}

function migrateRuntimeConfig(name, data, pluginData = null) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { data, changed: false };
  }

  let changed = false;
  const next = data;

  if (name === 'coreConfig') {
    for (const key of REMOVED_CORE_URL_KEYS) {
      if (Object.prototype.hasOwnProperty.call(next, key)) {
        delete next[key];
        changed = true;
      }
    }
  }

  if (name === 'ai') {
    const defaults = pluginData && typeof pluginData === 'object' && !Array.isArray(pluginData)
      ? pluginData
      : {};
    const hasPlaceholderBaseApi = isPlaceholderAiBaseApi(next.baseApi);
    const hasPlaceholderApiKey = isPlaceholderAiApiKey(next.apiKey);
    const usesDefaultApi = normalizeAiBaseApiComparable(next.baseApi)
      && normalizeAiBaseApiComparable(next.baseApi) === normalizeAiBaseApiComparable(defaults.baseApi);
    const usesDefaultKey = normalizeConfigText(next.apiKey) && normalizeConfigText(next.apiKey) === normalizeConfigText(defaults.apiKey);
    const shouldMigrateDefaultModels = hasPlaceholderBaseApi || hasPlaceholderApiKey || (usesDefaultApi && usesDefaultKey);
    if (hasPlaceholderBaseApi && normalizeConfigText(defaults.baseApi)) {
      next.baseApi = defaults.baseApi;
      changed = true;
    }
    if ((hasPlaceholderBaseApi || hasPlaceholderApiKey) && normalizeConfigText(defaults.apiKey)) {
      next.apiKey = defaults.apiKey;
      changed = true;
    }
    if (shouldMigrateDefaultModels && isPlaceholderAiModel(next.modelType) && normalizeConfigText(defaults.modelType)) {
      next.modelType = defaults.modelType;
      changed = true;
    }
    if (shouldMigrateDefaultModels && isPlaceholderAiModel(next.workingModel) && normalizeConfigText(defaults.workingModel)) {
      next.workingModel = defaults.workingModel;
      changed = true;
    }
    if (shouldMigrateDefaultModels && isPlaceholderAiModel(next.multimodalModel) && normalizeConfigText(defaults.multimodalModel)) {
      next.multimodalModel = defaults.multimodalModel;
      changed = true;
    }

    const imageConfig = next.imageConfig;
    if (imageConfig && typeof imageConfig === 'object' && !Array.isArray(imageConfig)) {
      const jimengApiUrl = String(imageConfig.jimengApiUrl || '').trim().replace(/\/+$/, '');
      if (LEGACY_JIMENG_API_URLS.has(jimengApiUrl)) {
        imageConfig.jimengApiUrl = '';
        changed = true;
      }
    }
  }

  return { data: next, changed };
}

/**
 * 初始化配置
 */
async function init() {
  try {
    // 确保数据配置目录存在
    try {
      await fsp.access(dataConfigPath);
    } catch {
      await fsp.mkdir(dataConfigPath, { recursive: true });
      logger.mark(`[crystelf-plugin] 配置目录创建成功: ${dataConfigPath}`);
    }

    // 确保默认配置目录存在
    try {
      await fsp.access(pluginConfigPath);
    } catch {
      logger.warn(`[crystelf-plugin] 默认配置目录不存在: ${pluginConfigPath}`);
    }

    // 处理主配置文件
    const pluginDefaultFile = path.join(pluginConfigPath, 'config.json');
    try {
      await fsp.access(configFile);
    } catch {
      try {
        await fsp.copyFile(pluginDefaultFile, configFile);
        logger.mark(`[crystelf-plugin] 默认配置复制成功: ${configFile}`);
      } catch (copyError) {
        logger.warn(`[crystelf-plugin] 复制默认配置失败,创建空配置: ${copyError}`);
        await fc.writeJSON(configFile, {});
      }
    }
    let pluginFiles = [];
    try {
      pluginFiles = (await fsp.readdir(pluginConfigPath)).filter((f) => f.endsWith('.json'));
    } catch (error) {
      logger.warn(`[crystelf-plugin] 读取默认配置目录失败: ${error}`);
    }

    // 复制缺失的配置文件
    for (const file of pluginFiles) {
      const pluginFilePath = path.join(pluginConfigPath, file);
      const dataFilePath = path.join(dataConfigPath, file);
      try {
        await fsp.access(dataFilePath);
      } catch {
        try {
          await fsp.copyFile(pluginFilePath, dataFilePath);
          logger.mark(`[crystelf-plugin] 配置文件缺失，已复制: ${file}`);
        } catch (copyError) {
          logger.warn(`[crystelf-plugin] 复制配置文件失败 ${file}: ${copyError}`);
        }
      }
    }

    // 读取所有配置文件
    const files = (await fsp.readdir(dataConfigPath)).filter((f) => f.endsWith('.json'));
    configCache = {};
    const migrationFiles = [];

    for (const file of files) {
      const filePath = path.join(dataConfigPath, file);
      const name = path.basename(file, '.json');
      try {
        let data = await fc.readJSON(filePath);
        const beforeMigrationData = cloneConfigValue(data);
        const migrationReasons = [];
        const pluginFilePath = path.join(pluginConfigPath, file);
        try {
          await fsp.access(pluginFilePath);
        } catch {
          configCache[name] = data;
          continue;
        }

        let shouldWriteData = false;
        let pluginDataForMigration = null;
        try {
          const pluginData = await fc.readJSON(pluginFilePath);
          pluginDataForMigration = pluginData;

          if (Array.isArray(data) && Array.isArray(pluginData)) {
            // 合并数组类型配置
            const strSet = new Set(data.map((x) => JSON.stringify(x)));
            for (const item of pluginData) {
              const str = JSON.stringify(item);
              if (!strSet.has(str)) {
                data.push(item);
                strSet.add(str);
                shouldWriteData = true;
              }
            }
          } else if (!Array.isArray(data) && !Array.isArray(pluginData)) {
            // 合并对象类型配置
            const mergedData = fc.mergeConfig(data, pluginData);
            shouldWriteData = JSON.stringify(mergedData) !== JSON.stringify(data);
            if (shouldWriteData) {
              migrationReasons.push('补齐默认配置字段');
            }
            data = mergedData;
          }
        } catch (mergeError) {
          logger.error('[crystelf-plugin] 合并配置失败。');
          logger.error(mergeError);
          // 忽略合并错误,使用现有数据
        }

        const migrated = migrateRuntimeConfig(name, data, pluginDataForMigration);
        data = migrated.data;
        if (migrated.changed) {
          migrationReasons.push('修正旧版兼容配置');
        }
        shouldWriteData = shouldWriteData || migrated.changed;

        if (shouldWriteData) {
          await fc.writeJSON(filePath, data);
          const reportFile = buildMigrationReportFile(name, beforeMigrationData, data, migrationReasons);
          if (reportFile) {
            migrationFiles.push(reportFile);
          }
        }

        configCache[name] = data;
      } catch (e) {
        logger.warn(`[crystelf-plugin] 读取配置文件 ${file} 失败:`, e);
      }
    }
    if (migrationFiles.length > 0) {
      const report = await writeMigrationReport(migrationFiles);
      logger.info(`[crystelf-plugin] 配置迁移完成：${report.changedFileCount} 个文件，${report.changedCount} 个字段。`);
    } else {
      lastMigrationReport = await readMigrationReport();
    }
    // 启动时顺手脱敏旧版配置历史，避免明文密钥长期留档。
    await readConfigHistoryEntries().catch(error => {
      logger.warn(`[crystelf-plugin] 配置历史启动脱敏失败: ${error.message}`);
    });
  } catch (err) {
    logger.warn('[crystelf-plugin] 配置初始化失败，使用空配置。', err);
    configCache = {};
  }
}

/**
 * 配置文件热更新
 */
function watchConfigs() {
  for (const w of watchers) {
    w.close();
  }
  watchers = [];

  fsp.readdir(dataConfigPath).then((files) => {
    files
      .filter((f) => f.endsWith('.json'))
      .forEach((file) => {
        const filePath = path.join(dataConfigPath, file);
        const watcher = fs.watch(filePath, async (eventType) => {
          if (eventType === 'change') {
            try {
              const data = await fc.readJSON(filePath);
              const name = path.basename(file, '.json');
              configCache[name] = data;
              logger.info(`[crystelf-plugin] 配置热更新: ${file}`);
            } catch (e) {
              logger.warn(`[crystelf-plugin] 热更新读取失败 ${file}:`, e);
            }
          }
        });
        watchers.push(watcher);
      });
  });
}

function closeWatchers() {
  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {
      // ignore watcher shutdown errors during smoke-test cleanup
    }
  }
  watchers = [];
}

const configControl = {
  init() {
    return queueConfigOperation(async () => {
      await init();
      watchConfigs();
    });
  },

  get(key) {
    return key ? configCache[normalizeConfigKey(key)] : configCache;
  },

  getMigrationReport() {
    return cloneConfigValue(lastMigrationReport);
  },

  set(key, value, options = {}) {
    return queueConfigOperation(async () => {
      const configKey = normalizeConfigKey(key);
      const beforeFiles = Object.prototype.hasOwnProperty.call(configCache, configKey)
        ? { [configKey]: cloneConfigValue(configCache[configKey]) }
        : {};

      try {
        await writeRuntimeConfigFile(configKey, value);
        configCache[configKey] = value;
        await appendConfigHistory(beforeFiles, { [configKey]: cloneConfigValue(value) }, options);
      } catch (error) {
        logger.error(`[crystelf-plugin] 设置配置失败 ${configKey}: ${error}`);
        throw error;
      }
    });
  },

  /**
   * 批量设置配置
   * @param {Object} configs - 配置对象，键为配置名，值为配置数据
   */
  setMultiple(configs, options = {}) {
    return queueConfigOperation(async () => {
      const entries = Object.entries(configs).map(([key, value]) => [normalizeConfigKey(key), value]);
      const beforeFiles = {};
      const afterFiles = {};
      for (const [key, value] of entries) {
        if (Object.prototype.hasOwnProperty.call(configCache, key)) {
          beforeFiles[key] = cloneConfigValue(configCache[key]);
        }
        afterFiles[key] = cloneConfigValue(value);
      }
      for (const [key, value] of entries) {
        try {
          await writeRuntimeConfigFile(key, value);
          configCache[key] = value;
        } catch (error) {
          logger.error(`[crystelf-plugin] 设置配置失败 ${key}: ${error}`);
          throw error;
        }
      }
      await appendConfigHistory(beforeFiles, afterFiles, options);
    });
  },

  save() {
    return queueConfigOperation(async () => {
      await fsp.mkdir(dataConfigPath, { recursive: true });
      for (const [key, value] of Object.entries(configCache)) {
        try {
          await writeRuntimeConfigFile(key, value);
        } catch (error) {
          logger.error(`[crystelf-plugin] 保存配置文件失败 ${key}: ${error}`);
          throw error;
        }
      }
    });
  },

  reload() {
    return queueConfigOperation(async () => {
      await init();
      watchConfigs();
      return true;
    });
  },

  closeWatchers,

  getHistory(options = {}) {
    return queueConfigOperation(async () => {
      const limit = Math.max(1, Math.min(100, Number(options.limit || 20) || 20));
      const entries = await readConfigHistoryEntries();
      return entries.slice(-limit).reverse();
    });
  },

  rollbackHistory(id) {
    return queueConfigOperation(async () => {
      const historyId = String(id || '').trim();
      if (!historyId) {
        throw new Error('缺少配置历史记录 ID');
      }
      const history = await readConfigHistory();
      const entry = history.entries.find(item => String(item.id || '') === historyId);
      if (!entry) {
        throw new Error('配置历史记录不存在或已被清理');
      }
      if (!isConfigObject(entry.files) || !Object.keys(entry.files).length) {
        throw new Error('配置历史快照无效');
      }

      const beforeFiles = {};
      const afterFiles = {};
      const targets = new Set();
      const seenPaths = new Set();
      const credentialConflicts = [];
      // 先校验全部快照并计算回滚值，避免后续目标无效时留下部分回滚。
      for (const [rawKey, snapshot] of Object.entries(entry.files)) {
        const key = normalizeConfigKey(rawKey);
        const pathKey = process.platform === 'win32' ? key.toLowerCase() : key;
        if (seenPaths.has(pathKey) || !isConfigObject(snapshot) || typeof snapshot.beforeExists !== 'boolean') {
          throw new Error(`配置历史快照无效: ${key}`);
        }
        seenPaths.add(pathKey);
        targets.add(key);
        const current = ownConfigValue(configCache, key);
        if (Object.prototype.hasOwnProperty.call(configCache, key)) {
          beforeFiles[key] = cloneConfigValue(current);
        }
        if (snapshot.beforeExists) {
          const value = restoreConfigSnapshot(snapshot.before, current, undefined, undefined, credentialConflicts, key);
          if (value === undefined || isMaskedConfigSecret(value) || containsMaskedConfigSecret(value)) {
            throw new Error(`配置历史快照无效: ${key}`);
          }
          afterFiles[key] = value;
        }
      }
      if (credentialConflicts.length > 0) {
        const error = new Error(
          `配置回滚存在凭据冲突，已拒绝写入：${credentialConflicts.map(item => item.message).filter(Boolean).join('；')}`,
        );
        error.code = CONFIG_HISTORY_CREDENTIAL_CONFLICT;
        error.conflicts = credentialConflicts;
        throw error;
      }

      for (const key of targets) {
        if (Object.prototype.hasOwnProperty.call(afterFiles, key)) {
          await writeRuntimeConfigFile(key, afterFiles[key]);
          configCache[key] = afterFiles[key];
        } else {
          await deleteRuntimeConfigFile(key);
          delete configCache[key];
        }
      }

      const rollbackEntry = await appendConfigHistory(beforeFiles, afterFiles, {
        action: 'config_history_rollback',
        source: `history:${historyId}`,
      }, history);

      return {
        success: true,
        rolledBackFrom: historyId,
        restoredKeys: [...targets],
        count: targets.size,
        historyEntry: rollbackEntry,
      };
    });
  },
};

// 供单元测试与其它配置维护入口复用：不暴露 configCache。
export {
  CONFIG_HISTORY_CREDENTIAL_CONFLICT,
  containsMaskedConfigSecret,
  maskConfigHistoryEntry,
  maskConfigSecretSnapshot,
  maskConfigHistoryChanges,
  restoreMaskedConfigSecrets,
  restoreMaskedConfigSecretsWithConflicts,
  isSensitiveConfigKeySegment,
  normalizeSensitiveConfigKeySegment,
};

export default configControl;
