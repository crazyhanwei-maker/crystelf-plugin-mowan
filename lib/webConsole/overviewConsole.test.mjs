import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOverviewConsole } from './overviewConsole.js';

const pluginRoot = path.resolve('virtual-crystelf-plugin');
const localCommit = 'a'.repeat(40);

function createChildProcessStub(handler) {
  const calls = [];
  return {
    calls,
    spawn(command, args, options) {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        let result;
        try {
          result = handler({ command, args, options }) || {};
        } catch (error) {
          child.emit('error', error);
          return;
        }
        if (result.stdout) child.stdout.emit('data', Buffer.from(result.stdout));
        if (result.stderr) child.stderr.emit('data', Buffer.from(result.stderr));
        child.emit('close', Number(result.status ?? 0));
      });
      return child;
    },
  };
}

function createLocalGitStub(overrides = {}) {
  return createChildProcessStub(({ args }) => {
    if (overrides[args.join(' ')]) return overrides[args.join(' ')];
    if (args.includes('--show-toplevel')) return { stdout: pluginRoot };
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: localCommit };
    if (args[0] === 'branch' && args[1] === '--show-current') return { stdout: 'main' };
    if (args[0] === 'status' && args[1] === '--porcelain') return { stdout: '' };
    throw new Error(`unexpected git command: ${args.join(' ')}`);
  });
}

function createConsole(options = {}) {
  return createOverviewConsole({
    path,
    Path: { root: pluginRoot },
    Version: { ver: '1.2.3' },
    childProcess: options.childProcess || createLocalGitStub(),
    versionRemote: options.versionRemote,
    versionChecker: options.versionChecker,
    fetch: options.fetchTransport,
    versionCheckTimeoutMs: 1000,
    versionCheckCacheTtlMs: 60_000,
  });
}

function createConsoleAt(rootDir, options = {}) {
  const childProcess = options.childProcess || createChildProcessStub(({ args }) => {
    if (args.includes('--show-toplevel')) return { stdout: rootDir };
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: localCommit };
    if (args[0] === 'branch' && args[1] === '--show-current') return { stdout: 'main' };
    if (args[0] === 'status' && args[1] === '--porcelain') return { stdout: '' };
    throw new Error(`unexpected git command: ${args.join(' ')}`);
  });
  return createOverviewConsole({
    fs,
    path,
    Path: { root: rootDir },
    Version: { ver: '1.2.3' },
    childProcess,
    versionRemote: options.versionRemote,
    versionChecker: options.versionChecker,
    fetch: options.fetchTransport,
    versionCheckTimeoutMs: 1000,
    versionCheckCacheTtlMs: 60_000,
  });
}

function createUpdateAvailableOptions() {
  let ancestryChecks = 0;
  return {
    versionRemote: async () => ({ commit: 'b'.repeat(40), ref: 'refs/heads/main' }),
    versionChecker: {
      isAncestor: async () => {
        ancestryChecks += 1;
        // 第一次判断“远端是否为本地祖先”返回 false，第二次判断本地是否为远端祖先返回 true。
        return ancestryChecks >= 2;
      },
    },
    fetchTransport: async () => ({ ok: false }),
  };
}

async function waitFor(predicate) {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('timed out waiting for the version check to reach its remote seam');
}

test('overview version check returns a structured non-Git result', async () => {
  const childProcess = createLocalGitStub({
    'rev-parse --show-toplevel': { stdout: path.resolve('parent-repository') },
  });
  let remoteCalls = 0;
  const console = createConsole({
    childProcess,
    versionRemote: async () => {
      remoteCalls += 1;
      return { commit: localCommit };
    },
  });

  const payload = await console.buildVersionCheckPayload();

  assert.equal(payload.success, false);
  assert.equal(payload.status, 'not_a_git_repo');
  assert.equal(payload.updateAvailable, false);
  assert.equal(payload.localVersion, '1.2.3');
  assert.equal(payload.localCommit, '');
  assert.match(payload.error, /不是独立的 Git 仓库/);
  assert.equal(remoteCalls, 0);
});

test('overview version check converts remote failures into a cached structured payload', async () => {
  let remoteCalls = 0;
  const console = createConsole({
    versionRemote: async () => {
      remoteCalls += 1;
      throw new Error('fake remote unavailable');
    },
    fetchTransport: async () => {
      throw new Error('unexpected HTTP fetch');
    },
  });

  const payload = await console.buildVersionCheckPayload();
  const callsAfterFirstCheck = remoteCalls;
  const cached = await console.buildVersionCheckPayload();

  assert.ok(callsAfterFirstCheck > 0);
  assert.equal(payload.success, false);
  assert.equal(payload.status, 'check_failed');
  assert.equal(payload.updateAvailable, false);
  assert.equal(payload.localVersion, '1.2.3');
  assert.equal(payload.localCommit, localCommit);
  assert.equal(payload.branch, 'main');
  assert.equal(payload.dirty, false);
  assert.match(payload.error, /fake remote unavailable/);
  assert.equal(cached.cached, true);
  assert.equal(cached.error, payload.error);
  assert.equal(remoteCalls, callsAfterFirstCheck);
});

