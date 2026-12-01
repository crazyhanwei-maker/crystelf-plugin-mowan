import {
  assertSafeRedirectProtocol,
  decodeResponseBuffer,
  requestPinnedUrl,
  resolveSafeRemoteUrl,
  SafeRemoteUrlError,
} from '../net/safeRemoteUrl.js';

function createHttpErrorFallback(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

const SAFE_URL_ERROR_CODES = {
  REMOTE_URL_INVALID: 'IMAGE_PROXY_INVALID_URL',
  REMOTE_URL_INVALID_PROTOCOL: 'IMAGE_PROXY_INVALID_PROTOCOL',
  REMOTE_URL_INVALID_CREDENTIALS: 'IMAGE_PROXY_INVALID_CREDENTIALS',
  REMOTE_URL_MISSING_HOST: 'IMAGE_PROXY_MISSING_HOST',
  REMOTE_URL_PRIVATE_TARGET: 'IMAGE_PROXY_PRIVATE_TARGET',
  REMOTE_URL_DNS_LOOKUP_FAILED: 'IMAGE_PROXY_DNS_LOOKUP_FAILED',
  REMOTE_URL_BAD_REDIRECT: 'IMAGE_PROXY_BAD_REDIRECT',
  REMOTE_URL_TOO_MANY_REDIRECTS: 'IMAGE_PROXY_TOO_MANY_REDIRECTS',
  REMOTE_URL_TOO_LARGE: 'IMAGE_PROXY_TOO_LARGE',
  REMOTE_URL_DECODE_FAILED: 'IMAGE_PROXY_DECODE_FAILED',
  REMOTE_URL_TIMEOUT: 'IMAGE_PROXY_TIMEOUT',
};

function toImageProxyError(error, createHttpError) {
  if (error instanceof SafeRemoteUrlError) {
    const code = SAFE_URL_ERROR_CODES[error.code] || 'IMAGE_PROXY_FETCH_FAILED';
    return createHttpError(error.statusCode || 502, error.message, code);
  }
  return error;
}

function buildImageProxyHeaders(targetUrl) {
  let referer = targetUrl;
  let origin = '';
  try {
    const parsed = new URL(targetUrl);
    referer = `${parsed.origin}/`;
    origin = parsed.origin;
  } catch {
    // Ignore invalid URLs and fall back to the original target string.
  }
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
    Accept: 'image/avif,image/webp,image/apng,image/png,image/jpeg,image/gif,image/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: referer,
    ...(origin ? { Origin: origin } : {}),
  };
}

function isRedirectResponseStatusSafe(statusCode = 0) {
  return [301, 302, 303, 307, 308].includes(Number(statusCode || 0));
}

