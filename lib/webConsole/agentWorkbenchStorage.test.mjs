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
  isFollowUpDeliveryActive,
  normalizeModelProviderList,
  normalizeTaskAttachments,
  resolveAgentQuestionAnswers,
  resolveFollowUpRetryPlan,
  resolveAgentWorkspace,
  validateAgentQuestionAnswers,
} from './agentWorkbenchConsole.js';
import { isAgentWorkbenchInspectMutation } from './agentWorkbenchRoutes.js';
import { createAgentRestoreStorage, getAgentBackupPaths, inspectAgentBackupSummary, validateAgentBackup } from './agentBackupStorage.js';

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

test('会话消息可按 before 游标分页读取更早历史', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-message-page-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-page.json');
  const now = new Date().toISOString();
  try {
    const allMessages = Array.from({ length: 60 }, (_, index) => ({
      id: `m${index + 1}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `消息 ${index + 1}`,
      createdAt: now,
    }));
    fs.mkdirSync(path.dirname(messageStorePath), { recursive: true });
    fs.writeFileSync(messageStorePath, JSON.stringify(allMessages), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-page',
      title: '分页测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '分页测试',
      promptPreview: '分页测试',
      createdAt: now,
      updatedAt: now,
      messagesStored: true,
      messageCount: 60,
    }], null, 2));

    const console = createAgentWorkbenchConsole({
      sessionStorePath,
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
      },
      logger,
    });
    const task = console.getTask('task-page');
    assert.equal(task.messageCount, 60);
    assert.equal(task.messages.length, 40);
    assert.equal(task.messages[0].id, 'm21');

    const firstPage = console.getTaskMessages('task-page', { before: 'm21', limit: 40 });
    assert.equal(firstPage.messages.length, 20);
    assert.equal(firstPage.messages[0].id, 'm1');
    assert.equal(firstPage.messages[19].id, 'm20');
    assert.equal(firstPage.hasMore, false);
    assert.equal(firstPage.total, 60);

    const secondPage = console.getTaskMessages('task-page', { before: 'm41', limit: 10 });
    assert.deepEqual(secondPage.messages.map(message => message.id), ['m31', 'm32', 'm33', 'm34', 'm35', 'm36', 'm37', 'm38', 'm39', 'm40']);
    assert.equal(secondPage.hasMore, true);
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

test('活跃任务分片损坏后追加消息会先备份再重建，不静默丢前缀', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-corrupt-active-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-active-corrupt.json');
  const corruptText = '[{"id":"history-1"';
  const now = new Date().toISOString();
  try {
    // 旧版主文件内嵌 messages：恢复后任务处于“已加载”状态，并迁移到分片
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-active-corrupt',
      title: '活跃任务损坏测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'error',
      stage: 'error',
      mode: 'analyze',
      agent: 'plan',
      prompt: '重试任务',
      promptPreview: '重试任务',
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: 'm1', role: 'user', content: '历史问题', createdAt: now },
        { id: 'm2', role: 'assistant', content: '历史回答', createdAt: now },
      ],
    }], null, 2));

    const console = createConsole(sessionStorePath, { enabled: false });
    console.flushPendingTaskStore();
    assert.equal(JSON.parse(fs.readFileSync(messageStorePath, 'utf8')).length, 2);

    // 分片在任务仍驻留内存时损坏，随后追加一条重试消息
    fs.writeFileSync(messageStorePath, corruptText, 'utf8');
    const retried = console.retryTask('task-active-corrupt');
    assert.equal(retried.task.messages.length, 3);
    await console.cancelTask('task-active-corrupt');
    await new Promise(resolve => setTimeout(resolve, 900));

    const backups = fs.readdirSync(path.dirname(messageStorePath))
      .filter(name => name.startsWith('task-active-corrupt.json.corrupt-'));
    assert.equal(backups.length, 1, '重写损坏分片前必须先生成 .corrupt 备份');
    assert.equal(fs.readFileSync(path.join(path.dirname(messageStorePath), backups[0]), 'utf8'), corruptText);
    const rebuilt = JSON.parse(fs.readFileSync(messageStorePath, 'utf8'));
    assert.equal(rebuilt.length, 3, '内存窗口中的 3 条消息应写入新分片');
    assert.equal(rebuilt[2].role, 'user');
    assert.match(rebuilt[2].content, /重试上一轮任务/);
    const storedTask = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'))[0];
    assert.equal(storedTask.messagesStored, true);
    assert.equal(storedTask.messageCount, 3);
    assert.ok((storedTask.events || []).some(event => /消息分片/.test(event.message || '')), '必须留下可读的隔离/重建告警事件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('旧导入记录不再接管原会话，新版隔离导入保留本地会话 ID', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-import-legacy-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([
      {
        id: 'agent-import-legacy1',
        title: '旧版导入记录',
        providerId: 'zcode',
        opencodeSessionId: 'ses_legacy123',
        zcodeSessionId: 'zcode-legacy',
        zcodeTaskId: 'zcode-task-legacy',
        workspaceId: 'plugin',
        status: 'success',
        stage: 'done',
        mode: 'analyze',
        prompt: '旧导入',
        promptPreview: '旧导入',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'agent-import-new1',
        title: '新版隔离导入',
        providerId: 'zcode',
        imported: true,
        importRuntimeIsolated: true,
        opencodeSessionId: 'ses_localnew',
        zcodeSessionId: 'zcode-local-new',
        zcodeTaskId: 'zcode-task-local',
        workspaceId: 'plugin',
        status: 'success',
        stage: 'done',
        mode: 'analyze',
        prompt: '新导入',
        promptPreview: '新导入',
        createdAt: now,
        updatedAt: now,
      },
    ], null, 2));

    const console = createConsole(sessionStorePath, { enabled: false });
    const legacy = console.getTask('agent-import-legacy1');
    assert.equal(legacy.imported, true);
    assert.equal(legacy.opencodeSessionId, '');
    assert.equal(legacy.zcodeSessionId, '');
    assert.equal(legacy.zcodeTaskId, '');
    assert.equal(legacy.importedFrom.opencodeSessionId, 'ses_legacy123');
    assert.equal(legacy.importedFrom.zcodeSessionId, 'zcode-legacy');
    assert.equal(legacy.importedFrom.zcodeTaskId, 'zcode-task-legacy');

    const modern = console.getTask('agent-import-new1');
    assert.equal(modern.imported, true);
    assert.equal(modern.opencodeSessionId, 'ses_localnew');
    assert.equal(modern.zcodeSessionId, 'zcode-local-new');
    assert.equal(modern.zcodeTaskId, 'zcode-task-local');

    console.flushPendingTaskStore();
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    const legacyStored = stored.find(item => item.id === 'agent-import-legacy1');
    assert.equal(legacyStored.imported, true);
    assert.equal(legacyStored.importRuntimeIsolated, true);
    assert.equal(legacyStored.opencodeSessionId, '');
    assert.equal(legacyStored.zcodeSessionId, '');
    assert.equal(legacyStored.zcodeTaskId, '');
    const modernStored = stored.find(item => item.id === 'agent-import-new1');
    assert.equal(modernStored.zcodeSessionId, 'zcode-local-new');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('无 SSE 订阅者时跳过事件广播，首个订阅后仍保留断线回放', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-sse-gate-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-sse',
      title: 'SSE 测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: 'SSE 测试',
      promptPreview: 'SSE 测试',
      createdAt: now,
      updatedAt: now,
    }], null, 2));
    const console = createConsole(sessionStorePath, { enabled: false });
    const makeRes = () => {
      const chunks = [];
      return {
        chunks,
        writableEnded: false,
        destroyed: false,
        writeHead: () => {},
        write: chunk => { chunks.push(String(chunk)); return true; },
        end: () => {},
        once: () => {},
      };
    };
    const makeReq = headers => ({ headers, url: '/api/agent-workbench/events', once: () => {} });

    // 从未有订阅者：任务更新不应写入回放环（ready 的事件序号仍为 0）
    console.setTaskPinned('task-sse', true);
    const firstRes = makeRes();
    console.subscribeEvents(makeReq({}), firstRes);
    const readyPayload = firstRes.chunks.join('');
    const readyMatch = /id: ([a-f0-9]{16}):(\d+)\nevent: ready/.exec(readyPayload);
    assert.ok(readyMatch, '订阅时应收到 ready');
    assert.equal(Number(readyMatch[2]), 0, '首次订阅前的事件不能进入回放环');
    const epoch = readyMatch[1];

    // 有订阅者后正常广播并记录回放
    console.setTaskPinned('task-sse', false);
    assert.match(firstRes.chunks.join(''), /event: task/);

    // 断线重连带 Last-Event-ID：应补发订阅后产生的事件
    const replayRes = makeRes();
    console.subscribeEvents(makeReq({ 'last-event-id': `${epoch}:0` }), replayRes);
    assert.match(replayRes.chunks.join(''), /event: task/, '断线重连必须能回放错过的事件');
    await console.shutdownForLifecycle();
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

test('重启恢复完整的 ZCode 控制命令，不再丢失命令正文', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-control-restore-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-control-full',
      title: '排队中的回滚操作',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-full',
      zcodeTaskId: 'zcode-task-full',
      workspaceId: 'plugin',
      status: 'pending',
      stage: 'pending',
      mode: 'analyze',
      agent: 'plan',
      prompt: '上一轮用户问题',
      promptPreview: '上一轮用户问题',
      queuedAt: now,
      createdAt: now,
      updatedAt: now,
      zcodeControl: {
        kind: 'rewind',
        command: '/rewind checkpoint-42',
        label: '回滚到检查点 42',
        checkpointId: 'checkpoint-42',
        queuedAt: now,
        goalAction: '',
        goalObjective: '',
      },
    }], null, 2));

    const console = createAgentWorkbenchConsole({
      sessionStorePath,
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
      },
      logger,
    });
    const task = console.getTask('task-control-full');
    assert.equal(task.status, 'pending');
    assert.equal(task.zcodeControl?.command, '/rewind checkpoint-42');
    assert.equal(task.zcodeControl?.checkpointId, 'checkpoint-42');
    // 断言后取消，避免调度器真的启动 ZCode 子进程
    await console.cancelTask(task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('旧版控制命令快照只有标签时中断任务，不回退成普通 prompt 执行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-control-lost-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-control-legacy',
      title: '旧版排队操作',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-legacy',
      zcodeTaskId: 'zcode-task-legacy',
      workspaceId: 'plugin',
      status: 'pending',
      stage: 'pending',
      mode: 'analyze',
      agent: 'plan',
      prompt: '上一轮用户问题',
      promptPreview: '上一轮用户问题',
      queuedAt: now,
      createdAt: now,
      updatedAt: now,
      zcodeControl: {
        kind: 'rewind',
        label: '回滚会话',
        queuedAt: now,
      },
    }], null, 2));

    const console = createAgentWorkbenchConsole({
      sessionStorePath,
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
      },
      logger,
    });
    const task = console.getTask('task-control-legacy');
    assert.equal(task.status, 'interrupted');
    assert.equal(task.stage, 'control_command_lost');
    assert.match(task.error, /缺少可恢复命令/);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(console.getTask('task-control-legacy').status, 'interrupted', '命令丢失的任务不能被调度器执行');
    // 旧版控制命令丢失属于恢复时修改的状态，必须同步落盘，重启后不能又变回 pending
    console.flushPendingTaskStore();
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'))[0];
    assert.equal(stored.status, 'interrupted');
    assert.equal(stored.stage, 'control_command_lost');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('排队跟进消息支持编辑、调序与撤回，API 返回可管理队列', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-followup-manage-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-followup-manage',
      title: '排队消息管理',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-followup',
      zcodeTaskId: 'zcode-task-followup',
      workspaceId: 'plugin',
      status: 'pending',
      stage: 'pending',
      mode: 'analyze',
      agent: 'plan',
      prompt: '主任务',
      promptPreview: '主任务',
      queuedAt: now,
      createdAt: now,
      updatedAt: now,
      pendingFollowUps: [
        { id: 'followup-a', messageId: 'message-a', prompt: '第一条补充', delivery: 'queue', state: 'pending', createdAt: now },
        { id: 'followup-b', messageId: 'message-b', prompt: '第二条补充', delivery: 'queue', state: 'pending', createdAt: now },
      ],
    }], null, 2));

    const operations = [];
    const console = createAgentWorkbenchConsole({
      sessionStorePath,
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
      },
      logger,
      recordWebConsoleOperation: operation => operations.push(operation),
    });
    const task = console.getTask('task-followup-manage');
    assert.equal(task.pendingFollowUps?.length, 2);

    const updated = console.manageTaskFollowUps('task-followup-manage', {
      action: 'update', followUpId: 'followup-a', prompt: '修改后的第一条',
    });
    assert.equal(updated.pendingFollowUps.find(item => item.id === 'followup-a').prompt, '修改后的第一条');
    const updateAudit = operations.find(operation => operation.details?.action === 'update');
    assert.ok(updateAudit, '修改排队消息应写审计');
    assert.equal(Object.hasOwn(updateAudit.details, 'prompt'), false, '审计不能记录跟进提示词原文');
    assert.equal(updateAudit.details.promptLength, '修改后的第一条'.length);
    assert.equal(updateAudit.details.promptChanged, true);

    const reordered = console.manageTaskFollowUps('task-followup-manage', {
      action: 'reorder', followUpIds: ['followup-b', 'followup-a'],
    });
    assert.deepEqual(reordered.pendingFollowUps.map(item => item.id), ['followup-b', 'followup-a']);

    const removed = console.manageTaskFollowUps('task-followup-manage', {
      action: 'remove', followUpId: 'followup-b',
    });
    assert.deepEqual(removed.pendingFollowUps.map(item => item.id), ['followup-a']);

    const canceled = await console.cancelTask('task-followup-manage');
    assert.equal(canceled.canceled, true);
    assert.equal(canceled.task.pendingFollowUps?.length || 0, 0, '取消后排队跟进必须清空，不能在请求返回后再发送');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('任务列表支持按 Agent 与工作目录筛选', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-task-filter-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([
      { id: 'task-open', title: 'OpenCode 任务', providerId: 'opencode', workspaceId: 'plugin', status: 'success', stage: 'done', mode: 'analyze', prompt: 'a', promptPreview: 'a', createdAt: now, updatedAt: now },
      { id: 'task-zcode', title: 'ZCode 任务', providerId: 'zcode', workspaceId: 'yunzai', status: 'success', stage: 'done', mode: 'analyze', prompt: 'b', promptPreview: 'b', createdAt: now, updatedAt: now },
    ]), null, 2);
    const console = createAgentWorkbenchConsole({
      sessionStorePath,
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
      },
      logger,
    });
    assert.deepEqual(console.listTasks({ provider: 'zcode' }).map(task => task.id), ['task-zcode']);
    assert.deepEqual(console.listTasks({ workspace: 'plugin' }).map(task => task.id), ['task-open']);
    assert.equal(console.listTasks({ provider: 'zcode', workspace: 'plugin' }).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('导入导出保留供应商与完整分片历史', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-import-fidelity-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const shardPath = path.join(dir, 'agent-workbench-messages', 'task-export.json');
  const now = new Date().toISOString();
  try {
    const messages = Array.from({ length: 60 }, (_, index) => ({
      id: `e${index + 1}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `导出消息 ${index + 1}`,
      createdAt: now,
    }));
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    fs.writeFileSync(shardPath, JSON.stringify(messages), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-export',
      title: '导出测试',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-export-session',
      zcodeTaskId: 'zcode-export-task',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '导出测试',
      promptPreview: '导出测试',
      createdAt: now,
      updatedAt: now,
      messagesStored: true,
      messageCount: 60,
    }], null, 2));
    const console = createAgentWorkbenchConsole({
      sessionStorePath,
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
      },
      logger,
    });
    const exported = console.exportTask('task-export');
    assert.equal(exported.version, 2);
    assert.equal(exported.task.providerId, 'zcode');
    assert.equal(exported.task.messages.length, 60);
    assert.equal(exported.task.messageCount, 60);

    const imported = console.importTask(exported);
    assert.equal(imported.providerId, 'zcode');
    assert.equal(imported.imported, true);
    assert.equal(imported.zcodeSessionId, '');
    assert.equal(imported.zcodeTaskId, '');
    assert.equal(imported.importedFrom.zcodeTaskId, 'zcode-export-task');
    assert.equal(imported.messageCount, 60);
    assert.equal(imported.messages.length, 40);
    const importedPage = console.getTaskMessages(imported.id, { before: 'e21', limit: 40 });
    assert.equal(importedPage.messages.length, 20);
    assert.equal(importedPage.messages[0].id, 'e1');
    assert.throws(() => console.getTaskMessages(imported.id, { before: 'expired' }), { code: 'AGENT_MESSAGE_CURSOR_STALE' });
    console.flushPendingTaskStore();
    const restored = createConsole(sessionStorePath, { enabled: false }).getTask(imported.id);
    assert.equal(restored.zcodeTaskId, '');
    assert.equal(restored.importedFrom.zcodeSessionId, 'zcode-export-session');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('问题回答校验数量、单选与选项合法性', () => {
  const request = {
    questions: [
      { header: '范围', question: '选择范围', multiple: false, options: [{ label: 'A' }, { label: 'B' }] },
      { header: '备注', question: '多选', multiple: true, options: [{ label: 'X' }, { label: 'Y' }] },
    ],
  };
  assert.equal(validateAgentQuestionAnswers(request, [['A'], ['X', 'Y']]).ok, true);
  assert.equal(validateAgentQuestionAnswers(request, [['A']]).ok, false);
  assert.equal(validateAgentQuestionAnswers(request, [['A', 'B'], ['X']]).ok, false);
  assert.equal(validateAgentQuestionAnswers(request, [['C'], ['X']]).ok, false);
  assert.equal(validateAgentQuestionAnswers({ questions: [] }, []).ok, true);

  const customRequest = {
    questions: [{ question: '其他', multiple: false, custom: true, options: [{ label: 'A' }] }],
  };
  assert.equal(validateAgentQuestionAnswers(customRequest, [['自定义输入']]).ok, true);
});

