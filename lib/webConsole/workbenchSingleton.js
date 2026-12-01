import fs from 'node:fs';
import path from 'node:path';
import Path from '../../constants/path.js';
import { createAgentWorkbenchConsole } from './agentWorkbenchConsole.js';
import { acquireInstanceLock } from './instanceLock.js';
import { getBundledZcodeStateRoot } from './bundledZcodeRuntime.js';
import { closeZcodeAppServerPool } from './zcodeAppServer.js';

// HTTP, maintenance commands and headless bot/bridge tasks share the same data lease.
const roots = new Map();
let defaultOptions = {};

function resolveDataRoot(options, create = false) {
  const root = path.resolve(options.sessionStorePath ? path.dirname(options.sessionStorePath) : Path.data);
  if (create) fs.mkdirSync(root, { recursive: true });
  try {
    return fs.realpathSync(root);
  } catch (error) {
    if (!create && error?.code === 'ENOENT') return null;
    throw error;
  }
}

function retain(root, options) {
  let entry = roots.get(root);
  if (entry?.lockLost) {
    const error = new Error('数据目录实例锁已丢失，工作台已停止接收新写入');
    error.code = 'WEB_CONSOLE_INSTANCE_LOCK_LOST';
    throw error;
  }
  if (!entry) {
    entry = {
      root,
      lock: null,
      refs: 0,
      workbench: null,
      headless: false,
      stopping: false,
      draining: null,
      workbenchStopped: false,
      lockLost: false,
      options: { ...options },
      onLockLost: typeof options.onLockLost === 'function' ? options.onLockLost : null,
    };
    const lock = acquireInstanceLock({
      lockFile: path.join(root, 'web-console.lock'),
      heartbeatMs: options.instanceLockHeartbeatMs,
      logger: options.logger,
      onLost(reason) {
        // Flip the gate synchronously before any asynchronous shutdown. HTTP and
        // headless callers can no longer obtain a writable workbench instance.
        entry.lockLost = true;
        entry.stopping = true;
        entry.workbench?.closeEventStreams?.();
        try {
          const result = entry.onLockLost?.(reason);
          if (result && typeof result.then === 'function') {
            void Promise.resolve(result).catch(error => {
              entry.options.logger?.warn?.(`[webConsole] 工作台失锁通知失败：${error.message}`);
            });
          }
        } catch (error) {
          entry.options.logger?.warn?.(`[webConsole] 工作台失锁通知失败：${error.message}`);
        }
        void stopWorkbenchEntry(entry, entry.options).catch(error => {
          entry.options.logger?.warn?.(`[webConsole] 工作台失锁后关闭失败：${error.message}`);
        });
      },
    });
    entry.lock = lock;
    roots.set(root, entry);
  } else {
    entry.options = { ...entry.options, ...options };
    if (typeof options.onLockLost === 'function') entry.onLockLost = options.onLockLost;
  }
  entry.refs++;
  let released = false;
  return {
    entry,
    release() {
      if (released) return;
      released = true;
      if (--entry.refs === 0 && !entry.workbench && (entry.lockLost || !entry.headless)) {
        roots.delete(root);
        entry.lock.release();
      }
    },
  };
}

export function configureWorkbenchDefaults(options = {}) {
  defaultOptions = options;
  getWorkbenchConsoleInstance()?.configureIntegrations?.(options);
}

export function acquireWorkbenchOwnership(options = {}) {
  return retain(resolveDataRoot(options, true), options).release;
}

export function getOrCreateWorkbenchConsole(options = {}) {
  const root = resolveDataRoot(options, true);
  const integrationOptions = options.sessionStorePath ? options : { ...defaultOptions, ...options };
  const httpOnly = options.httpOnly === true;
  const { entry, release } = retain(root, options);
  try {
    if (entry.stopping || (!httpOnly && (entry.workbenchStopped || entry.workbench?.getLifecycleState?.()?.shuttingDown))) {
      const error = new Error('Agent 工作台正在关闭，请稍后重试');
      error.code = 'AGENT_WORKBENCH_STOPPING';
      throw error;
    }
    if (httpOnly && entry.refs < 2) {
      throw new Error('控制台必须先取得数据目录所有权');
    }
    if (!entry.workbench) {
      entry.workbench = createAgentWorkbenchConsole({
        ...integrationOptions,
        sessionStorePath: path.join(root, path.basename(options.sessionStorePath || 'agent-workbench-sessions.json')),
      });
    } else {
      entry.workbench.configureIntegrations?.(integrationOptions);
    }
    if (!httpOnly) entry.headless = true;
    return entry.workbench;
  } finally {
    release();
  }
}

function stopWorkbenchEntry(entry, options) {
  if (!entry.draining) {
    entry.stopping = true;
    entry.draining = Promise.resolve().then(async () => {
      // shutdownForLifecycle 成功后记住状态：后续重试只补做 app-server 池关闭，
      // 不重复关闭已经收尾的工作台。锁和 entry 在整个过程中保持不变。
      if (!entry.workbenchStopped && entry.workbench) {
        await entry.workbench.shutdownForLifecycle();
        entry.workbenchStopped = true;
      }
      await closeZcodeAppServerPool({ stateRoot: getBundledZcodeStateRoot({ stateRoot: options.zcodeStateRoot }) });
      entry.workbench = null;
      entry.workbenchStopped = false;
      entry.stopping = false;
      if (entry.lockLost && entry.refs === 0 && roots.get(entry.root) === entry) roots.delete(entry.root);
    }).catch(error => {
      // 关闭失败不能把 stopping 永久置位：允许再次 stop 重试或恢复，
      // 但在 workbench 真正清理完成前不清空引用、不释放目录所有权。
      entry.stopping = false;
      throw error;
    }).finally(() => { entry.draining = null; });
  }
  return entry.draining;
}

export async function stopHttpWorkbenchConsole(options = {}) {
  const entry = roots.get(resolveDataRoot(options));
  if (!entry || (!entry.lockLost && (!entry.workbench || entry.headless))) return;
  return stopWorkbenchEntry(entry, options);
}

export function getWorkbenchConsoleInstance(options = {}) {
  if (!roots.size) return null;
  return roots.get(resolveDataRoot(options))?.workbench || null;
}

process.once('exit', () => {
  // Registered before the first lock's exit hook, while the store is still owned.
  for (const { workbench } of roots.values()) {
    try { workbench?.shutdownOpenCodeSync?.(); } catch { /* Best effort at exit. */ }
    try { workbench?.flushPendingTaskStore?.(); } catch { /* Best effort at exit. */ }
  }
});