export function createRemoteImageProxy(options = {}) {
  const createHttpError = typeof options.createHttpError === 'function' ? options.createHttpError : createHttpErrorFallback;
  const timeoutMs = Number(options.timeoutMs || 10000);
  const maxBytes = Number(options.maxBytes || 15 * 1024 * 1024);
  const maxRedirects = Number(options.maxRedirects || 3);

  async function resolveTarget(targetUrl, signal = undefined) {
    try {
      return await resolveSafeRemoteUrl(targetUrl, { protocols: ['http:', 'https:'], signal });
    } catch (error) {
      throw toImageProxyError(error, createHttpError);
    }
  }

  async function assertSafeTarget(targetUrl) {
    return (await resolveTarget(targetUrl, AbortSignal.timeout(timeoutMs))).url;
  }

  function normalizeFetchError(error) {
    // 解码/大小超限也来自 SafeRemoteUrlError，必须统一映射成图片代理错误码，
    // 否则正常流式路径会泄漏 REMOTE_URL_* 内部错误码。
    if (error instanceof SafeRemoteUrlError) {
      return toImageProxyError(error, createHttpError);
    }
    if (error?.statusCode) {
      return error;
    }
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return createHttpError(504, 'Remote image request timed out.', 'IMAGE_PROXY_TIMEOUT');
    }
    return createHttpError(502, 'Failed to fetch remote image.', 'IMAGE_PROXY_FETCH_FAILED');
  }

  async function closeResponseBody(response) {
    if (!response?.body || typeof response.body.cancel !== 'function') {
      return;
    }
    try {
      await response.body.cancel();
    } catch {
      // Ignore cancellation failures after the response has already completed.
    }
  }

  async function fetchResponse(targetUrl) {
    let currentUrl = String(targetUrl || '').trim();

    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
      // DNS 与请求共用同一个超时，避免解析阶段绕过 timeoutMs。
      const signal = AbortSignal.timeout(timeoutMs);
      let current;
      try {
        current = await resolveTarget(currentUrl, signal);
        const { response } = await requestPinnedUrl(current.url, current.addresses, {
          timeoutMs,
          headers: buildImageProxyHeaders(current.url),
          signal,
        });
        if (!isRedirectResponseStatusSafe(response.status)) {
          return { response, finalUrl: current.url };
        }
        await closeResponseBody(response);
        if (redirectCount >= maxRedirects) {
          throw createHttpError(502, 'Remote image redirected too many times.', 'IMAGE_PROXY_TOO_MANY_REDIRECTS');
        }
        const location = String(response.headers.get('location') || '').trim();
        if (!location) {
          throw createHttpError(502, 'Remote image redirect is missing a location header.', 'IMAGE_PROXY_BAD_REDIRECT');
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, current.url).toString();
          assertSafeRedirectProtocol(current.url, nextUrl);
        } catch (error) {
          if (error?.code === 'REMOTE_URL_INSECURE_REDIRECT') {
            throw createHttpError(502, 'Remote image cannot downgrade HTTPS to HTTP.', 'IMAGE_PROXY_INSECURE_REDIRECT');
          }
          throw createHttpError(502, 'Remote image returned an invalid redirect target.', 'IMAGE_PROXY_BAD_REDIRECT');
        }
        currentUrl = nextUrl;
      } catch (error) {
        throw normalizeFetchError(error);
      }
    }

    throw createHttpError(502, 'Remote image redirected too many times.', 'IMAGE_PROXY_TOO_MANY_REDIRECTS');
  }

  async function readBuffer(response) {
    if (!response?.body || typeof response.body.getReader !== 'function') {
      try {
        const arrayBuffer = await response.arrayBuffer();
        const buffer = decodeResponseBuffer(Buffer.from(arrayBuffer), response, maxBytes);
        if (buffer.length > maxBytes) {
          throw createHttpError(413, `Remote image exceeds ${Math.round(maxBytes / 1024 / 1024)}MB limit.`, 'IMAGE_PROXY_TOO_LARGE');
        }
        return buffer;
      } catch (error) {
        throw normalizeFetchError(error);
      }
    }

    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    let buffer;

    try {
      let reading = true;
      while (reading) {
        const { done, value } = await reader.read();
        if (done) {
          reading = false;
          continue;
        }
        const chunk = Buffer.from(value);
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation errors after enforcing the size limit.
          }
          throw createHttpError(413, `Remote image exceeds ${Math.round(maxBytes / 1024 / 1024)}MB limit.`, 'IMAGE_PROXY_TOO_LARGE');
        }
        chunks.push(chunk);
      }
      buffer = decodeResponseBuffer(Buffer.concat(chunks, totalBytes), response, maxBytes);
    } catch (error) {
      throw normalizeFetchError(error);
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore release failures from already-closed streams.
      }
    }

    if (buffer.length > maxBytes) {
      throw createHttpError(413, `Remote image exceeds ${Math.round(maxBytes / 1024 / 1024)}MB limit.`, 'IMAGE_PROXY_TOO_LARGE');
    }
    return buffer;
  }

  async function proxyImage(targetUrl) {
    const { response } = await fetchResponse(targetUrl);
    if (!response.ok) {
      await closeResponseBody(response);
      throw createHttpError(
        response.status >= 400 && response.status < 500 ? response.status : 502,
        `Remote image request failed with HTTP ${response.status}.`,
        'IMAGE_PROXY_BAD_STATUS',
      );
    }
    // 先校验类型再读 body：非图片响应不能先占用最多 maxBytes 的内存。
    let contentType;
    try {
      contentType = normalizeImageContentType(response.headers.get('content-type') || 'application/octet-stream');
    } catch (error) {
      await closeResponseBody(response);
      throw error;
    }
    return {
      buffer: await readBuffer(response),
      contentType,
    };
  }

  function normalizeImageContentType(contentType = '') {
    const normalized = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (!normalized.startsWith('image/')) {
      throw createHttpError(415, 'Remote image URL did not return image content.', 'IMAGE_PROXY_INVALID_CONTENT_TYPE');
    }
    // SVG 同源返回时可直接执行脚本；图片代理只允许栅格格式。
    if (['image/svg', 'image/svg+xml'].includes(normalized)) {
      throw createHttpError(415, 'SVG images are not allowed through the image proxy.', 'IMAGE_PROXY_UNSAFE_CONTENT_TYPE');
    }
    return normalized || 'application/octet-stream';
  }

  return {
    assertSafeTarget,
    fetchResponse,
    proxyImage,
    normalizeImageContentType,
  };
}
