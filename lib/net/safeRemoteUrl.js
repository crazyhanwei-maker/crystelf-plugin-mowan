import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

// 这些地址段不是普通公网命中目标：loopback、私网、链路本地、云元数据、
// 组播/保留段都可能把服务端请求引向本机或内网。
const BLOCKED_IPV4_CIDRS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

export class SafeRemoteUrlError extends Error {
  constructor(message, code = 'REMOTE_URL_INVALID', statusCode = 400) {
    super(message);
    this.name = 'SafeRemoteUrlError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function parseIpv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    value = (value << 8) + num;
  }
  return value >>> 0;
}

function isIpv4InCidr(ip, base, prefix) {
  const ipValue = parseIpv4ToInt(ip);
  const baseValue = parseIpv4ToInt(base);
  if (ipValue === null || baseValue === null) return false;
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return (ipValue & mask) === (baseValue & mask);
}

function expandIpv6(ip = '') {
  const raw = String(ip || '').trim().toLowerCase().split('%')[0];
  if (net.isIP(raw) !== 6) return null;
  let text = raw;
  let ipv4Tail = null;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const parsed = parseIpv4ToInt(tail);
    if (parsed === null) return null;
    ipv4Tail = [parsed >>> 24, (parsed >>> 16) & 255, (parsed >>> 8) & 255, parsed & 255];
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const [left, right] = text.split('::');
  const leftParts = left ? left.split(':').filter(Boolean) : [];
  const rightParts = right ? right.split(':').filter(Boolean) : [];
  const missing = 8 - leftParts.length - rightParts.length;
  if (missing < 0 || (text.includes('::') && missing === 0)) return null;
  const parts = [...leftParts, ...Array(missing).fill('0'), ...rightParts];
  if (parts.length !== 8) return null;
  const bytes = [];
  for (const part of parts) {
    const value = Number.parseInt(part, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
    bytes.push(value >> 8, value & 255);
  }
  if (ipv4Tail) {
    bytes[12] = ipv4Tail[0];
    bytes[13] = ipv4Tail[1];
    bytes[14] = ipv4Tail[2];
    bytes[15] = ipv4Tail[3];
  }
  return bytes;
}

function isBlockedIpv6(raw = '') {
  const bytes = expandIpv6(raw);
  if (!bytes) return false;
  if (bytes.every(byte => byte === 0)) return true; // ::
  if (bytes.slice(0, 15).every(byte => byte === 0) && bytes[15] === 1) return true; // ::1
  // IPv4-compatible ::/96（已废弃但仍可能被部分栈解释为 IPv4）：
  // ::127.0.0.1、::169.254.169.254 等必须按内嵌 IPv4 处理。
  if (bytes.slice(0, 12).every(byte => byte === 0)) return true;
  // IPv4-mapped ::ffff:0:0/96：按内嵌 IPv4 判断。
  if (bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isBlockedIpAddress(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }
  // IPv4-translated ::ffff:0:0/96（RFC 2765，80 位零 + ffff + 16 位零）：
  // ::ffff:0:127.0.0.1 这类地址同样必须按内嵌 IPv4 判断。
  if (bytes.slice(0, 8).every(byte => byte === 0)
    && bytes[8] === 0xff && bytes[9] === 0xff
    && bytes[10] === 0 && bytes[11] === 0) {
    return isBlockedIpAddress(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }
  // NAT64 64:ff9b::/96 及本地 NAT64 64:ff9b:1::/48。
  if (bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    return true;
  }
  // 6to4 2002::/16：内嵌 IPv4 可指向私网/元数据地址。
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true;
  // Teredo 2001:0000::/32。
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) return true;
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 ULA
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  return false;
}

export function isBlockedIpAddress(value = '') {
  const normalized = String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ipType = net.isIP(normalized);
  if (ipType === 4) {
    return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => isIpv4InCidr(normalized, base, prefix));
  }
  if (ipType === 6) return isBlockedIpv6(normalized);
  return false;
}

export function isBlockedHostname(value = '') {
  const normalized = String(value || '').trim().toLowerCase().replace(/\.$/, '');
  if (!normalized) return true;
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  if (normalized.endsWith('.localhost') || normalized.endsWith('.local') || normalized.endsWith('.internal')) {
    return true;
  }
  return false;
}

export function assertSafeRedirectProtocol(fromUrl = '', toUrl = '') {
  try {
    if (new URL(String(fromUrl)).protocol === 'https:' && new URL(String(toUrl)).protocol !== 'https:') {
      throw new SafeRemoteUrlError('Remote request cannot downgrade HTTPS to HTTP.', 'REMOTE_URL_INSECURE_REDIRECT', 502);
    }
  } catch (error) {
    if (error instanceof SafeRemoteUrlError) throw error;
    throw new SafeRemoteUrlError('Remote redirect target is invalid.', 'REMOTE_URL_BAD_REDIRECT', 502);
  }
}

function normalizeAddressRecord(record) {
  const address = String(record?.address || '').trim();
  const family = Number(record?.family || net.isIP(address));
  return address && (family === 4 || family === 6) ? { address, family } : null;
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new SafeRemoteUrlError('Remote request timed out.', 'REMOTE_URL_TIMEOUT', 504));
  }
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        reject(new SafeRemoteUrlError('Remote request timed out.', 'REMOTE_URL_TIMEOUT', 504));
      }, { once: true });
    }),
  ]);
}

