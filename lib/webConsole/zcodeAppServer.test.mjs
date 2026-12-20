import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import {
  buildZcodeProtocolMcpServers,
  closeZcodeAppServerPool,
  createAppServerConnection,
  disconnectZcodeAppServerPool,
  getBundledZcodeWorkflow,
  inspectBundledZcodeOverview,
  manageBundledZcodeWorkflow,
  queryZcodeAppServer,
} from './zcodeAppServer.js';
import {
  hasOtherZcodeSessionsInWorkspace,
  listBundledZcodeCapabilities,
  runZcodeTask,
} from './bundledZcodeRuntime.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';

function createFakeRuntime() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-app-server-'));
  const runtimeRoot = path.join(root, 'runtime-root');
  const stateRoot = path.join(root, 'state');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(path.join(runtimeRoot, 'runtime', 'provider'), { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'manifest.json'), JSON.stringify({ version: 'test' }));
  fs.writeFileSync(path.join(runtimeRoot, 'runtime', 'provider', 'zcode-builtin.json'), JSON.stringify({ schemaVersion: 1, revision: 1, config: {} }));
  fs.writeFileSync(path.join(runtimeRoot, 'runtime', 'zcode.cjs'), `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\\n');
if (process.env.FAKE_APP_SERVER_STARTS) require('fs').appendFileSync(process.env.FAKE_APP_SERVER_STARTS, process.pid + '\\n');
process.stdout.write(JSON.stringify({ method: 'startup/storageState', params: { phase: 'ready' } }) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (process.env.FAKE_APP_SERVER_UNSUPPORTED === '1' && (message.method === 'mcp/list' || message.method === 'workflows/list')) {
    process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Method not found: ' + message.method } }) + '\\n');
    return;
  }
  if (message.method === 'mcp/list') {
    send(message.id, { statuses: { demo: { status: 'connected', transport: 'stdio', toolCount: 2, updatedAt: '2026-01-01T00:00:00.000Z' } } });
    return;
  }
  if (message.method === 'workflows/list') {
    send(message.id, { workflows: [{ name: 'release-check', path: '/tmp/release-check.md', scope: 'project', description: 'Release checks' }], invalid: [], dir: '/tmp/workflows' });
    return;
  }
  if (message.method === 'workflows/runs') {
    send(message.id, { runs: [{ runId: 'run-1', name: 'release-check', status: 'completed', createdAt: 1, updatedAt: 2, spentTokens: 1200 }], truncated: false });
    return;
  }
  if (message.method === 'workflows/get') {
    send(message.id, { ok: true, name: message.params.name, path: '/tmp/workflows/release-check.md', scope: message.params.scope || 'project', meta: { description: 'Release checks' }, script: 'phase("release");\\nreturn { ok: true };' });
    return;
  }
  if (message.method === 'workflows/delete') {
    send(message.id, { ok: true, name: message.params.name, path: '/tmp/workflows/release-check.md' });
    return;
  }
  if (message.method === 'workflows/move') {
    send(message.id, { ok: true, name: message.params.name, from: 'global', to: 'project' });
    return;
  }
  if (message.method === 'session/subagents') {
    send(message.id, { revision: 3, childSessionIds: ['child-1'], running: [{ childSessionId: 'child-1', subagentType: 'worker', title: 'Worker', status: 'running' }], ended: { total: 1, items: [{ childSessionId: 'child-2', subagentType: 'reviewer', title: 'Reviewer', status: 'success' }] } });
    return;
  }
  if (message.method === 'session/list') {
    send(message.id, { sessions: [{ sessionId: 'sess-test', title: 'Test session', status: 'idle', mode: 'build', createdAt: 1, updatedAt: 2 }] });
    return;
  }
  send(message.id, {});
});
`);
  const sessionDbPath = path.join(root, 'zcode-sessions.sqlite');
  fs.writeFileSync(sessionDbPath, '');
  return { root, runtimeRoot, stateRoot, workspaceDir, sessionDbPath };
}

test('ZCode MCP 配置转换为 app-server 协议结构', () => {
  const servers = buildZcodeProtocolMcpServers({
    mcpServers: {
      local: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { TOKEN: 'x' } },
      remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
      broken: { type: 'stdio', command: '' },
    },
  });
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0], {
    name: 'local',
    command: 'node',
    args: ['server.mjs'],
    env: [{ name: 'TOKEN', value: 'x' }],
  });
  assert.equal(servers[1].type, 'http');
  assert.deepEqual(servers[1].headers, [{ name: 'Authorization', value: 'Bearer x' }]);
});

