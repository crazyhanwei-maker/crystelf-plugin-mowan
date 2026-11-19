import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentWorkbenchConsole } from './agentWorkbenchConsole.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function createConsole(sessionStorePath) {
  return createAgentWorkbenchConsole({
    sessionStorePath,
    ConfigControl: { get: () => ({}) },
    logger,
  });
}

test('会话消息迁移到任务分片，主文件只保留元数据并可按需加载', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-store-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-1.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-1',
      title: '存储测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '测试消息分片',
      promptPreview: '测试消息分片',
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: 'm1', role: 'user', content: '你好', createdAt: now },
        { id: 'm2', role: 'assistant', content: '收到', createdAt: now },
      ],
    }], null, 2));

    const first = createConsole(sessionStorePath);
    const task = first.getTask('task-1');
    assert.equal(task.messages.length, 2);
    assert.equal(task.messages[1].content, '收到');

    // persistTasks 有 500ms 防抖，等待迁移落盘
    await new Promise(resolve => setTimeout(resolve, 800));
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].messages, undefined);
    assert.equal(stored[0].messagesStored, true);
    assert.equal(stored[0].messageCount, 2);
    const shard = JSON.parse(fs.readFileSync(messageStorePath, 'utf8'));
    assert.deepEqual(shard.map(message => message.content), ['你好', '收到']);

    // 模拟控制台重启：主文件不含消息，getTask 仍能从分片按需加载
    const second = createConsole(sessionStorePath);
    const restored = second.getTask('task-1');
    assert.equal(restored.messages.length, 2);
    assert.equal(restored.messages[0].content, '你好');
    assert.equal(restored.messageCount, 2);

    await second.manageSession('task-1', 'delete', { confirmed: true });
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.equal(fs.existsSync(messageStorePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
