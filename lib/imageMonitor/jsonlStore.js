import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// JSONL 是长期追加日志：必须有硬上限，否则控制台每次全量读取会随运行时间
// 线性变慢并最终耗尽内存。超过上限时保留最近若干行，旧数据由用户自行归档。
export const DEFAULT_JSONL_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_JSONL_KEEP_LINES = 20000;

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function readTailText(filePath, maxBytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const bytes = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (bytes <= 0) break;
      offset += bytes;
    }
    let text = buffer.toString('utf8', 0, offset);
    // 从文件中段开始时首行可能是半行，丢弃到第一个换行之后。
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline >= 0 ? text.slice(newline + 1) : '';
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function splitLines(text = '') {
  return String(text || '').split(/\r?\n/).filter(line => line.trim());
}

export function readJsonLinesFile(filePath, options = {}) {
  const strict = options.strict === true;
  const maxBytes = Math.max(1, Number(options.maxBytes) || DEFAULT_JSONL_MAX_BYTES);
  const maxLines = Math.max(1, Math.floor(Number(options.maxLines) || DEFAULT_JSONL_KEEP_LINES));
  try {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      // 严格模式不能把 EACCES/EBUSY 误当成“日志不存在”后覆盖写空。
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const text = stat.size > maxBytes
      ? readTailText(filePath, maxBytes)
      : fs.readFileSync(filePath, 'utf8');
    const lines = splitLines(text).slice(-maxLines);
    const entries = [];
    for (let index = 0; index < lines.length; index += 1) {
      try {
        entries.push({ ...JSON.parse(lines[index]), __line: index + 1 });
      } catch (error) {
        // 重写类操作必须启用 strict：静默跳过损坏行会在整文件覆盖时永久丢数据。
        if (strict) {
          throw Object.assign(new Error(`JSONL 第 ${index + 1} 行不是有效 JSON`), {
            code: 'JSONL_PARSE_FAILED',
            line: index + 1,
            cause: error,
          });
        }
      }
    }
    return entries;
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

function writeLinesAtomic(filePath, lines) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tempFile = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tempFile, 'wx', 0o600);
    fs.writeFileSync(fd, lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempFile, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Preserve the original write error. */ }
    }
    try { fs.unlinkSync(tempFile); } catch { /* Best-effort temp cleanup. */ }
    throw error;
  }
}

export function compactJsonLinesFile(filePath, options = {}) {
  const maxBytes = Math.max(1, Number(options.maxBytes) || DEFAULT_JSONL_MAX_BYTES);
  const keepLines = Math.max(1, Math.floor(Number(options.keepLines) || DEFAULT_JSONL_KEEP_LINES));
  if (!fs.existsSync(filePath)) return false;
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) return false;
  const lines = splitLines(readTailText(filePath, maxBytes)).slice(-keepLines);
  writeLinesAtomic(filePath, lines);
  return true;
}

export function appendJsonLineFile(filePath, payload, options = {}) {
  ensureDir(path.dirname(filePath));
  const line = `${JSON.stringify(payload, null, 0)}\n`;
  const maxBytes = Math.max(1, Number(options.maxBytes) || DEFAULT_JSONL_MAX_BYTES);
  try {
    const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
    if (stat && stat.size + Buffer.byteLength(line) > maxBytes) {
      compactJsonLinesFile(filePath, { maxBytes, keepLines: options.keepLines });
    }
  } catch {
    // 压缩失败不应阻止本条日志；下一次追加会再次尝试。
  }
  fs.appendFileSync(filePath, line, 'utf8');
}
