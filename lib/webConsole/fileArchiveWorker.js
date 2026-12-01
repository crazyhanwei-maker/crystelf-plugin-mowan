import { parentPort } from 'node:worker_threads';
import { buildZipArchive, extractZipArchive } from './fileArchive.js';

if (!parentPort) {
  throw new Error('fileArchiveWorker 必须在 worker 线程中运行');
}

parentPort.on('message', (message = {}) => {
  const { type, payload = {} } = message;
  try {
    const skipNames = new Set(
      (Array.isArray(payload.skipNames) ? payload.skipNames : []).map(name => String(name || '').toLowerCase()),
    );
    const skipHidden = payload.skipHidden !== false;
    // 与 fileBrowserConsole.isBlockedSegment 保持同一语义，但 worker 不能接收函数。
    const shouldSkipSegment = name => {
      const value = String(name || '').trim().toLowerCase();
      return Boolean(value) && (skipHidden ? value.startsWith('.') || skipNames.has(value) : skipNames.has(value));
    };
    const options = { ...payload, shouldSkipSegment };
    delete options.skipNames;
    delete options.skipHidden;
    const result = type === 'extract' ? extractZipArchive(options) : buildZipArchive(options);
    parentPort.postMessage({ result });
  } catch (error) {
    parentPort.postMessage({
      error: {
        message: String(error?.message || error || '压缩/解压失败'),
        code: error?.code || '',
        statusCode: error?.statusCode || 0,
      },
    });
  }
});