export async function resolveSafeRemoteUrl(targetUrl, options = {}) {
  const protocols = Array.isArray(options.protocols) ? options.protocols : ['http:', 'https:'];
  const lookup = typeof options.lookup === 'function' ? options.lookup : dns.lookup;
  const signal = options.signal;
  let parsed;
  try {
    parsed = new URL(String(targetUrl || '').trim());
  } catch {
    throw new SafeRemoteUrlError('Invalid remote URL.', 'REMOTE_URL_INVALID', 400);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new SafeRemoteUrlError('Only http/https remote URLs are allowed.', 'REMOTE_URL_INVALID_PROTOCOL', 400);
  }
  if (parsed.username || parsed.password) {
    throw new SafeRemoteUrlError('Remote URL credentials are not allowed.', 'REMOTE_URL_INVALID_CREDENTIALS', 400);
  }
  const hostname = String(parsed.hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new SafeRemoteUrlError('Missing remote URL host.', 'REMOTE_URL_MISSING_HOST', 400);
  }
  if (isBlockedHostname(hostname) || isBlockedIpAddress(hostname)) {
    throw new SafeRemoteUrlError('Refusing to access local or private network URL.', 'REMOTE_URL_PRIVATE_TARGET', 403);
  }

  let records;
  if (net.isIP(hostname)) {
    records = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    try {
      records = await raceWithAbort(
        Promise.resolve().then(() => lookup(hostname, { all: true, verbatim: true })),
        signal,
      );
    } catch (error) {
      if (error instanceof SafeRemoteUrlError) throw error;
      throw new SafeRemoteUrlError('Failed to resolve remote host.', 'REMOTE_URL_DNS_LOOKUP_FAILED', 502);
    }
  }
  const addresses = (Array.isArray(records) ? records : [records]).map(normalizeAddressRecord).filter(Boolean);
  if (addresses.length === 0) {
    throw new SafeRemoteUrlError('Failed to resolve remote host.', 'REMOTE_URL_DNS_LOOKUP_FAILED', 502);
  }
  // 保守策略：任一解析结果落入私网就拒绝，避免 DNS 轮询/多 A 记录绕过。
  if (addresses.some(record => isBlockedIpAddress(record.address))) {
    throw new SafeRemoteUrlError('Refusing to access local or private network URL.', 'REMOTE_URL_PRIVATE_TARGET', 403);
  }
  return {
    url: parsed.toString(),
    parsed,
    hostname,
    addresses,
  };
}

function buildHeaders(headers = {}) {
  const result = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value !== undefined && value !== null) result[key] = String(value);
  }
  // 图片服务通常不压缩；固定 identity 避免把 gzip 字节当成图片内容。
  if (!Object.keys(result).some(key => key.toLowerCase() === 'accept-encoding')) {
    result['Accept-Encoding'] = 'identity';
  }
  return result;
}

export function createPinnedLookup(addresses) {
  return (hostname, options, callback) => {
    if (!Array.isArray(addresses) || addresses.length === 0) {
      callback(Object.assign(new Error('No validated address for remote host.'), { code: 'ENOTFOUND' }));
      return;
    }
    if (options?.all) {
      callback(null, addresses.map(record => ({ address: record.address, family: record.family })));
      return;
    }
    const first = addresses[0];
    callback(null, first.address, first.family);
  };
}

