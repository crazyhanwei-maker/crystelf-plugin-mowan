import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildZcodeProtocolMcpServers,
  inspectBundledZcodeOverview,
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
process.stdout.write(JSON.stringify({ method: 'startup/storageState', params: { phase: 'ready' } }) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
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