test('问题选项 ID 稳定可重排，旧下标 ID 失效，单选自定义覆盖选中项', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-question-id-'));
  try {
    const console = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false });
    const question = {
      header: '范围',
      question: '选择范围',
      multiple: false,
      custom: true,
      options: [{ label: '甲' }, { label: '乙' }],
    };
    const baseRequest = { questions: [question] };
    const serialized = console.serializeTask({
      pendingQuestions: [{ id: 'question-1', questions: [question] }],
    });
    const firstOptions = serialized.pendingQuestions[0].questions[0].options;
    assert.notEqual(firstOptions[0].id, 'option-0', '选项 ID 不再使用下标');
    const idA = firstOptions.find(option => option.label === '甲').id;
    const idB = firstOptions.find(option => option.label === '乙').id;
    assert.notEqual(idA, idB);

    // 重排后同一标签仍映射到同一 ID：旧客户端重排不会静默选错
    const reordered = console.serializeTask({
      pendingQuestions: [{ id: 'question-1', questions: [{ ...question, options: [{ label: '乙' }, { label: '甲' }] }] }],
    });
    const reorderedOptions = reordered.pendingQuestions[0].questions[0].options;
    assert.equal(reorderedOptions.find(option => option.label === '甲').id, idA);
    assert.equal(resolveAgentQuestionAnswers(baseRequest, [['甲']], [[idA]])[0][0], '甲');
    assert.deepEqual(resolveAgentQuestionAnswers(baseRequest, [['乙']], [[idB]])[0], ['乙']);

    // 旧版下标 ID 在选项重排后必须报“选项已更新”，而不是映射到另一个标签
    assert.throws(
      () => resolveAgentQuestionAnswers(baseRequest, [['甲']], [['option-0']]),
      error => error.code === 'AGENT_QUESTION_ANSWERS_INVALID',
    );

    // 单选 + 自定义：前端会同时提交选中项与自定义文本（自定义项 optionId 为 null）
    const customAnswers = resolveAgentQuestionAnswers(baseRequest, [['甲', '自定义答案']], [[idA, null]]);
    assert.deepEqual(customAnswers, [['自定义答案']], '自定义文本应覆盖选中项');
    assert.equal(validateAgentQuestionAnswers(baseRequest, customAnswers).ok, true);

    // 旧客户端回传显示端 300 字截断标签时，解析回完整选项
    const fullLabel = '原始选项'.repeat(100);
    const longRequest = { questions: [{ options: [{ label: fullLabel }] }] };
    const truncated = fullLabel.slice(0, 300);
    assert.deepEqual(resolveAgentQuestionAnswers(longRequest, [[truncated]], [[null]])[0], [fullLabel]);

    // 题数与选项上限：20 题、每题 50 个选项
    const capped = console.serializeTask({
      pendingQuestions: [{
        id: 'question-many',
        questions: Array.from({ length: 25 }, () => ({
          options: Array.from({ length: 60 }, (_, index) => ({ label: `选项 ${index}` })),
        })),
      }],
    });
    assert.equal(capped.pendingQuestions[0].questions.length, 20);
    assert.equal(capped.pendingQuestions[0].questions[0].options.length, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('九题问答不再被 8 题上限截断，且可解析选项 ID', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-question-long-'));
  try {
    const console = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false });
    const fullLabel = '原始选项'.repeat(100);
    const questions = Array.from({ length: 9 }, () => ({ options: [{ label: fullLabel }] }));
    const serialized = console.serializeTask({ pendingQuestions: [{ id: 'question-long', questions }] });
    assert.equal(serialized.pendingQuestions[0].questions.length, 9);
    const ids = serialized.pendingQuestions[0].questions.map(question => [question.options[0].id]);
    const resolved = resolveAgentQuestionAnswers({ questions }, Array.from({ length: 9 }, () => ['预览']), ids);
    assert.deepEqual(resolved, Array.from({ length: 9 }, () => [fullLabel]));
    assert.equal(validateAgentQuestionAnswers({ questions }, resolved).ok, true);
    assert.equal(serialized.pendingQuestions[0].questions[0].options[0].label.length, 300);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('跟进发送取消后不标记 sent，失败重试有上限且延迟', () => {
  const task = { followUps: [{ id: 'followup-1' }], cancelRequested: false, followUpClosing: false };
  const followUp = task.followUps[0];
  assert.equal(isFollowUpDeliveryActive(task, followUp), true);
  assert.equal(isFollowUpDeliveryActive({ ...task, cancelRequested: true }, followUp), false);
  assert.equal(isFollowUpDeliveryActive({ ...task, followUpClosing: true }, followUp), false);
  assert.equal(isFollowUpDeliveryActive({ ...task, followUps: [] }, followUp), false, '取消后队列已清空时不能再标 sent');

  const timeoutPlan = resolveFollowUpRetryPlan({ attempts: 1 }, new Error('请求超时'));
  assert.equal(timeoutPlan.retry, true);
  assert.ok(timeoutPlan.delayMs >= 1000, '超时后必须延迟重试，不能在同一轮 flush 立即重试');
  assert.equal(resolveFollowUpRetryPlan({ attempts: 2 }, new Error('请求超时')).retry, false);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 1 }, new Error('OpenCode 请求失败（400）：bad request')).retry, false);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 1 }, new Error('OpenCode 请求失败（404）：missing')).retry, false);
});