// 使用已校验并固定下来的 DNS 地址发起请求，避免校验后 fetch 重新解析造成
// DNS rebinding。返回标准 Response，调用方可以继续使用 headers/getReader()。
export function requestPinnedUrl(targetUrl, addresses, options = {}) {
  const parsed = new URL(targetUrl);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const transport = parsed.protocol === 'https:' ? https : http;
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 10000);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = transport.request({
      protocol: parsed.protocol,
      hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: options.method || 'GET',
      headers: buildHeaders(options.headers),
      lookup: createPinnedLookup(addresses),
      servername: hostname,
      agent: false,
      signal: options.signal,
    }, response => {
      if (settled) {
        response.destroy();
        return;
      }
      const status = response.statusCode || 502;
      if (status < 200 || status > 599) {
        response.destroy();
        fail(Object.assign(new Error(`Unexpected HTTP status ${status}`), {
          code: 'ERR_HTTP_INVALID_STATUS',
          name: 'HTTPStatusError',
        }));
        return;
      }
      settled = true;
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers || {})) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, String(item));
        } else if (value !== undefined) {
          headers.set(key, String(value));
        }
      }
      const nullBodyStatus = [204, 205, 304].includes(status);
      resolve({
        response: new Response(nullBodyStatus ? null : Readable.toWeb(response), {
          status,
          statusText: response.statusMessage || '',
          headers,
        }),
        finalUrl: targetUrl,
      });
    });
    request.setTimeout(timeoutMs, () => {
      const error = new Error('Remote request timed out.');
      error.name = 'TimeoutError';
      request.destroy(error);
    });
    request.on('error', fail);
    request.end();
  });
}

export function decodeResponseBuffer(buffer, response, maxBytes) {
  const limit = Math.max(1, Number(maxBytes) || 0);
  const rawEncoding = String(response?.headers?.get?.('content-encoding') || '').trim().toLowerCase();
  if (!rawEncoding || rawEncoding === 'identity') return buffer;
  // Content-Encoding 可以叠加，按相反顺序解码。
  const encodings = rawEncoding.split(',').map(item => item.trim()).filter(Boolean).reverse();
  let decoded = buffer;
  for (const encoding of encodings) {
    try {
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        decoded = zlib.gunzipSync(decoded, { maxOutputLength: limit + 1 });
      } else if (encoding === 'deflate') {
        try {
          decoded = zlib.inflateSync(decoded, { maxOutputLength: limit + 1 });
        } catch (error) {
          if (error?.code === 'ERR_BUFFER_TOO_LARGE' || error?.code === 'ERR_OUT_OF_RANGE') throw error;
          decoded = zlib.inflateRawSync(decoded, { maxOutputLength: limit + 1 });
        }
      } else if (encoding === 'br') {
        decoded = zlib.brotliDecompressSync(decoded, { maxOutputLength: limit + 1 });
      } else {
        throw new SafeRemoteUrlError(
          `Unsupported remote content encoding: ${encoding}`,
          'REMOTE_URL_DECODE_FAILED',
          502,
        );
      }
    } catch (error) {
      if (error instanceof SafeRemoteUrlError) throw error;
      if (error?.code === 'ERR_BUFFER_TOO_LARGE' || error?.code === 'ERR_OUT_OF_RANGE') {
        throw new SafeRemoteUrlError('Remote response exceeds size limit.', 'REMOTE_URL_TOO_LARGE', 413);
      }
      throw new SafeRemoteUrlError('Failed to decode remote response.', 'REMOTE_URL_DECODE_FAILED', 502);
    }
    if (decoded.length > limit) {
      throw new SafeRemoteUrlError('Remote response exceeds size limit.', 'REMOTE_URL_TOO_LARGE', 413);
    }
  }
  return decoded;
}

