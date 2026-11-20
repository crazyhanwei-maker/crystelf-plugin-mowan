import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertZcodeAttachmentSupport,
  buildTaskMessagesSignature,
  createAgentWorkbenchConsole,
  normalizeTaskAttachments,
} from './agentWorkbenchConsole.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function createConsole(sessionStorePath, workbenchConfig = {}) {
  return createAgentWorkbenchConsole({
    sessionStorePath,
    zcodeStateRoot: path.join(path.dirname(sessionStorePath), 'zcode-state-test'),
    ConfigControl: {
      get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: workbenchConfig } } : {}),
    },
    logger,
  });
}

test('任务元数据不落盘明文 customApi.apiKey，并在重启时清理旧记录', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-secret-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-secret',
      title: '密钥迁移测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '测试密钥落盘',
      promptPreview: '测试密钥落盘',
      createdAt: now,
      updatedAt: now,
      customApi: {
        enabled: true,
        baseApi: 'https://agent-secret.example.com/v1',
        apiProtocol: 'openai',
        apiKey: 'sk-raw-secret',
        model: 'test-model',
        userAgent: '',
      },
    }], null, 2));

    createConsole(sessionStorePath);
    await new Promise(resolve => setTimeout(resolve, 800));
    const raw = fs.readFileSync(sessionStorePath, 'utf8');
    assert.equal(raw.includes('sk-raw-secret'), false, '旧明文 key 应在启动迁移时被清除');
    const stored = JSON.parse(raw);
    assert.equal(stored[0].customApi.apiKey, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('保留窗口外的旧任务记录也会清除明文 customApi.apiKey', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-secret-window-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const stored = Array.from({ length: 41 }, (_, index) => ({
      id: `task-window-${index}`,
      title: `窗口外密钥测试 ${index}`,
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '测试窗口外密钥',
      promptPreview: '测试窗口外密钥',
      createdAt: now,
      updatedAt: now,
      ...(index === 40 ? {
        customApi: {
          enabled: true,
          baseApi: 'https://outside-window.example.com/v1',
          apiProtocol: 'openai',
          apiKey: 'sk-outside-window',
          model: 'test-model',
          userAgent: '',
        },
      } : {}),
    }));
    fs.writeFileSync(sessionStorePath, JSON.stringify(stored, null, 2));

    // 恢复窗口只有 40 条，第 41 条不会被恢复到内存，但明文 key 仍必须从文件里清掉
    createConsole(sessionStorePath, { maxStoredTasks: 40, maxArchivedTasks: 0 });
    const raw = fs.readFileSync(sessionStorePath, 'utf8');
    assert.equal(raw.includes('sk-outside-window'), false, '窗口外旧记录也应清除明文 key');
    const sanitized = JSON.parse(raw);
    assert.equal(sanitized.length, 41, '脱敏不应丢弃保留窗口外的旧记录');
    assert.equal(sanitized[40].customApi.apiKey, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('消息签名覆盖中间消息状态和固定条数下的插入', () => {
  const messages = Array.from({ length: 40 }, (_, index) => ({
    id: `message-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `内容 ${index}`,
    status: 'success',
    createdAt: new Date(2026, 0, 1, 0, 0, index).toISOString(),
  }));
  const before = buildTaskMessagesSignature(messages);

  const middleChanged = messages.map((message, index) => (
    index === 10 ? { ...message, status: 'error', error: '失败' } : message
  ));
  assert.notEqual(buildTaskMessagesSignature(middleChanged), before, '中间消息状态变化必须改变签名');

  // 满 40 条时把助手回复插到末尾排队消息之前，再裁掉最旧一条：
  // 总数和最后一条都不变，旧签名会漏掉这次更新。
  const inserted = [
    ...messages.slice(0, 39),
    { id: 'message-inserted', role: 'assistant', content: '新回复', status: 'success', createdAt: messages[39].createdAt },
    messages[39],
  ].slice(-40);
  assert.notEqual(buildTaskMessagesSignature(inserted), before, '固定条数下插入消息必须改变签名');
});

test('附件总大小限制与 ZCode 非图片附件拒绝', () => {
  const makeAttachment = (size, mime = 'image/png') => ({
    name: mime === 'application/pdf' ? 'report.pdf' : 'image.png',
    mime,
    url: `data:${mime};base64,${Buffer.alloc(size, 1).toString('base64')}`,
  });
  assert.equal(normalizeTaskAttachments([makeAttachment(1024)]).length, 1);
  assert.throws(
    () => normalizeTaskAttachments([makeAttachment(3 * 1024 * 1024), makeAttachment(3 * 1024 * 1024)]),
    error => error.code === 'AGENT_ATTACHMENTS_TOTAL_TOO_LARGE',
    '两个 3MB 附件应超过 5MB 总大小限制',
  );
  assert.throws(
    () => assertZcodeAttachmentSupport('zcode', [makeAttachment(1024, 'application/pdf')]),
    error => error.code === 'AGENT_ZCODE_ATTACHMENT_UNSUPPORTED',
    'ZCode 非图片附件应直接拒绝',
  );
  assert.doesNotThrow(() => assertZcodeAttachmentSupport('zcode', [makeAttachment(1024)]));
  assert.doesNotThrow(() => assertZcodeAttachmentSupport('opencode', [makeAttachment(1024, 'application/pdf')]));
});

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
