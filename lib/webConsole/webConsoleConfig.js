import { isIP } from 'node:net';
import { buildOpenAiCompatibleUrl as buildOpenAiCompatibleUrlImpl } from '../ai/openAiUrl.js';

function normalizeFiniteNumber(value, fallback, min = -Infinity, max = Infinity, integer = false) {
  let number;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    number = Number(value);
  } else {
    return fallback;
  }
  if (!Number.isFinite(number)) return fallback;
  const clamped = Math.min(max, Math.max(min, number));
  return integer ? Math.trunc(clamped) : clamped;
}

export function buildOpenAiCompatibleUrl(baseApi = '', pathSuffix = '') {
  return buildOpenAiCompatibleUrlImpl(baseApi, pathSuffix);
}

export function getPricingConfig(allConfigs = {}) {
  return allConfigs?.coreConfig?.usageControl
    ? {
        enabled: allConfigs.coreConfig.usageControl.pricingEnabled !== false,
        currencySymbol: allConfigs.coreConfig.usageControl.currencySymbol || '$',
        promptPricePer1M: normalizeFiniteNumber(allConfigs.coreConfig.usageControl.promptPricePer1M, 0, 0),
        completionPricePer1M: normalizeFiniteNumber(allConfigs.coreConfig.usageControl.completionPricePer1M, 0, 0),
        modelPricing: allConfigs.coreConfig.usageControl.modelPricing || '',
      }
    : {};
}

export function normalizeWebConsoleHost(value = '', fallback = '0.0.0.0') {
  let host = String(value || '').trim();
  if (!host) return fallback;
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1).trim();
  }
  return host || fallback;
}

export function normalizeWebConsoleIpAddress(value = '') {
  let address = String(value || '').trim();
  if (address.startsWith('[') && address.endsWith(']')) {
    address = address.slice(1, -1).trim();
  }
  address = address.toLowerCase();
  if (isIP(address) !== 6) return address;

  // URL parsing canonicalizes compressed/expanded IPv6. Convert mapped IPv6
  // to dotted IPv4 so a socket reported as ::ffff:127.0.0.1 and a proxy/config
  // reported as 127.0.0.1 share one identity and rate-limit bucket.
  try {
    address = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return address;
  }
  const mapped = address.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!mapped) return address;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function normalizeWebConsoleTrustedProxies(value = []) {
  const entries = Array.isArray(value)
    ? value
    : String(value || '').split(',');
  const proxies = [];
  for (const entry of entries) {
    const address = normalizeWebConsoleIpAddress(entry);
    if (!isIP(address)) continue;
    if (!proxies.includes(address)) proxies.push(address);
  }
  return proxies;
}

export function formatWebConsoleHostForUrl(value = '') {
  const host = normalizeWebConsoleHost(value);
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::') return '[::1]';
  if (host.includes(':')) return `[${host}]`;
  return host;
}

export function buildWebConsoleConfig(config = {}, options = {}) {
  const getBackgroundSourceUrl = typeof options.getBackgroundSourceUrl === 'function'
    ? options.getBackgroundSourceUrl
    : (() => '');

  return {
    enabled: config.webConsole !== false,
    authToken: String(config.webConsoleToken || '').trim(),
    readOnly: config.webConsoleReadOnly === true,
    host: normalizeWebConsoleHost(config.webConsoleHost || '0.0.0.0'),
    publicUrl: String(config.webConsolePublicUrl || '').trim(),
    webConsoleTrustedProxies: normalizeWebConsoleTrustedProxies(config.webConsoleTrustedProxies),
    port: normalizeFiniteNumber(config.webConsolePort, 27891, 1, 65535, true),
    portAutoIncrement: config.webConsolePortAutoIncrement === true,
    pageSize: normalizeFiniteNumber(config.webConsolePageSize, 20, 1, 100, true),
    maxPageSize: normalizeFiniteNumber(config.webConsoleMaxPageSize, 100, 1, 500, true),
    exposeLogs: config.webConsoleExposeLogs !== false,
    logTailLength: normalizeFiniteNumber(config.webConsoleLogTailLength, 12000, 1000, 200000, true),
    maskSensitiveConfig: config.webConsoleMaskSensitiveConfig !== false,
    profileRecentMessagesLimit: normalizeFiniteNumber(config.webConsoleProfileRecentMessagesLimit, 20, 0, 100, true),
    affinityHistoryLimit: normalizeFiniteNumber(config.webConsoleAffinityHistoryLimit, 50, 1, 500, true),
    backgroundSourceUrl: getBackgroundSourceUrl(),
  };
}

export function getWebConsoleDisplayUrl(config = {}) {
  const host = formatWebConsoleHostForUrl(config.host || '0.0.0.0');
  const port = Number(config.port) || 27891;
  return `http://${host}:${port}/`;
}

export function createPaginator(options = {}) {
  const getMaxPageSize = typeof options.getMaxPageSize === 'function'
    ? options.getMaxPageSize
    : (() => 100);

  function paginateItems(items = [], page = 1, pageSize = 20) {
    const list = Array.isArray(items) ? items : [];
    const configuredMaxPageSize = Number(getMaxPageSize());
    const maxPageSize = Number.isFinite(configuredMaxPageSize) && configuredMaxPageSize >= 1
      ? Math.floor(configuredMaxPageSize)
      : 100;
    const requestedPage = Number(page);
    const requestedPageSize = Number(pageSize);
    // 非数字查询参数不能经 Number 变成 NaN：slice(NaN, NaN) 会返回空列表，
    // 序列化后 page/pageSize 还会变成 null。
    const safePage = Number.isFinite(requestedPage) && requestedPage >= 1
      ? Math.floor(requestedPage)
      : 1;
    const safePageSize = Number.isFinite(requestedPageSize) && requestedPageSize >= 1
      ? Math.min(maxPageSize, Math.floor(requestedPageSize))
      : Math.min(maxPageSize, 20);
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const start = (safePage - 1) * safePageSize;
    return {
      page: safePage,
      pageSize: safePageSize,
      total,
      totalPages,
      items: list.slice(start, start + safePageSize),
    };
  }

  return {
    paginateItems,
  };
}
