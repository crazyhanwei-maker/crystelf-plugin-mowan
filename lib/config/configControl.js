import Path from '../../constants/path.js';
import path from 'path';
import fs from 'fs';
import { isIP } from 'net';
import fc from '../../components/json.js';
import { normalizeOpenAiBaseApi, resolveImageRuntimeConfig } from '../ai/imageRuntimeConfig.js';
import { isLegacyImageMonitorPrompt } from './imageMonitorLegacyPrompt.js';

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
// 读取失败且无法备份的配置文件不能继续落盘，否则损坏内容会被默认值静默覆盖。
const protectedRuntimeConfigFiles = new Set();
let watchGeneration = 0;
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

// 已知配置文件名（插件默认配置目录 + 数据目录）是权威拼写：AI → ai、IMAGEMONITOR → imageMonitor。
// Windows 文件系统大小写不敏感，传入不同大小写会覆盖真实文件并产生双份缓存（AI.json/ai.json）。
const canonicalConfigKeys = new Map();
let canonicalConfigKeysLoaded = false;

function registerCanonicalConfigKey(name = '') {
  const text = String(name || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (!canonicalConfigKeys.has(lower)) {
    canonicalConfigKeys.set(lower, text);
  }
  return canonicalConfigKeys.get(lower);
}

function loadCanonicalConfigKeys(force = false) {
  if (canonicalConfigKeysLoaded && !force) return;
  canonicalConfigKeysLoaded = true;
  for (const dir of [pluginConfigPath, dataConfigPath]) {
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!/[.]json$/i.test(file)) continue;
      registerCanonicalConfigKey(file.slice(0, -5));
    }
  }
}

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
  loadCanonicalConfigKeys();
  // 已知配置名按大小写不敏感匹配到权威拼写；动态配置名（help-diy/featureToggleBackup 等）保留原样，
  // 但会登记为规范名，后续大小写不同的调用命中同一缓存键，不会在 Windows 上写出第二份文件。
  return registerCanonicalConfigKey(normalized);
}

// 同一批写入里的 AI/ai 会互相覆盖同一个真实文件：在落盘前整体拒绝。
// 先 trim 再比较，避免 ' ai' 与 'ai' 归一化后写到同一个文件。
function assertNoCaseConflictingConfigKeys(keys = []) {
  const seen = new Map();
  for (const key of keys) {
    const trimmed = String(key || '').trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(`配置名大小写冲突: ${seen.get(lower)} 与 ${trimmed}`);
    }
    seen.set(lower, trimmed);
  }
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
  'pass',
  'pwd',
  'passphrase',
  // 口令类字段按完整词识别：passcode/pinCode/secretCode 是凭据，但不能把 zipCode/statusCode 等普通词误伤。
  'passcode',
  'pincode',
  'secretcode',
  'signingkey',
  'encryptionkey',
  'authkey',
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
const CONFIG_HISTORY_CREDENTIAL_OMITTED = 'CONFIG_HISTORY_CREDENTIAL_OMITTED';
const CONFIG_ADDRESS_KEYS = new Set([
  'baseapi', 'apibase', 'baseurl', 'url', 'uri', 'baseuri', 'apiuri', 'endpoint', 'baseendpoint',
  'apiendpoint', 'serverendpoint', 'remoteendpoint', 'host', 'hostname', 'apihost', 'serverhost',
  'smtphost', 'server', 'address', 'apiaddress', 'serveraddress', 'proxy', 'destination',
  'underlyingapi', 'underlyingaibase', 'llmbase',
]);
// fresh install 的默认占位密钥不是真实凭据：地址变化时可以安全省略，不能因此阻断恢复。
const PLACEHOLDER_CONFIG_SECRETS = new Set(['free']);
const CONFIG_CREDENTIAL_WORD_SUFFIXES = new Set(['pass', 'pwd', 'passphrase', 'passcode']);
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
// 结构化 HTTP/MCP 配置里的 headers/query/args 容器：叶子键名往往只是 key/token/auth，
// 必须结合父级容器判断是否为凭据，不能只靠通用敏感键后缀。
const CREDENTIAL_LIST_CONTAINER_KEYS = new Set([
  'headers',
  'query',
  'querystring',
  'searchparams',
  'params',
  'requestparams',
  'args',
  'argv',
  'arguments',
]);
const CREDENTIAL_CONTAINER_LEAF_KEYS = new Set([
  'key',
  'xkey',
  'apikey',
  'xapikey',
  'token',
  'xtoken',
  'authtoken',
  'auth',
  'authorization',
  'secret',
  'password',
  'passwd',
  'pwd',
  'pass',
  'sig',
  'signature',
  'cookie',
  'sessdata',
  'session',
  'sessionid',
  'ticket',
  'credential',
  'clientsecret',
  'username',
  'user',
  'login',
  'loginname',
  'account',
  'accesskey',
  'secretkey',
  'privatekey',
]);
const UPPERCASE_CREDENTIAL_TOKENS = new Set([
  'PASS',
  'PASSWORD',
  'PASSWD',
  'PWD',
  'PASSCODE',
  'DBPASS',
  'DBPASSWORD',
  'MYSQLPWD',
  'MYSQLPASS',
  'MYSQLPASSWORD',
  'PGPASSWORD',
  'REDISPASS',
  'REDISPASSWORD',
  'MONGOPASS',
  'MONGOPASSWORD',
  'SMTPPASS',
  'SMTPPASSWORD',
  'FTPPASS',
  'FTPPASSWORD',
  'WIFIPASS',
  'WIFIPASSWORD',
]);
const UPPERCASE_CREDENTIAL_PREFIXES = new Set([
  'DB',
  'MYSQL',
  'PG',
  'POSTGRES',
  'REDIS',
  'MONGO',
  'MSSQL',
  'ORACLE',
  'SMTP',
  'MAIL',
  'FTP',
  'SSH',
  'WIFI',
  'ADMIN',
  'ROOT',
  'USER',
  'LOGIN',
  'APP',
  'API',
  'AUTH',
  'SERVICE',
  'CLIENT',
  'ACCESS',
  'PRIVATE',
  'SECRET',
]);
// 仅完整占位符或带固定认证方案的完整占位符是模板。
const CONFIG_SECRET_TEMPLATE_PATTERN = /^(?:(?:Bearer|Basic)\s+)?\{\{\s*[\w.-]+\s*\}\}$/i;

function isConfigSecretTemplate(value) {
  return typeof value === 'string' && CONFIG_SECRET_TEMPLATE_PATTERN.test(value.trim());
}

function isUppercaseCredentialKey(raw = '') {
  const text = String(raw || '').trim();
  if (!/^[A-Z][A-Z0-9_]+$/.test(text)) return false;
  const normalized = text.replace(/[^A-Z0-9]+/g, '');
  if (!normalized) return false;
  if (UPPERCASE_CREDENTIAL_TOKENS.has(normalized)) return true;
  for (const word of ['PASSWORD', 'PASSWD', 'PASSCODE', 'PASS', 'PWD']) {
    if (!normalized.endsWith(word)) continue;
    const prefix = normalized.slice(0, -word.length);
    if (!prefix || UPPERCASE_CREDENTIAL_PREFIXES.has(prefix)) return true;
  }
  return /^(?:PASSCODE|PASSWORD|PASSWD)(?:HASH|VALUE|TEXT|CODE)?$/.test(normalized);
}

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

// DB_PASS / MYSQL_PWD 这类环境变量按“完整单词后缀”识别，避免 compass/passed 等普通词误伤。
function hasConfigCredentialWordSuffix(raw, words) {
  const parts = String(raw || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(item => item.toLowerCase());
  return words.has(parts[parts.length - 1] || '');
}

function isSensitiveConfigKeySegment(segment = '') {
  const raw = String(segment || '').trim();
  if (!raw || raw.startsWith('?')) return false;
  const normalized = normalizeSensitiveConfigKeySegment(raw);
  if (!normalized) return false;
  if (isUppercaseCredentialKey(raw)) return true;
  if (SENSITIVE_CONFIG_KEY_SEGMENTS.has(normalized)) return true;
  if (hasConfigCredentialWordSuffix(raw, CONFIG_CREDENTIAL_WORD_SUFFIXES)) return true;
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
    || normalized.endsWith('passphrase')
    || normalized.endsWith('passcode')
    || normalized.endsWith('signingkey')
    || normalized.endsWith('encryptionkey')
    || normalized.endsWith('authkey')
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

// 敏感键下的对象既可能是 JSON Schema 属性描述（{type, description}），也可能是带着真实数据叶子的凭据对象
// （{type:'string', value:'secret'}）。只有确实不含数据叶子时才按 Schema 递归保留，否则必须逐叶脱敏。
const CREDENTIAL_OBJECT_DATA_LEAF_KEYS = new Set([
  'value',
  'values',
  'val',
  'v',
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'passcode',
  'token',
  'tokens',
  'key',
  'apikey',
  'apikeys',
  'auth',
  'authorization',
  'user',
  'username',
  'login',
  'loginname',
  'account',
  'accounts',
  'credential',
  'credentials',
  'clientsecret',
  'privatekey',
  'secretkey',
  'accesskey',
  'accesskeyid',
  'cookie',
  'sessdata',
  'session',
  'sessionid',
  'ticket',
]);

function isCredentialObjectDataLeafKey(key = '') {
  const normalized = normalizeSensitiveConfigKeySegment(key);
  if (!normalized) return false;
  return CREDENTIAL_OBJECT_DATA_LEAF_KEYS.has(normalized) || isSensitiveConfigKeySegment(key);
}

function hasScalarCredentialDataLeaf(value) {
  if (!isConfigObject(value)) return false;
  return Object.entries(value).some(([key, item]) => (
    isCredentialObjectDataLeafKey(key) && !isConfigObject(item) && !Array.isArray(item)
  ));
}

// 脱敏后的凭据对象必须能再次脱敏而不丢结构：历史读取会重新脱敏已落盘快照，
// 若把 {type:'******', value:'******'} 折叠成一个哨兵，回滚就永久失去可恢复性。
function hasRealScalarConfigLeaf(value) {
  if (!isConfigObject(value)) return false;
  return Object.entries(value).some(([, item]) => {
    if (isConfigObject(item) || Array.isArray(item)) return false;
    if (typeof item === 'string') {
      return Boolean(item.trim()) && !isMaskedConfigSecret(item) && !isConfigSecretTemplate(item);
    }
    return item !== undefined && item !== null;
  });
}

// 普通对象键下的“凭据描述对象”：auth:{type:'Bearer', value:'SECRET'}、credential:{type:'apiKey', value:'...'}。
// 这类键名本身不能整体视为敏感（顶层 auth 配置含 groups 等普通字段），只有对象直接携带标量数据叶子时
// 才按凭据逐叶脱敏；auth.groups 这种没有直接数据叶子的结构继续普通递归，避免误伤整份配置。
const CREDENTIAL_DESCRIPTOR_CONTAINER_KEYS = new Set([
  'auth',
  'auths',
  'authentication',
  'authentications',
  'authorization',
  'authorizations',
  'credential',
  'credentials',
  'oauth',
  'oauth2',
  'openid',
  'bearerauth',
  'basicauth',
  'apikeyauth',
  'clientcredentials',
]);

function isCredentialDescriptorContainerKey(key = '') {
  const normalized = normalizeSensitiveConfigKeySegment(key);
  return Boolean(normalized) && CREDENTIAL_DESCRIPTOR_CONTAINER_KEYS.has(normalized);
}

function isCredentialDescriptorValue(value) {
  if (isConfigObject(value)) return hasScalarCredentialDataLeaf(value);
  if (typeof value === 'string') {
    const parsed = parseConfigJsonObjectString(value);
    return isConfigObject(parsed) && hasScalarCredentialDataLeaf(parsed);
  }
  return false;
}

function maskCredentialDescriptorValue(value) {
  if (isConfigObject(value)) return maskAllUsernameContainerLeaves(value);
  if (typeof value === 'string') {
    const parsed = parseConfigJsonObjectString(value);
    if (!isConfigObject(parsed)) return value;
    const masked = maskAllUsernameContainerLeaves(parsed);
    return stringifyConfigComparable(masked) === stringifyConfigComparable(parsed) ? value : JSON.stringify(masked);
  }
  return value;
}

function containsMaskedCredentialDescriptor(value, pathKey = '') {
  if (isConfigObject(value)) return containsMaskedUsernameContainerSecret(value, pathKey, true);
  if (typeof value === 'string') {
    const parsed = parseConfigJsonObjectString(value);
    return isConfigObject(parsed) && containsMaskedUsernameContainerSecret(parsed, pathKey, true);
  }
  return false;
}

// 只有数据叶子/敏感键位置上的真实值才算凭据，避免把 type:'Bearer' 这类描述文本当成未掩码密钥。
function hasRealCredentialDescriptor(value, pathKey = '') {
  const check = (object) => Object.entries(object).some(([key, item]) => {
    if (!isCredentialObjectDataLeafKey(key) && !isSensitiveConfigKeySegment(key)) return false;
    return hasRealConfigSecretInternal(item, pathKey ? `${pathKey}.${key}` : key, key, true);
  });
  if (isConfigObject(value)) return check(value);
  if (typeof value === 'string') {
    const parsed = parseConfigJsonObjectString(value);
    return isConfigObject(parsed) && check(parsed);
  }
  return false;
}

function isSensitiveConfigPath(key = '') {
  const segments = String(key || '').split('.');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (isSensitiveConfigEntry(segment, segments[index - 1] || '')) return true;
    // 凭据描述容器下的数据叶子（如 auth.value）：变更预览同样不能出现明文。
    if (isCredentialDescriptorContainerKey(segment)) {
      const next = segments[index + 1];
      if (next && (isCredentialObjectDataLeafKey(next) || isSensitiveConfigKeySegment(next))) return true;
    }
    // headers/query/args 数组元素：值字段（或 args 标量）同样属于凭据位置。
    if (/^\d+$/.test(segment) && segments.slice(0, index).some(isCredentialListContainerKey)) {
      const next = segments[index + 1];
      if (!next || ['value', 'val', 'v', 'values'].includes(normalizeSensitiveConfigKeySegment(next))) {
        return true;
      }
    }
  }
  return false;
}

function isCredentialListContainerKey(key = '') {
  return CREDENTIAL_LIST_CONTAINER_KEYS.has(normalizeSensitiveConfigKeySegment(key));
}

// 只有容器实际是对象/数组时才按结构化凭据处理；普通字符串字段（如 GraphQL query）不能整体脱敏。
function isCredentialListContainerValue(value) {
  return Array.isArray(value) || isConfigObject(value);
}

function isCredentialContainerLeafKey(key = '') {
  return CREDENTIAL_CONTAINER_LEAF_KEYS.has(normalizeSensitiveConfigKeySegment(key));
}

// 父级是 headers/query/params/args 时，叶子名 key/token/auth 也按凭据处理。
function isSensitiveConfigEntry(key = '', parentKey = '') {
  if (isSensitiveConfigKeySegment(key)) return true;
  if (!CREDENTIAL_LIST_CONTAINER_KEYS.has(normalizeSensitiveConfigKeySegment(parentKey))) {
    return false;
  }
  return isRequestCredentialKey(key, parentKey);
}

function isCredentialFlagName(name = '') {
  const raw = String(name || '').trim();
  if (!raw || raw.includes('=')) return false;
  const withoutDashes = raw.replace(/^-+/, '');
  if (!withoutDashes) return false;
  return isSensitiveConfigKeySegment(withoutDashes) || isCredentialContainerLeafKey(withoutDashes);
}

// MCP/curl 风格参数里的 -H / --header / --headers 本身不是凭据名，但它们的值可能是
// "Authorization: Bearer ..." 这类敏感头，必须按头名保留结构、只脱敏头值。
const CREDENTIAL_HEADER_FLAG_NAMES = new Set(['h', 'header', 'headers']);

function isCredentialHeaderFlagName(name = '') {
  const raw = String(name || '').trim();
  if (!raw || raw.includes('=') || !/^-{1,2}/.test(raw)) return false;
  const withoutDashes = raw.replace(/^-+/, '');
  return Boolean(withoutDashes) && CREDENTIAL_HEADER_FLAG_NAMES.has(withoutDashes.toLowerCase());
}

// HTTP-specific names can contain a provider prefix or a version suffix. Keep this
// broader match out of ordinary config keys (e.g. authMode and signatureVersion).
function isCustomRequestCredentialName(name) {
  return /(?:^|[-_.])(?:auth(?:orization)?|sig(?:n(?:ature)?)?)(?:$|[-_.](?:token|key|v\d+)$)/i.test(name)
    || /^(?:x[-_.])?[a-z\d]+(?:Auth(?:orization)?|Sig(?:n(?:ature)?)?)(?:V\d+)?$/.test(name)
    || /^(?:x|[a-z\d]+[-_.])(?:[a-z\d]*)(?:authorization|auth|signature|sign|sig)(?:v\d+)?$/i.test(name);
}

function isSensitiveHttpHeaderName(name = '') {
  const raw = String(name || '').trim();
  return isSensitiveConfigKeySegment(raw)
    || isCredentialContainerLeafKey(raw)
    || isCustomRequestCredentialName(raw);
}

function isRequestCredentialKey(key, containerKey) {
  const container = normalizeSensitiveConfigKeySegment(containerKey);
  return isSensitiveConfigKeySegment(key) || isCredentialContainerLeafKey(key)
    || (container === 'headers' && isSensitiveHttpHeaderName(key))
    || (isCredentialListContainerKey(container) && !['args', 'argv', 'arguments', 'headers'].includes(container)
      && isSensitiveUrlQueryKey(key));
}

function parseHttpCredentialHeader(value) {
  const text = String(value ?? '');
  // RFC 7230 token 作为头名；头值允许为空，脱敏/恢复按头名匹配。
  const match = text.match(/^([A-Za-z0-9!#$%&'*+\-.^_`|~]+)\s*:\s*([\s\S]*)$/);
  if (!match || !isSensitiveHttpHeaderName(match[1])) return null;
  return { name: match[1], value: match[2] };
}

function maskHttpCredentialHeader(value) {
  const parsed = parseHttpCredentialHeader(value);
  if (!parsed) return null;
  if (isConfigSecretTemplate(parsed.value)) return String(value ?? '');
  return `${parsed.name}: ${MASKED_CONFIG_SECRET}`;
}

function containsMaskedHttpCredentialHeader(value) {
  const parsed = parseHttpCredentialHeader(value);
  return Boolean(parsed && isMaskedConfigSecret(parsed.value.trim()));
}

function hasRealHttpCredentialHeader(value) {
  const parsed = parseHttpCredentialHeader(value);
  if (!parsed) return false;
  const text = parsed.value.trim();
  return Boolean(text) && !isMaskedConfigSecret(text) && !isConfigSecretTemplate(parsed.value);
}

function httpCredentialHeaderNameMatches(incoming, current) {
  const incomingHeader = parseHttpCredentialHeader(incoming);
  const currentHeader = parseHttpCredentialHeader(current);
  return Boolean(
    incomingHeader
    && currentHeader
    && incomingHeader.name.toLowerCase() === currentHeader.name.toLowerCase(),
  );
}

function findContainerHeaderValue(container, headerName = '') {
  const items = Array.isArray(container) ? container : [];
  const target = String(headerName || '').trim().toLowerCase();
  if (!target) return undefined;
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const parsed = parseHttpCredentialHeader(item);
    if (parsed && parsed.name.toLowerCase() === target) return item;
  }
  return undefined;
}

// 同一个 -H/--header 可重复出现（Authorization 与 X-Api-Key 各一次）：
// 必须按 flag + 头名同时匹配，不能只取第一个 flag 的值。
function findContainerArgHeaderValue(args, flag = '', headerName = '') {
  const items = Array.isArray(args) ? args : [];
  const target = String(flag || '').trim();
  const headerTarget = String(headerName || '').trim().toLowerCase();
  if (!target || !headerTarget) return undefined;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (typeof item !== 'string') continue;
    let value;
    if (item === target) value = items[index + 1];
    else if (item.startsWith(`${target}=`)) value = item.slice(target.length + 1);
    else continue;
    if (typeof value !== 'string') continue;
    const parsed = parseHttpCredentialHeader(value);
    if (parsed && parsed.name.toLowerCase() === headerTarget) return value;
  }
  return undefined;
}

const CONFIG_JSON_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

function isConfigSchemaLikeObject(value) {
  if (!isConfigObject(value)) return false;
  const keys = Object.keys(value).map(normalizeSensitiveConfigKeySegment);
  if (keys.some(isSensitiveConfigKeySegment)) return false;
  if (keys.includes('properties') || keys.includes('items') || keys.includes('enum')
    || keys.includes('format') || keys.includes('$ref') || keys.includes('required')
    || keys.includes('additionalproperties')) {
    return true;
  }
  if (!keys.includes('type')) return false;
  const typeValue = String(ownConfigValue(value, 'type') || '').trim().toLowerCase();
  // {type:'string'} 是 JSON Schema；{type:'Bearer', value:'...'} 是凭据对象，不能误判。
  return CONFIG_JSON_SCHEMA_TYPES.has(typeValue);
}


function isMaskedConfigSecret(value) {
  return typeof value === 'string' && value.trim() === MASKED_CONFIG_SECRET;
}

// 敏感键下的对象数组（apiKeys:[{name,value}]）不能折叠成 ['******']：
// 保留 name/id 等最小身份字段和结构，按位置/身份恢复；其余标量一律按凭据脱敏。
const SENSITIVE_ARRAY_IDENTITY_KEYS = new Set(['id', 'name', 'label', 'provider', 'alias', 'title']);

function maskSensitiveKeyObjectSnapshot(value) {
  if (Array.isArray(value)) return value.map(item => maskSensitiveKeyObjectSnapshot(item));
  if (!isConfigObject(value)) return maskConfigSecretValue(value);
  const hasCredentialLeaf = Object.keys(value).some(isCredentialObjectDataLeafKey);
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    const normalizedKey = normalizeSensitiveConfigKeySegment(key);
    if (hasCredentialLeaf && SENSITIVE_ARRAY_IDENTITY_KEYS.has(normalizedKey)
      && !isConfigObject(child) && !Array.isArray(child)) {
      // 身份字段保留，但其中若带 URL 凭据仍要脱敏。
      return [key, maskConfigSecretSnapshot(child, key)];
    }
    if (isConfigObject(child) || Array.isArray(child)) {
      return [key, maskSensitiveKeyObjectSnapshot(child)];
    }
    return [key, isConfigAddressKey(key) ? maskConfigUrl(child) : maskConfigSecretValue(child)];
  }));
}