export async function readResponseBuffer(response, maxBytes) {
  const limit = Math.max(1, Number(maxBytes) || 0);
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const buffer = decodeResponseBuffer(Buffer.from(await response.arrayBuffer()), response, limit);
    if (buffer.length > limit) {
      throw new SafeRemoteUrlError('Remote response exceeds size limit.', 'REMOTE_URL_TOO_LARGE', 413);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      totalBytes += chunk.length;
      if (totalBytes > limit) {
        await reader.cancel().catch(() => {});
        throw new SafeRemoteUrlError('Remote response exceeds size limit.', 'REMOTE_URL_TOO_LARGE', 413);
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock?.(); } catch { /* ignore */ }
  }
  const buffer = decodeResponseBuffer(Buffer.concat(chunks, totalBytes), response, limit);
  if (buffer.length > limit) {
    throw new SafeRemoteUrlError('Remote response exceeds size limit.', 'REMOTE_URL_TOO_LARGE', 413);
  }
  return buffer;
}

// 图片监控专用的安全下载：手动逐跳处理重定向，每一跳都重新解析并固定地址。
export async function downloadSafeRemoteImage(targetUrl, options = {}) {
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 15000);
  const maxBytes = Math.max(1, Number(options.maxBytes) || 10 * 1024 * 1024);
  const maxRedirects = Math.max(0, Number(options.maxRedirects ?? 3) || 0);
  const headers = options.headers || {};
  const lookup = options.lookup;
  let current = String(targetUrl || '').trim();

  if (/^data:image\//i.test(current)) {
    const match = current.match(/^data:(image\/[a-z0-9.+-]+)?(;base64)?,([\s\S]*)$/i);
    if (!match) {
      throw new SafeRemoteUrlError('Invalid image data URL.', 'REMOTE_URL_INVALID', 400);
    }
    // 先按编码长度粗筛，避免在解码/解码 URI 阶段就先分配超大内存。
    if (match[3].length > maxBytes * 4) {
      throw new SafeRemoteUrlError('Image data URL is too large.', 'REMOTE_URL_TOO_LARGE', 413);
    }
    const payload = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'utf8');
    if (payload.length === 0 || payload.length > maxBytes) {
      throw new SafeRemoteUrlError('Image data URL is empty or too large.', 'REMOTE_URL_TOO_LARGE', 413);
    }
    return { buffer: payload, contentType: match[1] || 'image/*', finalUrl: '' };
  }

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    const signal = AbortSignal.timeout(timeoutMs);
    const timeoutError = () => {
      const error = new Error('Remote image request timed out.');
      error.name = 'TimeoutError';
      return error;
    };
    const timeoutPromise = new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(timeoutError());
        return;
      }
      signal.addEventListener('abort', () => reject(timeoutError()), { once: true });
    });
    const resolved = await Promise.race([
      resolveSafeRemoteUrl(current, { lookup, signal }),
      timeoutPromise,
    ]);
    const { response, finalUrl } = await requestPinnedUrl(resolved.url, resolved.addresses, {
      timeoutMs,
      headers,
      signal,
    });
    if (isRedirectStatus(response.status)) {
      await response.body?.cancel?.().catch(() => {});
      if (redirectCount >= maxRedirects) {
        throw new SafeRemoteUrlError('Remote image redirected too many times.', 'REMOTE_URL_TOO_MANY_REDIRECTS', 502);
      }
      const location = String(response.headers.get('location') || '').trim();
      if (!location) {
        throw new SafeRemoteUrlError('Remote image redirect is missing a location header.', 'REMOTE_URL_BAD_REDIRECT', 502);
      }
      try {
        const nextUrl = new URL(location, finalUrl).toString();
        assertSafeRedirectProtocol(current, nextUrl);
        current = nextUrl;
      } catch (error) {
        if (error instanceof SafeRemoteUrlError) throw error;
        throw new SafeRemoteUrlError('Remote image returned an invalid redirect target.', 'REMOTE_URL_BAD_REDIRECT', 502);
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new SafeRemoteUrlError(
        `Remote image request failed with HTTP ${response.status}.`,
        'REMOTE_URL_BAD_STATUS',
        response.status >= 400 && response.status < 500 ? response.status : 502,
      );
    }
    const buffer = await readResponseBuffer(response, maxBytes);
    return {
      buffer,
      contentType: String(response.headers.get('content-type') || 'application/octet-stream'),
      finalUrl,
    };
  }
  throw new SafeRemoteUrlError('Remote image redirected too many times.', 'REMOTE_URL_TOO_MANY_REDIRECTS', 502);
}

function isRedirectStatus(status) {
  return [301, 302, 303, 307, 308].includes(Number(status || 0));
}
