import fs from 'fs';
import path from 'path';

const MD5_PATTERN = /^[a-f0-9]{32}$/i;
// 持久索引只是跨重启去重缓存，必须有上限；否则长期运行会无限增长。
const DEFAULT_MAX_ENTRIES = 10_000;

function normalizeMd5(value = '') {
  const normalized = String(value || '').trim().toLowerCase();
  return MD5_PATTERN.test(normalized) ? normalized : '';
}

export function createPersistentMd5Store(options = {}) {
  const filePath = String(options.filePath || '').trim();
  const logger = options.logger || globalThis.logger || console;
  const fsApi = options.fs || fs;
  const pathApi = options.path || path;
  const maxEntries = Math.max(1, Math.floor(Number(options.maxEntries) || DEFAULT_MAX_ENTRIES));
  const hashes = new Set();
  let loaded = false;

  function rewriteIndex() {
    if (!filePath) return;
    const tempFile = `${filePath}.${process.pid}.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    const content = Array.from(hashes)
      .map(md5 => JSON.stringify({ md5, firstSeenAt: new Date().toISOString() }))
      .join('\n');
    try {
      fsApi.mkdirSync(pathApi.dirname(filePath), { recursive: true });
      fsApi.writeFileSync(tempFile, content ? `${content}\n` : '', { encoding: 'utf8', mode: 0o600 });
      fsApi.renameSync(tempFile, filePath);
    } catch (error) {
      try { fsApi.unlinkSync(tempFile); } catch { /* Best-effort temp cleanup. */ }
      throw error;
    }
  }

  function trimToLimit() {
    let removed = 0;
    while (hashes.size > maxEntries) {
      const oldest = hashes.values().next().value;
      if (!oldest) break;
      hashes.delete(oldest);
      removed += 1;
    }
    if (removed > 0) {
      try {
        rewriteIndex();
      } catch (error) {
        logger.warn?.(`[image-monitor] 重写持久化 MD5 索引失败: ${error.message}`);
      }
    }
    return removed;
  }

  function load() {
    if (loaded) return;
    loaded = true;
    if (!filePath || !fsApi.existsSync(filePath)) return;
    try {
      const lines = fsApi.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          const md5 = normalizeMd5(typeof parsed === 'string' ? parsed : parsed?.md5);
          if (md5) hashes.add(md5);
        } catch {
          const md5 = normalizeMd5(line);
          if (md5) hashes.add(md5);
        }
      }
      trimToLimit();
    } catch (error) {
      logger.warn?.(`[image-monitor] 读取持久化 MD5 索引失败: ${error.message}`);
    }
  }

  function has(value = '') {
    load();
    const md5 = normalizeMd5(value);
    return Boolean(md5 && hashes.has(md5));
  }

  function add(value = '') {
    load();
    const md5 = normalizeMd5(value);
    if (!md5 || hashes.has(md5) || !filePath) return false;
    try {
      fsApi.mkdirSync(pathApi.dirname(filePath), { recursive: true });
      fsApi.appendFileSync(filePath, `${JSON.stringify({
        md5,
        firstSeenAt: new Date().toISOString(),
      })}\n`, 'utf8');
      hashes.add(md5);
      trimToLimit();
      return true;
    } catch (error) {
      logger.warn?.(`[image-monitor] 写入持久化 MD5 索引失败: ${error.message}`);
      return false;
    }
  }

  function size() {
    load();
    return hashes.size;
  }

  return { add, has, load, size };
}

export { normalizeMd5 };