test('overview version check shares in-flight work and reuses a fresh cache', async () => {
  let remoteCalls = 0;
  let releaseRemote;
  const remoteGate = new Promise(resolve => {
    releaseRemote = resolve;
  });
  const console = createConsole({
    versionRemote: async () => {
      remoteCalls += 1;
      return remoteGate;
    },
    versionChecker: {
      isAncestor: async () => {
        throw new Error('equal commits must not need an ancestry check');
      },
    },
    fetchTransport: async () => {
      throw new Error('up-to-date checks must not fetch release notes');
    },
  });

  const first = console.buildVersionCheckPayload();
  const second = console.buildVersionCheckPayload();
  releaseRemote({ commit: localCommit, ref: 'refs/heads/main' });
  const [firstPayload, secondPayload] = await Promise.all([first, second]);
  const cached = await console.buildVersionCheckPayload();

  assert.equal(remoteCalls, 1);
  assert.equal(firstPayload.success, true);
  assert.equal(firstPayload.status, 'up_to_date');
  assert.equal(firstPayload.updateAvailable, false);
  assert.equal(secondPayload.remoteCommit, localCommit);
  assert.equal(cached.cached, true);
  assert.equal(cached.remoteCommit, localCommit);
  assert.equal(remoteCalls, 1);
});

test('overview forced version check cannot be overwritten by an older response', async () => {
  const pending = [];
  const newCommit = 'b'.repeat(40);
  const console = createConsole({
    versionRemote: ({ localCommit: currentLocalCommit }) => new Promise(resolve => {
      pending.push({ currentLocalCommit, resolve });
    }),
    versionChecker: {
      isAncestor: async () => false,
    },
    fetchTransport: async () => {
      throw new Error('unexpected HTTP fetch');
    },
  });

  const olderRequest = console.buildVersionCheckPayload();
  await waitFor(() => pending.length === 1);
  const forcedRequest = console.buildVersionCheckPayload({ force: true });
  await waitFor(() => pending.length === 2);

  pending[1].resolve({ commit: newCommit, ref: 'refs/heads/main' });
  const newerPayload = await forcedRequest;
  pending[0].resolve({ commit: localCommit, ref: 'refs/heads/main' });
  const olderPayload = await olderRequest;
  const cached = await console.buildVersionCheckPayload();

  assert.equal(olderPayload.remoteCommit, localCommit);
  assert.equal(newerPayload.remoteCommit, newCommit);
  assert.equal(cached.cached, true);
  assert.equal(cached.remoteCommit, newCommit);
  assert.equal(pending.length, 2);
});

test('overview parses local changelog as JSON literal', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-overview-json-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'guanwang'), { recursive: true });
  fs.writeFileSync(path.join(root, 'guanwang', 'site-data.js'), [
    'module.exports = {',
    '  changelog: [',
    '    { "version": "9.9.9", "date": "2026-01-01", "items": ["safe entry"] }',
    '  ],',
    '};',
  ].join('\n'));

  const console = createConsoleAt(root, createUpdateAvailableOptions());
  const payload = await console.buildVersionCheckPayload();

  assert.equal(payload.status, 'update_available');
  assert.equal(payload.localChangelog.length, 1);
  assert.equal(payload.localChangelog[0].version, '9.9.9');
});

test('overview parses historical JS-literal site-data.js without executing it', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-overview-js-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'guanwang'), { recursive: true });
  fs.writeFileSync(path.join(root, 'guanwang', 'site-data.js'), [
    'module.exports = {',
    '  changelog: [',
    '    {',
    "      version: '2.3.4',",
    "      date: '2026-09',",
    '      items: [',
    "        '历史格式条目',",
    '      ],',
    '    },',
    '  ],',
    '};',
  ].join('\n'));

  const console = createConsoleAt(root, createUpdateAvailableOptions());
  const payload = await console.buildVersionCheckPayload();

  assert.equal(payload.status, 'update_available');
  assert.equal(payload.localChangelog.length, 1);
  assert.equal(payload.localChangelog[0].version, '2.3.4');
  assert.deepEqual(payload.localChangelog[0].items, ['历史格式条目']);
});

test('overview never executes JavaScript from site-data.js', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-overview-exec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'guanwang'), { recursive: true });
  fs.writeFileSync(path.join(root, 'guanwang', 'site-data.js'), [
    'module.exports = {',
    '  changelog: [',
    '    { "version": "9.9.9", "items": ["safe entry"] },',
    '    (globalThis.__crystelfOverviewPwned = true)',
    '  ],',
    '};',
  ].join('\n'));
  delete globalThis.__crystelfOverviewPwned;

  const console = createConsoleAt(root, createUpdateAvailableOptions());
  const payload = await console.buildVersionCheckPayload();

  assert.equal(payload.status, 'update_available');
  assert.deepEqual(payload.localChangelog, []);
  assert.equal(globalThis.__crystelfOverviewPwned, undefined, 'site-data.js 中的表达式不得被执行');
  delete globalThis.__crystelfOverviewPwned;
});