function maskConfigSecretValue(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') {
    if (isConfigSecretTemplate(value)) return value;
    return value.trim() ? MASKED_CONFIG_SECRET : '';
  }
  if (Array.isArray(value)) {
    if (!value.length) return [];
    // 保留数组结构，恢复时可以按位置/身份复用当前值；对象元素保留最小结构，不能整体折叠。
    return value.map(item => {
      if (isConfigObject(item)) return maskSensitiveKeyObjectSnapshot(item);
      if (Array.isArray(item)) return maskSensitiveKeyObjectSnapshot(item);
      return maskConfigSecretValue(item);
    });
  }
  if (typeof value === 'object') {
    if (!Object.keys(value).length) return {};
    // 敏感键下可能是 JSON Schema 属性对象（{type, description}），整体折叠会丢失结构。
    if (isConfigSchemaLikeObject(value)) {
      // {type:'string', value:'secret'} 表面像 Schema，实际携带数据叶子：必须逐叶脱敏，不能保留明文。
      if (hasScalarCredentialDataLeaf(value)) return maskAllUsernameContainerLeaves(value);
      return maskConfigSecretSnapshot(value);
    }
    // 已全部脱敏/模板化的凭据对象保持结构，保证重复脱敏幂等（历史读取会再次脱敏）。
    if (!hasRealScalarConfigLeaf(value)) return maskAllUsernameContainerLeaves(value);
    return MASKED_CONFIG_SECRET;
  }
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
  return !isSensitiveConfigKeySegment(key) && (CONFIG_ADDRESS_KEYS.has(normalized)
    || /(?:url|endpoint|baseuri|baseapi|apibase)$/.test(normalized));
}

function parseConfigUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!CONFIG_URL_PREFIX.test(text)) return null;
  try {
    return new URL(text.startsWith('//') ? `https:${text}` : text);
  } catch {
    // WHATWG URL 不接受 IPv6 zone；去掉 zone 仅用于地址识别/比较。
    const stripped = stripIpv6ZoneForUrl(text);
    if (stripped !== text) {
      try {
        return new URL(stripped.startsWith('//') ? `https:${stripped}` : stripped);
      } catch {
        return null;
      }
    }
    return null;
  }
}