test('从备份恢复 Agent 数据会替换任务库并保存安全副本', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-backup-restore-'));
  const sessionStorePath = path.join(dir, 'data', 'agent-workbench-sessions.json');
  const sourceDir = path.join(dir, 'backup-agent-data');
  const safetyDir = path.join(dir, 'pre-restore');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(sessionStorePath), { recursive: true });
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-old',
      title: '当前任务',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'complete',
      mode: 'analyze',
      prompt: '当前任务',
      promptPreview: '当前任务',
      createdAt: now,
      updatedAt: now,
    }], null, 2));
    fs.writeFileSync(path.join(sourceDir, 'agent-workbench-sessions.json'), JSON.stringify([{
      id: 'task-restored',
      title: '备份任务',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'complete',
      mode: 'analyze',
      prompt: '备份任务',
      promptPreview: '备份任务',
      createdAt: now,
      updatedAt: now,
    }], null, 2));
    fs.mkdirSync(path.join(sourceDir, 'agent-workbench-messages'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'agent-workbench-messages', 'task-restored.json'), '[]', 'utf8');

    const console = createAgentWorkbenchConsole({
      sessionStorePath,
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
      },
      logger,
    });
    const result = await console.restoreFromAgentBackup({ sourceDir, safetyDir });
    assert.equal(result.taskCount, 1);
    assert.equal(console.getTask('task-restored').title, '备份任务');
    assert.throws(() => console.getTask('task-old'), /未找到/);
    assert.equal(fs.existsSync(path.join(safetyDir, 'agent-workbench-sessions.json')), true);
    assert.equal(fs.existsSync(path.join(sessionStorePath, '..', 'agent-workbench-messages', 'task-restored.json')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupRestore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-restore-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const live = path.join(root, 'live');
  fs.mkdirSync(source);
  fs.mkdirSync(live);
  const oldPaths = getAgentBackupPaths(live);
  const newPaths = getAgentBackupPaths(source);
  const task = (id, status = 'success') => ({ id, status, workspaceId: 'plugin', providerId: 'opencode', mode: 'analyze' });
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  write(oldPaths.sessions, [task('task-old')]);
  write(oldPaths.echo, ['old-model']);
  write(newPaths.sessions, [task('task-new', 'pending')]);
  write(newPaths.echo, ['new-model']);
  const makeWorkbench = () => createConsole(oldPaths.sessions, { enabled: false });
  return { root, source, live, oldPaths, newPaths, makeWorkbench, write };
}

test('restore flushes pending edits into its safety copy and parks restored tasks before returning', async t => {
  const { root, source, oldPaths, newPaths, makeWorkbench, write } = setupRestore(t);
  fs.mkdirSync(newPaths.messages);
  fs.mkdirSync(newPaths.attachments);
  write(path.join(newPaths.messages, 'task-new.json'), []);
  write(path.join(newPaths.attachments, 'task-new.json'), { promptAttachments: [], currentAttachments: [] });
  const api = makeWorkbench();
  const snapshot = path.join(root, 'snapshot');
  api.setTaskPinned('task-old', true);
  assert.equal(api.snapshotAgentData(snapshot).included, true);
  assert.equal(JSON.parse(fs.readFileSync(getAgentBackupPaths(snapshot).sessions))[0].pinned, true);
  api.setTaskPinned('task-old', false);
  const operation = api.restoreFromAgentBackup({ sourceDir: source });
  assert.throws(() => api.setTaskPinned('task-old', false), { code: 'AGENT_BACKUP_MAINTENANCE' });
  assert.throws(() => api.snapshotAgentData(path.join(root, 'blocked')), { code: 'AGENT_BACKUP_MAINTENANCE' });
  await assert.rejects(api.restoreFromAgentBackup({ sourceDir: source }), { code: 'AGENT_BACKUP_MAINTENANCE' });
  const result = await operation;
  assert.equal(result.parkedPendingCount, 1);
  assert.equal(JSON.parse(fs.readFileSync(oldPaths.sessions))[0].status, 'interrupted');
  assert.deepEqual(JSON.parse(fs.readFileSync(oldPaths.echo)), ['new-model']);
  const safety = getAgentBackupPaths(result.safetyDir);
  assert.equal(JSON.parse(fs.readFileSync(safety.sessions))[0].pinned, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(safety.echo)), ['old-model']);
  const second = makeWorkbench();
  assert.equal(second.getTask('task-new').status, 'interrupted');
  second.flushPendingTaskStore();
});

