import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertZcodeAttachmentSupport,
  buildTaskMessagesSignature,
  createAgentWorkbenchConsole,
  inheritCustomApiKey,
  normalizeModelProviderList,
  normalizeTaskAttachments,
  resolveAgentWorkspace,
} from './agentWorkbenchConsole.js';
import { isAgentWorkbenchInspectMutation } from './agentWorkbenchRoutes.js';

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

test('消息签名能识别同长度正文、思考、错误与工具输出替换', () => {
  const base = [{
    id: 'message-1',
    role: 'assistant',
    status: 'success',
    content: 'AAAA 正文',
    reasoning: '思考甲',
    error: '错误甲',
    tools: [{ id: 'tool-1', status: 'success', input: '输入甲', output: '输出甲' }],
  }];
  const before = buildTaskMessagesSignature(base);
  const variants = [
    [{ ...base[0], content: 'BBBB 正文' }],
    [{ ...base[0], reasoning: '思考乙' }],
    [{ ...base[0], error: '错误乙' }],
    [{ ...base[0], tools: [{ ...base[0].tools[0], input: '输入乙' }] }],
    [{ ...base[0], tools: [{ ...base[0].tools[0], output: '输出乙' }] }],
  ];
  for (const variant of variants) {
    assert.notEqual(buildTaskMessagesSignature(variant), before, '同长度内容替换必须改变签名');
  }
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

test('恢复后的懒加载任务在追加消息前先合并分片，不会丢失新消息', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-lazy-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const shardPath = path.join(dir, 'agent-workbench-messages', 'task-lazy.json');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    fs.writeFileSync(shardPath, JSON.stringify([
      { id: 'm1', role: 'user', content: '历史问题', createdAt: now },
      { id: 'm2', role: 'assistant', content: '历史回答', createdAt: now },
    ]), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-lazy',
      title: '懒加载任务',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'running',
      stage: 'running',
      mode: 'analyze',
      prompt: '继续任务',
      promptPreview: '继续任务',
      messagesStored: true,
      messageCount: 2,
      createdAt: now,
      updatedAt: now,
    }], null, 2));

    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const restored = consoleApi.getTask('task-lazy');
    assert.equal(restored.messages.length, 2, '恢复时任务消息应保持懒加载');

    const resumed = consoleApi.resumeTask('task-lazy');
    assert.deepEqual(
      resumed.task.messages.map(message => message.content),
      ['历史问题', '历史回答', '继续中断的任务'],
      '追加的恢复消息必须与分片历史同时保留',
    );
    assert.equal(consoleApi.getTask('task-lazy').messages.length, 3);

    // 收口为 canceled，避免调度器把测试任务真正跑起来；等待防抖落盘后再清理临时目录
    assert.equal((await consoleApi.cancelTask('task-lazy')).canceled, true);
    await new Promise(resolve => setTimeout(resolve, 800));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('图片附件迁移到独立分片，主任务文件不重复保存 base64 且重试可恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-attachment-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const attachmentPath = path.join(dir, 'agent-workbench-attachments', 'task-attach.json');
  const now = new Date().toISOString();
  const imageUrl = `data:image/png;base64,${Buffer.from('small-image').toString('base64')}`;
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-attach',
      title: '附件迁移测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'error',
      stage: 'error',
      mode: 'analyze',
      prompt: '带图重试',
      promptPreview: '带图重试',
      promptAttachments: [{ name: 'image.png', mime: 'image/png', size: 11, url: imageUrl }],
      createdAt: now,
      updatedAt: now,
    }], null, 2));

    createConsole(sessionStorePath, { enabled: false });
    await new Promise(resolve => setTimeout(resolve, 800));
    const raw = fs.readFileSync(sessionStorePath, 'utf8');
    assert.equal(raw.includes('base64'), false, '主任务文件不应包含附件 base64');
    const stored = JSON.parse(raw);
    assert.equal(stored[0].attachmentsStored, true);
    assert.equal(stored[0].promptAttachments, undefined);
    assert.equal(fs.existsSync(attachmentPath), true, '附件应迁移到独立分片');
    const shard = JSON.parse(fs.readFileSync(attachmentPath, 'utf8'));
    assert.equal(shard.promptAttachments[0].url, imageUrl);

    // 重启后附件按需加载；重试消息仍应带上原图片
    const second = createConsole(sessionStorePath, { enabled: false });
    const retried = second.retryTask('task-attach');
    const userMessage = retried.task.messages.at(-1);
    assert.equal(userMessage.role, 'user');
    assert.equal(userMessage.attachments?.[0]?.url, imageUrl);
    await second.cancelTask('task-attach');
    await new Promise(resolve => setTimeout(resolve, 800));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('损坏的主任务库会先隔离备份，不会静默丢掉原内容', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-corrupt-store-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const corruptText = '[{"id":"broken"';
  try {
    fs.writeFileSync(sessionStorePath, corruptText, 'utf8');
    createConsole(sessionStorePath, { enabled: false });
    await new Promise(resolve => setTimeout(resolve, 900));
    const backups = fs.readdirSync(dir).filter(name => name.startsWith('agent-workbench-sessions.json.corrupt-'));
    assert.equal(backups.length, 1, '应生成一份 .corrupt 备份');
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), corruptText, '备份必须保留原始损坏内容');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('损坏的消息分片按需加载时隔离备份，且不会用空历史覆盖', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-corrupt-messages-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-corrupt-messages.json');
  const corruptText = '[{"id":"m1"';
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(messageStorePath), { recursive: true });
    fs.writeFileSync(messageStorePath, corruptText, 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-corrupt-messages',
      title: '消息损坏测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '测试损坏分片',
      promptPreview: '测试损坏分片',
      createdAt: now,
      updatedAt: now,
      messagesStored: true,
      messagesSignature: 'broken',
      messageCount: 2,
    }], null, 2));

    const console = createConsole(sessionStorePath, { enabled: false });
    const task = console.getTask('task-corrupt-messages');
    assert.equal(task.messagesCorrupt, true);
    assert.equal(task.messages.length, 0);
    const backups = fs.readdirSync(path.dirname(messageStorePath))
      .filter(name => name.startsWith('task-corrupt-messages.json.corrupt-'));
    assert.equal(backups.length, 1, '消息分片应生成 .corrupt 备份');
    assert.equal(fs.readFileSync(path.join(path.dirname(messageStorePath), backups[0]), 'utf8'), corruptText);
    // 没有新增消息时，持久化不能把损坏分片覆盖成空数组
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.equal(fs.readFileSync(messageStorePath, 'utf8'), corruptText);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('供应商改名保留密钥，改 Base URL 需显式确认沿用', () => {
  const previous = [
    { name: 'A', baseApi: 'https://a.example.com/v1', apiKey: 'sk-a', models: [{ name: 'model-a' }], apiProtocol: 'openai' },
    { name: 'B', baseApi: 'https://b.example.com/v1', apiKey: 'sk-b', models: [{ name: 'model-b' }], apiProtocol: 'openai' },
  ];
  const same = normalizeModelProviderList([
    { name: 'A', baseApi: 'https://a.example.com/v1', models: ['model-a'] },
    { name: 'B', baseApi: 'https://b.example.com/v1', models: ['model-b'] },
  ], previous);
  assert.equal(same[0].apiKey, 'sk-a');
  assert.equal(same[1].apiKey, 'sk-b');

  const renamed = normalizeModelProviderList([
    { name: 'A 改名', baseApi: 'https://a.example.com/v1', models: ['model-a'], apiKeyConfigured: true },
    { name: 'B', baseApi: 'https://b.example.com/v1', models: ['model-b'] },
  ], previous);
  assert.equal(renamed[0].apiKey, 'sk-a', '只改供应商名称应保留原密钥');

  const renamedLegacy = normalizeModelProviderList([
    { name: 'A 改名', baseApi: 'https://a.example.com/v1', models: ['model-a'] },
    { name: 'B', baseApi: 'https://b.example.com/v1', models: ['model-b'] },
  ], previous);
  assert.equal(renamedLegacy[0].apiKey, 'sk-a', '旧调用方未带 apiKeyConfigured 时，改名也应保留密钥');

  assert.throws(
    () => normalizeModelProviderList([
      { name: 'A', baseApi: 'https://evil.example.com/v1', models: ['model-a'], apiKeyConfigured: true },
    ], previous),
    error => error.code === 'AGENT_PROVIDER_KEY_BASE_MISMATCH'
      && error.details?.providers?.[0]?.name === 'A'
      && error.details.providers[0].previousBase === 'https://a.example.com/v1',
    '改 Base URL 且未确认时不能静默清空密钥',
  );

  const reused = normalizeModelProviderList([
    { name: 'A', baseApi: 'https://evil.example.com/v1', models: ['model-a'], apiKeyConfigured: true, reuseApiKey: true },
  ], previous);
  assert.equal(reused[0].apiKey, 'sk-a', '显式确认沿用后应保留原密钥');

  const newKey = normalizeModelProviderList([
    { name: 'A', baseApi: 'https://evil.example.com/v1', models: ['model-a'], apiKey: 'sk-new' },
  ], previous);
  assert.equal(newKey[0].apiKey, 'sk-new', '改地址时填写的新密钥应优先使用');

  const addedSameBase = normalizeModelProviderList([
    { name: 'A', baseApi: 'https://a.example.com/v1', models: ['model-a'] },
    { name: 'C', baseApi: 'https://a.example.com/v1', models: ['model-c'], apiKeyConfigured: false },
  ], previous);
  assert.equal(addedSameBase[1].apiKey, '', '新增同地址供应商不能认领旧供应商的密钥');

  const reordered = normalizeModelProviderList([
    { name: 'B', baseApi: 'https://b.example.com/v1', models: ['model-b'] },
    { name: 'A', baseApi: 'https://a.example.com/v1', models: ['model-a'] },
  ], previous);
  assert.equal(reordered[0].name, 'B');
  assert.equal(reordered[0].apiKey, 'sk-b');
  assert.equal(reordered[1].name, 'A');
  assert.equal(reordered[1].apiKey, 'sk-a');
});

