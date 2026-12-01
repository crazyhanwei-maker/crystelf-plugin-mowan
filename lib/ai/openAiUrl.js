function normalizePathSuffix(value = '') {
  const suffix = String(value ?? '').trim().replace(/^\/+/, '');
  return suffix ? `/${suffix}` : '';
}

/** Merge an OpenAI-compatible request path without corrupting query strings or fragments. */
export function buildOpenAiCompatibleUrl(baseApi = '', pathSuffix = '') {
  const base = String(baseApi ?? '').trim();
  if (!base) throw new TypeError('OpenAI API 地址不能为空');

  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new TypeError('OpenAI API 地址必须是 http(s) URL');
  }

  const basePath = url.pathname.replace(/\/+$/, '');
  const suffixPath = normalizePathSuffix(pathSuffix);
  const duplicateV1 = /\/v1$/i.test(basePath) && /^\/v1(?:\/|$)/i.test(suffixPath);
  url.pathname = duplicateV1
    ? `${basePath}${suffixPath.slice(3)}`
    : `${basePath}${suffixPath}` || '/';
  return url.toString();
}
