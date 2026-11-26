import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { acquireInstanceLock, isInstanceLockHeld } from './instanceLock.js';
import { createWebConsoleRuntime } from './webConsoleRuntime.js';
import { queryZcodeAppServer } from './zcodeAppServer.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createRuntime(t, options = {}) {
  const dir = tempDir(t);
  const lockFile = path.join(dir, 'web-console.lock');
  const config = { enabled: true, host: '127.0.0.1', port: 0, authToken: 'test-token' };
  const runtime = createWebConsoleRuntime({
    http, fs, instanceLockFile: lockFile, publicDir: path.join(dir, 'public'),
    logger: { info() {}, warn() {}, error() {} },
    getWebConsoleConfig: () => config,
    ...options,
  });
  t.after(() => runtime.stop());
  return { runtime, lockFile, config };
}

function request(port, pathname = '/') {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: pathname }, resolve).on('error', reject);
  });
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('disabled or contended runtime does not initialize auth or handlers', async t => {
  let authCalls = 0;
  let handlerCalls = 0;
  const { runtime, lockFile, config } = createRuntime(t, {
    ensureWebConsoleAuthToken: async () => { authCalls++; return {}; },
    createHandler: () => { handlerCalls++; return (_req, res) => res.end(); },
  });
  config.enabled = false;
  assert.equal(await runtime.start(), null);
  assert.equal(fs.existsSync(lockFile), false);
  const owner = acquireInstanceLock({ lockFile });
  try {
    config.enabled = true;
    await assert.rejects(runtime.start(), { code: 'WEB_CONSOLE_INSTANCE_LOCKED' });
    assert.equal(authCalls, 0);
    assert.equal(handlerCalls, 0);
  } finally {
    owner.release();
  }
  await runtime.start();
  assert.equal(authCalls, 1);
  assert.equal(handlerCalls, 1);
});

test('failed auth, handler setup, listen, or service startup permits a later start', async t => {
  let fail = 'auth';
  const { runtime, lockFile, config } = createRuntime(t, {
    ensureWebConsoleAuthToken: async () => {
      assert.equal(isInstanceLockHeld(lockFile), true);
      if (fail === 'auth') throw new Error('auth');
      return {};
    },
    createHandler: () => {
      assert.equal(isInstanceLockHeld(lockFile), true);
      if (fail === 'handler') throw new Error('handler');
      return (_req, res) => res.end();
    },
    onStart: () => {
      if (fail === 'onStart') throw new Error('onStart');
    },
  });
  const blocker = http.createServer();
  blocker.listen(0, config.host);
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  config.port = blocker.address().port;
  for (const phase of ['auth', 'handler', 'listen']) {
    fail = phase;
    await assert.rejects(runtime.start(), phase === 'listen' ? { code: 'EADDRINUSE' } : new RegExp(phase));
    assert.equal(isInstanceLockHeld(lockFile), false);
    assert.equal(runtime.getInfo(), null);
  }
  config.portAutoIncrement = true;
  fail = 'onStart';
  await assert.rejects(runtime.start(), /onStart/);
  assert.equal(isInstanceLockHeld(lockFile), false);
  assert.equal(runtime.getInfo(), null);
  fail = null;
  const info = await runtime.start();
  assert.ok(info.port > config.port);
});

test('start and stop serialize, streams close, and the lease survives request drain', { timeout: 10_000 }, async t => {
  const writeGate = deferred();
  const writeEntered = deferred();
  const stopGate = deferred();
  const stopEntered = deferred();
  const transitions = [];
  const { runtime, lockFile } = createRuntime(t, {
    onStart: () => { transitions.push('start'); },
    onStopping: () => { transitions.push('stopping'); stopEntered.resolve(); return stopGate.promise; },
    onStop: () => { transitions.push('stop'); },
    drainTimeoutMs: 30,
    createHandler: () => async (req, res) => {
      if (req.url === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ready\n\n');
        return;
      }
      writeEntered.resolve();
      await writeGate.promise;
      assert.equal(isInstanceLockHeld(lockFile), true);
      res.end('done');
    },
  });
  try {
    const [first, duplicate] = await Promise.all([runtime.start(), runtime.start()]);
    assert.strictEqual(first, duplicate);
    const sse = await request(first.port, '/events');
    const streamClosed = once(sse, 'end');
    sse.resume();
    const writing = request(first.port).catch(error => error);
    await writeEntered.promise;
    const stopping = runtime.stop();
    const restarting = runtime.start();
    await stopEntered.promise;
    await streamClosed;
    await writing;
    assert.throws(() => acquireInstanceLock({ lockFile }), { code: 'WEB_CONSOLE_INSTANCE_LOCKED' });
    stopGate.resolve();
    assert.deepEqual(transitions, ['start', 'stopping']);
    writeGate.resolve();
    await stopping;
    await restarting;
    assert.deepEqual(transitions, ['start', 'stopping', 'stop', 'start']);
  } finally {
    writeGate.resolve();
    stopGate.resolve();
  }
});