test('app-server 一次查询返回 MCP、工作流、子 Agent 与会话元数据', async () => {
  const fake = createFakeRuntime();
  try {
    const overview = await inspectBundledZcodeOverview({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
      sessionId: 'sess-test',
      sessionDbPath: fake.sessionDbPath,
      mcpServers: { mcpServers: { demo: { type: 'stdio', command: 'node', args: [] } } },
      includeMcp: true,
      reuse: false,
    });
    assert.equal(overview.mcp.statuses.length, 1);
    assert.equal(overview.mcp.statuses[0].status, 'connected');
    assert.equal(overview.mcp.statuses[0].toolCount, 2);
    assert.equal(overview.workflows.workflows[0].name, 'release-check');
    assert.equal(overview.workflows.runs[0].runId, 'run-1');
    assert.equal(overview.subagents.running[0].title, 'Worker');
    assert.equal(overview.subagents.ended.items[0].status, 'success');
    assert.equal(overview.session.sessionId, 'sess-test');
    assert.equal(overview.session.status, 'idle');
  } finally {
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 工作流：读取详情、删除与移动', async () => {
  const fake = createFakeRuntime();
  try {
    const detail = await getBundledZcodeWorkflow({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
      name: 'release-check',
      scope: 'global',
      reuse: false,
    });
    assert.equal(detail.ok, true);
    assert.equal(detail.name, 'release-check');
    assert.match(detail.script, /phase\("release"\)/);
    const deleted = await manageBundledZcodeWorkflow({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
      action: 'delete',
      name: 'release-check',
      scope: 'project',
      reuse: false,
    });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.action, 'delete');
    const moved = await manageBundledZcodeWorkflow({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
      action: 'move',
      name: 'release-check',
      reuse: false,
    });
    assert.equal(moved.ok, true);
    assert.equal(moved.from, 'global');
    assert.equal(moved.to, 'project');
  } finally {
    await closeZcodeAppServerPool();
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 断开检查进程后下次查询重新启动', async () => {
  const fake = createFakeRuntime();
  const startsPath = path.join(fake.root, 'app-server-starts.txt');
  const previous = process.env.FAKE_APP_SERVER_STARTS;
  process.env.FAKE_APP_SERVER_STARTS = startsPath;
  try {
    const options = {
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
    };
    await inspectBundledZcodeOverview({ ...options, includeMcp: false });
    const disconnected = await disconnectZcodeAppServerPool({ workspaceDir: fake.workspaceDir });
    assert.equal(disconnected.closed, 1);
    await inspectBundledZcodeOverview({ ...options, includeMcp: false });
    const starts = fs.readFileSync(startsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(starts.length, 2);
  } finally {
    await closeZcodeAppServerPool();
    if (previous === undefined) delete process.env.FAKE_APP_SERVER_STARTS;
    else process.env.FAKE_APP_SERVER_STARTS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('scoped app-server close confirms exit and retries a failed Windows termination', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const children = [];
  const taskkillCalls = [];
  const fallbackCalls = [];
  const scoped = { stateRoot: fake.stateRoot };
  let allowExit = false;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = children.length + 1;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const { id } = JSON.parse(chunk);
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id, result: child.pid })}\n`));
        callback();
      },
      final(callback) {
        if (child.pid !== 1) queueMicrotask(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        callback();
      },
    });
    child.kill = signal => {
      fallbackCalls.push(child.pid);
      if (allowExit) queueMicrotask(() => {
        child.signalCode = signal;
        child.emit('exit', null, signal);
      });
      else queueMicrotask(() => {
        child.emit('error', new Error('mocked asynchronous kill failure'));
        child.emit('error', new Error('mocked asynchronous kill failure'));
      });
      return true;
    };
    children.push(child);
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    taskkillCalls.push([command, ...args]);
    return { status: 1 };
  });
  syncBuiltinESMExports();
  try {
    const query = { ...fake, requests: [{ method: 'ping' }] };
    const other = { ...query, stateRoot: path.join(fake.root, 'other-state') };
    assert.deepEqual(await queryZcodeAppServer(query), [1]);
    assert.deepEqual(await queryZcodeAppServer(other), [2]);
    // The fifth acquisition can proceed while the oldest entry is still retiring.
    for (let id = 3; id <= 5; id++) {
      assert.deepEqual(await queryZcodeAppServer({ ...query, stateRoot: path.join(fake.root, `state-${id}`) }), [id]);
    }

    const results = await Promise.allSettled([closeZcodeAppServerPool(scoped), closeZcodeAppServerPool(scoped)]);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.code, 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED');
      assert.match(result.reason.cause?.errors[0].message, /taskkill.*1/);
      assert.match(result.reason.cause?.errors[1].message, /asynchronous kill failure/);
    }
    assert.deepEqual(taskkillCalls, [['taskkill', '/pid', '1', '/T', '/F']]);
    assert.deepEqual(fallbackCalls, [1]);
    assert.equal(children[0].signalCode, null);
    await assert.rejects(queryZcodeAppServer(query), { code: 'AGENT_ZCODE_APP_SERVER_BUSY' });

    allowExit = true;
    await closeZcodeAppServerPool(scoped);
    assert.deepEqual(fallbackCalls, [1, 1]);
    assert.equal(children[0].signalCode, 'SIGKILL');
    assert.deepEqual(await queryZcodeAppServer(other), [2]);
    assert.deepEqual(await queryZcodeAppServer(query), [6]);
  } finally {
    allowExit = true;
    try { await closeZcodeAppServerPool(); } finally {
      Object.defineProperty(process, 'platform', platform);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      fs.rmSync(fake.root, { recursive: true, force: true });
    }
  }
});

test('app-server 池按 stateRoot 断开，避免误关其他状态根的进程', async () => {
  const first = createFakeRuntime();
  const second = createFakeRuntime();
  const startsPath = path.join(first.root, 'app-server-starts-all.txt');
  const previous = process.env.FAKE_APP_SERVER_STARTS;
  process.env.FAKE_APP_SERVER_STARTS = startsPath;
  try {
    const queryFirst = {
      runtimeRoot: first.runtimeRoot,
      stateRoot: first.stateRoot,
      workspaceDir: first.workspaceDir,
      requests: [{ method: 'ping' }],
    };
    const querySecond = { ...queryFirst, runtimeRoot: second.runtimeRoot, stateRoot: second.stateRoot };
    await queryZcodeAppServer(queryFirst);
    await queryZcodeAppServer(querySecond);
    const disconnected = await disconnectZcodeAppServerPool({
      workspaceDir: first.workspaceDir,
      stateRoot: first.stateRoot,
    });
    assert.equal(disconnected.closed, 1);
    await queryZcodeAppServer(querySecond);
    const startsAfterSecondQuery = fs.readFileSync(startsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(startsAfterSecondQuery.length, 2);
    await queryZcodeAppServer(queryFirst);
    const starts = fs.readFileSync(startsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(starts.length, 3);
  } finally {
    await closeZcodeAppServerPool();
    if (previous === undefined) delete process.env.FAKE_APP_SERVER_STARTS;
    else process.env.FAKE_APP_SERVER_STARTS = previous;
    fs.rmSync(first.root, { recursive: true, force: true });
    fs.rmSync(second.root, { recursive: true, force: true });
  }
});

test('池条目关闭失败后按上限后台重试，成功后释放并允许同 key 重建', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const children = [];
  const killCalls = new Map();
  let allowExitAfterKills = 2;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = children.length + 1;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const { id } = JSON.parse(chunk);
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id, result: child.pid })}\n`));
        callback();
      },
      final(callback) {
        if (child.pid !== 1) queueMicrotask(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        callback();
      },
    });
    child.kill = signal => {
      const count = (killCalls.get(child.pid) || 0) + 1;
      killCalls.set(child.pid, count);
      if (child.pid !== 1 || count >= allowExitAfterKills) {
        queueMicrotask(() => {
          child.signalCode = signal;
          child.emit('exit', null, signal);
        });
      }
      return true;
    };
    children.push(child);
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
  syncBuiltinESMExports();
  try {
    const query = { ...fake, requests: [{ method: 'ping' }] };
    assert.deepEqual(await queryZcodeAppServer(query), [1]);
    await assert.rejects(closeZcodeAppServerPool({ stateRoot: fake.stateRoot, retryMs: 20, retryMax: 2 }), {
      code: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    });
    // 首次关闭失败后进程仍在 retiring：同 key 立即 BUSY。
    await assert.rejects(queryZcodeAppServer(query), { code: 'AGENT_ZCODE_APP_SERVER_BUSY' });
    // 后台重试（第二次 kill 允许退出）清理后，同 key 可以重新启动。
    let restarted = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        restarted = await queryZcodeAppServer(query);
        break;
      } catch (error) {
        if (error.code !== 'AGENT_ZCODE_APP_SERVER_BUSY') throw error;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    assert.deepEqual(restarted, [2]);
    assert.ok((killCalls.get(1) || 0) >= 2);
  } finally {
    allowExitAfterKills = 0;
    try { await closeZcodeAppServerPool(); } finally {
      Object.defineProperty(process, 'platform', platform);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      fs.rmSync(fake.root, { recursive: true, force: true });
    }
  }
});

