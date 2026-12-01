import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_MAX_ENTRIES = 5000;
let defaultStore = null;

export function configureDefaultSessionRevocationStore(store) {
  const previous = defaultStore;
  defaultStore = store || null;
  return previous;
}

export function getDefaultSessionRevocationStore() {
  return defaultStore;
}

function storeError(code, message, cause) {
  const error = new Error(String(message || code));
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

// A missing/corrupt/unreadable revocation file must never turn into an empty
// allow-all store. This facade denies every persisted session and rejects new
// revocations until the server can create a healthy store again.
export function createUnavailableSessionRevocationStore(options = {}) {
  const cause = options.cause || options.error;
  const error = String(cause?.code || '').startsWith('SESSION_REVOCATION_')
    ? cause
    : storeError('SESSION_REVOCATION_STORE_UNAVAILABLE', '会话撤销存储不可用，拒绝继续认证', cause);
  const requestedFile = String(options.file || options.filePath || '').trim();
  return {
    file: requestedFile ? path.resolve(requestedFile) : '',
    maxEntries: Math.max(1, Math.floor(Number(options.maxEntries) || DEFAULT_MAX_ENTRIES)),
    unavailable: true,
    error,
    has(sessionId) {
      return Boolean(String(sessionId || '').trim());
    },
    revoke() {
      throw error;
    },
    prune() {
      return 0;
    },
    size() {
      return 0;
    },
  };
}

export function createSessionRevocationStore(options = {}) {
  const requestedFile = String(options.file || options.filePath || '').trim();
  if (!requestedFile) throw new Error('会话撤销存储缺少 file 路径');
  const file = path.resolve(requestedFile);
  const maxEntries = Math.max(1, Math.floor(Number(options.maxEntries) || DEFAULT_MAX_ENTRIES));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const records = new Map();

  function persist() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tempFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(tempFile, 'wx', 0o600);
      fs.writeFileSync(fd, `${JSON.stringify({
        v: 1,
        revocations: Array.from(records.values()),
      }, null, 2)}\n`, 'utf8');
      try {
        fs.fsyncSync(fd);
      } catch {
        // Atomic rename prevents partial JSON; fsync is best-effort on filesystems
        // that do not support it (notably some Windows/network volumes).
      }
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tempFile, file);
      try {
        const directoryFd = fs.openSync(path.dirname(file), 'r');
        try { fs.fsyncSync(directoryFd); } catch { /* Best-effort directory sync. */ }
        fs.closeSync(directoryFd);
      } catch {
        // The rename is already atomic; directory fsync is not available everywhere.
      }
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* Preserve the original persistence error. */ }
      }
      try { fs.unlinkSync(tempFile); } catch { /* Best-effort temporary-file cleanup. */ }
      throw error;
    }
  }

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw storeError('SESSION_REVOCATION_STORE_READ_ERROR', '读取会话撤销存储失败', error);
    }
    let document;
    try {
      document = JSON.parse(raw);
    } catch (error) {
      // Never silently forget persisted revocations after a restart.
      throw storeError('SESSION_REVOCATION_STORE_CORRUPT', '会话撤销存储已损坏，拒绝继续认证', error);
    }
    if (document?.v !== 1 || !Array.isArray(document.revocations)) {
      throw storeError('SESSION_REVOCATION_STORE_CORRUPT', '会话撤销存储格式无效，拒绝继续认证');
    }
    const timestamp = now();
    let changed = false;
    for (const item of document.revocations) {
      const id = String(item?.id || '').trim();
      const expiresAt = Number(item?.expiresAt);
      const revokedAt = Number(item?.revokedAt);
      if (!id || !Number.isFinite(expiresAt) || !Number.isFinite(revokedAt)) {
        changed = true;
        continue;
      }
      if (expiresAt <= timestamp) {
        changed = true;
        continue;
      }
      const previous = records.get(id);
      if (previous && previous.expiresAt >= expiresAt) continue;
      records.set(id, { id, expiresAt, revokedAt });
    }
    if (records.size > maxEntries) {
      // Evicting an unexpired revocation would make that session valid again.
      // Fail closed instead of silently weakening restart protection.
      throw storeError('SESSION_REVOCATION_STORE_FULL', `会话撤销存储超过 ${maxEntries} 条容量上限`);
    }
    if (changed) persist();
  }

  load();

  function prune(timestamp = now()) {
    let removed = 0;
    for (const [id, item] of records) {
      if (Number(item.expiresAt) <= timestamp) {
        records.delete(id);
        removed += 1;
      }
    }
    if (removed) persist();
    return removed;
  }

  function has(sessionId, timestamp = now()) {
    const id = String(sessionId || '').trim();
    if (!id) return false;
    prune(timestamp);
    return records.has(id);
  }

  function revoke(sessionId, expiresAt, timestamp = now()) {
    const id = String(sessionId || '').trim();
    const expiry = Number(expiresAt);
    if (!id) return false;
    if (!Number.isFinite(expiry)) throw storeError('SESSION_REVOCATION_INVALID_EXPIRY', '会话撤销缺少有效过期时间');
    if (expiry <= timestamp) return false;
    prune(timestamp);
    const previous = records.get(id);
    if (!previous && records.size >= maxEntries) {
      throw storeError('SESSION_REVOCATION_STORE_FULL', `会话撤销存储已达到 ${maxEntries} 条容量上限`);
    }
    records.set(id, {
      id,
      expiresAt: previous ? Math.max(previous.expiresAt, expiry) : expiry,
      revokedAt: previous ? Math.min(previous.revokedAt, timestamp) : timestamp,
    });
    // Keep the in-memory revocation if persistence fails so this process fails closed.
    persist();
    return true;
  }

  return {
    file,
    maxEntries,
    has,
    revoke,
    prune,
    size: () => records.size,
  };
}