// 裸地址里的 IPv6 zone（[fe80::1%25eth0]）WHATWG URL 不接受；比较/识别时去掉 zone 再解析。
function stripIpv6ZoneForUrl(text = '') {
  return String(text || '').replace(/(\[[0-9A-Fa-f:.]*?)(?:%25|%)[^\]/?#]+(\])/g, '$1$2');
}

// 历史/导出里也可能出现省略 https:// 的裸地址（如 api.example.com/v1?token=x）。
// 只在字符串确实“像裸主机/URL”时尝试解析，避免把普通句子或提示词当成地址。
function parseLooseConfigUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || CONFIG_URL_PREFIX.test(text) || /\s/.test(text)) return null;
  // 非层级 scheme（如 mailto:user@example.com）不是裸主机 URL，不能误当成 userinfo。
  if (/^(?:mailto|tel|sms|urn|data|javascript|magnet|bitcoin|ftp):/i.test(text)) return null;
  if (!/^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/.test(text)) return null;
  const hasUserInfo = /^[^/@?#]+@/.test(text);
  const hostPart = text.split(/[/?#]/, 1)[0] || '';
  const bareHost = hasUserInfo ? hostPart.slice(hostPart.lastIndexOf('@') + 1) : hostPart;
  const hasPort = /:\d+$/.test(bareHost);
  const hostNoPort = bareHost.replace(/:\d+$/, '');
  const hasPathOrQuery = /[/?#]/.test(text);
  const isIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostNoPort);
  const isIpv6 = /^\[[0-9A-Fa-f:.%]+\]$/.test(hostNoPort);
  const isLocalhost = /^localhost$/i.test(hostNoPort);
  // 允许下划线主机名和末尾点域名（FQDN），这两类地址在运维配置里很常见。
  const isDomain = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z]{2,}\.?$/.test(hostNoPort);
  // 单标签主机只有在带端口、路径或查询时才尝试解析，避免把普通词组当成 URL。
  const isSingleLabelHost = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/.test(hostNoPort)
    && (hasPort || hasPathOrQuery);
  // 邮箱地址（user@example.com）不是 URL userinfo：没有路径/查询/端口时不按带凭据地址处理。
  if (hasUserInfo && !hasPathOrQuery && !hasPort && isDomain) {
    const localPart = hostPart.slice(0, hostPart.lastIndexOf('@'));
    if (localPart && !localPart.includes(':')) return null;
  }
  if (!hasUserInfo && !isIpv4 && !isIpv6 && !isLocalhost && !isDomain && !isSingleLabelHost) return null;
  try {
    return new URL(`https://${stripIpv6ZoneForUrl(text)}`);
  } catch {
    return null;
  }
}

function parseAnyConfigUrl(value) {
  return parseConfigUrl(value) || parseLooseConfigUrl(value);
}

function isSensitiveUrlQueryKey(key) {
  return URL_SECRET_QUERY_KEYS.has(normalizeSensitiveConfigKeySegment(key))
    || isSensitiveConfigKeySegment(key) || isCustomRequestCredentialName(key);
}

function maskUrlParams(params) {
  let changed = false;
  const masked = new URLSearchParams();
  for (const [key, value] of params) {
    const sensitive = isSensitiveUrlQueryKey(key);
    masked.append(key, sensitive && !isConfigSecretTemplate(value) ? MASKED_CONFIG_SECRET : value);
    changed ||= sensitive && !isConfigSecretTemplate(value);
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

function isUrlUserInfoTemplate(value = '') {
  const text = String(value || '');
  if (isConfigSecretTemplate(text)) return true;
  try {
    return isConfigSecretTemplate(decodeURIComponent(text));
  } catch {
    return false;
  }
}

function maskParsedConfigUrl(url, original) {
  const params = maskUrlParams(url.searchParams);
  const fragmentQuery = getUrlFragmentQuery(url);
  const fragment = maskUrlParams(fragmentQuery.params);
  const hasUserInfo = Boolean(url.username || url.password);
  const usernameIsTemplate = isUrlUserInfoTemplate(url.username);
  const passwordIsTemplate = isUrlUserInfoTemplate(url.password);
  const hideUserInfo = hasUserInfo && (!usernameIsTemplate || (url.password && !passwordIsTemplate));
  if (!hideUserInfo && params === null && fragment === null) return original;
  if (hideUserInfo) {
    if (!usernameIsTemplate) url.username = MASKED_CONFIG_SECRET;
    // 真实密码必须替换为掩码哨兵，不能清空：清空后历史/备份会变成“无密码地址”，
    // 恢复时会被静默写回，用户只看到密码消失却没有任何冲突提示。
    if (url.password && !passwordIsTemplate) url.password = MASKED_CONFIG_SECRET;
  }
  if (params !== null) url.search = params;
  if (fragment !== null) url.hash = fragmentQuery.prefix + fragment;
  return url;
}

// 畸形 URL 无法用 WHATWG URL 解析，只能按文本扫描查询参数；键名必须与
// URL_SECRET_QUERY_KEYS/isSensitiveUrlQueryKey 保持同一判定（大小写、下划线、百分号编码都不敏感），
// 否则 dbPassword/MYSQL_PWD/signingKey 等新增键会在 IPv6 zone 等地址里明文泄露。
const URL_TEXT_QUERY_PARAM_PATTERN = /([?&#])([^=&#\s]+)=([^&#\s]*)/g;

function decodeUrlQueryKey(key = '') {
  const text = String(key || '');
  if (!text.includes('%')) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function isSensitiveUrlQueryTextKey(key = '') {
  const text = String(key || '');
  if (!text) return false;
  return isSensitiveUrlQueryKey(text)
    || isSensitiveUrlQueryKey(decodeUrlQueryKey(text))
    || isSensitiveUrlQueryKey(normalizeSensitiveConfigKeySegment(text));
}

function isUrlTextUserInfoMasked(userinfo = '') {
  const text = String(userinfo || '');
  const separator = text.indexOf(':');
  if (separator < 0) return isMaskedConfigSecret(text);
  return isMaskedConfigSecret(text.slice(0, separator)) || isMaskedConfigSecret(text.slice(separator + 1));
}

function hasRealUrlTextUserInfo(userinfo = '') {
  const text = String(userinfo || '');
  const separator = text.indexOf(':');
  const parts = separator < 0 ? [text] : [text.slice(0, separator), text.slice(separator + 1)];
  return parts.some(part => Boolean(String(part || '').trim())
    && !isMaskedConfigSecret(part)
    && !isUrlUserInfoTemplate(part));
}

function maskUrlTextUserInfoPart(part = '') {
  if (!part || isMaskedConfigSecret(part) || isUrlUserInfoTemplate(part)) return part;
  return MASKED_CONFIG_SECRET;
}

// 模板用户名必须保留（{{user}}:realpass → {{user}}:******），否则恢复无法判断该地址仍需密码。
function maskUrlTextUserInfo(userinfo = '') {
  const text = String(userinfo || '');
  const separator = text.indexOf(':');
  const username = separator < 0 ? text : text.slice(0, separator);
  const password = separator < 0 ? '' : text.slice(separator + 1);
  const maskedUsername = maskUrlTextUserInfoPart(username);
  const maskedPassword = maskUrlTextUserInfoPart(password);
  if (maskedUsername === username && maskedPassword === password) return null;
  return separator < 0 ? maskedUsername : `${maskedUsername}:${maskedPassword}`;
}

function findUrlTextUserInfo(value = '') {
  const text = String(value || '');
  const schemeMatch = text.match(/^([a-z][a-z\d+.-]*:\/\/|\/\/)([^/?#@\s]+)@/i);
  if (schemeMatch) return schemeMatch[2];
  const bareMatch = text.match(/^([^/?#@\s]+)@/);
  return bareMatch ? bareMatch[1] : '';
}

function maskUrlTextQueryParams(text = '') {
  return String(text ?? '').replace(URL_TEXT_QUERY_PARAM_PATTERN, (match, prefix, key, item) => {
    if (!isSensitiveUrlQueryTextKey(key)) return match;
    if (isMaskedConfigSecret(item) || isConfigSecretTemplate(item)) return match;
    return `${prefix}${key}=${MASKED_CONFIG_SECRET}`;
  });
}

function hasMaskedUrlTextQueryParam(text = '') {
  const pattern = new RegExp(URL_TEXT_QUERY_PARAM_PATTERN.source, 'g');
  for (const match of String(text ?? '').matchAll(pattern)) {
    if (isSensitiveUrlQueryTextKey(match[2]) && isMaskedConfigSecret(match[3])) return true;
  }
  return false;
}

function hasRealUrlTextQueryParam(text = '') {
  const pattern = new RegExp(URL_TEXT_QUERY_PARAM_PATTERN.source, 'g');
  for (const match of String(text ?? '').matchAll(pattern)) {
    const item = match[3];
    if (!isSensitiveUrlQueryTextKey(match[2])) continue;
    if (item && !isMaskedConfigSecret(item) && !isConfigSecretTemplate(item)) return true;
  }
  return false;
}

function looksLikeConfigUrlLikeText(text = '') {
  const value = String(text || '').trim();
  if (!value || /\s/.test(value)) return false;
  if (/^(?:mailto|tel|sms|urn|data|javascript|magnet|bitcoin):/i.test(value)) return false;
  if (CONFIG_URL_PREFIX.test(value)) return true;
  if (/^\[[0-9A-Fa-f:.]/i.test(value)) return true;
  if (/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+\.[A-Za-z]{2,}\.?/.test(value) && /[/?#]/.test(value)) return true;
  return /^[^/\s@]+@[^/\s@]+/.test(value) && /[:?#/]/.test(value);
}

function maskUrlLikeTextFallback(value = '') {
  const text = String(value ?? '');
  if (!looksLikeConfigUrlLikeText(text)) return text;
  let result = text;
  // scheme 后的 userinfo（https://user:pass@host）。
  result = result.replace(/^([a-z][a-z\d+.-]*:\/\/|\/\/)([^/?#@\s]+)@/i, (match, prefix, userinfo) => {
    const maskedUserInfo = maskUrlTextUserInfo(userinfo);
    return maskedUserInfo === null ? match : `${prefix}${maskedUserInfo}@`;
  });
  // 裸 userinfo 只在明显是 user:pass@host 且不是邮箱时处理。
  result = result.replace(/^([^/?#@\s]+)@(.+)$/, (match, userinfo, rest) => {
    if (!userinfo.includes(':')) return match;
    const maskedUserInfo = maskUrlTextUserInfo(userinfo);
    return maskedUserInfo === null ? match : `${maskedUserInfo}@${rest}`;
  });
  // query/fragment 中的敏感参数。
  return maskUrlTextQueryParams(result);
}

function hasMaskedUrlCredentialsFallback(text = '') {
  const value = String(text || '');
  if (!looksLikeConfigUrlLikeText(value)) return false;
  const userinfo = findUrlTextUserInfo(value);
  if (userinfo && isUrlTextUserInfoMasked(userinfo)) return true;
  return hasMaskedUrlTextQueryParam(value);
}

function hasRealUrlCredentialsFallback(text = '') {
  const value = String(text || '');
  if (!looksLikeConfigUrlLikeText(value)) return false;
  const userinfo = findUrlTextUserInfo(value);
  if (userinfo && hasRealUrlTextUserInfo(userinfo)) return true;
  return hasRealUrlTextQueryParam(value);
}

function maskConfigUrl(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  // 非层级 scheme 不是 URL，不能把其中的邮箱当 userinfo。
  if (/^(?:mailto|tel|sms|urn|data|javascript|magnet|bitcoin):/i.test(text)) return value;
  const hasIpv6Zone = stripIpv6ZoneForUrl(text) !== text;
  if (!hasIpv6Zone) {
    const url = parseConfigUrl(text);
    if (url) {
      const masked = maskParsedConfigUrl(url, value);
      if (typeof masked === 'string') return masked;
      return text.startsWith('//') ? masked.href.slice('https:'.length) : masked.href;
    }
  }
  // 畸形 URL（IPv6 zone 等）无法被 URL 解析，用结构化正则保留地址并把凭据替换为哨兵。
  const fallbackMasked = maskUrlLikeTextFallback(text);
  if (fallbackMasked !== text) return fallbackMasked;
  // 已经是脱敏过的畸形 URL：保持原样，重复脱敏必须幂等。
  if (hasMaskedUrlCredentials(text)) return value;
  if (hasIpv6Zone) return value;
  // 省略协议头的裸地址同样可能带 userinfo 或敏感查询参数，不能原样进入历史/导出。
  const looseUrl = parseLooseConfigUrl(text);
  if (looseUrl) {
    const masked = maskParsedConfigUrl(looseUrl, value);
    // 只有确实含 userinfo 或敏感查询参数时才改写，普通裸主机地址保持原样。
    return typeof masked === 'string' ? masked : masked.href.replace(/^https:\/\//i, '');
  }
  // 无法解析的地址也可能包含认证信息，不能把原值留在历史里。
  return CONFIG_URL_PREFIX.test(text) && /[@?#]/.test(text)
    ? MASKED_CONFIG_SECRET
    : value;
}

function hasMaskedUrlCredentials(value) {
  const url = parseAnyConfigUrl(value);
  const parsedHasMask = Boolean(url && (
    isMaskedConfigSecret(url.username) || isMaskedConfigSecret(url.password)
    || [...url.searchParams, ...getUrlFragmentQuery(url).params]
      .some(([key, item]) => isSensitiveUrlQueryKey(key) && isMaskedConfigSecret(item))
  ));
  return parsedHasMask || hasMaskedUrlCredentialsFallback(value);
}

function hasRealUrlCredentials(value) {
  const url = parseAnyConfigUrl(value);
  const realSecret = item => !isMaskedConfigSecret(item)
    && !isConfigSecretTemplate(item)
    && Boolean(String(item || '').trim());
  const parsedHasReal = Boolean(url && (
    realSecret(url.username) || realSecret(url.password)
    || [...url.searchParams, ...getUrlFragmentQuery(url).params]
      .some(([key, item]) => isSensitiveUrlQueryKey(key) && realSecret(item))
  ));
  return parsedHasReal || (!url && hasRealUrlCredentialsFallback(value));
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

function isConfigCredentialContainerValue(value) {
  return Array.isArray(value)
    || isConfigObject(value)
    || parseConfigJsonObjectString(value) !== null;
}

// username 容器内的键名不可全信：{user,pass} 必须整体脱敏，但 JSON Schema 的
// {type,description} 不是凭据，按普通对象递归保留结构。判定依据是对象内是否出现已知凭据键。
const USERNAME_CONTAINER_CREDENTIAL_KEYS = new Set([
  'user',
  'users',
  'username',
  'value',
  'loginname',
  'pass',
  'password',
  'passwd',
  'pwd',
  'login',
  'account',
  'accounts',
  'token',
  'secret',
  'key',
  'apikey',
  'auth',
  'authorization',
  'credential',
  'credentials',
  'email',
  'mail',
]);

function isCredentialUsernameContainerKey(key = '') {
  const normalized = normalizeSensitiveConfigKeySegment(key);
  return USERNAME_CONTAINER_CREDENTIAL_KEYS.has(normalized) || isSensitiveConfigKeySegment(key);
}

function isCredentialUsernameContainerObject(value) {
  if (!isConfigObject(value)) return false;
  const keys = Object.keys(value);
  // 凭据键优先：{type:'basic', username:'alice', password:'hunter2'} 是凭据对象而不是 JSON Schema。
  // 只有对象确实不含任何凭据键时，type/properties 等 Schema 关键字才具有排除意义。
  if (keys.some(isCredentialUsernameContainerKey)) return true;
  // JSON Schema / 类型描述对象不是凭据容器。
  if (isConfigSchemaLikeObject(value)) return false;
  const normalizedKeys = keys.map(normalizeSensitiveConfigKeySegment);
  if (normalizedKeys.some(key => ['type', 'properties', 'items', 'required', 'enum', 'format', '$ref'].includes(key))) {
    return false;
  }
  // username 容器内的键名可能完全是自定义的（value/loginName/nick 等），
  // 只要对象直接包含标量叶子且不像 JSON Schema，就按凭据容器整体脱敏。
  return Object.entries(value).some(([, item]) => (
    !isConfigObject(item)
    && !Array.isArray(item)
    && parseConfigJsonObjectString(item) === null
  ));
}

// 凭据容器内所有标量叶子都视为凭据，保留对象/数组结构。
function maskAllUsernameContainerLeaves(value) {
  if (Array.isArray(value)) return value.map(maskAllUsernameContainerLeaves);
  if (isConfigObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      isConfigAddressKey(key) && typeof item === 'string' ? maskConfigUrl(item) : maskAllUsernameContainerLeaves(item),
    ]));
  }
  if (value === undefined || value === null) return value;
  return maskConfigSecretValue(value);
}

// 非凭据容器按普通对象递归：普通标量保留，嵌套对象继续做凭据键判定，数组走混合规则。
function maskUsernameContainerNestedValue(value) {
  if (Array.isArray(value)) return maskUsernameContainerArray(value);
  if (isConfigObject(value)) return maskUsernameContainerObject(value);
  if (typeof value === 'string') {
    const parsed = parseConfigJsonObjectString(value);
    if (parsed) {
      const masked = maskUsernameContainerSnapshot(parsed);
      return stringifyConfigComparable(masked) === stringifyConfigComparable(parsed)
        ? value
        : JSON.stringify(masked);
    }
    return maskConfigUrl(value);
  }
  return value;
}

function maskUsernameContainerObject(value) {
  if (isCredentialUsernameContainerObject(value)) return maskAllUsernameContainerLeaves(value);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    maskUsernameContainerNestedValue(item),
  ]));
}

function maskUsernameContainerArray(value) {
  return value.map(item => {
    if (Array.isArray(item)) return maskUsernameContainerArray(item);
    if (isConfigObject(item)) return maskUsernameContainerObject(item);
    if (typeof item === 'string') {
      const parsed = parseConfigJsonObjectString(item);
      return parsed ? JSON.stringify(maskUsernameContainerSnapshot(parsed)) : maskConfigSecretValue(item);
    }
    if (item === undefined || item === null) return item;
    return MASKED_CONFIG_SECRET;
  });
}

function maskUsernameContainerSnapshot(value) {
  if (Array.isArray(value)) return maskUsernameContainerArray(value);
  if (isConfigObject(value)) return maskUsernameContainerObject(value);
  if (typeof value === 'string') {
    const parsed = parseConfigJsonObjectString(value);
    if (parsed) return JSON.stringify(maskUsernameContainerSnapshot(parsed));
    return maskConfigSecretValue(value);
  }
  if (value === undefined || value === null) return value;
  return MASKED_CONFIG_SECRET;
}

function maskCredentialFlagString(value = '') {
  const text = String(value ?? '');
  const match = text.match(/^(-{1,2}[^=\s]+)=([\s\S]*)$/);
  if (!match) return null;
  if (isCredentialHeaderFlagName(match[1])) {
    // -H=Authorization: Bearer xxx：保留头名，只把头值替换为哨兵；非敏感头保持原样。
    const maskedHeader = maskHttpCredentialHeader(match[2]);
    return maskedHeader === null ? text : `${match[1]}=${maskedHeader}`;
  }
  if (!isCredentialFlagName(match[1])) return `${match[1]}=${maskConfigUrl(match[2])}`;
  if (isConfigSecretTemplate(match[2])) return text;
  return `${match[1]}=${MASKED_CONFIG_SECRET}`;
}

function containsMaskedCredentialFlagString(value = '') {
  const match = String(value ?? '').match(/^(-{1,2}[^=\s]+)=([\s\S]*)$/);
  if (!match) return false;
  if (isCredentialHeaderFlagName(match[1])) {
    return containsMaskedHttpCredentialHeader(match[2]);
  }
  return hasMaskedUrlCredentials(match[2])
    || (isCredentialFlagName(match[1]) && isMaskedConfigSecret(match[2]));
}

function maskCredentialListContainerSnapshot(value, containerKey = '') {
  const container = normalizeSensitiveConfigKeySegment(containerKey);
  if (Array.isArray(value)) {
    const masked = [];
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      if (typeof item === 'string') {
        const inline = maskCredentialFlagString(item);
        if (inline !== null) {
          masked.push(inline);
          continue;
        }
        if (isCredentialFlagName(item)) {
          masked.push(item);
          const next = value[index + 1];
          if (next !== undefined) {
            const nextText = String(next);
            // 只有下一个参数本身是 --flag 时才保留；普通值即使叫 token/secret 也必须脱敏。
            masked.push(/^-{1,2}/.test(nextText) && isCredentialFlagName(nextText) ? next : maskConfigSecretValue(next));
            index += 1;
          }
          continue;
        }
        if (isCredentialHeaderFlagName(item)) {
          masked.push(item);
          const next = value[index + 1];
          if (next !== undefined) {
            const nextText = String(next);
            // 下一个仍是 flag 时交给循环自己处理（--header --token xxx）。
            if (!/^-{1,2}/.test(nextText)) {
              const maskedHeader = maskHttpCredentialHeader(nextText);
              masked.push(maskedHeader === null ? next : maskedHeader);
              index += 1;
            }
          }
          continue;
        }
        masked.push(maskHttpCredentialHeader(item) ?? maskConfigSecretSnapshot(item));
        continue;
      }
      if (isConfigObject(item)) {
        const name = String(
          ownConfigValue(item, 'name')
          ?? ownConfigValue(item, 'key')
          ?? ownConfigValue(item, 'header')
          ?? ownConfigValue(item, 'flag')
          ?? '',
        ).trim();
        const sensitiveName = isCredentialFlagName(name)
          || isCredentialHeaderFlagName(name)
          || isRequestCredentialKey(name, containerKey);
        masked.push(Object.fromEntries(Object.entries(item).map(([key, child]) => {
          const normalizedKey = normalizeSensitiveConfigKeySegment(key);
          if (sensitiveName && ['value', 'val', 'v', 'values'].includes(normalizedKey)) {
            const maskedHeader = isCredentialHeaderFlagName(name) ? maskHttpCredentialHeader(child) : null;
            return [key, maskedHeader === null ? maskConfigSecretValue(child) : maskedHeader];
          }
          return [key, maskConfigSecretSnapshot(child, key)];
        })));
        continue;
      }
      masked.push(maskConfigSecretSnapshot(item, container));
      continue;
    }
    return masked;
  }
  if (isConfigObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (isSensitiveConfigEntry(key, containerKey) || isCredentialContainerLeafKey(key)) {
        return [key, maskConfigSecretValue(item)];
      }
      const maskedHeader = typeof item === 'string' ? maskHttpCredentialHeader(item) : null;
      if (maskedHeader !== null) return [key, maskedHeader];
      return [key, maskConfigSecretSnapshot(item, key)];
    }));
  }
  return maskConfigSecretValue(value);
}

function maskConfigArraySnapshot(value, parentKey = '') {
  if (isCredentialListContainerKey(parentKey)) {
    return maskCredentialListContainerSnapshot(value, parentKey);
  }
  return value.map(item => maskConfigSecretSnapshot(item, parentKey));
}

function maskConfigSecretSnapshot(value, parentKey = '') {
  if (Array.isArray(value)) {
    return maskConfigArraySnapshot(value, parentKey);
  }
  if (!isConfigObject(value)) {
    if (typeof value === 'string') {
      const maskedJson = maskConfigJsonString(value);
      if (maskedJson !== null) return maskedJson;
    }
    return maskConfigUrl(value);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (isCredentialListContainerKey(key) && isCredentialListContainerValue(item)) {
      return [key, maskCredentialListContainerSnapshot(item, key)];
    }
    if (!isSensitiveConfigEntry(key, parentKey)) {
      // auth/credential/oauth 等普通键下的凭据描述对象也必须逐叶脱敏（JSON 字符串形式同样处理）。
      if (isCredentialDescriptorContainerKey(key) && isCredentialDescriptorValue(item)) {
        return [key, maskCredentialDescriptorValue(item)];
      }
      return [key, maskConfigSecretSnapshot(item, key)];
    }
    // username 有时是结构化容器（对象/数组/JSON 字符串）：递归脱敏，保留结构以便恢复时按结构匹配。
    if (normalizeSensitiveConfigKeySegment(key) === 'username' && isConfigCredentialContainerValue(item)) {
      return [key, maskUsernameContainerSnapshot(item)];
    }
    return [key, maskConfigSecretValue(item)];
  }));
}

// A flattened path loses request-entry names and can include literal dots in keys.
// Resolve it against each side's own redacted snapshot, including masked ancestors.
function findMaskedHistoryValues(snapshot, pathKey) {
  if (!pathKey || isMaskedConfigSecret(snapshot)) return [snapshot];
  if (!isConfigObject(snapshot) && !Array.isArray(snapshot)) return [];
  return Object.entries(snapshot).flatMap(([key, value]) => {
    if (!key) return [];
    if (pathKey === key) return [value];
    return pathKey.startsWith(`${key}.`) ? findMaskedHistoryValues(value, pathKey.slice(key.length + 1)) : [];
  });
}

function maskConfigHistoryChanges(changes = [], maskedFiles = {}) {
  return (Array.isArray(changes) ? changes : []).map(item => {
    const key = String(item?.key || '');
    const file = String(item?.file || key.split('.')[0]);
    const snapshot = ownConfigValue(maskedFiles, file);
    const relativePath = key === file ? '' : key.startsWith(`${file}.`) ? key.slice(file.length + 1) : null;
    const lastKey = key.split('.').pop() || '';
    const maskValue = (side) => {
      const value = item?.[side];
      if (value === undefined) return undefined;
      const sideSnapshot = ownConfigValue(snapshot, side);
      if (relativePath !== null && sideSnapshot !== undefined) {
        const matches = findMaskedHistoryValues(sideSnapshot, relativePath);
        if (matches.length > 1) return MASKED_CONFIG_SECRET;
        if (matches.length === 1) return matches[0];
      }
      if (isSensitiveConfigPath(key)) return maskConfigSecretValue(value);
      if (isCredentialListContainerKey(lastKey) && isCredentialListContainerValue(value)) {
        return maskCredentialListContainerSnapshot(value, lastKey);
      }
      return maskConfigSecretSnapshot(value);
    };
    return { ...item, before: maskValue('before'), after: maskValue('after') };
  });
}

function isValidConfigUrl(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!/^https?:\/\/[^/?#]/i.test(text) || /[\s\\\u0000-\u001f\u007f]/.test(text)) return false;
  const url = parseConfigUrl(text);
  return Boolean(url && isValidConfigHost(url.hostname.replace(/^\[|\]$/g, '')) && !hasMaskedUrlCredentials(text));
}

function normalizeUrlSearchForCompare(params) {
  // Ignore ordering between distinct names, preserving the order of repeated values.
  return [...params]
    .sort(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : Number(leftKey > rightKey)))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

function normalizeUrlHashForCompare(url) {
  const fragment = url.hash.slice(1);
  const queryIndex = fragment.indexOf('?');
  if (queryIndex < 0) return fragment;
  const params = new URLSearchParams(fragment.slice(queryIndex + 1));
  return `${fragment.slice(0, queryIndex)}?${normalizeUrlSearchForCompare(params)}`;
}

function normalizeConfigUrlForCompare(value, parser = parseConfigUrl) {
  const url = parser(value);
  if (!url) return '';
  // 尾部斜杠与默认端口（URL 解析时已折叠）不应被当成地址变化。
  const path = url.pathname.replace(/\/+$/, '');
  const search = normalizeUrlSearchForCompare(url.searchParams);
  const hash = normalizeUrlHashForCompare(url);
  const zone = String(value).match(/\[[0-9a-f:.]*?(?:%25|%)([^\]/?#]+)\]/i)?.[1];
  return `${url.protocol}//${url.host}${zone ? `%${zone}` : ''}${path}${search ? `?${search}` : ''}${hash ? `#${hash}` : ''}`;
}

function normalizeAnyConfigUrlForCompare(value) {
  return normalizeConfigUrlForCompare(value, parseAnyConfigUrl);
}

function isComparableConfigUrl(value) {
  return isValidConfigUrl(value) || Boolean(parseLooseConfigUrl(value));
}

function sameConfigUrl(incoming, current) {
  if (!isComparableConfigUrl(current)) return false;
  if (hasMaskedUrlCredentials(incoming)) {
    // 裸地址（无 scheme）掩码也要能和当前真实地址按同样规则归一比较，否则会误判为地址变化。
    const maskedCurrent = maskConfigUrl(current);
    if (!hasMaskedUrlCredentials(maskedCurrent)) return false;
    const maskedLeft = normalizeAnyConfigUrlForCompare(maskConfigUrl(incoming));
    const maskedRight = normalizeAnyConfigUrlForCompare(maskedCurrent);
    return Boolean(maskedLeft && maskedRight && maskedLeft === maskedRight);
  }
  if (!isComparableConfigUrl(incoming)) return false;
  const left = normalizeAnyConfigUrlForCompare(incoming);
  const right = normalizeAnyConfigUrlForCompare(current);
  return Boolean(left && right && left === right);
}

// URL arrays have no position-based credential identity. Only uniquely matching,
// parseable URLs may reuse a credential. A routing parameter repeated in the same
// query can be order-sensitive, so do not infer identity in that case.
function credentialUrlArrayIdentity(value) {
  if (typeof value !== 'string') return '';
  const url = parseAnyConfigUrl(value);
  if (!url || !url.host || !['http:', 'https:'].includes(url.protocol)) return '';
  for (const params of [url.searchParams, getUrlFragmentQuery(url).params]) {
    const names = [...params.keys()];
    if (new Set(names).size !== names.length) return '';
  }
  const text = value.trim();
  const kind = text.startsWith('//') ? 'relative' : CONFIG_URL_PREFIX.test(text) ? 'absolute' : 'bare';
  return `${kind}:${normalizeAnyConfigUrlForCompare(maskConfigUrl(value))}`;
}

function restoreCredentialUrl(incoming, current) {
  if (typeof current !== 'string' || !hasRealUrlCredentials(current) || hasMaskedUrlCredentials(current)
    || !sameConfigUrl(maskConfigUrl(incoming), current)) return undefined;
  const identity = credentialUrlArrayIdentity(incoming);
  if (!identity || identity !== credentialUrlArrayIdentity(current)) return undefined;
  let incomplete = false;
  let hasExplicit = false;
  const restorePart = (before, now) => {
    if (!isMaskedConfigSecret(decodeUrlQueryKey(before))) {
      hasExplicit ||= Boolean(before) && !isUrlUserInfoTemplate(before);
      return before;
    }
    if (!now || isUrlUserInfoTemplate(now) || isMaskedConfigSecret(decodeUrlQueryKey(now))) {
      incomplete = true;
      return before;
    }
    return now;
  };
  const currentInfo = findUrlTextUserInfo(current.trim()).split(/:(.*)/s);
  const incomingInfo = findUrlTextUserInfo(incoming.trim());
  let restored = incoming;
  if (incomingInfo) {
    const [username, password] = incomingInfo.split(/:(.*)/s);
    const restoredName = restorePart(username, currentInfo[0]);
    const restoredPassword = password === undefined ? undefined : restorePart(password, currentInfo[1]);
    const infoStart = incoming.indexOf(incomingInfo + '@');
    restored = incoming.slice(0, infoStart) + restoredName
      + (restoredPassword === undefined ? '' : `:${restoredPassword}`) + incoming.slice(infoStart + incomingInfo.length);
  }
  const sections = current.trim().split('#');
  restored = restored.split('#').map((section, index) => {
    const prefix = index > 0 && !section.includes('?') ? '#' : '';
    const beforeValues = new Map([...(prefix + (sections[index] || '')).matchAll(URL_TEXT_QUERY_PARAM_PATTERN)]
      .map(([, , name, value]) => [decodeUrlQueryKey(name), value]));
    return (prefix + section).replace(URL_TEXT_QUERY_PARAM_PATTERN, (match, delimiter, name, value) => {
      if (!isSensitiveUrlQueryTextKey(name)) return match;
      const before = beforeValues.get(decodeUrlQueryKey(name));
      const result = restorePart(value, before);
      return result === value ? match : `${delimiter}${name}=${result}`;
    }).slice(prefix.length);
  }).join('#');
  if (incomplete || hasMaskedUrlCredentials(restored)) return undefined;
  return hasExplicit ? restored : current;
}

function isEmptyConfigAddress(value) {
  return value == null || (typeof value === 'string' && !value.trim());
}

// 敏感叶子默认比较作用域内全部地址（保守策略）：无法确认密钥到底发往哪个端点时，宁可拒绝回滚。
// imageConfig/fallbackApi 的 apiKey 例外：由 resolveImageModeCredentialReuse 按 imageMode 选中端点比较，
// 避免同一对象里无关地址（如 openai 模式下的 jimengApiUrl）变化无端阻断回滚。
function hasUnchangedConfigUrls(incoming, current) {
  const keys = new Set([...configAddressKeys(incoming), ...configAddressKeys(current)]);
  for (const key of keys) {
    const before = ownConfigValue(incoming, key);
    const now = ownConfigValue(current, key);
    if (isEmptyConfigAddress(before) && isEmptyConfigAddress(now)) continue;
    if (/^(?:host|hostname|apihost|serverhost|smtphost|server)$/.test(normalizeSensitiveConfigKeySegment(key))
      && isValidConfigHost(before) && isValidConfigHost(now)) {
      // 裸主机名（无协议头）按去空格、忽略大小写比较，避免把未变化的 host 误判为地址变化。
      const beforeHost = String(before || '').trim().toLowerCase();
      const nowHost = String(now || '').trim().toLowerCase();
      if (!beforeHost || !nowHost || beforeHost !== nowHost) return false;
      continue;
    }
    if (!sameConfigUrl(before, now)) return false;
  }
  // 循环未提前返回说明所有地址在两侧都为空：按未变化处理，避免无端丢弃当前凭据。
  return true;
}

function isPlaceholderConfigSecret(value) {
  return typeof value === 'string'
    && PLACEHOLDER_CONFIG_SECRETS.has(value.trim().toLowerCase());
}

// 只有默认免费地址上下文里的 free 才是占位符；自定义端点上的 'free' 是用户真实密钥。
function isDefaultFreeChatApiAddress(value) {
  if (typeof value !== 'string') return false;
  const lower = value.toLowerCase();
  return lower.includes('freechatapi') || lower.includes('furina.info');
}

function isDefaultFreeChatApiPlaceholder(value, context) {
  if (!isPlaceholderConfigSecret(value) || !isConfigObject(context)) return false;
  return Object.keys(context)
    .filter(isConfigAddressKey)
    .some(key => isDefaultFreeChatApiAddress(context[key]));
}

function hasRealCredentialContainerSecret(value, pathKey, containerKey) {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      const childPath = pathKey ? `${pathKey}.${index}` : String(index);
      if (typeof item === 'string') {
        if (containsMaskedCredentialFlagString(item)) continue;
        const inline = item.match(/^(-{1,2}[^=\s]+)=([\s\S]*)$/);
        if (inline && isCredentialHeaderFlagName(inline[1])) {
          if (hasRealHttpCredentialHeader(inline[2])) return true;
          continue;
        }
        if (inline) {
          if (hasRealUrlCredentials(inline[2])) return true;
          if (isCredentialFlagName(inline[1]) && !isConfigSecretTemplate(inline[2]) && inline[2].trim()) return true;
          continue;
        }
        if (isCredentialFlagName(item)) {
          const next = value[index + 1];
          if (typeof next === 'string' && !isConfigSecretTemplate(next) && next.trim()) return true;
          continue;
        }
        if (isCredentialHeaderFlagName(item)) {
          const next = value[index + 1];
          if (typeof next === 'string' && !/^-{1,2}/.test(next)) {
            if (hasRealHttpCredentialHeader(next)) return true;
            // 非敏感头（Accept 等）不是凭据，跳过它的值避免被通用敏感路径误判。
            index += 1;
          }
          continue;
        }
        if (hasRealConfigSecretInternal(item, childPath, containerKey, false)) return true;
        continue;
      }
      if (isConfigObject(item)) {
        const name = String(
          ownConfigValue(item, 'name')
          ?? ownConfigValue(item, 'key')
          ?? ownConfigValue(item, 'header')
          ?? ownConfigValue(item, 'flag')
          ?? '',
        ).trim();
        const headerFlag = isCredentialHeaderFlagName(name);
        const sensitiveName = isCredentialFlagName(name)
          || headerFlag
          || isRequestCredentialKey(name, containerKey);
        for (const [key, child] of Object.entries(item)) {
          const normalizedKey = normalizeSensitiveConfigKeySegment(key);
          if (sensitiveName && ['value', 'val', 'v', 'values'].includes(normalizedKey)) {
            if (headerFlag) {
              if (hasRealHttpCredentialHeader(child)) return true;
              continue;
            }
            if (hasRealConfigSecretInternal(child, `${childPath}.${key}`, key, true)) return true;
          } else if (hasRealConfigSecretInternal(child, `${childPath}.${key}`, key, false)) {
            return true;
          }
        }
        continue;
      }
      if (hasRealConfigSecretInternal(item, childPath, containerKey, false)) return true;
    }
    return false;
  }
  if (isConfigObject(value)) {
    return Object.entries(value).some(([key, item]) => {
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      const normalizedKey = normalizeSensitiveConfigKeySegment(key);
      const sensitiveKey = isRequestCredentialKey(key, containerKey)
        || ['value', 'val', 'v', 'values'].includes(normalizedKey);
      return hasRealConfigSecretInternal(item, childPath, key, sensitiveKey);
    });
  }
  return hasRealConfigSecretInternal(value, pathKey, containerKey, true);
}

function hasRealConfigSecret(value, pathKey = '') {
  return hasRealConfigSecretInternal(value, pathKey, '', false);
}

// 敏感键数组里的对象元素（apiKeys:[{name,value}]）：只有凭据叶子/敏感键或 URL/JSON 字符串才是真实凭据，
// name/id 等身份字段不能因为继承 credentialContext 就被误判成密钥。
function hasRealSensitiveObjectSecret(value, pathKey = '') {
  const hasKnownCredentialLeaf = Object.keys(value).some(isCredentialObjectDataLeafKey);
  return Object.entries(value).some(([key, item]) => {
    const childPath = pathKey ? `${pathKey}.${key}` : key;
    if (isCredentialObjectDataLeafKey(key) || isSensitiveConfigKeySegment(key)) {
      return hasRealConfigSecretInternal(item, childPath, key, true);
    }
    return hasRealConfigSecretInternal(item, childPath, key, hasKnownCredentialLeaf ? false : true);
  });
}

function hasRealConfigSecretInternal(value, pathKey = '', parentKey = '', credentialContext = false) {
  if (typeof value === 'string') {
    if (isMaskedConfigSecret(value) || isConfigSecretTemplate(value)) return false;
    if (containsMaskedHttpCredentialHeader(value)
      && (credentialContext || isCredentialListContainerKey(parentKey) || (pathKey && isSensitiveConfigPath(pathKey)))) {
      return false;
    }
    if (credentialContext) return Boolean(value.trim());
    if (pathKey && isSensitiveConfigPath(pathKey)) return Boolean(value.trim());
    const parsed = parseConfigJsonObjectString(value);
    if (parsed) return hasRealConfigSecretInternal(parsed, pathKey, parentKey, false);
    return hasRealUrlCredentials(value);
  }
  if (Array.isArray(value)) {
    if (isCredentialListContainerKey(parentKey)) {
      return hasRealCredentialContainerSecret(value, pathKey, parentKey);
    }
    return value.some((item, index) => {
      const childPath = pathKey ? `${pathKey}.${index}` : String(index);
      if (credentialContext && isConfigObject(item)) {
        return hasRealSensitiveObjectSecret(item, childPath);
      }
      return hasRealConfigSecretInternal(item, childPath, parentKey, credentialContext);
    });
  }
  if (isConfigObject(value)) {
    return Object.entries(value).some(([key, item]) => {
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      if (isCredentialListContainerKey(key) && isCredentialListContainerValue(item)) {
        return hasRealCredentialContainerSecret(item, childPath, key);
      }
      // 普通键下的凭据描述对象（auth:{type:'Bearer', value:'...'}）中的数据叶子是真实凭据。
      if (isCredentialDescriptorContainerKey(key) && isCredentialDescriptorValue(item)) {
        return hasRealCredentialDescriptor(item, childPath);
      }
      if (isSensitiveConfigEntry(key, parentKey)) {
        // JSON Schema 的 type/description 文本不是真实凭据；携带数据叶子的伪 Schema 仍是凭据。
        if (isConfigSchemaLikeObject(item) && !hasScalarCredentialDataLeaf(item)) return false;
        return hasRealConfigSecretInternal(item, childPath, key, true);
      }
      return hasRealConfigSecretInternal(item, childPath, key, credentialContext);
    });
  }
  if (credentialContext) return value !== null && value !== undefined;
  return false;
}

function imageCredentialDestination(runtime, mode = runtime?.imageMode) {
  if (mode === 'jimeng') return runtime?.jimengApiUrl;
  if (String(mode).toLowerCase() === 'sd-webui') return runtime?.sdWebUi?.baseApi;
  return runtime?.baseApi;
}

function unchangedImageAddress(incoming, current) {
  return (isEmptyConfigAddress(incoming) && isEmptyConfigAddress(current)) || sameConfigUrl(incoming, current);
}

// Resolve primary/fallback bindings from each complete AI snapshot so defaults and
// inherited fields match the image runtime, including dormant fallback settings.
function resolveImageCredentialBindings(incoming, current) {
  const beforeImage = ownConfigValue(incoming, 'imageConfig');
  const currentImage = ownConfigValue(current, 'imageConfig');
  if (!isConfigObject(beforeImage) && !isConfigObject(currentImage)) return undefined;
  const before = resolveImageRuntimeConfig(incoming || {});
  const now = resolveImageRuntimeConfig(current || {});
  return { before, now, role: 'primary' };
}

function resolveImageModeCredentialReuse(current, imageBinding) {
  if (!imageBinding || !isConfigObject(current)) return null;
  const { before, now, role } = imageBinding;
  if (role !== 'primary' && role !== 'fallback') return null;
  const incomingRuntime = role === 'primary' ? before.primary : before.fallbackCandidate;
  const currentRuntime = role === 'primary' ? now.primary : now.fallbackCandidate;
  const incomingMode = incomingRuntime.imageMode;
  const currentMode = currentRuntime.imageMode;
  if (incomingMode !== currentMode) return false;
  if (String(incomingMode).toLowerCase() === 'sd-webui') return true;
  return unchangedImageAddress(imageCredentialDestination(incomingRuntime), imageCredentialDestination(currentRuntime));
}

function resolveSdWebUiCredentialReuse(field, imageBinding) {
  if (!imageBinding || !['sdWebUi', 'fallbackSdWebUi'].includes(imageBinding.role)) return null;
  const { before, now, role } = imageBinding;
  const isSdWebUi = runtime => String(runtime?.imageMode).toLowerCase() === 'sd-webui';
  const compare = (left, right) => {
    if (!isSdWebUi(left) && !isSdWebUi(right)) return true;
    return isSdWebUi(left) && isSdWebUi(right)
      && unchangedImageAddress(left.sdWebUi.baseApi, right.sdWebUi.baseApi);
  };
  const useFallbackField = runtime => ownConfigValue(runtime.primary.fallbackApi?.sdWebUi, field) !== undefined;
  if (role === 'fallbackSdWebUi') {
    if (!isSdWebUi(before.fallbackCandidate) && !isSdWebUi(now.fallbackCandidate)) return null;
    return compare(before.fallbackCandidate, now.fallbackCandidate);
  }
  if (!isSdWebUi(before.primary) && !isSdWebUi(now.primary)
    && !isSdWebUi(before.fallbackCandidate) && !isSdWebUi(now.fallbackCandidate)) return null;
  if (!compare(before.primary, now.primary)) return false;
  // Fallback Basic auth inherits primary settings unless that fallback explicitly overrides the field.
  const beforeFallback = useFallbackField(before) ? null : before.fallback;
  const currentFallback = useFallbackField(now) ? null : now.fallback;
  if (!isSdWebUi(beforeFallback)) return true;
  if (isSdWebUi(currentFallback) && compare(beforeFallback, currentFallback)) return true;
  return isSdWebUi(now.primary) && unchangedImageAddress(beforeFallback.sdWebUi.baseApi, now.primary.sdWebUi.baseApi);
}

function getChildImageBinding(key, binding, incoming, current) {
  if (key === 'imageConfig') return resolveImageCredentialBindings(incoming, current);
  if (!binding) return undefined;
  if (key === 'fallbackApi' && binding.role === 'primary') return { ...binding, role: 'fallback' };
  if (key === 'sdWebUi' && binding.role === 'primary') return { ...binding, role: 'sdWebUi' };
  if (key === 'sdWebUi' && binding.role === 'fallback') return { ...binding, role: 'fallbackSdWebUi' };
  return undefined;
}

function isImageApiKeyName(normalizedKey = '') {
  return normalizedKey === 'apikey' || normalizedKey === 'apikeys';
}

function shouldRejectInheritedImageKey(current, restored) {
  const restoredImage = ownConfigValue(restored, 'imageConfig');
  if (!isConfigObject(restoredImage) || restoredImage.enabled === false || restoredImage.apiKey) return false;
  const next = resolveImageRuntimeConfig(restored).primary;
  const currentImage = ownConfigValue(current, 'imageConfig');
  if (!next.apiKey || next.imageMode === 'jimeng' || String(next.imageMode).toLowerCase() === 'sd-webui') return false;
  const incomingAddress = imageCredentialDestination(next);
  const old = resolveImageRuntimeConfig(current || {}).primary;
  const alreadyUsedByImage = isConfigObject(currentImage) && currentImage.enabled !== false && !currentImage.apiKey
    && old.apiKey === next.apiKey && unchangedImageAddress(incomingAddress, imageCredentialDestination(old));
  if (alreadyUsedByImage) return false;
  return !unchangedImageAddress(incomingAddress, normalizeOpenAiBaseApi(ownConfigValue(current, 'baseApi')));
}

function isValidConfigHost(host) {
  if (typeof host !== 'string' || !host.trim()) return false;
  const text = host.trim();
  return Boolean(isIP(text)) || (text.length <= 253 && text.replace(/\.$/, '').split('.')
    .every(label => /^[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d_])?$/i.test(label)));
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

function indexConfigArray(items, getIdentity = getConfigArrayIdentity) {
  const index = new Map();
  for (const item of items) {
    const identity = getIdentity(item);
    if (identity) index.set(identity, index.has(identity) ? null : item);
  }
  return index;
}

// username 容器内的最终校验必须与脱敏启发式一致：schema 普通叶子里的字面 ****** 不算未替换哨兵。
function containsMaskedUsernameContainerSecret(value, pathKey, credentialContext = false) {
  if (Array.isArray(value)) {
    return value.some((item, index) => {
      const childPath = pathKey ? `${pathKey}.${index}` : String(index);
      if (isConfigObject(item) || Array.isArray(item)) {
        return containsMaskedUsernameContainerSecret(item, childPath, credentialContext);
      }
      const parsed = parseConfigJsonObjectString(item);
      if (parsed) return containsMaskedUsernameContainerSecret(parsed, childPath, credentialContext);
      // 数组标量在 username 容器里始终按凭据处理。
      return isMaskedConfigSecret(item) || hasMaskedUrlCredentials(item);
    });
  }
  if (isConfigObject(value)) {
    const containerCredential = credentialContext || isCredentialUsernameContainerObject(value);
    return Object.entries(value).some(([key, item]) => {
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      if (isConfigObject(item) || Array.isArray(item)) {
        return containsMaskedUsernameContainerSecret(item, childPath, containerCredential);
      }
      if (typeof item === 'string') {
        const parsed = parseConfigJsonObjectString(item);
        if (parsed) return containsMaskedUsernameContainerSecret(parsed, childPath, containerCredential);
        if (isMaskedConfigSecret(item)) return containerCredential;
        return hasMaskedUrlCredentials(item);
      }
      return false;
    });
  }
  if (typeof value === 'string') {
    if (isMaskedConfigSecret(value)) return credentialContext;
    return hasMaskedUrlCredentials(value);
  }
  return false;
}

function containsMaskedCredentialContainerSecret(value, pathKey, containerKey) {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      const childPath = pathKey ? `${pathKey}.${index}` : String(index);
      if (typeof item === 'string') {
        if (isMaskedConfigSecret(item) || hasMaskedUrlCredentials(item)) return true;
        if (containsMaskedHttpCredentialHeader(item)) return true;
        if (containsMaskedCredentialFlagString(item)) return true;
        continue;
      }
      if (isConfigObject(item)) {
        const name = String(
          ownConfigValue(item, 'name')
          ?? ownConfigValue(item, 'key')
          ?? ownConfigValue(item, 'header')
          ?? ownConfigValue(item, 'flag')
          ?? '',
        ).trim();
        const headerFlag = isCredentialHeaderFlagName(name);
        const sensitiveName = isCredentialFlagName(name)
          || headerFlag
          || isRequestCredentialKey(name, containerKey);
        for (const [key, child] of Object.entries(item)) {
          const normalizedKey = normalizeSensitiveConfigKeySegment(key);
          if (sensitiveName && ['value', 'val', 'v', 'values'].includes(normalizedKey)) {
            if (headerFlag) {
              if (containsMaskedHttpCredentialHeader(child) || isMaskedConfigSecret(child)) return true;
              continue;
            }
            if (containsMaskedConfigSecretInternal(child, `${childPath}.${key}`, '', true)) return true;
            continue;
          }
          if (containsMaskedConfigSecretInternal(child, `${childPath}.${key}`, key, false)) return true;
        }
        continue;
      }
      if (containsMaskedConfigSecretInternal(item, childPath, containerKey, false)) return true;
    }
    return false;
  }
  if (isConfigObject(value)) {
    return Object.entries(value).some(([key, item]) => {
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      const normalizedKey = normalizeSensitiveConfigKeySegment(key);
      const sensitiveKey = isRequestCredentialKey(key, containerKey)
        || ['value', 'val', 'v', 'values'].includes(normalizedKey);
      return sensitiveKey
        ? containsMaskedConfigSecretInternal(item, childPath, key, true)
        : containsMaskedConfigSecretInternal(item, childPath, key, false);
    });
  }
  return containsMaskedConfigSecretInternal(value, pathKey, containerKey, true);
}

// 路径感知：只有敏感键位置、带掩码 URL 凭据、以及 JSON 字符串内敏感路径的 ****** 才视为未替换。
// 普通文本（提示词、fallbackReply 等）恰好是 ****** 时保持原样，不能因此让回滚/恢复永久失败。
function containsMaskedConfigSecret(value, pathKey = '') {
  return containsMaskedConfigSecretInternal(value, pathKey, '', false);
}

function containsMaskedConfigSecretInternal(value, pathKey = '', parentKey = '', credentialContext = false) {
  if (typeof value === 'string') {
    if (isConfigSecretTemplate(value)) return false;
    if (containsMaskedHttpCredentialHeader(value)
      && (credentialContext || isCredentialListContainerKey(parentKey) || (pathKey && isSensitiveConfigPath(pathKey)))) {
      return true;
    }
    if (hasMaskedUrlCredentials(value)) return true;
    if (isMaskedConfigSecret(value)) {
      if (credentialContext) return true;
      // 调用方没有提供路径时保守按敏感处理；对象/数组递归总会带上路径。
      return !pathKey || isSensitiveConfigPath(pathKey);
    }
    if (containsMaskedCredentialFlagString(value)) return true;
    const parsed = parseConfigJsonObjectString(value);
    return parsed ? containsMaskedConfigSecretInternal(parsed, pathKey, parentKey, credentialContext) : false;
  }
  if (Array.isArray(value)) {
    if (isCredentialListContainerKey(parentKey) || credentialContext) {
      return containsMaskedCredentialContainerSecret(value, pathKey, parentKey);
    }
    return value.some((item, index) => (
      containsMaskedConfigSecretInternal(item, pathKey ? `${pathKey}.${index}` : String(index), parentKey, false)
    ));
  }
  if (isConfigObject(value)) {
    return Object.entries(value).some(([key, item]) => {
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      if (isCredentialListContainerKey(key) && isCredentialListContainerValue(item)) {
        return containsMaskedCredentialContainerSecret(item, childPath, key);
      }
      if (normalizeSensitiveConfigKeySegment(key) === 'username' && isConfigCredentialContainerValue(item)) {
        return containsMaskedUsernameContainerSecret(item, childPath, false);
      }
      // 普通键下的凭据描述对象：auth:{type:'Bearer', value:'******'} 的掩码同样是未替换哨兵。
      if (isCredentialDescriptorContainerKey(key) && isCredentialDescriptorValue(item)) {
        return containsMaskedCredentialDescriptor(item, childPath);
      }
      if (isSensitiveConfigEntry(key, parentKey)) {
        // 敏感键下的 JSON Schema 结构不是凭据，字面 ****** 仍按普通文本处理；
        // 但携带数据叶子的伪 Schema（{type:'string', value:'******'}）必须按凭据哨兵处理。
        if (isConfigSchemaLikeObject(item) && !hasScalarCredentialDataLeaf(item)) {
          return containsMaskedConfigSecretInternal(item, '', '', false);
        }
        return containsMaskedConfigSecretInternal(item, childPath, key, true);
      }
      return containsMaskedConfigSecretInternal(item, childPath, key, false);
    });
  }
  return false;
}

function restoreMaskedJsonConfigString(incoming, current, pathKey, conflicts, omitted, scopeIncoming, scopeCurrent) {
  const incomingParsed = parseConfigJsonObjectString(incoming);
  if (!incomingParsed) return { handled: false };
  const currentParsed = parseConfigJsonObjectString(current);
  if (!currentParsed && !containsMaskedConfigSecret(incomingParsed)) return { handled: true, value: incoming };
  const conflictStart = conflicts.length;
  const omittedStart = omitted.length;
  const value = restoreConfigSnapshot(incomingParsed, currentParsed, undefined, undefined, conflicts,
    pathKey, omitted, scopeIncoming, scopeCurrent);
  if (conflicts.length > conflictStart || omitted.length > omittedStart) return { handled: true };
  if (stringifyConfigComparable(value) === stringifyConfigComparable(incomingParsed)) return { handled: true, value: incoming };
  if (stringifyConfigComparable(value) === stringifyConfigComparable(currentParsed)) return { handled: true, value: current };
  return { handled: true, value: JSON.stringify(value) };
}

function pushConfigRestoreConflict(conflicts, pathKey, message) {
  if (!Array.isArray(conflicts)) return;
  conflicts.push({
    code: CONFIG_HISTORY_CREDENTIAL_CONFLICT,
    path: String(pathKey || ''),
    message: String(message || ''),
  });
}

function pushConfigRestoreOmitted(omitted, pathKey, message) {
  if (!Array.isArray(omitted)) return;
  omitted.push({
    code: CONFIG_HISTORY_CREDENTIAL_OMITTED,
    path: String(pathKey || ''),
    message: String(message || ''),
  });
}

function hasReusableConfigSecret(value, pathKey = '', credentialContext = false) {
  if (isMaskedConfigSecret(value)) return false;
  // 凭据容器/描述对象里的非敏感叶子（如 auth.type 的 'Bearer'）也属于可沿用结构：
  // 只要当前值非空且不是掩码/模板，就按同结构复用。
  if (credentialContext && typeof value === 'string' && value.trim() && !isConfigSecretTemplate(value)) return true;
  if (hasRealConfigSecret(value, pathKey)) return true;
  // username 容器里的数字/布尔叶子也可能是凭据，非空即可沿用。
  return (typeof value === 'number' || typeof value === 'boolean')
    && String(value).trim() !== '';
}

function configAddressKeys(value) {
  if (!isConfigObject(value)) return [];
  return Object.keys(value).filter(key => {
    const item = value[key];
    const normalized = normalizeSensitiveConfigKeySegment(key);
    return typeof item === 'string' && (isConfigAddressKey(key)
      || (['base', 'api', 'remote'].includes(normalized) && Boolean(parseAnyConfigUrl(item))));
  });
}

function hasNonEmptyConfigAddress(value) {
  return configAddressKeys(value).some(key => !isEmptyConfigAddress(value[key]));
}

// 最近地址作用域：当前对象有非空地址键则替换作用域，否则继承父作用域。
// 一侧有地址、另一侧没有时保留空的一侧，确保后续比较判定为地址变化。
function resolveConfigAddressScope(incoming, current, scopeIncoming, scopeCurrent) {
  const incomingHasAddress = hasNonEmptyConfigAddress(incoming);
  const currentHasAddress = hasNonEmptyConfigAddress(current);
  if (incomingHasAddress && currentHasAddress) return { incoming, current };
  if (!incomingHasAddress && !currentHasAddress) {
    return { incoming: scopeIncoming, current: scopeCurrent };
  }
  return {
    incoming: incomingHasAddress ? incoming : undefined,
    current: currentHasAddress ? current : undefined,
  };
}

function isConfigAddressScopeUnchanged(scope = {}) {
  return hasUnchangedConfigUrls(scope.incoming || {}, scope.current || {});
}

// headers/query/args 容器的恢复：保留结构，只对掩码叶子按地址作用域复用当前值。
function restoreContainerMaskedScalar(
  current,
  pathKey,
  conflicts,
  omitted,
  scopeIncoming,
  scopeCurrent,
) {
  const allowReuse = isConfigAddressScopeUnchanged({ incoming: scopeIncoming, current: scopeCurrent });
  if (!allowReuse) {
    if (hasRealConfigSecretInternal(current, pathKey, '', true)) {
      pushConfigRestoreConflict(
        conflicts,
        pathKey,
        '结构化请求凭据绑定的地址已变化，当前配置仍有真实凭据，已拒绝回滚，避免凭据被静默丢弃。',
      );
    } else {
      pushConfigRestoreOmitted(
        omitted,
        pathKey,
        '地址已变化且当前配置没有可沿用的凭据，已跳过该字段，请手动填写。',
      );
    }
    return { ok: false };
  }
  if (hasReusableConfigSecret(current, pathKey, true)
    && !containsMaskedConfigSecretInternal(current, pathKey, '', true)) {
    return { ok: true, value: cloneConfigValue(current) };
  }
  pushConfigRestoreOmitted(
    omitted,
    pathKey,
    '当前配置在对应位置没有可沿用的凭据，已跳过该字段，请手动填写。',
  );
  return { ok: false };
}

function restoreRequestCredentialUrl(incoming, current, pathKey, conflicts, omitted, scope, hasCurrentCredential = hasRealUrlCredentials(current)) {
  const restored = isConfigAddressScopeUnchanged(scope) ? restoreCredentialUrl(incoming, current) : undefined;
  if (restored !== undefined) return restored;
  if (hasCurrentCredential) {
    pushConfigRestoreConflict(conflicts, pathKey, '请求容器中的凭据地址无法与当前值安全匹配，已拒绝回滚。');
  } else {
    pushConfigRestoreOmitted(omitted, pathKey, '请求容器中的凭据地址无法与当前值匹配，已跳过该字段，请手动填写。');
  }
  return undefined;
}

const REQUEST_ENTRY_VALUE_KEYS = new Set(['value', 'val', 'v', 'values']);

function getRequestEntryName(item) {
  return String(ownConfigValue(item, 'name') ?? ownConfigValue(item, 'key')
    ?? ownConfigValue(item, 'header') ?? ownConfigValue(item, 'flag') ?? '').trim();
}

function findUniqueContainerEntry(container, name, containerKey) {
  const compare = value => normalizeSensitiveConfigKeySegment(containerKey) === 'headers'
    ? value.toLowerCase()
    : value;
  const matches = container.filter(item => isConfigObject(item) && compare(getRequestEntryName(item)) === compare(name));
  return matches.length === 1 ? matches[0] : undefined;
}

function findContainerArgValue(args, flag = '') {
  const items = Array.isArray(args) ? args : [];
  const target = String(flag || '').trim();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (typeof item !== 'string') continue;
    if (item === target) return items[index + 1];
    if (item.startsWith(`${target}=`)) return item.slice(target.length + 1);
  }
  return undefined;
}

function restoreCredentialListContainerValue(
  incoming,
  current,
  pathKey,
  conflicts,
  omitted,
  scopeIncoming,
  scopeCurrent,
  containerKey = pathKey.split('.').pop(),
) {
  if (Array.isArray(incoming)) {
    const currentItems = Array.isArray(current) ? current : [];
    const result = [];
    const scope = { incoming: scopeIncoming, current: scopeCurrent };
    const requestUrl = (item) => {
      if (typeof item !== 'string') return {};
      const [, flag = '', url = item] = item.match(/^(-{1,2}[^=\s]+)=([\s\S]*)$/) || [];
      return { flag, url };
    };
    const urlIdentity = (item) => {
      const { flag, url } = requestUrl(item);
      const identity = credentialUrlArrayIdentity(url);
      return identity ? `${flag}=${identity}` : '';
    };
    const incomingUrls = indexConfigArray(incoming, urlIdentity);
    const currentUrls = indexConfigArray(currentItems, urlIdentity);
    for (let index = 0; index < incoming.length; index += 1) {
      const item = incoming[index];
      const childPath = `${pathKey ? `${pathKey}.` : ''}${index}`;
      if (typeof item === 'string') {
        const { flag: urlFlag, url } = requestUrl(item);
        if (hasMaskedUrlCredentials(url)) {
          const identity = urlIdentity(item);
          const currentUrl = incomingUrls.get(identity) ? requestUrl(currentUrls.get(identity)).url : undefined;
          const hasCurrentCredential = currentItems.some(peer => {
            const candidate = requestUrl(peer);
            return candidate.flag === urlFlag && hasRealUrlCredentials(candidate.url);
          });
          const restored = restoreRequestCredentialUrl(url, currentUrl, childPath, conflicts, omitted, scope,
            hasCurrentCredential);
          if (restored !== undefined) result.push(urlFlag ? `${urlFlag}=${restored}` : restored);
          continue;
        }
        const inline = maskCredentialFlagString(item);
        if (inline !== null) {
          if (!containsMaskedCredentialFlagString(item)) {
            result.push(item);
            continue;
          }
          const flag = item.split('=', 1)[0];
          const incomingHeaderText = isCredentialHeaderFlagName(flag) ? item.slice(flag.length + 1) : '';
          const currentValue = incomingHeaderText
            ? (findContainerArgHeaderValue(currentItems, flag, parseHttpCredentialHeader(incomingHeaderText)?.name)
              ?? findContainerHeaderValue(currentItems, parseHttpCredentialHeader(incomingHeaderText)?.name))
            : findContainerArgValue(currentItems, flag);
          // -H=Authorization: ****** 只能沿用同名头的当前值，不能把头名换成当前别的头。
          const reusableCurrent = incomingHeaderText
            ? (httpCredentialHeaderNameMatches(incomingHeaderText, currentValue) ? currentValue : undefined)
            : currentValue;
          if (incomingHeaderText && !reusableCurrent && hasRealHttpCredentialHeader(currentValue)) {
            pushConfigRestoreConflict(
              conflicts,
              `${childPath}.value`,
              '命令行请求头在历史/备份中已脱敏，当前配置仍有真实凭据但头名无法安全匹配，已拒绝回滚，避免凭据被静默丢弃。',
            );
            continue;
          }
          const restored = restoreContainerMaskedScalar(
            reusableCurrent,
            `${childPath}.value`,
            conflicts,
            omitted,
            scopeIncoming,
            scopeCurrent,
          );
          if (restored.ok) result.push(`${flag}=${restored.value}`);
          continue;
        }
        if (isCredentialFlagName(item)) {
          const next = incoming[index + 1];
          if (isMaskedConfigSecret(next)) {
            const currentValue = findContainerArgValue(currentItems, item);
            const restored = restoreContainerMaskedScalar(
              currentValue,
              `${childPath}.value`,
              conflicts,
              omitted,
              scopeIncoming,
              scopeCurrent,
            );
            if (restored.ok) result.push(item, restored.value);
            index += 1;
            continue;
          }
          result.push(item);
          if (next !== undefined) {
            result.push(next);
            index += 1;
          }
          continue;
        }
        if (isCredentialHeaderFlagName(item)) {
          const next = incoming[index + 1];
          if (next === undefined) {
            result.push(item);
            continue;
          }
          const nextText = String(next);
          if (/^-{1,2}/.test(nextText)) {
            // 下一个仍是参数名：交给循环单独处理。
            result.push(item);
            continue;
          }
          if (isMaskedConfigSecret(next)) {
            const currentValue = findContainerArgValue(currentItems, item);
            const restored = restoreContainerMaskedScalar(
              currentValue,
              `${childPath}.value`,
              conflicts,
              omitted,
              scopeIncoming,
              scopeCurrent,
            );
            if (restored.ok) result.push(item, restored.value);
            index += 1;
            continue;
          }
          const incomingHeader = parseHttpCredentialHeader(nextText);
          if (incomingHeader && isMaskedConfigSecret(incomingHeader.value.trim())) {
            const currentValue = findContainerArgHeaderValue(currentItems, item, incomingHeader.name)
              ?? findContainerHeaderValue(currentItems, incomingHeader.name);
            const reusableCurrent = httpCredentialHeaderNameMatches(nextText, currentValue)
              ? currentValue
              : undefined;
            if (!reusableCurrent && hasRealHttpCredentialHeader(currentValue)) {
              pushConfigRestoreConflict(
                conflicts,
                `${childPath}.value`,
                '命令行请求头在历史/备份中已脱敏，当前配置仍有真实凭据但头名无法安全匹配，已拒绝回滚，避免凭据被静默丢弃。',
              );
              index += 1;
              continue;
            }
            const restored = restoreContainerMaskedScalar(
              reusableCurrent,
              `${childPath}.value`,
              conflicts,
              omitted,
              scopeIncoming,
              scopeCurrent,
            );
            if (restored.ok) result.push(item, restored.value);
            index += 1;
            continue;
          }
          result.push(item, next);
          index += 1;
          continue;
        }
        if (containsMaskedHttpCredentialHeader(item)) {
          const incomingHeader = parseHttpCredentialHeader(item);
          const currentValue = findContainerHeaderValue(currentItems, incomingHeader.name)
            ?? currentItems[index];
          const reusableCurrent = httpCredentialHeaderNameMatches(item, currentValue)
            ? currentValue
            : undefined;
          if (!reusableCurrent && hasRealHttpCredentialHeader(currentValue)) {
            pushConfigRestoreConflict(
              conflicts,
              childPath,
              '命令行请求头在历史/备份中已脱敏，当前配置仍有真实凭据但头名无法安全匹配，已拒绝回滚，避免凭据被静默丢弃。',
            );
            continue;
          }
          const restored = restoreContainerMaskedScalar(
            reusableCurrent,
            childPath,
            conflicts,
            omitted,
            scopeIncoming,
            scopeCurrent,
          );
          if (restored.ok) result.push(restored.value);
          continue;
        }
        if (isMaskedConfigSecret(item)) {
          const restored = restoreContainerMaskedScalar(
            currentItems[index],
            childPath,
            conflicts,
            omitted,
            scopeIncoming,
            scopeCurrent,
          );
          if (restored.ok) result.push(restored.value);
          continue;
        }
        result.push(item);
        continue;
      }
      if (isConfigObject(item)) {
        const name = String(
          ownConfigValue(item, 'name')
          ?? ownConfigValue(item, 'key')
          ?? ownConfigValue(item, 'header')
          ?? ownConfigValue(item, 'flag')
          ?? '',
        ).trim();
        const headerFlag = isCredentialHeaderFlagName(name);
        const sensitiveName = isCredentialFlagName(name)
          || headerFlag
          || isRequestCredentialKey(name, containerKey);
        const currentEntry = name && findUniqueContainerEntry(incoming, name, containerKey)
          ? findUniqueContainerEntry(currentItems, name, containerKey)
          : undefined;
        if (!sensitiveName) {
          const restoredItem = restoreMaskedUsernameContainer(
            item,
            name ? currentEntry : currentItems[index],
            childPath,
            conflicts,
            omitted,
            scopeIncoming,
            scopeCurrent,
            false,
            true,
          );
          if (restoredItem !== undefined) result.push(restoredItem);
          continue;
        }
        const entryScope = resolveConfigAddressScope(item, currentEntry, scopeIncoming, scopeCurrent);
        const restoredItem = Object.create(null);
        let incomplete = false;
        const valueKeys = Object.keys(item).filter(key => REQUEST_ENTRY_VALUE_KEYS.has(normalizeSensitiveConfigKeySegment(key)));
        if (valueKeys.length === 0) {
          for (const key of Object.keys(currentEntry || {})) {
            if (!REQUEST_ENTRY_VALUE_KEYS.has(normalizeSensitiveConfigKeySegment(key))) continue;
            const restored = retainOmittedCredential(currentEntry[key], `${childPath}.${key}`, conflicts,
              isConfigAddressScopeUnchanged(entryScope), true);
            if (restored !== undefined) restoredItem[key] = restored;
          }
        }
        const peerValues = Object.entries(currentEntry || {}).filter(([key]) => (
          REQUEST_ENTRY_VALUE_KEYS.has(normalizeSensitiveConfigKeySegment(key))
        ));
        for (const [key, child] of Object.entries(item)) {
          const currentValue = ownConfigValue(currentEntry, key)
            ?? (valueKeys.length === 1 && peerValues.length === 1 ? peerValues[0][1] : undefined);
          if (valueKeys.includes(key) && (isConfigObject(child) || Array.isArray(child))) {
            const restored = restoreMaskedUsernameContainer(child, currentValue, `${childPath}.${key}`,
              conflicts, omitted, entryScope.incoming, entryScope.current, true, true);
            if (restored !== undefined) restoredItem[key] = restored;
            else incomplete = true;
          } else if (hasMaskedUrlCredentials(child)) {
            const restored = restoreRequestCredentialUrl(child, currentValue, `${childPath}.${key}`,
              conflicts, omitted, entryScope);
            if (restored !== undefined) restoredItem[key] = restored;
            else incomplete = true;
          } else if (valueKeys.includes(key) && containsMaskedConfigSecret(child, `${childPath}.${key}`)) {
            const reusableHeaderValue = headerFlag && !httpCredentialHeaderNameMatches(child, currentValue)
              ? undefined
              : currentValue;
            if (headerFlag && !reusableHeaderValue && hasRealHttpCredentialHeader(currentValue)) {
              pushConfigRestoreConflict(
                conflicts,
                `${childPath}.${key}`,
                '命令行请求头在历史/备份中已脱敏，当前配置仍有真实凭据但头名无法安全匹配，已拒绝回滚，避免凭据被静默丢弃。',
              );
              incomplete = true;
              continue;
            }
            const restored = restoreContainerMaskedScalar(
              reusableHeaderValue,
              `${childPath}.${key}`,
              conflicts,
              omitted,
              entryScope.incoming,
              entryScope.current,
            );
            if (restored.ok) restoredItem[key] = restored.value;
            else incomplete = true;
          } else {
            restoredItem[key] = child;
          }
        }
        if (!incomplete) result.push({ ...restoredItem });
        continue;
      }
      result.push(item);
    }
    return result;
  }
  if (isConfigObject(incoming)) {
    const peer = isConfigObject(current) ? current : {};
    const entries = [];
    const isHeaders = normalizeSensitiveConfigKeySegment(containerKey) === 'headers';
    const normalizeKey = key => isHeaders ? key.toLowerCase() : key;
    const incomingNames = Object.keys(incoming).map(normalizeKey);
    const missingPeerKeys = Object.keys(peer).filter(key => !incomingNames.includes(normalizeKey(key)));
    for (const key of [...Object.keys(incoming), ...missingPeerKeys]) {
      const item = ownConfigValue(incoming, key);
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      const matches = Object.keys(peer).filter(peerKey => normalizeKey(peerKey) === normalizeKey(key));
      const currentItem = matches.length === 1 && incomingNames.filter(name => name === normalizeKey(key)).length <= 1
        ? ownConfigValue(peer, matches[0])
        : undefined;
      const isCredential = isRequestCredentialKey(key, containerKey);
      if (item === undefined) {
        if (hasRealConfigSecretInternal(currentItem, childPath, key, isCredential)
          || hasRealHttpCredentialHeader(currentItem)) {
          const restored = retainOmittedCredential(currentItem, childPath, conflicts,
            isConfigAddressScopeUnchanged({ incoming: scopeIncoming, current: scopeCurrent }), true);
          if (restored !== undefined) entries.push([key, restored]);
        }
        continue;
      }
      if (hasMaskedUrlCredentials(item)) {
        const restored = restoreRequestCredentialUrl(item, currentItem, childPath, conflicts, omitted,
          { incoming: scopeIncoming, current: scopeCurrent });
        if (restored !== undefined) entries.push([key, restored]);
        continue;
      }
      if (isConfigObject(item) || Array.isArray(item)
        || containsMaskedConfigSecretInternal(item, childPath, key, isCredential || containsMaskedHttpCredentialHeader(item))) {
        if (typeof item === 'string' && containsMaskedHttpCredentialHeader(item)) {
          const incomingHeader = parseHttpCredentialHeader(item);
          const peerValue = currentItem;
          const reusableCurrent = httpCredentialHeaderNameMatches(item, peerValue)
            ? peerValue
            : findContainerHeaderValue(Object.values(peer), incomingHeader.name);
          const restored = restoreContainerMaskedScalar(
            reusableCurrent,
            childPath,
            conflicts,
            omitted,
            scopeIncoming,
            scopeCurrent,
          );
          if (restored.ok) entries.push([key, restored.value]);
          continue;
        }
        if (typeof item === 'string' && isMaskedConfigSecret(item)) {
          const restored = restoreContainerMaskedScalar(
            currentItem,
            childPath,
            conflicts,
            omitted,
            scopeIncoming,
            scopeCurrent,
          );
          if (restored.ok) entries.push([key, restored.value]);
          continue;
        }
        const restored = restoreMaskedUsernameContainer(
          item,
          currentItem,
          childPath,
          conflicts,
          omitted,
          scopeIncoming,
          scopeCurrent,
          isCredential,
          true,
        );
        if (restored !== undefined) entries.push([key, restored]);
        continue;
      }
      entries.push([key, item]);
    }
    return Object.fromEntries(entries);
  }
  return restoreMaskedUsernameContainer(
    incoming,
    current,
    pathKey,
    conflicts,
    omitted,
    scopeIncoming,
    scopeCurrent,
    true,
  );
}

// username 容器按结构恢复：对象按同名键、数组严格按位置。
// credentialContext 与脱敏启发式一致：只有凭据容器/数组标量叶子做掩码复用，schema 普通标量原样保留。
function restoreMaskedUsernameContainer(
  incoming,
  current,
  pathKey,
  conflicts,
  omitted,
  scopeIncoming,
  scopeCurrent,
  credentialContext = false,
  requestContext = false,
) {
  if (Array.isArray(incoming)) {
    const currentItems = Array.isArray(current) ? current : [];
    const omittedStart = Array.isArray(omitted) ? omitted.length : 0;
    const conflictStart = Array.isArray(conflicts) ? conflicts.length : 0;
    const restoredItems = [];
    for (let index = 0; index < incoming.length; index += 1) {
      const item = incoming[index];
      const itemIsPlainScalar = !isConfigObject(item)
        && !Array.isArray(item)
        && parseConfigJsonObjectString(item) === null;
      // 数组标量按凭据处理；对象/JSON 结构继续用凭据键启发式判定。
      const itemCredentialContext = credentialContext || itemIsPlainScalar;
      const restored = restoreMaskedUsernameContainer(
        item,
        currentItems[index],
        `${pathKey ? `${pathKey}.` : ''}${index}`,
        conflicts,
        omitted,
        scopeIncoming,
        scopeCurrent,
        itemCredentialContext,
        requestContext,
      );
      if (restored === undefined) {
        // 当前有真实凭据导致的冲突必须保留，不能被数组级 omitted 覆盖。
        if (Array.isArray(conflicts) && conflicts.length > conflictStart) return undefined;
        // 去掉元素级 omitted，改为数组整体记录一条，避免留下半截结构。
        if (Array.isArray(omitted)) omitted.length = omittedStart;
        pushConfigRestoreOmitted(
          omitted,
          pathKey,
          'username 容器数组中有凭据无法从当前配置恢复，已省略整个数组，请手动填写。',
        );
        return undefined;
      }
      restoredItems.push(restored);
    }
    return restoredItems;
  }
  if (isConfigObject(incoming)) {
    const isCredentialContainer = credentialContext || isCredentialUsernameContainerObject(incoming);
    const scoped = resolveConfigAddressScope(incoming, current, scopeIncoming, scopeCurrent);
    const peer = isConfigObject(current) ? current : {};
    const entries = [];
    let incomplete = false;
    for (const key of new Set([...Object.keys(incoming), ...Object.keys(peer)])) {
      const item = ownConfigValue(incoming, key);
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      if (item === undefined) {
        const currentItem = ownConfigValue(peer, key);
        const isCredentialLeaf = isCredentialObjectDataLeafKey(key) || isSensitiveConfigKeySegment(key)
          || (isCredentialUsernameContainerObject(incoming) && !isConfigAddressKey(key)
            && !SENSITIVE_ARRAY_IDENTITY_KEYS.has(normalizeSensitiveConfigKeySegment(key)));
        const restored = isCredentialLeaf
          ? retainOmittedCredential(currentItem, childPath, conflicts, isConfigAddressScopeUnchanged(scoped), true)
          : restoreOmittedConfigKey(currentItem, key, childPath, conflicts, omitted, scoped,
            isConfigAddressScopeUnchanged(scoped), incoming, current);
        if (restored !== undefined) entries.push([key, restored]);
        continue;
      }
      const isPlainScalar = !isConfigObject(item)
        && !Array.isArray(item)
        && parseConfigJsonObjectString(item) === null;
      // 非凭据 schema 对象里的普通叶子直接保留 incoming（包括字面 ******）。
      if (!isCredentialContainer && isPlainScalar && !hasMaskedUrlCredentials(item)) {
        entries.push([key, item]);
        continue;
      }
      const restored = restoreMaskedUsernameContainer(
        item,
        ownConfigValue(peer, key),
        childPath,
        conflicts,
        omitted,
        scoped.incoming,
        scoped.current,
        isCredentialContainer,
        requestContext,
      );
      if (restored !== undefined) entries.push([key, restored]);
      else incomplete = true;
    }
    // 凭据容器内任一字段无法恢复时整体省略，避免写出半截 username/凭据结构。
    // 保留字段级 omitted/conflict 记录，让用户知道具体缺了哪些凭据。
    if (isCredentialContainer && (entries.length === 0 || incomplete) && Object.keys(incoming).length > 0) {
      return undefined;
    }
    return Object.fromEntries(entries);
  }
  if (isMaskedConfigSecret(incoming)) {
    // schema 等非凭据上下文里的字面 ****** 是普通文本，不做哨兵处理。
    if (!credentialContext) return incoming;
    const allowReuse = isConfigAddressScopeUnchanged({ incoming: scopeIncoming, current: scopeCurrent });
    if (!allowReuse) {
      if (hasRealConfigSecretInternal(current, pathKey, '', credentialContext)) {
        pushConfigRestoreConflict(
          conflicts,
          pathKey,
          'username 容器中的凭据绑定的地址已变化，当前配置仍有真实凭据，已拒绝回滚，避免凭据被静默丢弃。',
        );
      } else {
        pushConfigRestoreOmitted(
          omitted,
          pathKey,
          '地址已变化且当前配置没有可沿用的凭据，已跳过该字段，请手动填写。',
        );
      }
      return undefined;
    }
    // 结构必须仍是标量才能从当前位置沿用；当前值变成对象/数组说明结构已变，按无法恢复处理。
    if (!isConfigObject(current) && !Array.isArray(current) && hasReusableConfigSecret(current, pathKey, credentialContext)) {
      return cloneConfigValue(current);
    }
    pushConfigRestoreOmitted(
      omitted,
      pathKey,
      '当前配置在对应位置没有可沿用的凭据，已跳过该字段，请手动填写。',
    );
    return undefined;
  }
  if (typeof incoming === 'string') {
    const incomingParsed = parseConfigJsonObjectString(incoming);
    if (incomingParsed) {
      const restored = restoreMaskedUsernameContainer(
        incomingParsed,
        parseConfigJsonObjectString(current),
        pathKey,
        conflicts,
        omitted,
        scopeIncoming,
        scopeCurrent,
        credentialContext,
        requestContext,
      );
      return restored === undefined ? undefined : JSON.stringify(restored);
    }
    if (hasMaskedUrlCredentials(incoming)) {
      if (requestContext) {
        return restoreRequestCredentialUrl(incoming, current, pathKey, conflicts, omitted,
          { incoming: scopeIncoming, current: scopeCurrent });
      }
      const restoredUrl = restoreCredentialUrl(incoming, current);
      if (restoredUrl !== undefined) return restoredUrl;
      if (hasRealUrlCredentials(current)) {
        pushConfigRestoreConflict(
          conflicts,
          pathKey,
          '带凭据的地址无法与当前值安全匹配，当前配置仍使用真实地址凭据，已拒绝回滚，避免凭据被静默丢弃。',
        );
      } else {
        pushConfigRestoreOmitted(
          omitted,
          pathKey,
          '带凭据的地址无法与当前值匹配，已跳过该字段，请手动填写。',
        );
      }
      return undefined;
    }
  }
  return incoming;
}

// 省略字段只允许沿用仍绑定在同一作用域的当前凭据。
function retainOmittedCredential(current, pathKey, conflicts, canReuse, credentialContext = false) {
  if (containsMaskedConfigSecretInternal(current, pathKey, '', credentialContext)) return undefined;
  if (canReuse) return cloneConfigValue(current);
  if (hasRealConfigSecretInternal(current, pathKey, '', credentialContext)) {
    pushConfigRestoreConflict(conflicts, pathKey,
      '快照省略了凭据字段，且无法确认其绑定地址未改变，已拒绝回滚。');
  }
  return undefined;
}

function restoreOmittedConfigKey(currentItem, key, pathKey, conflicts, omitted, addressScope, canReuse,
  incoming, current, imageBinding) {
  const scopeUnchanged = isConfigAddressScopeUnchanged(addressScope);
  if (isSensitiveConfigKeySegment(key)) {
    const normalizedKey = normalizeSensitiveConfigKeySegment(key);
    if (normalizedKey !== 'webconsoletoken'
      && isDefaultFreeChatApiPlaceholder(currentItem, addressScope.current) && !canReuse) return undefined;
    return retainOmittedCredential(currentItem, pathKey, conflicts, canReuse, true);
  }
  if (isCredentialListContainerKey(key) && isCredentialListContainerValue(currentItem)) {
    if (!hasRealCredentialContainerSecret(currentItem, pathKey, key)) return undefined;
    return retainOmittedCredential(currentItem, pathKey, conflicts, scopeUnchanged);
  }
  if (!hasRealConfigSecret(currentItem, pathKey)) return undefined;
  if (isConfigObject(currentItem) && !isCredentialDescriptorContainerKey(key)) {
    const restored = restoreConfigSnapshot({}, currentItem, incoming, current, conflicts, pathKey, omitted,
      addressScope.incoming, addressScope.current, imageBinding);
    return Object.keys(restored).length ? restored : undefined;
  }
  return retainOmittedCredential(currentItem, pathKey, conflicts, scopeUnchanged);
}

// 敏感键数组（apiKeys:[{name,value}]）：唯一身份优先，否则按位置复用当前凭据。
function restoreSensitiveKeyArraySnapshot(
  incoming,
  current,
  pathKey,
  conflicts,
  omitted,
  scopeIncoming,
  scopeCurrent,
) {
  const incomingIndex = indexConfigArray(incoming);
  const currentIndex = indexConfigArray(Array.isArray(current) ? current : []);
  const restoredItems = [];
  incoming.forEach((item, index) => {
    const identity = getConfigArrayIdentity(item);
    const uniqueIdentity = identity && incomingIndex.get(identity);
    const peer = uniqueIdentity
      ? currentIndex.get(identity)
      : (Array.isArray(current) ? current[index] : undefined);
    const itemPath = `${pathKey ? `${pathKey}.` : ''}${index}`;
    // 对象元素整体处于凭据上下文：未命名的 value/token 等叶子也必须按当前值复用。
    // 标量元素保持按位置复用；旧历史折叠后的哨兵撞上当前对象结构时必须显式冲突。
    let restored;
    if (isConfigObject(item)) {
      restored = restoreMaskedUsernameContainer(
        item,
        peer,
        itemPath,
        conflicts,
        omitted,
        scopeIncoming,
        scopeCurrent,
        true,
      );
    } else if (isMaskedConfigSecret(item) && (isConfigObject(peer) || Array.isArray(peer))) {
      restored = restoreConfigSnapshot(
        item,
        peer,
        undefined,
        undefined,
        conflicts,
        itemPath,
        omitted,
        scopeIncoming,
        scopeCurrent,
      );
    } else {
      restored = restoreMaskedUsernameContainer(
        item,
        peer,
        itemPath,
        conflicts,
        omitted,
        scopeIncoming,
        scopeCurrent,
        true,
      );
    }
    if (restored !== undefined) restoredItems.push(restored);
  });
  return restoredItems;
}

function restoreConfigSnapshot(
  incoming,
  current,
  parentIncoming,
  parentCurrent,
  conflicts,
  pathKey = '',
  omitted = [],
  scopeIncoming,
  scopeCurrent,
  imageBinding,
) {
  if (Array.isArray(incoming)) {
    const currentItems = Array.isArray(current) ? current : [];
    const incomingIndex = indexConfigArray(incoming);
    const currentIndex = indexConfigArray(currentItems);
    const incomingUrlIndex = indexConfigArray(incoming, credentialUrlArrayIdentity);
    const currentUrlIndex = indexConfigArray(currentItems, credentialUrlArrayIdentity);
    const currentHasUrlCredential = currentItems.some(hasRealUrlCredentials);
    const restoredItems = [];
    incoming.forEach((item, index) => {
      const identity = getConfigArrayIdentity(item);
      let peer = incomingIndex.get(identity) ? currentIndex.get(identity) : undefined;
      const itemPath = `${pathKey ? `${pathKey}.` : ''}${index}`;
      if (hasMaskedUrlCredentials(item)) {
        const urlIdentity = credentialUrlArrayIdentity(item);
        peer = incomingUrlIndex.get(urlIdentity) ? currentUrlIndex.get(urlIdentity) : undefined;
        if (peer == null && currentHasUrlCredential) {
          pushConfigRestoreConflict(conflicts, itemPath,
            '无法唯一匹配带凭据的地址，已拒绝回滚。');
          return;
        }
      }
      const restored = restoreConfigSnapshot(
        item,
        peer,
        undefined,
        undefined,
        conflicts,
        `${pathKey ? `${pathKey}.` : ''}${index}`,
        omitted,
        scopeIncoming,
        scopeCurrent,
      );
      // 无法安全恢复的元素直接省略；绝不能把 null 或掩码哨兵写进配置数组。
      if (restored !== undefined) restoredItems.push(restored);
    });
    return restoredItems;
  }
  if (!isConfigObject(incoming)) {
    if (isMaskedConfigSecret(incoming)) {
      const lastSegment = String(pathKey || '').split('.').pop() || '';
      const addressContext = isConfigAddressKey(lastSegment);
      // 非敏感路径上的 ****** 是普通文本，原样保留；只有敏感位置或地址字段才视为未替换的哨兵。
      if (pathKey && !isSensitiveConfigPath(pathKey) && !addressContext) return incoming;
      if (addressContext) {
        // 畸形 URL 被整体脱敏后只剩 ******，绝不能把它写回地址字段。
        pushConfigRestoreOmitted(
          omitted,
          pathKey,
          '地址在历史/备份中已脱敏且无法安全还原，已跳过该字段，请手动填写。',
        );
        return undefined;
      }
      if (hasRealConfigSecret(current, pathKey)) {
        pushConfigRestoreConflict(
          conflicts,
          pathKey,
          '敏感字段的掩码已无法安全复用，当前配置仍有真实凭据，已拒绝回滚，避免凭据被静默丢弃。',
        );
      } else {
        pushConfigRestoreOmitted(
          omitted,
          pathKey,
          '当前配置没有可沿用的凭据，已跳过该字段，请手动填写。',
        );
      }
      return undefined;
    }
    const restoredJson = restoreMaskedJsonConfigString(incoming, current, pathKey, conflicts, omitted,
      scopeIncoming, scopeCurrent);
    if (restoredJson.handled) return restoredJson.value;
    if (hasMaskedUrlCredentials(incoming)) {
      const restoredUrl = restoreCredentialUrl(incoming, current);
      if (restoredUrl !== undefined) return restoredUrl;
      if (hasRealUrlCredentials(current)) {
        pushConfigRestoreConflict(
          conflicts,
          pathKey,
          '带凭据的地址无法与当前值安全匹配，当前配置仍使用真实地址凭据，已拒绝回滚，避免凭据被静默丢弃。',
        );
      } else {
        pushConfigRestoreOmitted(
          omitted,
          pathKey,
          '带凭据的地址无法与当前值匹配，已跳过该字段，请手动填写。',
        );
      }
      return undefined;
    }
    return incoming;
  }
  // 最近地址作用域：当前对象有地址就用当前对象，否则继承父级；敏感叶子比较作用域内全部地址。
  const addressScope = resolveConfigAddressScope(incoming, current, scopeIncoming, scopeCurrent);
  const unchangedUrls = isConfigAddressScopeUnchanged(addressScope);
  const entries = [];
  const keys = new Set([
    ...Object.keys(incoming),
    // 快照缺失的当前敏感键必须保留；非敏感父对象只要子树含真实凭据也要保留必要的敏感叶子。
    ...Object.keys(current || {}).filter(key => {
      if (isSensitiveConfigKeySegment(key)) return true;
      const currentItem = ownConfigValue(current, key);
      const childPath = pathKey ? `${pathKey}.${key}` : key;
      return hasRealConfigSecret(currentItem, childPath);
    }),
  ]);
  for (const key of keys) {
    const item = ownConfigValue(incoming, key);
    const currentItem = ownConfigValue(current, key);
    const normalizedKey = normalizeSensitiveConfigKeySegment(key);
    const childPath = pathKey ? `${pathKey}.${key}` : key;
    let canReuse = unchangedUrls;
    const isSmtpCredential = normalizedKey === 'smtpuser' || normalizedKey === 'smtppass';
    const childImageBinding = getChildImageBinding(key, imageBinding, incoming, current);
    const modeBoundReuse = isImageApiKeyName(normalizedKey)
      ? resolveImageModeCredentialReuse(current, imageBinding)
      : ['username', 'password'].includes(key) ? resolveSdWebUiCredentialReuse(key, imageBinding) : null;
    if (normalizedKey === 'webconsoletoken') canReuse = true;
    else if (isSmtpCredential) {
      canReuse = hasUnchangedSmtpAddress(incoming, current);
    } else if (modeBoundReuse !== null) {
      canReuse = modeBoundReuse;
    }
    if (item === undefined) {
      const retained = restoreOmittedConfigKey(currentItem, key, childPath, conflicts, omitted, addressScope,
        canReuse, incoming, current, childImageBinding);
      if (retained !== undefined) entries.push([key, retained]);
      continue;
    }
    if (isCredentialListContainerKey(key) && isCredentialListContainerValue(item)) {
      // headers/query/args 容器保留结构恢复，叶子凭据按同一地址作用域复用。
      const containerScope = resolveConfigAddressScope(item, currentItem, addressScope.incoming, addressScope.current);
      const restored = restoreCredentialListContainerValue(
        item,
        currentItem,
        childPath,
        conflicts,
        omitted,
        containerScope.incoming,
        containerScope.current,
      );
      if (restored !== undefined) entries.push([key, restored]);
      continue;
    }
    if (isSensitiveConfigKeySegment(key)) {
      if (normalizedKey === 'webconsoletoken') {
        // 控制台口令与监听地址/公网地址无关：始终沿用当前口令，旧快照缺少 token 时也不能清掉当前值。
        if (!isMaskedConfigSecret(currentItem) && !isEmptyConfigAddress(currentItem)) {
          entries.push([key, cloneConfigValue(currentItem)]);
        } else if (item !== undefined && !isMaskedConfigSecret(item)) {
          entries.push([key, item]);
        } else if (isMaskedConfigSecret(item)) {
          pushConfigRestoreOmitted(
            omitted,
            childPath,
            '当前配置没有控制台口令，已跳过该字段，请手动填写。',
          );
        }
        continue;
      }
      // username 是结构化容器时按原结构递归恢复，避免把对象整体当成一个哨兵。
      if (normalizedKey === 'username' && isConfigCredentialContainerValue(item)) {
        // 容器自身有地址时替换作用域，否则继承最近的父级地址作用域。
        const containerScope = resolveConfigAddressScope(item, currentItem, addressScope.incoming, addressScope.current);
        const restored = restoreMaskedUsernameContainer(
          item,
          currentItem,
          childPath,
          conflicts,
          omitted,
          modeBoundReuse === null ? containerScope.incoming : modeBoundReuse ? undefined : { url: 'unmatched' },
          modeBoundReuse === null ? containerScope.current : undefined,
          false,
        );
        if (restored !== undefined) entries.push([key, restored]);
        continue;
      }
      // 纯 JSON Schema 描述对象（不含数据叶子）不是凭据：即使内部有字面 ****** 也原样保留，
      // 必须先识别 Schema 再判断掩码，避免把整段描述对象当成“未替换哨兵”丢弃。
      if (isConfigObject(item) && isConfigSchemaLikeObject(item) && !hasScalarCredentialDataLeaf(item)) {
        if (!containsMaskedConfigSecret(item)) {
          entries.push([key, item]);
          continue;
        }
      }
      // 敏感键下保留结构的数组（如 apiKeys:[{name,value}]、password: ['******']）按凭据容器恢复，
      // 数组按唯一身份/位置复用当前值，避免把哨兵写回配置或整段 omitted。
      if ((Array.isArray(item) || isConfigObject(item)) && Object.keys(item).length > 0) {
        if (!canReuse && (isSmtpCredential || modeBoundReuse === false)
          && containsMaskedConfigSecret(item, childPath)) {
          retainOmittedCredential(currentItem, childPath, conflicts, false, true);
          if (!hasRealConfigSecretInternal(currentItem, childPath, '', true)) {
            pushConfigRestoreOmitted(omitted, childPath, '当前配置没有可沿用的凭据，已跳过该字段，请手动填写。');
          }
          continue;
        }
        const restored = Array.isArray(item)
          ? restoreSensitiveKeyArraySnapshot(
            item,
            currentItem,
            childPath,
            conflicts,
            omitted,
            addressScope.incoming,
            addressScope.current,
          )
          : restoreMaskedUsernameContainer(
            item,
            currentItem,
            childPath,
            conflicts,
            omitted,
            addressScope.incoming,
            addressScope.current,
            true,
          );
        if (restored !== undefined) entries.push([key, restored]);
        continue;
      }
      // 明确提供的凭据/模板原样保留，只有哨兵或旧快照的空值才能触发复用。
      const legacyEmpty = isEmptyConfigAddress(item)
        || ((Array.isArray(item) || isConfigObject(item)) && Object.keys(item).length === 0);
      const reuseRequested = isMaskedConfigSecret(item) || legacyEmpty;
      if (reuseRequested && canReuse && hasReusableConfigSecret(currentItem, childPath, true)
        && !containsMaskedConfigSecret(currentItem, childPath)
        && (!isMaskedConfigSecret(item) || (!isConfigObject(currentItem) && !Array.isArray(currentItem)))) {
        entries.push([key, cloneConfigValue(currentItem)]);
      } else if (isMaskedConfigSecret(item)) {
        // 不能安全复用掩码时：当前仍有真实凭据必须阻止回滚，避免静默丢弃；
        // 默认免费地址上的占位值（如 free）不算真实凭据，允许省略。
        const placeholder = isDefaultFreeChatApiPlaceholder(currentItem, addressScope.current || current);
        if (hasRealConfigSecret(currentItem, childPath) && !placeholder) {
          pushConfigRestoreConflict(
            conflicts,
            childPath,
            '该凭据绑定的地址已变化或无法确认，当前配置中仍有真实凭据，已拒绝回滚，避免凭据被静默丢弃。',
          );
        } else {
          pushConfigRestoreOmitted(
            omitted,
            childPath,
            placeholder
              ? '当前值仍是默认免费地址的占位凭据，已跳过该字段，请手动填写。'
              : '当前配置没有可沿用的凭据，已跳过该字段，请手动填写。',
          );
        }
      } else {
        entries.push([key, item]);
      }
      continue;
    }
    // 普通键下的凭据描述对象（auth:{type:'Bearer', value:'******'}）：按叶恢复当前凭据，绝不写回掩码。
    if (isCredentialDescriptorContainerKey(key)
      && (isCredentialDescriptorValue(item) || (isConfigObject(item) && isCredentialDescriptorValue(currentItem)))) {
      const containerScope = resolveConfigAddressScope(item, currentItem, addressScope.incoming, addressScope.current);
      const restoredDescriptor = restoreMaskedUsernameContainer(
        item,
        currentItem,
        childPath,
        conflicts,
        omitted,
        containerScope.incoming,
        containerScope.current,
        true,
      );
      if (restoredDescriptor !== undefined) entries.push([key, restoredDescriptor]);
      continue;
    }
    const restored = restoreConfigSnapshot(
      item,
      currentItem,
      incoming,
      current,
      conflicts,
      childPath,
      omitted,
      addressScope.incoming,
      addressScope.current,
      childImageBinding,
    );
    if (restored !== undefined) entries.push([key, restored]);
  }
  const restored = Object.fromEntries(entries);
  // 顶层聊天 Key 不因图像地址变化被删除；若它会随回滚被图像接口继承到已变化的地址，则报告冲突由调用方拒绝。
  if (restored.apiKey && shouldRejectInheritedImageKey(current, restored)) {
    const currentApiKey = ownConfigValue(current, 'apiKey');
    const incomingApiKey = ownConfigValue(incoming, 'apiKey');
    const reusesCurrentKey = (isMaskedConfigSecret(incomingApiKey) || isEmptyConfigAddress(incomingApiKey))
      && !isMaskedConfigSecret(currentApiKey)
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
  const omitted = [];
  const value = restoreConfigSnapshot(
    incoming,
    current,
    undefined,
    undefined,
    conflicts,
    '',
    omitted,
  );
  return { value, conflicts, omitted };
}

function restoreMaskedConfigSecrets(incoming, current) {
  return restoreMaskedConfigSecretsWithConflicts(incoming, current).value;
}

// 旧版本历史（升级前写入）可能带明文密钥：读取时统一脱敏并回写，避免历史文件长期留档。
function maskConfigHistoryEntry(entry = {}) {
  if (!isConfigObject(entry)) return entry;
  const files = isConfigObject(entry.files)
    ? Object.fromEntries(Object.entries(entry.files).map(([key, snapshot]) => [key, maskConfigSecretSnapshot(snapshot)]))
    : entry.files;
  return {
    ...entry,
    files,
    changes: maskConfigHistoryChanges(entry.changes, files),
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
      const entries = value.flatMap((item, index) => Object.entries(flattenConfigEntries(item, prefix ? `${prefix}.${index}` : String(index))));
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
    // 配置本身已经写入成功；历史只是审计记录，写失败不能回滚配置，但必须让调用方知道。
    const message = String(error?.message || error || '配置历史记录写入失败').slice(0, 200);
    logger.warn(`[crystelf-plugin] 配置历史记录写入失败: ${message}`);
    return { ...entry, persisted: false, error: message };
  }
  return entry;
}

// 保存/回滚响应统一带上历史落盘状态，前端或监控可以区分“配置已生效但历史没写成”。
function buildConfigWriteResult(historyEntry) {
  const historyPersisted = !historyEntry || historyEntry.persisted !== false;
  return {
    success: true,
    historyEntry,
    historyPersisted,
    historyWarning: historyPersisted ? '' : String(historyEntry?.error || '配置历史记录写入失败'),
  };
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

let runtimeConfigTmpCounter = 0;

function configFileNameForKey(files, configKey) {
  const canonicalFile = `${configKey}.json`;
  if (files.includes(canonicalFile)) return canonicalFile;
  return files.filter(file => file.toLowerCase() === canonicalFile.toLowerCase()).sort()[0];
}

async function listRuntimeConfigFiles() {
  try {
    return (await fsp.readdir(dataConfigPath)).filter(file => /[.]json$/i.test(file));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

// Rename retries must never remove the existing destination first.
async function replaceRuntimeConfigFile(tmpPath, filePath) {
  try {
    await fsp.rename(tmpPath, filePath);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
    await fsp.rename(tmpPath, filePath);
  }
}

async function writeRuntimeConfigFile(configKey, value, filePath) {
  if (!filePath) {
    const files = await listRuntimeConfigFiles();
    filePath = path.join(dataConfigPath, configFileNameForKey(files, configKey) || `${configKey}.json`);
  }
  await writeRuntimeConfigContent(filePath, JSON.stringify(value, null, 4));
}

function isProtectedRuntimeConfigFile(filePath = '') {
  return protectedRuntimeConfigFiles.has(path.resolve(String(filePath || '')));
}

function assertRuntimeConfigFileWritable(filePath = '') {
  if (!isProtectedRuntimeConfigFile(filePath)) return;
  const error = new Error(
    `配置文件读取失败且无法备份，已阻止自动覆盖：${path.basename(String(filePath || 'unknown'))}；`
    + '请先手动修复或移除该文件后重启',
  );
  error.code = 'CONFIG_FILE_PROTECTED';
  error.filePath = path.resolve(String(filePath || ''));
  throw error;
}

// 读取失败时先保留原始文件；连备份都失败才进入只读保护，避免默认值覆盖最后的可恢复内容。
function quarantineRuntimeConfigFile(filePath = '', error, label = '配置文件') {
  const targetPath = path.resolve(String(filePath || ''));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${targetPath}.corrupt-${stamp}-${process.pid}`;
  try {
    if (!fs.existsSync(targetPath)) {
      throw Object.assign(new Error('文件不存在或不可访问'), { code: 'ENOENT' });
    }
    fs.copyFileSync(targetPath, backupPath, fs.constants.COPYFILE_EXCL);
    // 原配置可能含 API key/控制台口令；备份不能继续沿用 0644 等宽权限。
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch (chmodError) {
      logger.warn(`[crystelf-plugin] 收紧损坏配置备份权限失败 ${path.basename(backupPath)}：${chmodError.message}`);
    }
    logger.error(
      `[crystelf-plugin] ${label}：读取失败，已备份原文件到 ${path.basename(backupPath)}`
      + `（${error?.message || error || 'unknown error'}）`,
    );
    return backupPath;
  } catch (copyError) {
    protectedRuntimeConfigFiles.add(targetPath);
    logger.error(
      `[crystelf-plugin] ${label}：读取失败且备份失败，已阻止自动覆盖 ${path.basename(targetPath)}`
      + `（${copyError?.message || copyError}）`,
    );
    return '';
  }
}

async function readRuntimeConfigJson(filePath) {
  let content;
  try {
    content = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { found: false, data: undefined, error: null };
    return { found: true, data: undefined, error };
  }
  try {
    return { found: true, data: JSON.parse(content), error: null };
  } catch (error) {
    return { found: true, data: undefined, error };
  }
}

async function writeRuntimeConfigContent(filePath, content) {
  assertRuntimeConfigFileWritable(filePath);
  await fsp.mkdir(dataConfigPath, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${runtimeConfigTmpCounter += 1}.tmp`;
  let handle = null;
  try {
    handle = await fsp.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await replaceRuntimeConfigFile(tmpPath, filePath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不掩盖原始写入错误。
      }
    }
    // 失败清理临时文件，绝不让半截写入污染目标配置文件。
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function deleteRuntimeConfigFile(filePath) {
  // 读取失败且备份失败的文件是最后的可恢复副本；保护必须覆盖删除，
  // 否则 set(key, undefined)/回滚删除会绕过 CONFIG_FILE_PROTECTED。
  assertRuntimeConfigFileWritable(filePath);
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
}

async function readRuntimeConfigContent(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function snapshotRuntimeConfigFiles(keys) {
  const files = await listRuntimeConfigFiles();
  const snapshots = new Map();
  for (const key of keys) {
    const filePath = path.join(dataConfigPath, configFileNameForKey(files, key) || `${key}.json`);
    const content = await readRuntimeConfigContent(filePath);
    const variants = files.filter(file => file.toLowerCase() === `${key}.json`.toLowerCase());
    snapshots.set(key, { filePath, content, hasCaseDuplicates: variants.length > 1 });
  }
  return snapshots;
}

async function readRuntimeConfigSnapshotFromDisk(configDir, { allowMissingRoot = false } = {}) {
  const root = path.resolve(configDir);
  const rootStat = await fsp.lstat(root).catch(error => {
    if (allowMissingRoot && error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!rootStat) return [];
  if (!rootStat.isDirectory()) throw new Error('配置目录无效');
  const realRoot = await fsp.realpath(root);
  const files = (await fsp.readdir(root, { withFileTypes: true }))
    .filter(entry => /\.json$/i.test(entry.name) && !entry.isDirectory())
    .map(entry => entry.name);
  const canonicalKeys = new Map(canonicalConfigKeys);
  if (!canonicalConfigKeysLoaded) {
    for (const file of await fsp.readdir(pluginConfigPath).catch(() => [])) {
      if (!/\.json$/i.test(file)) continue;
      const key = file.slice(0, -5);
      if (!canonicalKeys.has(key.toLowerCase())) canonicalKeys.set(key.toLowerCase(), key);
    }
  }
  const selected = new Map();
  for (const file of files) {
    const key = file.slice(0, -5);
    const lower = key.toLowerCase();
    if (!selected.has(lower)) selected.set(lower, canonicalKeys.get(lower) || key);
  }
  const snapshot = [];
  for (const key of selected.values()) {
    const source = configFileNameForKey(files, key);
    const target = path.join(root, source);
    if (!(await fsp.lstat(target)).isFile() || path.dirname(await fsp.realpath(target)) !== realRoot) {
      throw new Error(`配置文件类型无效：${source}`);
    }
    const contents = await fsp.readFile(target);
    snapshot.push({ name: `${key}.json`, contents });
  }
  return snapshot;
}

async function restoreRuntimeConfigOperations(applied, snapshots, error) {
  if (applied.length === 0) return;
  const restoredKeys = [];
  const failedKeys = [];
  for (const key of [...applied].reverse()) {
    const { filePath, content } = snapshots.get(key);
    try {
      if (content === undefined) await deleteRuntimeConfigFile(filePath);
      else await writeRuntimeConfigContent(filePath, content);
      restoredKeys.push(key);
    } catch {
      failedKeys.push(key);
    }
    try {
      const actual = await readRuntimeConfigContent(filePath);
      if (actual === undefined) delete configCache[key];
      else configCache[key] = JSON.parse(actual);
    } catch {
      delete configCache[key];
      logger.warn(`[crystelf-plugin] 无法重新加载配置 ${key}`);
    }
  }
  if (!error || typeof error !== 'object') return;
  error.rolledBack = failedKeys.length === 0;
  error.rolledBackKeys = restoredKeys;
  error.rollbackFailedKeys = failedKeys;
  if (restoredKeys.length) error.message += `；已恢复配置文件 ${restoredKeys.join('、')}`;
  if (failedKeys.length) error.message += `；未能恢复配置文件 ${failedKeys.join('、')}`;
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

  if (name === 'imageMonitor') {
    const defaults = pluginData && typeof pluginData === 'object' && !Array.isArray(pluginData)
      ? pluginData
      : {};
    const currentPrompt = normalizeConfigText(next.prompt);
    const defaultPrompt = normalizeConfigText(defaults.prompt);
    if (
      currentPrompt
      && defaultPrompt
      && currentPrompt !== defaultPrompt
      && isLegacyImageMonitorPrompt(currentPrompt)
    ) {
      next.prompt = defaults.prompt;
      changed = true;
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

    // 读取所有配置文件前刷新规范配置名：默认配置目录是权威拼写来源。
    loadCanonicalConfigKeys(true);
    // 数据目录里已存在的大小写变体（Linux 上可能同时有 AI.json/ai.json）也按规范名去重。
    let existingDataFiles = [];
    try {
      existingDataFiles = await listRuntimeConfigFiles();
    } catch {
      existingDataFiles = [];
    }
    const existingDataFileKeys = new Set(existingDataFiles.map(file => file.toLowerCase()));

    // 复制缺失的配置文件
    for (const file of pluginFiles) {
      const canonicalName = registerCanonicalConfigKey(path.basename(file, '.json'));
      // 大小写不敏感地判断是否已存在：Windows 上 AI.json 与 ai.json 是同一个文件。
      if (existingDataFileKeys.has(`${canonicalName}.json`.toLowerCase())) continue;
      const pluginFilePath = path.join(pluginConfigPath, file);
      const dataFilePath = path.join(dataConfigPath, `${canonicalName}.json`);
      try {
        await fsp.copyFile(pluginFilePath, dataFilePath);
        logger.mark(`[crystelf-plugin] 配置文件缺失，已复制: ${canonicalName}.json`);
        existingDataFileKeys.add(`${canonicalName}.json`.toLowerCase());
      } catch (copyError) {
        logger.warn(`[crystelf-plugin] 复制配置文件失败 ${file}: ${copyError}`);
      }
    }

    // 读取所有配置文件
    const files = await listRuntimeConfigFiles();
    configCache = {};
    const migrationFiles = [];

    for (const file of files) {
      const filePath = path.join(dataConfigPath, file);
      try {
        const name = normalizeConfigKey(file.slice(0, -5));
        if (file !== configFileNameForKey(files, name)) continue;
        const runtimeRead = await readRuntimeConfigJson(filePath);
        if (!runtimeRead.found && !runtimeRead.error) continue;
        if (runtimeRead.error) {
          logger.error(
            `[crystelf-plugin] 读取配置文件 ${file} 失败，将先备份再按默认值恢复：`
            + `${runtimeRead.error.message || runtimeRead.error}`,
          );
          quarantineRuntimeConfigFile(filePath, runtimeRead.error, `配置文件 ${file}`);
          // 备份失败时宁可让该配置缺失，也不能继续用默认值覆盖最后一份可恢复内容。
          if (isProtectedRuntimeConfigFile(filePath)) continue;
        } else {
          // 文件已被人工修复后可重新允许迁移/写回，不再永久保持只读保护。
          protectedRuntimeConfigFiles.delete(path.resolve(filePath));
        }
        let data = runtimeRead.error ? {} : runtimeRead.data;
        const beforeMigrationData = cloneConfigValue(data);
        const migrationReasons = [];
        const pluginFilePath = path.join(pluginConfigPath, `${name}.json`);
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
          await writeRuntimeConfigFile(name, data, filePath);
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

async function reloadConfigFileFromWatch(fileName, files, generation) {
  if (generation !== watchGeneration) return;
  const file = path.basename(String(fileName || ''));
  if (!/[.]json$/i.test(file)) return;
  try {
    const name = normalizeConfigKey(file.slice(0, -5));
    const selected = configFileNameForKey(files, name);
    const targetPath = selected ? path.join(dataConfigPath, selected) : '';
    const content = targetPath ? await readRuntimeConfigContent(targetPath) : undefined;
    if (generation !== watchGeneration) return;
    if (content === undefined) delete configCache[name];
    else {
      configCache[name] = JSON.parse(content);
      // 人工修复并写入有效 JSON 后，热更新应解除只读保护，无需强制重启。
      if (targetPath) protectedRuntimeConfigFiles.delete(path.resolve(targetPath));
    }
  } catch {
    logger.warn(`[crystelf-plugin] 热更新读取失败 ${file}`);
  }
}

// Queue filesystem events behind writes so they cannot publish a partially applied batch.
function watchConfigs() {
  closeWatchers();
  const generation = watchGeneration;
  try {
    const watcher = fs.watch(dataConfigPath, (eventType, filename) => {
      if (generation !== watchGeneration || (filename && !/[.]json$/i.test(String(filename)))) return;
      void queueConfigOperation(async () => {
        if (generation !== watchGeneration) return;
        const files = await listRuntimeConfigFiles();
        const targets = filename ? [filename] : [...new Set([
          ...files, ...Object.keys(configCache).map(key => `${key}.json`),
        ])];
        for (const file of targets) await reloadConfigFileFromWatch(file, files, generation);
      }).catch(() => logger.warn('[crystelf-plugin] 配置热更新目录扫描失败'));
    });
    watcher.on('error', error => logger.warn(`[crystelf-plugin] 配置目录监听失败: ${error}`));
    watchers.push(watcher);
  } catch (error) {
    logger.warn(`[crystelf-plugin] 配置目录监听启动失败: ${error}`);
  }
}

function closeWatchers() {
  watchGeneration += 1;
  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {
      // ignore watcher shutdown errors during smoke-test cleanup
    }
  }
  watchers = [];
}

async function setMultipleUnqueued(configs, options, beforeConfig = configCache) {
  const rawKeys = Object.keys(configs || {});
  assertNoCaseConflictingConfigKeys(rawKeys);
  const entries = rawKeys.map(key => [normalizeConfigKey(key), configs[key]]);
  const beforeFiles = {};
  const afterFiles = {};
  const writtenKeys = [];
  const snapshots = await snapshotRuntimeConfigFiles(entries.map(([key]) => key));
  for (const [key, value] of entries) {
    if (Object.hasOwn(beforeConfig, key)) beforeFiles[key] = cloneConfigValue(beforeConfig[key]);
    afterFiles[key] = cloneConfigValue(value);
  }
  for (const [key, value] of entries) {
    try {
      await writeRuntimeConfigFile(key, value, snapshots.get(key).filePath);
      writtenKeys.push(key);
    } catch (error) {
      logger.error(`[crystelf-plugin] 设置配置失败 ${key}: ${error}`);
      await restoreRuntimeConfigOperations(writtenKeys, snapshots, error);
      throw error;
    }
  }
  // 只有全部文件写入成功后才更新内存缓存，避免运行中看到半套配置。
  for (const [key, value] of entries) configCache[key] = value;
  const historyEntry = await appendConfigHistory(beforeFiles, afterFiles, options);
  return buildConfigWriteResult(historyEntry);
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
        if (value === undefined) {
          const files = await listRuntimeConfigFiles();
          const selectedFile = configFileNameForKey(files, configKey);
          const hadCachedValue = Object.prototype.hasOwnProperty.call(configCache, configKey);
          // 缓存缺失也可能只是启动时读取失败；只要磁盘上还有同名文件，删除契约仍必须生效。
          if (!hadCachedValue && !selectedFile) {
            return buildConfigWriteResult(null);
          }
          const filePath = path.join(dataConfigPath, selectedFile || `${configKey}.json`);
          await deleteRuntimeConfigFile(filePath);
          delete configCache[configKey];
          const historyEntry = hadCachedValue
            ? await appendConfigHistory(beforeFiles, {}, options)
            : null;
          return buildConfigWriteResult(historyEntry);
        }
        await writeRuntimeConfigFile(configKey, value);
        configCache[configKey] = value;
        const historyEntry = await appendConfigHistory(beforeFiles, { [configKey]: cloneConfigValue(value) }, options);
        return buildConfigWriteResult(historyEntry);
      } catch (error) {
        logger.error(`[crystelf-plugin] 设置配置失败 ${configKey}: ${error}`);
        throw error;
      }
    });
  },

  setMultiple(configs, options = {}) {
    return queueConfigOperation(() => setMultipleUnqueued(configs, options));
  },

  updateMultiple(planner, options = {}) {
    return queueConfigOperation(async () => {
      if (typeof planner !== 'function') throw new TypeError('配置更新计划必须是函数');
      const snapshot = await readRuntimeConfigSnapshotFromDisk(dataConfigPath, { allowMissingRoot: true });
      const latest = Object.fromEntries(snapshot.map(({ name, contents }) => {
        try {
          return [name.slice(0, -5), JSON.parse(contents.toString('utf8'))];
        } catch {
          throw new Error(`配置文件不是有效 JSON：${name}`);
        }
      }));
      // The planner runs on this queue; it must not await another queued method.
      const plan = await planner(cloneConfigValue(latest));
      if (!isConfigObject(plan?.files)) throw new TypeError('配置更新计划必须提供 files 对象');
      const writeResult = await setMultipleUnqueued(plan.files, options, latest);
      return { ...writeResult, result: plan.result };
    });
  },

  readRuntimeConfigSnapshot(configDir = dataConfigPath) {
    return queueConfigOperation(() => readRuntimeConfigSnapshotFromDisk(configDir));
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
      const credentialOmitted = [];
      const planned = [];
      for (const [rawKey, snapshot] of Object.entries(entry.files)) {
        const key = normalizeConfigKey(rawKey);
        const pathKey = key.toLowerCase();
        if (seenPaths.has(pathKey) || !isConfigObject(snapshot) || typeof snapshot.beforeExists !== 'boolean') {
          throw new Error(`配置历史快照无效: ${key}`);
        }
        seenPaths.add(pathKey);
        targets.add(key);
        planned.push([key, snapshot]);
      }
      const snapshots = await snapshotRuntimeConfigFiles(targets);
      for (const [key, snapshot] of planned) {
        const { content, hasCaseDuplicates } = snapshots.get(key);
        if (hasCaseDuplicates && !snapshot.beforeExists) {
          throw new Error(`配置名大小写冲突，无法安全删除: ${key}`);
        }
        let current;
        if (content !== undefined) {
          try {
            current = JSON.parse(content);
          } catch {
            throw new Error(`无法读取回滚目标的当前配置: ${key}`);
          }
          beforeFiles[key] = current;
        }
        if (snapshot.beforeExists) {
          const value = restoreConfigSnapshot(
            snapshot.before,
            current,
            undefined,
            undefined,
            credentialConflicts,
            key,
            credentialOmitted,
          );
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
        error.statusCode = 409;
        error.conflicts = credentialConflicts;
        error.details = { conflicts: credentialConflicts, omitted: credentialOmitted };
        throw error;
      }

      const appliedOperations = [];
      try {
        for (const key of targets) {
          const { filePath } = snapshots.get(key);
          if (Object.hasOwn(afterFiles, key)) await writeRuntimeConfigFile(key, afterFiles[key], filePath);
          else await deleteRuntimeConfigFile(filePath);
          appliedOperations.push(key);
        }
      } catch (error) {
        await restoreRuntimeConfigOperations(appliedOperations, snapshots, error);
        throw error;
      }
      // 全部文件成功后才更新缓存。
      for (const key of targets) {
        if (Object.prototype.hasOwnProperty.call(afterFiles, key)) {
          configCache[key] = afterFiles[key];
        } else {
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
        historyPersisted: !rollbackEntry || rollbackEntry.persisted !== false,
        historyWarning: rollbackEntry?.persisted === false
          ? String(rollbackEntry.error || '配置历史记录写入失败')
          : '',
        credentialOmitted,
      };
    });
  },
};

// 供单元测试与其它配置维护入口复用：不暴露 configCache。
export {
  CONFIG_HISTORY_CREDENTIAL_CONFLICT,
  CONFIG_HISTORY_CREDENTIAL_OMITTED,
  containsMaskedConfigSecret,
  hasRealConfigSecret,
  maskConfigHistoryEntry,
  maskConfigSecretSnapshot,
  maskConfigHistoryChanges,
  restoreMaskedConfigSecrets,
  restoreMaskedConfigSecretsWithConflicts,
  isSensitiveConfigKeySegment,
  isSensitiveConfigPath,
  normalizeSensitiveConfigKeySegment,
};

export default configControl;