test('关闭重试耗尽后：进程已退出可重建，仍存活时 BUSY 错误包含 PID 与手动清理提示', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const children = [];
  let allowExit = false;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = children.length + 1;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const { id } = JSON.parse(chunk);
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id, result: child.pid })}\n`));
        callback();
      },
      final(callback) {
        if (child.pid !== 1) queueMicrotask(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        callback();
      },
    });
    child.kill = signal => {
      if (allowExit) queueMicrotask(() => {
        child.signalCode = signal;
        child.emit('exit', null, signal);
      });
      return true;
    };
    children.push(child);
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
  syncBuiltinESMExports();
  try {
    const query = { ...fake, requests: [{ method: 'ping' }] };
    assert.deepEqual(await queryZcodeAppServer(query), [1]);
    await assert.rejects(closeZcodeAppServerPool({ stateRoot: fake.stateRoot, retryMs: 10, retryMax: 0 }), {
      code: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    });
    // 进程仍存活：同 key BUSY，错误信息包含 PID 和手动清理提示。
    const busy = await queryZcodeAppServer(query).then(() => null, error => error);
    assert.equal(busy?.code, 'AGENT_ZCODE_APP_SERVER_BUSY');
    assert.match(busy.message, /PID 1/);
    assert.match(busy.message, /手动结束/);
    // 进程已退出（即使退出事件没触发清理）时，重试耗尽的条目不能再永久占用池键。
    children[0].exitCode = 0;
    assert.deepEqual(await queryZcodeAppServer(query), [2]);
  } finally {
    allowExit = true;
    try { await closeZcodeAppServerPool(); } finally {
      Object.defineProperty(process, 'platform', platform);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      fs.rmSync(fake.root, { recursive: true, force: true });
    }
  }
});

test('app-server 会话元数据合并 SQLite 的 Todo 与最近消息', async () => {
  const fake = createFakeRuntime();
  try {
    const db = new DatabaseSync(fake.sessionDbPath);
    db.exec(`
      create table session (id text primary key, title text, parent_id text, time_created integer, time_updated integer, time_archived integer);
      create table todo (session_id text, content text, status text, priority text, position integer, time_created integer, time_updated integer, primary key(session_id, position));
      create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
      create table part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text);
    `);
    db.prepare('insert into session (id, title, parent_id, time_created, time_updated, time_archived) values (?, ?, ?, ?, ?, ?)')
      .run('sess-test', 'SQLite 会话', '', 1, 2, 0);
    db.prepare('insert into todo (session_id, content, status, priority, position, time_created, time_updated) values (?, ?, ?, ?, ?, ?, ?)')
      .run('sess-test', '检查登录', 'pending', 'high', 0, 1, 1);
    db.prepare('insert into message (id, session_id, time_created, time_updated, data) values (?, ?, ?, ?, ?)')
      .run('msg-1', 'sess-test', 1, 1, JSON.stringify({ role: 'user' }));
    db.prepare('insert into part (id, message_id, session_id, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?)')
      .run('part-1', 'msg-1', 'sess-test', 1, 1, JSON.stringify({ type: 'text', text: '请检查登录' }));
    db.close();

    const overview = await inspectBundledZcodeOverview({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
      sessionId: 'sess-test',
      sessionDbPath: fake.sessionDbPath,
      includeMcp: false,
      reuse: false,
    });
    assert.equal(overview.session.title, 'Test session');
    assert.equal(overview.session.todos[0].content, '检查登录');
    assert.equal(overview.session.messages[0].content, '请检查登录');
  } finally {
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 方法不支持时返回 supported=false 而不是整页失败', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_APP_SERVER_UNSUPPORTED;
  process.env.FAKE_APP_SERVER_UNSUPPORTED = '1';
  try {
    const overview = await inspectBundledZcodeOverview({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
      includeMcp: true,
      reuse: false,
    });
    assert.equal(overview.workflows.supported, false);
    assert.equal(overview.mcp.supported, false);
  } finally {
    if (previous === undefined) delete process.env.FAKE_APP_SERVER_UNSUPPORTED;
    else process.env.FAKE_APP_SERVER_UNSUPPORTED = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 短生命周期进程池复用同一进程', async () => {
  const fake = createFakeRuntime();
  const startsPath = path.join(fake.root, 'app-server-starts.txt');
  const previous = process.env.FAKE_APP_SERVER_STARTS;
  process.env.FAKE_APP_SERVER_STARTS = startsPath;
  try {
    const options = {
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
    };
    await inspectBundledZcodeOverview({ ...options, includeMcp: false });
    await inspectBundledZcodeOverview({ ...options, includeMcp: false });
    const starts = fs.readFileSync(startsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(starts.length, 1);
    // 池查询进程占用工作区 cwd：必须登记为工作区活动会话，任务收尾不能提前删除 .env/.mcp.json。
    assert.equal(hasOtherZcodeSessionsInWorkspace(fake.workspaceDir), true);
    await closeZcodeAppServerPool();
    assert.equal(hasOtherZcodeSessionsInWorkspace(fake.workspaceDir), false, '池条目关闭后必须注销工作区会话');
  } finally {
    await closeZcodeAppServerPool();
    if (previous === undefined) delete process.env.FAKE_APP_SERVER_STARTS;
    else process.env.FAKE_APP_SERVER_STARTS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server spawn merges runtime ownership env and overrides stale owner values', async t => {
  const fake = createFakeRuntime();
  let spawnOptions = null;
  t.mock.method(childProcess, 'spawn', (_command, _args, options) => {
    spawnOptions = options;
    const child = new EventEmitter();
    child.pid = 5150;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(_chunk, _encoding, callback) { callback(); },
      final(callback) {
        queueMicrotask(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        callback();
      },
    });
    child.kill = () => true;
    return child;
  });
  syncBuiltinESMExports();
  try {
    const connection = createAppServerConnection({
      command: path.join(fake.runtimeRoot, 'runtime', 'zcode.cjs'),
      workspaceDir: fake.workspaceDir,
      env: {
        CUSTOM_ENV: 'kept',
        CRYSTELF_RUNTIME_OWNER_PID: 'stale-pid',
        CRYSTELF_RUNTIME_OWNER_STARTED_AT: 'stale-time',
      },
    });
    await connection.close();
    const ownerEnv = buildRuntimeOwnerEnv();
    assert.equal(spawnOptions.env.CUSTOM_ENV, 'kept');
    assert.equal(String(spawnOptions.env.CRYSTELF_RUNTIME_OWNER_PID), String(process.pid));
    assert.equal(
      String(spawnOptions.env.CRYSTELF_RUNTIME_OWNER_STARTED_AT),
      String(ownerEnv.CRYSTELF_RUNTIME_OWNER_STARTED_AT),
      'STARTED_AT 必须与当前进程一致，空字符串也必须覆盖旧值',
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('ZCode CLI task and capability spawns both receive runtime ownership env', async t => {
  const fake = createFakeRuntime();
  const spawnEnvs = [];
  t.mock.method(childProcess, 'spawn', (_command, _args, options) => {
    spawnEnvs.push(options.env);
    const child = new EventEmitter();
    child.pid = 5151;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(_chunk, _encoding, callback) { callback(); },
      final(callback) { callback(); },
    });
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout.end('{}');
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const baseEnv = {
      CUSTOM_ENV: 'kept',
      CRYSTELF_RUNTIME_OWNER_PID: 'stale-pid',
      CRYSTELF_RUNTIME_OWNER_STARTED_AT: 'stale-time',
    };
    const capabilities = await listBundledZcodeCapabilities({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: path.join(fake.root, 'capability-state'),
      workspaceDir: fake.workspaceDir,
      env: baseEnv,
    });
    assert.equal(capabilities.partial, false);
    await runZcodeTask({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: fake.stateRoot,
      workspaceDir: fake.workspaceDir,
      prompt: 'synthetic ownership test',
      permissionMode: 'plan',
      aiConfig: {
        baseApi: 'http://127.0.0.1:1/v1',
        apiKey: 'synthetic',
        modelType: 'test-model',
        workingModel: 'test-model',
        multimodalEnabled: false,
      },
      customApi: {
        enabled: true,
        baseApi: 'http://127.0.0.1:1/v1',
        apiProtocol: 'openai',
        apiKey: 'synthetic',
        model: 'test-model',
        userAgent: '',
      },
      model: 'test-model',
      env: baseEnv,
    });
    assert.equal(spawnEnvs.length, 3, '两个能力探测和一个 CLI 任务都必须注入 owner env');
    const ownerEnv = buildRuntimeOwnerEnv();
    for (const env of spawnEnvs) {
      assert.equal(env.CUSTOM_ENV, 'kept');
      assert.equal(String(env.CRYSTELF_RUNTIME_OWNER_PID), String(process.pid));
      assert.equal(
        String(env.CRYSTELF_RUNTIME_OWNER_STARTED_AT),
        String(ownerEnv.CRYSTELF_RUNTIME_OWNER_STARTED_AT),
        'STARTED_AT 必须与当前进程一致，空字符串也必须覆盖旧值',
      );
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

// 复现 session/resume 大快照超时：mock 子进程按行回写 JSON-RPC 响应。
function mockAppServerChild(t, onRequest) {
  const child = new EventEmitter();
  child.pid = 6100;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let stdinBuffer = '';
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      stdinBuffer += String(chunk);
      let index;
      while ((index = stdinBuffer.indexOf('\n')) >= 0) {
        const line = stdinBuffer.slice(0, index);
        stdinBuffer = stdinBuffer.slice(index + 1);
        if (!line.trim()) continue;
        try {
          onRequest(JSON.parse(line), child);
        } catch { /* ignore malformed test frames */ }
      }
      callback();
    },
    final(callback) {
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      });
      callback();
    },
  });
  child.kill = () => true;
  t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  return child;
}

test('app-server 响应行可超过 1 MiB：大快照不再被静默丢弃', async t => {
  const fake = createFakeRuntime();
  const bigText = 'x'.repeat(1200000);
  const child = mockAppServerChild(t, message => {
    if (message.method !== 'session/resume') return;
    child.stdout.write(`${JSON.stringify({ id: message.id, result: { snapshot: { text: bigText } } })}\n`);
  });
  try {
    const connection = createAppServerConnection({
      command: path.join(fake.runtimeRoot, 'runtime', 'zcode.cjs'),
      workspaceDir: fake.workspaceDir,
      env: { ...process.env },
    });
    const result = await connection.request('session/resume', {}, 5000);
    assert.equal(result.snapshot.text.length, bigText.length);
    await connection.close();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 超限行整行丢弃后仍能解析后续响应', async t => {
  const fake = createFakeRuntime();
  const warns = [];
  const oversized = JSON.stringify({ id: 1, result: { payload: 'y'.repeat(5000) } });
  const child = mockAppServerChild(t, message => {
    if (message.method !== 'session/resume') return;
    // 先分块写一条超限行（中途触发丢弃状态），再写一条正常响应
    child.stdout.write(oversized.slice(0, 2000));
    child.stdout.write(`${oversized.slice(2000)}\n${JSON.stringify({ id: message.id, result: { ok: true } })}\n`);
  });
  try {
    const connection = createAppServerConnection({
      command: path.join(fake.runtimeRoot, 'runtime', 'zcode.cjs'),
      workspaceDir: fake.workspaceDir,
      env: { ...process.env },
      maxLineChars: 1024,
      logger: { warn: (...args) => warns.push(args.join(' ')) },
    });
    const result = await connection.request('session/resume', {}, 5000);
    assert.deepEqual(result, { ok: true });
    assert.ok(warns.some(line => line.includes('超过上限')), '超限行应记录 warn 日志');
    await connection.close();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});