test('synchronous write failure rolls back live files and in-memory tasks', async t => {
  const { live, source, oldPaths, makeWorkbench } = setupRestore(t);
  const api = makeWorkbench();
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === oldPaths.sessions && from.startsWith(oldPaths.sessions + '.tmp-')) {
      throw new Error('fixture store write failed');
    }
    return rename(from, to);
  });
  try {
    await assert.rejects(api.restoreFromAgentBackup({ sourceDir: source }), /fixture store write failed/);
  } finally {
    stub.mock.restore();
  }
  assert.equal(api.getTask('task-old').status, 'success');
  assert.throws(() => api.getTask('task-new'), /未找到/);
  assert.equal(JSON.parse(fs.readFileSync(oldPaths.sessions))[0].id, 'task-old');
  assert.deepEqual(JSON.parse(fs.readFileSync(oldPaths.echo)), ['old-model']);
  assert.equal(fs.existsSync(path.join(live, '.agent-workbench-restore')), false);
  api.flushPendingTaskStore();
});

test('startup rolls back a journal left after only one store was swapped', t => {
  const { source, live, oldPaths, makeWorkbench } = setupRestore(t);
  const restoreStorage = createAgentRestoreStorage(oldPaths, logger);
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === oldPaths.echo) throw new Error('fixture interrupted swap');
    return rename(from, to);
  });
  try {
    assert.throws(() => restoreStorage.begin(source, validateAgentBackup(source)), /fixture interrupted swap/);
  } finally {
    stub.mock.restore();
  }
  assert.equal(JSON.parse(fs.readFileSync(oldPaths.sessions))[0].id, 'task-new');
  assert.equal(fs.existsSync(path.join(live, '.agent-workbench-restore')), true);
  const api = makeWorkbench();
  assert.equal(api.getTask('task-old').status, 'success');
  assert.deepEqual(JSON.parse(fs.readFileSync(oldPaths.echo)), ['old-model']);
  assert.equal(fs.existsSync(path.join(live, '.agent-workbench-restore')), false);
  api.flushPendingTaskStore();
});