test('自定义 API 改地址后不继承旧密钥', () => {
  const current = { enabled: true, baseApi: 'https://old.example.com/v1', apiKey: 'sk-old', model: 'm' };
  const same = inheritCustomApiKey({ enabled: true, baseApi: 'https://old.example.com/v1', apiKey: '' }, current);
  assert.equal(same.apiKey, 'sk-old');
  const changed = inheritCustomApiKey({ enabled: true, baseApi: 'https://new.example.com/v1', apiKey: '' }, current);
  assert.equal(changed.apiKey, '');
  const explicit = inheritCustomApiKey({ enabled: true, baseApi: 'https://new.example.com/v1', apiKey: 'sk-new' }, current);
  assert.equal(explicit.apiKey, 'sk-new');
});

test('未知 workspace id 不再静默回退到第一个工作区', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-workspace-resolve-'));
  try {
    fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
    const options = {
      pluginRoot: root,
      yunzaiRoot: root,
      pluginsRoot: path.join(root, 'plugins'),
      customWorkspaces: [],
    };
    assert.throws(
      () => resolveAgentWorkspace('deleted-project', options),
      error => error?.code === 'AGENT_WORKSPACE_NOT_FOUND',
    );
    const fallback = resolveAgentWorkspace('', options);
    assert.ok(fallback?.id, '空 workspaceId 仍应回到默认工作区');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('恢复任务时未知 workspace 保留原记录并标记 degraded，不自动执行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-missing-workspace-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-missing-workspace',
      title: '已删除项目中的任务',
      providerId: 'opencode',
      workspaceId: 'deleted-project',
      workspaceLabel: '已删除项目',
      workspacePath: path.join(dir, 'gone-project'),
      status: 'pending',
      stage: 'pending',
      mode: 'analyze',
      agent: 'plan',
      prompt: '继续执行',
      promptPreview: '继续执行',
      createdAt: now,
      updatedAt: now,
      queuedAt: now,
    }], null, 2));

    const console = createConsole(sessionStorePath, { enabled: false });
    const task = console.getTask('task-missing-workspace');
    assert.equal(task.workspaceMissing, true);
    assert.equal(task.workspaceId, 'deleted-project');
    assert.equal(task.status, 'error');
    assert.equal(task.stage, 'workspace_missing');
    assert.match(task.error, /原工作目录/);
    await new Promise(resolve => setTimeout(resolve, 700));
    const again = console.getTask('task-missing-workspace');
    assert.equal(again.status, 'error', 'degraded 任务不能被调度器自动执行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('只读模式只拦截 zcode/inspect 的变更操作', () => {
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'all' }), false);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'mcp', operation: 'status' }), false);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'mcp', operation: 'disconnect' }), true);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'workflows' }), false);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'workflow', operation: 'get' }), false);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'workflow', operation: 'delete' }), true);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'workflow', operation: 'move' }), true);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'permissions', operation: 'read' }), false);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'permissions', operation: 'revoke' }), true);
});