test('a failed service drain keeps ownership until cleanup can be retried', async t => {
  let attempts = 0;
  const { runtime, lockFile } = createRuntime(t, {
    onStopping: () => {
      if (++attempts === 1) throw new Error('failed to drain');
    },
  });
  await runtime.start();
  await assert.rejects(runtime.stop(), /failed to drain/);
  assert.equal(runtime.getInfo(), null);
  assert.equal(isInstanceLockHeld(lockFile), true);
  await runtime.stop();
  assert.equal(isInstanceLockHeld(lockFile), false);
});

test('HTTP-only singleton is rebuilt and a headless singleton survives HTTP stop', async t => {
  const { acquireWorkbenchOwnership, getOrCreateWorkbenchConsole, getWorkbenchConsoleInstance, stopHttpWorkbenchConsole }
    = await import('./workbenchSingleton.js');
  const dir = tempDir(t);
  const options = {
    sessionStorePath: path.join(dir, 'agent-workbench-sessions.json'),
    zcodeStateRoot: path.join(dir, 'zcode'),
    logger: { info() {}, warn() {}, error() {} },
  };
  const lockFile = path.join(dir, 'web-console.lock');
  const release = acquireWorkbenchOwnership(options);
  try {
    const httpOnly = getOrCreateWorkbenchConsole({ ...options, httpOnly: true });
    assert.strictEqual(getWorkbenchConsoleInstance(options), httpOnly);
    await stopHttpWorkbenchConsole(options);
    assert.equal(getWorkbenchConsoleInstance(options), null);
  } finally {
    release();
  }
  assert.equal(isInstanceLockHeld(lockFile), false);

  // Use a subprocess so its process-lifetime headless ownership is released before temp cleanup.
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { acquireWorkbenchOwnership, getOrCreateWorkbenchConsole, stopHttpWorkbenchConsole } from ${JSON.stringify(new URL('./workbenchSingleton.js', import.meta.url).href)};
    const options = ${JSON.stringify(options)};
    const headless = getOrCreateWorkbenchConsole(options);
    const release = acquireWorkbenchOwnership(options);
    const http = getOrCreateWorkbenchConsole({ ...options, httpOnly: true });
    assert.strictEqual(http, headless);
    await stopHttpWorkbenchConsole(options);
    release();
    assert.ok(fs.existsSync(${JSON.stringify(lockFile)}));
    assert.strictEqual(getOrCreateWorkbenchConsole(options), headless);
  `], { timeout: 10_000 });
  assert.equal(fs.existsSync(lockFile), false);
});

test('server import is passive and actual watchdog timers restart with HTTP', { timeout: 20_000 }, async t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    webConsole: false, webConsoleHost: '127.0.0.1', webConsolePort: 27973,
    webConsolePortAutoIncrement: true, botWatchdogEnabled: true, resourceWatchdogEnabled: true,
    scheduledBackupEnabled: false, morningReportEnabled: false,
  }));
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    globalThis.logger = { info() {}, warn() {}, error() {}, mark() {} };
    const ConfigControl = (await import(${JSON.stringify(new URL('../config/configControl.js', import.meta.url).href)})).default;
    const server = await import(${JSON.stringify(new URL('./server.js', import.meta.url).href)});
    const { getWorkbenchConsoleInstance } = await import(${JSON.stringify(new URL('./workbenchSingleton.js', import.meta.url).href)});
    const lockFile = path.join(process.env.CRYSTELF_DATA_DIR, 'data', 'web-console.lock');
    try {
      await ConfigControl.init();
      assert.equal(getWorkbenchConsoleInstance(), null);
      assert.equal(await server.startWebConsole(), null);
      assert.equal(fs.existsSync(lockFile), false);
      assert.equal(server.getBotAdapterWatchdogStatus().running, false);
      await ConfigControl.set('config', { ...ConfigControl.get('config'), webConsole: true, webConsoleToken: 'lifecycle-test' });
      for (let i = 0; i < 2; i++) {
        assert.ok(await server.startWebConsole());
        assert.equal(fs.existsSync(lockFile), true);
        assert.equal(server.getBotAdapterWatchdogStatus().running, true);
        assert.equal(server.getResourceWatchdogStatus().running, true);
        await server.stopWebConsole();
        assert.equal(getWorkbenchConsoleInstance(), null);
        assert.equal(fs.existsSync(lockFile), false);
        assert.equal(server.getBotAdapterWatchdogStatus().running, false);
        assert.equal(server.getResourceWatchdogStatus().running, false);
      }
    } finally {
      await server.stopWebConsole();
      ConfigControl.closeWatchers();
    }
  `], { env: { ...process.env, CRYSTELF_DATA_DIR: dir }, timeout: 15_000 });
});