test('malformed optional stores are rejected before changing the live task library', async t => {
  const { source, oldPaths, newPaths, makeWorkbench, write } = setupRestore(t);
  write(newPaths.archive, { invalid: true });
  const api = makeWorkbench();
  await assert.rejects(api.restoreFromAgentBackup({ sourceDir: source }), { code: 'AGENT_BACKUP_DATA_INVALID' });
  assert.equal(JSON.parse(fs.readFileSync(oldPaths.sessions))[0].id, 'task-old');
  assert.equal(api.getTask('task-old').status, 'success');
  api.flushPendingTaskStore();
});

test('轻量备份摘要忽略系统杂项，但拒绝空分片、未知 JSON 名和缺失引用', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-backup-summary-'));
  try {
    const messages = path.join(root, 'agent-workbench-messages');
    fs.mkdirSync(messages);
    fs.writeFileSync(path.join(root, 'agent-workbench-sessions.json'), '[{"id":"task-1","messagesStored":true}]');
    fs.writeFileSync(path.join(root, 'agent-workbench-archived.json'), '[]');
    fs.writeFileSync(path.join(messages, 'task-1.json'), '[{"role":"user"}]');
    fs.writeFileSync(path.join(messages, '.DS_Store'), 'junk');
    fs.writeFileSync(path.join(messages, 'Thumbs.db'), 'junk');
    fs.writeFileSync(path.join(messages, 'README.txt'), 'junk');
    const summary = inspectAgentBackupSummary(root);
    assert.equal(summary.summary, true);
    assert.equal(summary.included, true);
    assert.equal(summary.fileCount, 3);
    assert.equal(summary.shards.messages.files.has('.DS_Store'), false);
    // 严格校验沿用同一套杂项规则
    assert.equal(validateAgentBackup(root).fileCount, 3);

    fs.writeFileSync(path.join(messages, 'bad.name.json'), '[]');
    assert.throws(() => inspectAgentBackupSummary(root), { code: 'AGENT_BACKUP_DATA_INVALID' });
    fs.rmSync(path.join(messages, 'bad.name.json'));

    fs.writeFileSync(path.join(messages, 'task-1.json'), '');
    assert.throws(() => inspectAgentBackupSummary(root), { code: 'AGENT_BACKUP_DATA_INVALID' });
    assert.throws(() => validateAgentBackup(root), { code: 'AGENT_BACKUP_DATA_INVALID' });

    fs.writeFileSync(path.join(messages, 'task-1.json'), '[{"role":"user"}]');
    fs.writeFileSync(path.join(root, 'agent-workbench-sessions.json'), '[{"id":"task-1","messagesStored":true},{"id":"task-2","messagesStored":true}]');
    assert.throws(() => inspectAgentBackupSummary(root), /缺少任务 task-2/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('恢复启动清理 restore/safety staging，但保留最终安全副本', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-backup-residue-'));
  try {
    const paths = getAgentBackupPaths(parent);
    fs.writeFileSync(paths.sessions, '[]');
    const restoreStage = path.join(parent, '.agent-workbench-restore-staging-AbC123');
    const safetyStage = path.join(parent, '.agent-workbench-safety-AbC123');
    const finalCopy = path.join(parent, 'agent-workbench-pre-restore-keep');
    fs.mkdirSync(restoreStage);
    fs.mkdirSync(safetyStage);
    fs.mkdirSync(finalCopy);
    const storage = createAgentRestoreStorage(paths, logger);
    assert.equal(storage.recover(), false);
    assert.equal(fs.existsSync(restoreStage), false);
    assert.equal(fs.existsSync(safetyStage), false);
    assert.equal(fs.existsSync(finalCopy), true);

    const staleSafety = path.join(parent, '.agent-workbench-safety-ZyX987');
    fs.mkdirSync(staleSafety);
    const old = new Date(Date.now() - 20 * 60 * 1000);
    fs.utimesSync(staleSafety, old, old);
    const saved = storage.saveSafetyCopy();
    assert.equal(fs.existsSync(saved), true);
    assert.equal(fs.existsSync(staleSafety), false);
    assert.equal(fs.existsSync(finalCopy), true);
    fs.rmSync(saved, { recursive: true, force: true });
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
