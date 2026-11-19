import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildZcodeProtocolMcpServers,
  closeZcodeAppServerPool,
  disconnectZcodeAppServerPool,
  getBundledZcodeWorkflow,
  inspectBundledZcodeOverview,
  manageBundledZcodeWorkflow,
} from './zcodeAppServer.js';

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
  } finally {
    await closeZcodeAppServerPool();
    if (previous === undefined) delete process.env.FAKE_APP_SERVER_STARTS;
    else process.env.FAKE_APP_SERVER_STARTS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});