function createFakeZcodeRuntime(root) {
  const runtimeRoot = path.join(root, 'runtime-root');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(path.join(runtimeRoot, 'runtime', 'provider'), { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'manifest.json'), JSON.stringify({ version: 'test' }));
  fs.writeFileSync(
    path.join(runtimeRoot, 'runtime', 'provider', 'zcode-builtin.json'),
    JSON.stringify({ schemaVersion: 1, revision: 1, config: {} }),
  );
  fs.writeFileSync(path.join(runtimeRoot, 'runtime', 'zcode.cjs'), '');
  return { runtimeRoot, workspaceDir };
}

test('shutdown timeout rejects, keeps the data lease, and can be retried', { timeout: 20_000 }, async t => {
  let hang = true;
  let stopCalls = 0;
  const { runtime, lockFile } = createRuntime(t, {
    shutdownTimeoutMs: 1000,
    onStopping: () => (hang ? new Promise(() => {}) : undefined),
    onStop: () => { stopCalls += 1; },
  });
  await runtime.start();
  await assert.rejects(runtime.stop(), error => (
    error.code === 'WEB_CONSOLE_SHUTDOWN_TIMEOUT' && /onStopping/.test(error.phase || '')
  ));
  assert.equal(isInstanceLockHeld(lockFile), true);
  assert.equal(runtime.getInfo(), null);
  assert.equal(stopCalls, 0);
  hang = false;
  await runtime.stop();
  assert.equal(isInstanceLockHeld(lockFile), false);
  assert.equal(stopCalls, 1);
});

test('onStop failure keeps ownership and a retry completes shutdown', async t => {
  let attempts = 0;
  const { runtime, lockFile } = createRuntime(t, {
    onStop: () => {
      if (++attempts === 1) throw new Error('failed to finish stop');
    },
  });
  await runtime.start();
  await assert.rejects(runtime.stop(), /failed to finish stop/);
  assert.equal(isInstanceLockHeld(lockFile), true);
  assert.equal(runtime.getInfo(), null);
  await runtime.stop();
  assert.equal(isInstanceLockHeld(lockFile), false);
});

test('workbench stop retries only the app-server pool close after lifecycle shutdown succeeds', { timeout: 20_000 }, async t => {
  const { acquireWorkbenchOwnership, getOrCreateWorkbenchConsole, getWorkbenchConsoleInstance, stopHttpWorkbenchConsole }
    = await import('./workbenchSingleton.js');
  const dir = tempDir(t);
  const options = {
    sessionStorePath: path.join(dir, 'agent-workbench-sessions.json'),
    zcodeStateRoot: path.join(dir, 'zcode'),
    logger: { info() {}, warn() {}, error() {} },
  };
  const fake = createFakeZcodeRuntime(dir);
  const lockFile = path.join(dir, 'web-console.lock');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  let killCount = 0;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(chunk);
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`));
        callback();
      },
      final(callback) { callback(); },
    });
    child.kill = signal => {
      killCount += 1;
      if (exitAllowed) {
        queueMicrotask(() => {
          child.signalCode = signal;
          child.emit('exit', null, signal);
        });
      }
      return true;
    };
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
  syncBuiltinESMExports();
  const release = acquireWorkbenchOwnership(options);
  try {
    const workbench = getOrCreateWorkbenchConsole({ ...options, httpOnly: true });
    await queryZcodeAppServer({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: options.zcodeStateRoot,
      workspaceDir: fake.workspaceDir,
      requests: [{ method: 'ping' }],
    });
    let lifecycleCalls = 0;
    const originalShutdown = workbench.shutdownForLifecycle.bind(workbench);
    workbench.shutdownForLifecycle = async () => {
      lifecycleCalls += 1;
      await originalShutdown();
    };
    await assert.rejects(stopHttpWorkbenchConsole(options), { code: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED' });
    assert.equal(lifecycleCalls, 1);
    // 池关闭失败后不能永久停在 stopping：再次获取不应抛 AGENT_WORKBENCH_STOPPING。
    assert.strictEqual(getOrCreateWorkbenchConsole({ ...options, httpOnly: true }), workbench);
    // 重试只补做池关闭，不重复关闭已收尾的工作台。
    exitAllowed = true;
    await stopHttpWorkbenchConsole(options);
    assert.equal(lifecycleCalls, 1);
    assert.ok(killCount >= 2);
    assert.equal(getWorkbenchConsoleInstance(options), null);
    assert.equal(fs.existsSync(lockFile), true, '显式 ownership 未释放前锁不能被提前释放');
  } finally {
    exitAllowed = true;
    release();
    try { await stopHttpWorkbenchConsole(options); } catch { /* ignore */ }
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
