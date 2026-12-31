import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  assertZcodeAttachmentSupport,
  buildTaskMessagesSignature,
  captureTaskGitBaseline,
  createAgentWorkbenchConsole,
  decodeGitQuotedPath,
  filterChangedFilesSinceBaseline,
  inheritCustomApiKey,
  isFollowUpDeliveryActive,
  isSafeTaskStoreId,
  normalizeModelProviderList,
  normalizeTaskAttachments,
  parseGitChangedFiles,
  parseGitNumstat,
  resolveAgentQuestionAnswers,
  resolveFollowUpRetryPlan,
  resolveAgentWorkspace,
  shouldFallbackZcodeAppServerToCli,
  validateAgentQuestionAnswers,
} from './agentWorkbenchConsole.js';
import { createAgentWorkbenchRoutes, isAgentWorkbenchInspectMutation } from './agentWorkbenchRoutes.js';
import { createAgentRestoreStorage, getAgentBackupPaths, inspectAgentBackupSummary, validateAgentBackup } from './agentBackupStorage.js';
import { buildBundledOpenCodeEnvironment } from './bundledOpenCodeRuntime.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

// 测试隔离：每个控制台都指向临时工作区，且禁用 30s 启动清扫（否则会在真实仓库
// 执行 git branch -D agent-snapshot/* / 清理真实 ZCode 状态目录）。
// afterEach 清掉防抖落盘与调度定时器，避免删掉临时目录后又被定时器重建。
const activeConsoles = [];
afterEach(() => {
  for (const api of activeConsoles.splice(0)) {
    try {
      api.__internals?.disposeTimers?.();
    } catch {
      // 测试清理失败不影响其它用例
    }
  }
});

// 所有测试构造都必须走这里：临时 pluginRoot/yunzaiRoot 避免启动清扫触碰真实仓库，
// 控制台注册到 activeConsoles 以便测试结束后统一清定时器。
function createIsolatedConsole(sessionStorePath, extraOptions = {}) {
  const root = path.dirname(sessionStorePath);
  const pluginRoot = path.join(root, 'workspace-plugin');
  const yunzaiRoot = path.join(root, 'workspace-yunzai');
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.mkdirSync(path.join(yunzaiRoot, 'plugins'), { recursive: true });
  const api = createAgentWorkbenchConsole({
    sessionStorePath,
    pluginRoot,
    yunzaiRoot,
    pluginsRoot: path.join(yunzaiRoot, 'plugins'),
    zcodeStateRoot: path.join(root, 'zcode-state-test'),
    disableStartupSweep: true,
    exposeInternals: true,
    ConfigControl: {
      get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
    },
    logger,
    ...extraOptions,
  });
  activeConsoles.push(api);
  return api;
}

function createConsole(sessionStorePath, workbenchConfig = {}, extraOptions = {}) {
  return createIsolatedConsole(sessionStorePath, {
    ConfigControl: {
      get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: workbenchConfig } } : {}),
    },
    ...extraOptions,
  });
}

// 启动一个本地 OpenCode 假服务：测试只关心跟进投递的请求次数与状态机。
function startFollowUpServer(onRequest) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const index = requests.length;
    requests.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
    await onRequest({ index, req, res });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function injectRunningTask(consoleApi, overrides = {}) {
  const now = new Date().toISOString();
  const task = {
    id: 'task-followup-flight',
    title: '跟进投递测试',
    providerId: 'opencode',
    workspaceId: 'plugin',
    status: 'running',
    stage: 'waiting',
    mode: 'analyze',
    agent: 'plan',
    prompt: '测试任务',
    promptPreview: '测试任务',
    opencodeSessionId: 'ses-followup-test',
    openCodePromptAdmitted: true,
    followUps: [],
    followUpDelivery: 'queue',
    followUpRevision: 0,
    followUpClosing: false,
    messages: [],
    messagesLoaded: true,
    messagesStored: false,
    events: [],
    turnCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  consoleApi.__internals.tasks.set(task.id, task);
  return task;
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
  assert.doesNotThrow(
    () => normalizeTaskAttachments([makeAttachment(1024, 'application/pdf')]),
    '普通文件附件不应被图片白名单拦截',
  );
  assert.throws(
    () => normalizeTaskAttachments([makeAttachment(1024, 'image/svg+xml')]),
    error => error.code === 'AGENT_ATTACHMENT_UNSAFE_IMAGE',
    'SVG 附件必须拒绝，避免前端把 data URL 当可点击图片渲染',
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

test('消息序列化只保留白名单栅格图片 data URL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-raster-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  const pngUrl = `data:image/png;base64,${Buffer.from('raster').toString('base64')}`;
  const svgUrl = `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`;
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-raster',
      title: '栅格图片白名单',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: 'raster',
      createdAt: now,
      updatedAt: now,
      messages: [{
        id: 'message-raster',
        role: 'assistant',
        content: 'done',
        createdAt: now,
        tools: [{
          id: 'tool-raster',
          name: 'read',
          status: 'completed',
          images: [
            { mime: 'image/svg+xml', url: svgUrl },
            { mime: 'image/png', url: pngUrl },
          ],
        }],
        attachments: [
          { name: 'icon.svg', mime: 'image/svg+xml', size: 11, url: svgUrl },
          { name: 'pic.png', mime: 'image/png', size: 6, url: pngUrl },
        ],
      }],
    }], null, 2));

    const api = createConsole(sessionStorePath, { enabled: false });
    const task = api.getTask('task-raster');
    const message = task.messages.find(item => item.id === 'message-raster');
    assert.ok(message, '应返回消息');
    assert.deepEqual(message.tools[0].images.map(item => item.url), [pngUrl], '工具图片只保留栅格 data URL');
    assert.equal(message.attachments.find(item => item.name === 'icon.svg').url, '');
    assert.equal(message.attachments.find(item => item.name === 'pic.png').url, pngUrl);
    await api.__internals.disposeTimers?.();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('task store atomic writes force private temp files and restore existing target modes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-atomic-mode-'));
  const stores = getAgentBackupPaths(dir);
  const now = new Date().toISOString();
  const api = createConsole(stores.sessions, { enabled: false });
  api.__internals.disposeTimers();
  try {
    fs.writeFileSync(stores.sessions, JSON.stringify([{
      id: 'task-atomic-mode', status: 'success', stage: 'done', workspaceId: 'plugin',
      providerId: 'opencode', mode: 'analyze', prompt: 'atomic mode', createdAt: now, updatedAt: now,
    }]));
    if (process.platform !== 'win32') fs.chmodSync(stores.sessions, 0o640);
    const originalMode = fs.statSync(stores.sessions).mode & 0o777;
    const realOpen = fs.openSync;
    const realFchmod = fs.fchmodSync;
    const realChmod = fs.chmodSync;
    const realRename = fs.renameSync;
    const tempFds = new Set();
    const tempModes = [];
    const enforcedModes = [];
    const restoredModes = [];
    const modesAtRename = [];
    const tempPrefix = `${stores.sessions}.tmp-`;
    t.mock.method(fs, 'openSync', (file, flags, mode) => {
      const fd = realOpen(file, flags, mode);
      if (String(file).startsWith(tempPrefix)) {
        tempFds.add(fd);
        tempModes.push(mode);
      }
      return fd;
    });
    t.mock.method(fs, 'fchmodSync', (fd, mode) => {
      if (tempFds.has(fd)) enforcedModes.push(mode);
      return realFchmod(fd, mode);
    });
    t.mock.method(fs, 'chmodSync', (file, mode) => {
      if (String(file) === stores.sessions) restoredModes.push(mode);
      return realChmod(file, mode);
    });
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (String(from).startsWith(tempPrefix) && process.platform !== 'win32') {
        modesAtRename.push(fs.statSync(from).mode & 0o777);
      }
      return realRename(from, to);
    });

    api.flushPendingTaskStore({ force: true });

    assert.deepEqual(tempModes, [0o600], '临时文件必须以 0600 创建');
    assert.deepEqual(enforcedModes, [0o600], '临时文件必须强制 0600，不受 umask 影响');
    assert.deepEqual(restoredModes, [originalMode], 'rename 后必须恢复目标原 mode');
    if (process.platform !== 'win32') {
      assert.deepEqual(modesAtRename, [0o600], 'rename 时临时文件仍须为 0600');
      assert.equal(fs.statSync(stores.sessions).mode & 0o777, 0o640);
      assert.equal(fs.statSync(stores.archive).mode & 0o777, 0o600, '新建目标保留私密权限');
    }
  } finally {
    api.__internals.disposeTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('task store transactions fsync each renamed parent before the next journal or shard write', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-atomic-fsync-'));
  const stores = getAgentBackupPaths(dir);
  const journalPath = path.join(dir, '.agent-workbench-follow-up-rollback.json');
  const attachment = { name: 'order.png', mime: 'image/png', url: 'data:image/png;base64,b3JkZXI=' };
  const api = createConsole(stores.sessions, { enabled: true, zcodeRuntimeMode: 'cli' });
  try {
    const now = new Date().toISOString();
    const task = injectRunningTask(api, {
      id: 'task-atomic-order', providerId: 'zcode', zcodeTaskId: 'zcode-atomic-order',
      status: 'success', stage: 'done',
      followUps: [{
        id: 'followup-atomic-order', messageId: 'message-atomic-order', prompt: 'atomic follow-up',
        attachments: [attachment], attachmentCount: 1, delivery: 'queue', state: 'pending', attempts: 0, createdAt: now,
      }],
      messages: [{
        id: 'message-atomic-order', role: 'user', content: 'atomic follow-up',
        status: 'queued', delivery: 'queue', createdAt: now,
      }],
      attachmentsLoaded: true,
      attachmentsStored: false,
      attachmentsDirty: true,
    });
    api.flushPendingTaskStore({ force: true });
    api.__internals.disposeTimers();

    const realOpen = fs.openSync;
    const realFsync = fs.fsyncSync;
    const realClose = fs.closeSync;
    const realRename = fs.renameSync;
    const directoryFds = new Map();
    const fdDirectories = new Map();
    const events = [];
    let nextFd = 500_000;
    t.mock.method(fs, 'openSync', (file, flags, mode) => {
      const value = String(file);
      if (flags === 'r' && [dir, stores.messages, stores.attachments].includes(value)) {
        const fd = nextFd++;
        directoryFds.set(value, fd);
        fdDirectories.set(fd, value);
        return fd;
      }
      return realOpen(file, flags, mode);
    });
    t.mock.method(fs, 'fsyncSync', fd => {
      const directory = fdDirectories.get(fd);
      if (directory) {
        events.push(`fsync:${directory}`);
        return;
      }
      return realFsync(fd);
    });
    t.mock.method(fs, 'closeSync', fd => {
      if (fdDirectories.delete(fd)) return;
      return realClose(fd);
    });
    t.mock.method(fs, 'renameSync', (from, to) => {
      realRename(from, to);
      events.push(`rename:${path.dirname(String(to))}|${path.basename(String(to))}`);
    });

    task.messagesDirty = true;
    assert.equal(api.__internals.finalizeZcodeQueuedFollowUps(task), true);
    api.__internals.disposeTimers();

    assert.deepEqual(events.filter(event => event.startsWith('rename:')).map(event => {
      const renameTarget = event.slice('rename:'.length);
      return renameTarget.slice(renameTarget.lastIndexOf('|') + 1);
    }), [
      path.basename(journalPath),
      path.basename(journalPath),
      `${task.id}.json`,
      path.basename(journalPath),
      `${task.id}.json`,
      path.basename(journalPath),
      path.basename(stores.sessions),
      path.basename(journalPath),
    ], 'journal、附件、消息和索引必须按既有事务顺序提交');
    for (let index = 0; index < events.length; index += 2) {
      assert.match(events[index], /^rename:/);
      const renamedParent = events[index].slice('rename:'.length).split('|')[0];
      assert.equal(events[index + 1], `fsync:${renamedParent}`,
        '每次 rename 后、下一次 journal 阶段或分片写入前必须完成父目录 fsync');
    }
  } finally {
    api.__internals.disposeTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rename 成功后 chmod/目录 fsync 失败不会被误报为整体写入失败', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-post-rename-warning-'));
  const stores = getAgentBackupPaths(dir);
  const now = new Date().toISOString();
  const api = createConsole(stores.sessions, { enabled: false });
  api.__internals.disposeTimers();
  try {
    fs.writeFileSync(stores.sessions, JSON.stringify([{
      id: 'task-post-rename', status: 'success', stage: 'done', workspaceId: 'plugin',
      providerId: 'opencode', mode: 'analyze', prompt: 'post rename', createdAt: now, updatedAt: now,
    }]));
    const task = injectRunningTask(api, {
      id: 'task-post-rename', status: 'success', stage: 'done', prompt: 'post rename',
    });

    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const realFsync = fs.fsyncSync;
    const realChmod = fs.chmodSync;
    const directoryFd = 910_001;
    t.mock.method(fs, 'openSync', (file, flags, mode) => {
      if (flags === 'r' && path.resolve(String(file)) === path.resolve(dir)) return directoryFd;
      return realOpen(file, flags, mode);
    });
    t.mock.method(fs, 'closeSync', fd => {
      if (fd === directoryFd) return;
      return realClose(fd);
    });
    t.mock.method(fs, 'fsyncSync', fd => {
      if (fd === directoryFd) throw Object.assign(new Error('fixture directory fsync failure'), { code: 'EIO' });
      return realFsync(fd);
    });
    t.mock.method(fs, 'chmodSync', (file, mode) => {
      if (path.resolve(String(file)) === path.resolve(stores.sessions)) {
        throw Object.assign(new Error('fixture chmod failure'), { code: 'EPERM' });
      }
      return realChmod(file, mode);
    });

    assert.doesNotThrow(() => api.flushPendingTaskStore({ force: true }));
    const stored = JSON.parse(fs.readFileSync(stores.sessions, 'utf8'));
    assert.ok(stored.some(item => item.id === task.id), '新内容必须已经发布到磁盘');
  } finally {
    api.__internals.disposeTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retry fails closed for corrupt, invalid, or unreadable attachments and preserves valid attachments', async t => {
  const attachment = { name: 'synthetic.png', mime: 'image/png', url: 'data:image/png;base64,c3ludGhldGlj' };
  const scenarios = [
    {
      name: 'corrupt JSON',
      shard: '{"promptAttachments":',
    },
    {
      name: 'invalid attachment payload',
      shard: JSON.stringify({
        promptAttachments: [{ name: 'broken.png', mime: 'image/png', url: 'https://invalid.example/image.png' }],
        currentAttachments: [],
      }),
    },
    {
      name: 'empty shard object',
      shard: '{}',
    },
    {
      name: 'missing current attachments field',
      shard: JSON.stringify({ promptAttachments: [attachment] }),
    },
    {
      name: 'missing prompt attachments field',
      shard: JSON.stringify({ currentAttachments: [attachment] }),
    },
    {
      name: 'read failure',
      shard: JSON.stringify({ promptAttachments: [attachment], currentAttachments: [] }),
      readError: Object.assign(new Error('fixture attachment read failure'), { code: 'EPERM' }),
    },
    {
      name: 'valid attachment',
      shard: JSON.stringify({ promptAttachments: [attachment], currentAttachments: [] }),
      valid: true,
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-retry-attachments-'));
      const stores = getAgentBackupPaths(dir);
      const attachmentPath = path.join(stores.attachments, 'task-retry-attachments.json');
      const now = new Date().toISOString();
      let api;
      let readMock;
      try {
        fs.mkdirSync(stores.attachments, { recursive: true });
        fs.writeFileSync(stores.sessions, JSON.stringify([{
          id: 'task-retry-attachments',
          title: '附件重试测试',
          providerId: 'opencode',
          workspaceId: 'plugin',
          status: 'error',
          stage: 'error',
          mode: 'analyze',
          prompt: '带附件重试',
          promptPreview: '带附件重试',
          attachmentsStored: true,
          createdAt: now,
          updatedAt: now,
        }]));
        fs.writeFileSync(attachmentPath, scenario.shard, 'utf8');
        api = createConsole(stores.sessions, { enabled: false });
        const task = api.__internals.tasks.get('task-retry-attachments');
        api.__internals.disposeTimers();
        const beforeTask = snapshotFollowUpTask(task);
        const beforeIndex = fs.readFileSync(stores.sessions, 'utf8');
        if (scenario.readError) {
          const readFile = fs.readFileSync;
          readMock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (String(file) === attachmentPath) throw scenario.readError;
            return readFile(file, ...args);
          });
        }

        if (scenario.valid) {
          const retried = api.retryTask(task.id);
          assert.equal(retried.task.status, 'pending');
          assert.equal(retried.task.messages.at(-1).attachments[0].url, attachment.url);
          assert.equal(api.__internals.tasks.get(task.id).currentAttachments[0].url, attachment.url);
        } else {
          assert.throws(
            () => api.retryTask(task.id),
            error => error.statusCode === 409 && error.code === 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE',
          );
          assert.equal(task.attachmentsLoadFailed, true, '附件加载失败必须标记到原任务');
          assert.equal(api.getTask(task.id).attachmentsLoadFailed, true);
          readMock?.mock.restore();
          readMock = null;
          assert.deepEqual(snapshotFollowUpTask(task), beforeTask, '附件不可用不得提交候选任务');
          assert.equal(fs.readFileSync(stores.sessions, 'utf8'), beforeIndex, '附件不可用不得改写索引');
          assert.equal(fs.readFileSync(attachmentPath, 'utf8'), scenario.shard, '损坏/不可读分片必须保留');
          const backups = fs.readdirSync(stores.attachments)
            .filter(name => name.startsWith('task-retry-attachments.json.corrupt-'));
          assert.ok(backups.length >= 1, '不可用分片应隔离备份');
          assert.equal(fs.readFileSync(path.join(stores.attachments, backups[0]), 'utf8'), scenario.shard);
          assert.equal(api.__internals.hasScheduledTaskDispatch(), false);
        }
      } finally {
        readMock?.mock.restore();
        api?.__internals.disposeTimers();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test('new turn and new follow-up attachments cannot overwrite an unloaded corrupt shard', async t => {
  const attachment = { name: 'synthetic.txt', mime: 'text/plain', url: 'data:text/plain;base64,c3ludGhldGlj' };
  const cases = [
    {
      name: 'new turn with attachments',
      status: 'success',
      stage: 'done',
      payload: { prompt: 'synthetic new turn', attachments: [attachment] },
    },
    {
      name: 'new turn without attachments',
      status: 'success',
      stage: 'done',
      payload: { prompt: 'synthetic text-only new turn' },
    },
    {
      name: 'running follow-up with attachments',
      status: 'pending',
      stage: 'pending',
      payload: { prompt: 'synthetic follow-up', attachments: [attachment] },
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-corrupt-new-turn-'));
      const stores = getAgentBackupPaths(dir);
      const id = `task-corrupt-${scenario.name.replace(/\s+/g, '-')}`;
      const shard = '{"promptAttachments":';
      let api;
      try {
        fs.mkdirSync(stores.attachments, { recursive: true });
        api = createConsole(stores.sessions, { enabled: true });
        const task = injectRunningTask(api, {
          id,
          status: scenario.status,
          stage: scenario.stage,
          prompt: 'synthetic task',
          promptPreview: 'synthetic task',
          attachmentsStored: true,
          attachmentsLoaded: false,
        });
        const shardPath = path.join(stores.attachments, `${id}.json`);
        fs.writeFileSync(shardPath, shard, 'utf8');
        api.__internals.disposeTimers();
        const beforeTask = snapshotFollowUpTask(task);

        await assert.rejects(
          api.createTask({ sessionId: id, ...scenario.payload }),
          error => error.statusCode === 409 && error.code === 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE',
        );
        assert.equal(fs.readFileSync(shardPath, 'utf8'), shard, '损坏分片不得被新轮次/跟进覆盖');
        assert.equal(task.attachmentsLoadFailed, true);
        assert.deepEqual(task.followUps, beforeTask.followUps);
        assert.deepEqual(task.messages, beforeTask.messages);
        assert.equal(api.__internals.hasScheduledTaskDispatch(), false);
        assert.ok(
          fs.readdirSync(stores.attachments).some(name => name.startsWith(`${id}.json.corrupt-`)),
          '损坏分片必须留下隔离备份',
        );
      } finally {
        api?.__internals.disposeTimers();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test('legacy inline attachment corruption is marked load-failed and blocks retry', async t => {
  const attachment = { name: 'broken.png', mime: 'image/png', url: 'https://invalid.example/image.png' };
  const scenarios = [
    { name: 'invalid inline data URL', promptAttachments: [attachment] },
    { name: 'non-array inline field', promptAttachments: { invalid: true } },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-inline-attachment-'));
      const stores = getAgentBackupPaths(dir);
      const now = new Date().toISOString();
      try {
        fs.writeFileSync(stores.sessions, JSON.stringify([{
          id: 'task-inline-attachment', title: '旧版内联附件', providerId: 'opencode',
          workspaceId: 'plugin', status: 'error', stage: 'error', mode: 'analyze',
          prompt: '带附件重试', promptPreview: '带附件重试',
          promptAttachments: scenario.promptAttachments,
          createdAt: now, updatedAt: now,
        }]));
        const restored = createConsole(stores.sessions, { enabled: false });
        restored.__internals.disposeTimers();
        const task = restored.__internals.tasks.get('task-inline-attachment');
        assert.equal(task.attachmentsLoadFailed, true, '旧内联附件归一化失败必须显式标记');
        assert.deepEqual(task.promptAttachments, []);
        assert.deepEqual(task.currentAttachments, []);
        assert.equal(restored.getTask(task.id).attachmentsLoadFailed, true);
        const beforeIndex = fs.readFileSync(stores.sessions, 'utf8');
        assert.throws(() => restored.retryTask(task.id), {
          statusCode: 409, code: 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE',
        });
        assert.equal(fs.readFileSync(stores.sessions, 'utf8'), beforeIndex, '拒绝重试不得改写索引');
        assert.equal(fs.existsSync(path.join(stores.attachments, `${task.id}.json`)), false,
          '失败的内联附件不得被静默迁移成空分片');
        assert.equal(restored.__internals.hasScheduledTaskDispatch(), false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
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

    const console = createIsolatedConsole(sessionStorePath);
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
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'mcp', mode: 'status' }), false);
  // 只有空 operation + mode:'status' 是纯读取；operation 非空一律按写处理
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'mcp', operation: 'status' }), true);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'mcp', operation: 'status', mode: 'status' }), true);
  // connect 会启动 app-server/MCP 进程并可能等待 OAuth；缺省 mode 也按 connect 处理
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'mcp', mode: 'connect' }), true);
  assert.equal(isAgentWorkbenchInspectMutation({ action: 'mcp' }), true);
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

    const console = createIsolatedConsole(sessionStorePath);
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

    const console = createIsolatedConsole(sessionStorePath);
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
      messages: [
        { id: 'message-a', role: 'user', content: '第一条补充', status: 'queued', delivery: 'queue', createdAt: now },
        { id: 'message-b', role: 'user', content: '第二条补充', status: 'queued', delivery: 'queue', createdAt: now },
      ],
    }], null, 2));

    const operations = [];
    const console = createIsolatedConsole(sessionStorePath, {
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
    const console = createIsolatedConsole(sessionStorePath);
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
    const console = createIsolatedConsole(sessionStorePath);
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

test('导入任务在返回前同步写入索引，取消防抖写后仍可恢复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-import-durable-'));
  const stores = getAgentBackupPaths(dir);
  try {
    const api = createIsolatedConsole(stores.sessions);
    const imported = api.importTask({
      title: '同步落盘导入',
      providerId: 'opencode',
      prompt: '导入内容',
      messages: [{
        id: 'import-message-1',
        role: 'user',
        content: '导入内容',
        createdAt: new Date().toISOString(),
      }],
    });
    const indexed = JSON.parse(fs.readFileSync(stores.sessions, 'utf8'));
    assert.equal(
      indexed.some(item => item.id === imported.id),
      true,
      '导入接口返回前索引必须已落盘',
    );
    // 模拟紧接着的强杀：尚未执行的防抖写不再有机会补写。
    api.__internals.disposeTimers();
    const restoredApi = createConsole(stores.sessions, { enabled: false });
    try {
      assert.equal(restoredApi.getTask(imported.id).title, '同步落盘导入');
    } finally {
      restoredApi.__internals.disposeTimers();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('导出会先加载懒加载附件，导入非法附件显式失败', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-export-attachments-'));
  const stores = getAgentBackupPaths(dir);
  const now = new Date().toISOString();
  const attachment = {
    name: 'lazy.png',
    mime: 'image/png',
    url: 'data:image/png;base64,c3ludGhldGlj',
    size: 9,
  };
  const currentAttachment = {
    name: 'current.png',
    mime: 'image/png',
    url: 'data:image/png;base64,Y3VycmVudA==',
    size: 7,
  };
  try {
    fs.mkdirSync(stores.attachments, { recursive: true });
    fs.writeFileSync(path.join(stores.attachments, 'task-lazy-export.json'), JSON.stringify({
      promptAttachments: [attachment],
      currentAttachments: [currentAttachment],
    }), 'utf8');
    fs.writeFileSync(stores.sessions, JSON.stringify([{
      id: 'task-lazy-export',
      title: '懒加载附件导出',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '导出附件',
      promptPreview: '导出附件',
      createdAt: now,
      updatedAt: now,
      messagesStored: false,
      messages: [],
      attachmentsStored: true,
      attachmentsCurrentDropped: false,
    }]), 'utf8');

    const consoleApi = createIsolatedConsole(stores.sessions);
    const exported = consoleApi.exportTask('task-lazy-export');
    assert.equal(exported.task.attachmentsStored, false);
    assert.equal(exported.task.promptAttachments.length, 1);
    assert.equal(exported.task.promptAttachments[0].url, attachment.url);
    assert.equal(exported.task.currentAttachments.length, 1);
    assert.equal(exported.task.currentAttachments[0].url, currentAttachment.url);

    const imported = consoleApi.importTask(exported);
    const importedTask = consoleApi.__internals.tasks.get(imported.id);
    assert.equal(importedTask.promptAttachments.length, 1);
    assert.equal(importedTask.promptAttachments[0].url, attachment.url);
    assert.equal(importedTask.currentAttachments.length, 1);
    assert.equal(importedTask.currentAttachments[0].url, currentAttachment.url);
    assert.equal(importedTask.attachmentsCurrentDropped, false);

    assert.throws(
      () => consoleApi.importTask({
        title: '非法附件',
        workspaceId: 'plugin',
        prompt: '非法附件',
        promptAttachments: [{ name: 'bad', mime: 'image/png', url: '', size: -1 }],
      }),
      { code: 'AGENT_IMPORT_ATTACHMENTS_INVALID' },
    );
    assert.throws(
      () => consoleApi.importTask({
        title: '附件过多',
        workspaceId: 'plugin',
        prompt: '附件过多',
        promptAttachments: Array.from({ length: 5 }, (_, index) => ({
          ...attachment,
          name: `extra-${index}.png`,
        })),
      }),
      { code: 'AGENT_IMPORT_ATTACHMENTS_INVALID' },
    );

    consoleApi.flushPendingTaskStore({ force: true });
    consoleApi.__internals.disposeTimers();
    const restarted = createIsolatedConsole(stores.sessions);
    const restoredTask = restarted.__internals.tasks.get(imported.id);
    assert.equal(restoredTask.attachmentsCurrentDropped, false, '导入的 current 附件必须跨重启保留');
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
  // 主轮收尾窗口内 POST 仍可能返回：不能因为 closing 丢弃已完成的投递（否则会停在 admitting）
  assert.equal(isFollowUpDeliveryActive({ ...task, followUpClosing: true }, followUp), true);
  assert.equal(isFollowUpDeliveryActive({ ...task, followUps: [] }, followUp), false, '取消后队列已清空时不能再标 sent');

  // 超时/中止/已收到响应/响应解析失败都可能已被上游受理：一律不自动重投
  const timeoutPlan = resolveFollowUpRetryPlan({ attempts: 1 }, Object.assign(new Error('请求超时'), { name: 'TimeoutError' }));
  assert.equal(timeoutPlan.retry, false);
  assert.equal(timeoutPlan.failed, true);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 2 }, new Error('请求超时')).retry, false);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 1 }, new Error('OpenCode 请求失败（500）：gateway timeout')).retry, false);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 1 }, new Error('OpenCode 请求失败（400）：bad request')).retry, false);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 1 }, new Error('OpenCode 请求失败（404）：missing')).retry, false);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 1 }, new SyntaxError('Unexpected token')).retry, false);
  // 明确连接未建立（ECONNREFUSED / 连接阶段超时）才允许有限延迟重试
  const refused = resolveFollowUpRetryPlan({ attempts: 1 }, Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
  assert.equal(refused.retry, true);
  assert.ok(refused.delayMs >= 1000);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 2 }, Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })).retry, false);
  assert.equal(resolveFollowUpRetryPlan({ attempts: 1 }, Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })).retry, false);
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

    const console = createIsolatedConsole(sessionStorePath);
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
  // inspect 的 MCP 分支也会启动 app-server/等待 OAuth：维护期间 connect 与任何显式
  // operation 都必须按写操作拒绝，不能因为路由名叫 inspect 就放过去。
  // 先创建 promise（内部在首个 await 前同步拒绝），避免等待其他断言时维护态提前结束。
  const inspectMutations = [
    api.inspectZcodeRuntime({ action: 'mcp' }),
    api.inspectZcodeRuntime({ action: 'mcp', mode: 'connect' }),
    api.inspectZcodeRuntime({ action: 'mcp', operation: 'status', mode: 'status' }),
  ];
  assert.throws(() => api.setTaskPinned('task-old', false), { code: 'AGENT_BACKUP_MAINTENANCE' });
  assert.throws(() => api.snapshotAgentData(path.join(root, 'blocked')), { code: 'AGENT_BACKUP_MAINTENANCE' });
  await assert.rejects(api.restoreFromAgentBackup({ sourceDir: source }), { code: 'AGENT_BACKUP_MAINTENANCE' });
  for (const inspectMutation of inspectMutations) {
    await assert.rejects(inspectMutation, { code: 'AGENT_BACKUP_MAINTENANCE' });
  }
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

test('a completed rollback stays successful if retiring its journal fails', async t => {
  const { source, live, oldPaths, makeWorkbench, write } = setupRestore(t);
  const api = makeWorkbench();
  const active = path.join(live, '.agent-workbench-restore');
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === oldPaths.sessions && from.startsWith(oldPaths.sessions + '.tmp-')) {
      throw new Error('fixture store write failed');
    }
    if (from === active) throw new Error('fixture journal retirement failed');
    return rename(from, to);
  });
  try {
    await assert.rejects(api.restoreFromAgentBackup({ sourceDir: source }), error => (
      error.message === 'fixture store write failed' && !(error instanceof AggregateError)
    ));
    assert.ok(fs.existsSync(active));
    assert.equal(api.getTask('task-old').status, 'success');
    api.setTaskPinned('task-old', true);
    // An originally absent store can come into existence after rollback. It must
    // survive recovery even if the old journal is still present at startup.
    write(oldPaths.archive, [{ id: 'after-rollback' }]);
    assert.equal(createAgentRestoreStorage(oldPaths, logger).recover(), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(oldPaths.archive)), [{ id: 'after-rollback' }]);
  } finally {
    stub.mock.restore();
  }
  assert.equal(createAgentRestoreStorage(oldPaths, logger).recover(), false);
  assert.equal(fs.existsSync(active), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(oldPaths.archive)), [{ id: 'after-rollback' }]);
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
    // 新鲜 safety staging 可能正被并发保存使用，recover 不能按名称直接删除。
    assert.equal(fs.existsSync(safetyStage), true);
    const stageOld = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(safetyStage, stageOld, stageOld);
    assert.equal(storage.recover(), false);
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

test('主轮进入收尾时在途跟进成功仍落账，不会卡在 admitting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-followup-flight-ok-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let markFirstStarted;
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const { server, requests, url } = await startFollowUpServer(async ({ index, res }) => {
    if (index === 0) {
      markFirstStarted();
      await firstGate;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `om-${index + 1}` }));
  });
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = injectRunningTask(consoleApi, { openCodeServer: { url, username: 'user', password: 'pass' } });
    const pending = consoleApi.__internals.enqueueTaskFollowUp(task, { prompt: '运行中补充要求' });
    await firstStarted;
    // 模拟主轮空闲后进入收尾窗口，此时 POST 仍在途；返回结果不能被丢弃
    task.followUpClosing = true;
    releaseFirst();
    await pending;

    assert.equal(requests.length, 1);
    assert.equal(task.followUps.length, 0, '成功后队列必须清空');
    assert.equal(task.followUps.some(item => item.state === 'pending' || item.state === 'admitting'), false);
    const message = task.messages.find(item => item.role === 'user' && item.delivery === 'queue');
    assert.equal(message?.status, 'sent', '在途成功必须标记 sent');
    assert.equal(task.followUpClosing, true, '落账逻辑不能擅自改回主轮标记');
    consoleApi.flushPendingTaskStore({ force: true });
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('跟进连接未建立时只做一次延迟重试，最终失败不自动重投', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-followup-retry-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  // 只占用 127.0.0.1 的端口而向 127.0.0.2 发起请求：端口不会被并行测试重新占用，
  // 目标地址又必然 ECONNREFUSED，稳定走“连接未建立”重试路径。
  // 不能用 127.0.0.1:1（fetch 规范视为 bad port，不会产生可重试错误码）。
  const holder = http.createServer((req, res) => res.end('unexpected'));
  await new Promise((resolve, reject) => {
    holder.once('error', reject);
    holder.listen(0, '127.0.0.1', resolve);
  });
  const deadUrl = `http://127.0.0.2:${holder.address().port}`;
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = injectRunningTask(consoleApi, {
      openCodeServer: { url: deadUrl, username: 'user', password: 'pass' },
    });
    await consoleApi.__internals.enqueueTaskFollowUp(task, { prompt: '连接失败时重试一次' });
    const followUp = task.followUps[0];
    assert.ok(followUp, '连接未建立应保留在队列等待延迟重试');
    assert.equal(followUp.state, 'pending');
    assert.equal(followUp.attempts, 1);
    assert.ok(task.followUpRetryTimer, '连接未建立必须安排延迟重试');
    const retryPromise = task.followUpRetryPromise;
    assert.ok(retryPromise);

    // 重试窗口内 flush 不能绕过延迟立即重投
    assert.equal(await consoleApi.__internals.scheduleTaskFollowUpFlush(task), false);
    assert.equal(followUp.attempts, 1, '重试窗口内不能产生新的投递');

    await retryPromise;
    await task.followUpFlushPromise;
    assert.equal(followUp.attempts, 2, '定时器只重投一次');
    assert.equal(followUp.state, 'failed');
    assert.equal(task.followUps.length, 0, '失败后从队列移除，交给用户手动重试');
    assert.equal(task.followUpRetryTimer, null);
    const message = task.messages.find(item => item.role === 'user' && item.delivery === 'queue');
    assert.equal(message?.status, 'error');
    assert.ok((task.events || []).some(event => /手动重试/.test(event.message || '')), '失败提示需引导手动重试');
    consoleApi.flushPendingTaskStore({ force: true });
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    await new Promise(resolve => holder.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除内存窗口外的旧消息后，重写分片与重新加载都不再包含该消息', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-delete-old-message-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-delete-old.json');
  const now = new Date().toISOString();
  try {
    const allMessages = Array.from({ length: 60 }, (_, index) => ({
      id: `d${index + 1}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `消息 ${index + 1}`,
      openCodeMessageId: `msg_${index + 1}`,
      createdAt: now,
    }));
    fs.mkdirSync(path.dirname(messageStorePath), { recursive: true });
    fs.writeFileSync(messageStorePath, JSON.stringify(allMessages), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-delete-old',
      title: '删除旧消息测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '删除旧消息',
      promptPreview: '删除旧消息',
      createdAt: now,
      updatedAt: now,
      messagesStored: true,
      messageCount: 60,
    }], null, 2));

    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const loaded = consoleApi.getTask('task-delete-old');
    assert.equal(loaded.messages.length, 40);
    assert.equal(loaded.messages[0].id, 'd21', '内存窗口只有最近 40 条');

    // d5 不在内存窗口里：只过滤内存会被“分片前缀 + 内存窗口”重建写回来
    const liveTask = consoleApi.__internals.tasks.get('task-delete-old');
    consoleApi.__internals.removeTaskMessageLocally(liveTask, 'msg_5');
    // 删除接口立即返回的 messageCount 必须与分页 total 一致，窗口起点同步前移
    const immediate = consoleApi.serializeTask(liveTask, { includeMessages: true });
    const immediatePage = consoleApi.getTaskMessages('task-delete-old', { limit: 100 });
    assert.equal(immediate.messageCount, 59, '删除后 messageCount 必须立即扣减');
    assert.equal(immediatePage.total, 59);
    assert.equal(immediate.messageCount, immediatePage.total, '删除接口条数必须与分页 total 一致');
    assert.equal(liveTask.messagesWindowStart, 19, '删除窗口前的旧消息后窗口起点应前移');
    assert.equal(liveTask.messagesWindowStart + liveTask.messages.length, immediate.messageCount);
    consoleApi.flushPendingTaskStore({ force: true });

    const shard = JSON.parse(fs.readFileSync(messageStorePath, 'utf8'));
    assert.equal(shard.length, 59);
    assert.equal(shard.some(message => message.id === 'd5'), false, '重写分片必须真正移除被删旧消息');
    assert.equal(shard[0].id, 'd1');
    const storedTask = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'))[0];
    assert.equal(Object.hasOwn(storedTask, '_deletedMessageIds'), false, '瞬态删除集合不能落盘');

    const reloaded = createConsole(sessionStorePath, { enabled: false });
    const page = reloaded.getTaskMessages('task-delete-old', { before: 'd21', limit: 40 });
    assert.equal(page.total, 59);
    assert.equal(page.messages.some(message => message.id === 'd5'), false, '重新加载不能把已删消息带回来');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复回滚失败后保留内存快照，读操作不碰半恢复分片且运行时停摆', async t => {
  const { source, oldPaths, write } = setupRestore(t);
  // 构造懒加载任务 + 损坏分片：若恢复失败后读任务仍去读盘，会生成 .corrupt 或改写内存窗口
  const shardPath = path.join(oldPaths.messages, 'task-old.json');
  fs.mkdirSync(oldPaths.messages, { recursive: true });
  const shardText = '[{"id":"msg_history"';
  fs.writeFileSync(shardPath, shardText, 'utf8');
  write(oldPaths.sessions, [{
    id: 'task-old',
    title: '当前任务',
    providerId: 'opencode',
    workspaceId: 'plugin',
    status: 'success',
    stage: 'complete',
    mode: 'analyze',
    prompt: '当前任务',
    promptPreview: '当前任务',
    messagesStored: true,
    messageCount: 1,
  }]);

  const api = createConsole(oldPaths.sessions, { enabled: false }, { exposeInternals: true });
  // 残留的跟进重试定时器与 SSE 订阅：回滚失败后必须被停止/关闭
  const liveTask = api.__internals.tasks.get('task-old');
  liveTask.followUps = [{ id: 'followup-rollback', messageId: 'msg_missing', prompt: '残留跟进', state: 'pending', attempts: 0 }];
  api.__internals.scheduleTaskFollowUpRetry(liveTask);
  const retryPromise = liveTask.followUpRetryPromise;
  assert.ok(liveTask.followUpRetryTimer, '测试前应存在重试定时器');
  let sseClosed = false;
  const sseRes = {
    writableEnded: false,
    destroyed: false,
    writeHead: () => {},
    write: () => true,
    once: () => {},
    end() { this.writableEnded = true; sseClosed = true; },
  };
  api.subscribeEvents({ headers: {}, url: '/api/agent-workbench/events', once: () => {} }, sseRes);
  assert.equal(sseClosed, false);

  const rename = fs.renameSync;
  const renameStub = t.mock.method(fs, 'renameSync', (from, to) => {
    const fromText = String(from);
    if (to === oldPaths.sessions && fromText.startsWith(`${oldPaths.sessions}.tmp-`)) {
      throw new Error('fixture store write failed');
    }
    if (to === oldPaths.echo && fromText.includes(`${path.sep}.agent-workbench-restore${path.sep}undo${path.sep}`)) {
      throw new Error('fixture rollback failed');
    }
    return rename(from, to);
  });
  try {
    await assert.rejects(
      api.restoreFromAgentBackup({ sourceDir: source }),
      error => error instanceof AggregateError
        && error.errors.length === 2
        && /fixture store write failed/.test(String(error.errors[0]?.message || ''))
        && /fixture rollback failed/.test(String(error.errors[1]?.message || '')),
      '回滚失败必须抛出包含恢复错误与回滚错误的 AggregateError',
    );
  } finally {
    renameStub.mock.restore();
  }
  // 内存快照必须恢复：控制台不能变成空库
  assert.equal(api.getTask('task-old').status, 'success');
  assert.throws(() => api.getTask('task-new'), /未找到/);

  // 读任务/分页/导出只能使用内存窗口：不能读半恢复分片、不能生成 .corrupt、不能改写 messagesLoaded
  const task = api.getTask('task-old');
  assert.deepEqual(task.messages, []);
  assert.equal(task.messagesCorrupt, false);
  const page = api.getTaskMessages('task-old', { limit: 10 });
  assert.equal(page.total, 0);
  assert.deepEqual(page.messages, []);
  const exported = api.exportTask('task-old');
  assert.equal(exported.omittedMessageCount, 0);
  assert.deepEqual(exported.task.messages, []);
  assert.equal(liveTask.messagesLoaded, false, '读操作不能假装完成了懒加载');
  assert.notEqual(liveTask.messagesCorrupt, true, '半恢复磁盘不能触发损坏标记');
  const corruptBackups = fs.readdirSync(oldPaths.messages).filter(name => name.includes('.corrupt-'));
  assert.equal(corruptBackups.length, 0, '半恢复状态下读任务不能生成 .corrupt 备份');
  assert.equal(fs.readFileSync(shardPath, 'utf8'), shardText, '半恢复分片内容不能被读改写');

  // 回滚失败后必须停掉重试定时器/事件流
  assert.equal(liveTask.followUpRetryTimer, null);
  assert.equal(liveTask.followUpRetryPromise, null);
  await retryPromise;
  assert.equal(sseClosed, true, '恢复失败后 SSE 事件流应关闭');

  // 磁盘可能处于半恢复状态：写操作必须被维护态拒绝，避免覆盖半恢复文件
  // 只读 payload 仍可用，并明确告知恢复失败；写操作必须被专用维护错误拒绝
  const recoveryPayload = await api.buildPayload();
  assert.equal(recoveryPayload.data.recoveryRequired, true);
  assert.match(recoveryPayload.data.recoveryError, /回滚失败/);
  assert.throws(() => api.setTaskPinned('task-old', true), { code: 'AGENT_RECOVERY_REQUIRED' });
  assert.throws(() => api.importTask({ prompt: '回滚失败后不允许写入' }), { code: 'AGENT_RECOVERY_REQUIRED' });
});

test('消息分片内容为 null 时视为损坏，隔离备份而不是静默当空', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-null-messages-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-null-messages.json');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(messageStorePath), { recursive: true });
    fs.writeFileSync(messageStorePath, 'null', 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-null-messages',
      title: 'null 分片测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: 'null 分片',
      promptPreview: 'null 分片',
      createdAt: now,
      updatedAt: now,
      messagesStored: true,
      messageCount: 2,
    }], null, 2));

    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const task = consoleApi.getTask('task-null-messages');
    assert.equal(task.messagesCorrupt, true);
    assert.equal(task.messages.length, 0);
    const backups = fs.readdirSync(path.dirname(messageStorePath))
      .filter(name => name.startsWith('task-null-messages.json.corrupt-'));
    assert.equal(backups.length, 1, 'null 分片也应生成 .corrupt 备份');
    assert.equal(fs.readFileSync(path.join(path.dirname(messageStorePath), backups[0]), 'utf8'), 'null');
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(fs.readFileSync(messageStorePath, 'utf8'), 'null', '没有新增消息时不能把损坏分片覆盖成空数组');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('懒加载任务追加命令消息前先合并分片，历史与新消息都保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-command-lazy-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-command-lazy.json');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(messageStorePath), { recursive: true });
    fs.writeFileSync(messageStorePath, JSON.stringify([
      { id: 'm1', role: 'user', content: '历史问题', createdAt: now },
      { id: 'm2', role: 'assistant', content: '历史回答', createdAt: now },
    ]), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-command-lazy',
      title: '命令懒加载测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '执行命令',
      promptPreview: '执行命令',
      createdAt: now,
      updatedAt: now,
      messagesStored: true,
      messageCount: 2,
    }], null, 2));

    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const liveTask = consoleApi.__internals.tasks.get('task-command-lazy');
    assert.equal(liveTask.messagesLoaded, false, '恢复时应保持懒加载');
    consoleApi.__internals.appendSessionCommandMessages(liveTask, {
      command: 'test',
      argumentsText: '参数',
      response: { info: { id: 'om-command-1' } },
      parsed: { content: '命令结果', reasoning: '', tools: [] },
      commandUsage: { input: 1, output: 2, total: 3 },
      startedAt: now,
      finishedAt: now,
    });
    assert.deepEqual(
      liveTask.messages.map(message => message.content),
      ['历史问题', '历史回答', '/test 参数', '命令结果'],
      '命令消息必须追加在分片历史之后，不能被 _loadMessages 覆盖',
    );
    assert.equal(liveTask.messageCount, 4);
    consoleApi.flushPendingTaskStore({ force: true });
    const shard = JSON.parse(fs.readFileSync(messageStorePath, 'utf8'));
    assert.deepEqual(shard.map(message => message.content), ['历史问题', '历史回答', '/test 参数', '命令结果']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘计数按分片全量计算，懒加载窗口不会把跟进/工具计数改小', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-message-counters-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-counters.json');
  const now = new Date().toISOString();
  try {
    const allMessages = Array.from({ length: 60 }, (_, index) => ({
      id: `k${index + 1}`,
      role: 'user',
      content: `消息 ${index + 1}`,
      createdAt: now,
      ...(index < 10 ? { delivery: 'queue' } : {}),
      ...(index % 2 === 0 ? { tools: [{ id: `tool-${index}`, status: 'success' }] } : {}),
    }));
    fs.mkdirSync(path.dirname(messageStorePath), { recursive: true });
    fs.writeFileSync(messageStorePath, JSON.stringify(allMessages), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-counters',
      title: '计数测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '计数',
      promptPreview: '计数',
      createdAt: now,
      updatedAt: now,
      messagesStored: true,
      messageCount: 60,
      followUpCount: 10,
      toolCallCount: 30,
    }], null, 2));

    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    // 懒加载（未打开详情）时统计应使用持久化的全量计数
    assert.equal(consoleApi.buildUsageStats().toolCallCount, 30);
    const loaded = consoleApi.getTask('task-counters');
    assert.equal(consoleApi.buildUsageStats().toolCallCount, 30, '打开详情加载窗口后工具调用统计不能变小');
    // API 与落盘必须一致：懒加载窗口为 40 条，但已持久化的全量跟进计数不能被窗口值覆盖成 0
    assert.equal(loaded.followUpCount, 10, 'API 计数不能小于已持久化的全量计数');
    const liveTask = consoleApi.__internals.tasks.get('task-counters');
    assert.equal(liveTask.messages.length, 40);
    assert.equal(liveTask.followUpCount, 10, '懒加载窗口只有最近 40 条，不能把已持久化计数改小');
    assert.equal(liveTask.toolCallCount, 30);

    consoleApi.flushPendingTaskStore({ force: true });
    const storedTask = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'))[0];
    assert.equal(storedTask.messageCount, 60);
    assert.equal(storedTask.followUpCount, 10, '落盘计数必须按 retained 全量计算');
    assert.equal(storedTask.toolCallCount, 30);
    const shard = JSON.parse(fs.readFileSync(messageStorePath, 'utf8'));
    assert.equal(shard.length, 60);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('问题/选项超过展示上限时实际裁剪并暴露截断数量', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-question-truncate-'));
  try {
    const consoleApi = createConsole(
      path.join(dir, 'agent-workbench-sessions.json'),
      { enabled: false },
      { exposeInternals: true },
    );
    const rawQuestions = Array.from({ length: 25 }, () => ({
      question: '选择',
      options: Array.from({ length: 60 }, (_, index) => ({ label: `选项 ${index}` })),
    }));
    const request = {
      id: 'question-many',
      questions: rawQuestions,
      // 上游自带计数不可信：应以实际裁剪量为准
      questionsTruncated: 999,
      optionsTruncated: 999,
    };
    const limited = consoleApi.__internals.limitAgentQuestionRequest(request);
    assert.equal(limited.questions.length, 20);
    assert.equal(limited.questionsTruncated, 5);
    assert.equal(limited.optionsTruncated, 200, '仅统计保留题目的实际裁剪选项数');
    assert.deepEqual(limited.questions.map(question => question.options.length), Array(20).fill(50), '存储的选项必须实际裁剪到 50');

    const serialized = consoleApi.serializeTask({ pendingQuestions: [{ ...limited }] });
    assert.equal(serialized.pendingQuestions[0].questions.length, 20);
    assert.equal(serialized.pendingQuestions[0].questionsTruncated, 5);
    assert.equal(serialized.pendingQuestions[0].optionsTruncated, 200);
    assert.equal(serialized.pendingQuestions[0].questions[0].options.length, 50);

    // 选项 ID 必须与裁剪前一致：裁剪保留原选项对象顺序，前端已提交的 ID 仍能映射
    const rawSerialized = consoleApi.serializeTask({
      pendingQuestions: [{ id: 'question-raw', questions: rawQuestions.slice(0, 20) }],
    });
    assert.deepEqual(
      serialized.pendingQuestions[0].questions.map(question => question.options.map(option => option.id)),
      rawSerialized.pendingQuestions[0].questions.map(question => question.options.map(option => option.id)),
    );
    const firstOptions = serialized.pendingQuestions[0].questions[0].options;
    const lastKept = firstOptions[firstOptions.length - 1];
    assert.deepEqual(
      resolveAgentQuestionAnswers({ questions: limited.questions }, [[lastKept.label]], [[lastKept.id]]),
      [[lastKept.label]],
      '裁剪后选项 ID 仍能解析为对应标签',
    );

    // 仅选项超限（题目未超限）也要实际裁剪
    const optionsOnly = consoleApi.__internals.limitAgentQuestionRequest({
      id: 'question-options',
      questions: [{ question: '选择', options: Array.from({ length: 60 }, (_, index) => ({ label: `选项 ${index}` })) }],
    });
    assert.equal(optionsOnly.questions.length, 1);
    assert.equal(optionsOnly.questions[0].options.length, 50);
    assert.equal(optionsOnly.questionsTruncated, 0);
    assert.equal(optionsOnly.optionsTruncated, 10);

    const task = { events: [] };
    consoleApi.__internals.warnAgentQuestionTruncated(task, limited);
    assert.ok(
      task.events.some(event => event.level === 'warn'
        && /截断 5 个问题/.test(event.message)
        && /截断 200 个选项/.test(event.message)),
      '截断必须留下可读告警，不能静默丢弃题目',
    );
    // 未超过上限时不产生截断标记与告警
    const normal = consoleApi.__internals.limitAgentQuestionRequest({ id: 'q', questions: [{ options: [{ label: 'A' }] }] });
    assert.equal(normal.questionsTruncated, undefined);
    assert.equal(normal.optionsTruncated, undefined);
    const quietTask = { events: [] };
    consoleApi.__internals.warnAgentQuestionTruncated(quietTask, normal);
    assert.equal(quietTask.events.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('进程关闭后不再安排跟进重试或自发投递', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-followup-shutdown-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = injectRunningTask(consoleApi, {
      status: 'success',
      stage: 'done',
      openCodeServer: { url: 'http://127.0.0.1:1', username: 'user', password: 'pass' },
    });
    task.followUps = [{ id: 'followup-shutdown', messageId: 'msg_shutdown', prompt: '关闭前残留的跟进', state: 'pending', attempts: 0 }];
    await consoleApi.shutdownForLifecycle();

    // 关闭后既不能自发投递，也不能安排无法执行的重试
    assert.equal(await consoleApi.__internals.scheduleTaskFollowUpFlush(task), false);
    assert.equal(task.followUpFlushPromise, undefined);
    consoleApi.__internals.scheduleTaskFollowUpRetry(task);
    assert.equal(task.followUpRetryTimer, undefined, '关闭后不能再新建重试定时器');
    assert.equal(task.followUpRetryPromise, null);
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除带 delivery/工具的消息后计数立即扣减，序列化不反弹', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-counter-delete-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = {
      id: 'task-counter-delete',
      title: '计数删除测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '计数删除',
      promptPreview: '计数删除',
      createdAt: now,
      updatedAt: now,
      messagesLoaded: true,
      messagesStored: false,
      messages: [
        { id: 'message-a', openCodeMessageId: 'msg_a', role: 'user', content: '补充', delivery: 'queue', createdAt: now },
        { id: 'message-b', openCodeMessageId: 'msg_b', role: 'assistant', content: '工具结果', tools: [{ id: 't1' }, { id: 't2' }], createdAt: now },
        { id: 'message-c', role: 'user', content: '普通消息', createdAt: now },
      ],
      followUps: [],
      events: [],
      followUpCount: 1,
      toolCallCount: 2,
      messageCount: 3,
    };
    consoleApi.__internals.tasks.set(task.id, task);

    const before = consoleApi.serializeTask(task, { includeMessageStore: true });
    assert.equal(before.followUpCount, 1);
    assert.equal(before.toolCallCount, 2);

    consoleApi.__internals.removeTaskMessageLocally(task, 'msg_a');
    assert.equal(task.messageCount, 2, '窗口内删除也要立即扣减 messageCount');
    assert.equal(consoleApi.serializeTask(task, { includeMessages: true }).messageCount, 2);
    assert.equal(consoleApi.__internals.readAllTaskMessages(task).length, 2, 'messageCount 必须与分页总数一致');
    assert.equal(task.followUpCount, 0, '删除联动扣减 followUpCount，不能依赖 Math.max 保留旧值');
    assert.equal(consoleApi.serializeTask(task, { includeMessageStore: true }).followUpCount, 0);

    consoleApi.__internals.removeTaskMessageLocally(task, 'msg_b');
    assert.equal(task.messageCount, 1);
    assert.equal(consoleApi.serializeTask(task, { includeMessages: true }).messageCount, 1);
    assert.equal(consoleApi.__internals.readAllTaskMessages(task).length, 1);
    assert.equal(task.toolCallCount, 0, '删除带工具调用的消息必须同步扣减 toolCallCount');
    assert.equal(consoleApi.serializeTask(task, { includeMessageStore: true }).toolCallCount, 0);
    assert.deepEqual(task.messages.map(message => message.id), ['message-c']);
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fork 分支不继承瞬态删除集合与跟进重试定时器/在途句柄', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-fork-clone-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const retryTimer = setTimeout(() => {}, 10000);
    retryTimer.unref?.();
    const sourceTask = {
      id: 'task-fork-source',
      title: '原任务',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '原任务',
      promptPreview: '原任务',
      createdAt: now,
      updatedAt: now,
      messages: [{ id: 'm1', openCodeMessageId: 'msg_1', role: 'user', content: '历史', createdAt: now }],
      events: [],
      _deletedMessageIds: new Set(['msg_deleted']),
      followUpRetryTimer: retryTimer,
      followUpRetryPromise: Promise.resolve(),
      followUpRetryResolve: () => {},
      followUpAbort: { abort: () => {} },
      followUps: [{ id: 'ghost-followup', messageId: 'msg_ghost', prompt: '幽灵跟进', state: 'pending' }],
      followUpClosing: true,
      followUpRevision: 7,
      openCodePromptAdmitted: true,
      followUpFlushPromise: Promise.resolve(true),
      promptAttachments: [{ name: 'fork.png', mime: 'image/png', url: 'data:image/png;base64,c3ludGhldGlj', size: 9 }],
      currentAttachments: [],
      attachmentsStored: true,
      attachmentsLoaded: false,
      attachmentsDirty: false,
      attachmentsCorrupt: true,
      attachmentsCorruptBackup: '/tmp/source.json.corrupt-x',
      attachmentsLoadFailed: true,
    };
    const clone = consoleApi.__internals.buildForkedTaskClone(sourceTask, { id: 'ses_fork1' });
    clearTimeout(retryTimer);
    assert.notEqual(clone.id, sourceTask.id);
    assert.equal(clone.opencodeSessionId, 'ses_fork1');
    assert.equal(clone.stage, 'forked');
    assert.deepEqual(clone.messages.map(message => message.content), ['历史']);
    assert.equal(clone._deletedMessageIds, undefined, '分支不能继承瞬态删除集合');
    assert.equal(clone.followUpRetryTimer, undefined, '分支不能继承重试定时器');
    assert.equal(clone.followUpRetryPromise, undefined);
    assert.equal(clone.followUpRetryResolve, undefined);
    assert.equal(clone.followUpAbort, undefined);
    assert.equal(clone.followUpFlushPromise, undefined);
    assert.equal(sourceTask.followUpRetryTimer, retryTimer, '克隆不能破坏原任务字段');
    assert.deepEqual(clone.followUps, [], '分支不能继承幽灵排队队列');
    assert.equal(clone.followUpClosing, false, '分支收尾标记必须重置');
    assert.equal(clone.followUpRevision, 0, '分支跟进修订号必须重置');
    assert.equal(clone.openCodePromptAdmitted, false, '分支不能继承已提交状态');
    assert.equal(sourceTask.followUps.length, 1, '克隆不能清空原任务队列');
    assert.equal(sourceTask.followUpClosing, true);
    assert.equal(clone.attachmentsStored, false, '分支附件必须按新任务 id 重新物化');
    assert.equal(clone.attachmentsLoaded, true, '分支不能继承源任务的懒加载标记');
    assert.equal(clone.attachmentsDirty, true, '已加载的附件必须标记为待写入新分片');
    assert.equal(clone.attachmentsCorrupt, false, '分支不能继承源任务附件损坏标记');
    assert.equal(clone.attachmentsLoadFailed, false, '分支不能继承源任务附件读取失败标记');
    assert.equal(clone.attachmentsCorruptBackup, '');
    assert.equal(clone.attachmentsSignature, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一 openCodeMessageId 的重复本地记录按本地 id 去重后只扣减一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-counter-dedupe-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const duplicate = {
      id: 'dup-message',
      openCodeMessageId: 'msg_dup',
      role: 'user',
      content: '重复记录',
      delivery: 'queue',
      tools: [{ id: 'tool-dup' }],
      createdAt: now,
    };
    const task = {
      id: 'task-counter-dedupe',
      title: '重复记录扣减测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '去重',
      promptPreview: '去重',
      createdAt: now,
      updatedAt: now,
      messagesLoaded: true,
      messagesStored: false,
      messages: [duplicate, { ...duplicate }, { id: 'keep-message', role: 'assistant', content: '保留', createdAt: now }],
      followUps: [],
      events: [],
      followUpCount: 1,
      toolCallCount: 1,
      messageCount: 2,
    };
    consoleApi.__internals.tasks.set(task.id, task);

    consoleApi.__internals.removeTaskMessageLocally(task, 'msg_dup');
    // readAllTaskMessages 已按本地 id 去重，重复记录只应扣减一次
    assert.equal(task.followUpCount, 0);
    assert.equal(task.toolCallCount, 0);
    assert.equal(task.messageCount, 1, '重复本地记录只扣减一次 messageCount');
    assert.deepEqual(task.messages.map(message => message.id), ['keep-message']);
    assert.equal(consoleApi.serializeTask(task, { includeMessages: true }).messageCount, 1);
    assert.equal(
      consoleApi.__internals.readAllTaskMessages(task).length,
      1,
      '删除后总数与 messageCount 保持一致',
    );
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('同一会话并发 Command 只放行一个，第二次 409 且只执行一次', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-command-lock-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = { id: 'task-command-lock', opencodeSessionId: 'ses_lock1', status: 'success', events: [] };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let runCount = 0;
    const first = consoleApi.__internals.runSessionCommandExclusive(task, async () => {
      runCount += 1;
      await gate;
      return 'ok';
    });
    assert.equal(task.sessionCommandInFlight, true);
    assert.throws(
      () => consoleApi.__internals.runSessionCommandExclusive(task, async () => { runCount += 1; }),
      error => error.code === 'AGENT_SESSION_COMMAND_IN_FLIGHT' && error.statusCode === 409,
      '并发 Command 必须被明确拒绝',
    );
    assert.equal(runCount, 1, '第二次请求不能触达上游提交逻辑');
    release();
    assert.equal(await first, 'ok');
    assert.equal(task.sessionCommandInFlight, false, '完成后必须释放 in-flight 标记');
    // 同步抛错/提前返回也要释放
    assert.throws(
      () => consoleApi.__internals.runSessionCommandExclusive(task, () => { throw new Error('boom'); }),
      /boom/,
    );
    assert.equal(task.sessionCommandInFlight, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动回滚失败不抛出构造，payload 带恢复标记且写操作返回专用错误码', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-recover-broken-'));
  const live = path.join(dir, 'live');
  const sessionStorePath = path.join(live, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-half-restored',
      title: '半恢复任务',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '半恢复',
      promptPreview: '半恢复',
      createdAt: now,
      updatedAt: now,
    }]), 'utf8');
    // 只有 active 目录、缺 journal：recover() 会抛错
    fs.mkdirSync(path.join(live, '.agent-workbench-restore'));

    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const payload = await consoleApi.buildPayload();
    assert.equal(payload.success, true);
    assert.equal(payload.data.recoveryRequired, true);
    assert.match(payload.data.recoveryError, /启动回滚失败/);
    // 半恢复磁盘不可信：不加载旧任务，以空任务表继续提供只读 payload
    assert.equal(payload.data.tasks.length, 0);
    assert.throws(
      () => consoleApi.setTaskPinned('task-half-restored', true),
      error => error.code === 'AGENT_RECOVERY_REQUIRED'
        && error.statusCode === 409
        && /人工处理或重启/.test(error.message),
      '恢复失败后写操作必须返回需人工处理的维护错误',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('备份维护期间主读入口返回 409，完成后恢复可读', async t => {
  const { source, makeWorkbench } = setupRestore(t);
  const api = makeWorkbench();
  const operation = api.restoreFromAgentBackup({ sourceDir: source });
  // 恢复很快结束：先同步捕获所有拒绝（async 入口在 guard 处立即返回 rejected promise；同步入口直接抛）
  const payloadPromise = api.buildPayload();
  const capabilityPromise = api.listZcodeCapabilities('plugin');
  assert.throws(() => api.buildNativePayload('plugin'), { code: 'AGENT_BACKUP_MAINTENANCE' });
  assert.throws(() => api.buildUsageStats(), { code: 'AGENT_BACKUP_MAINTENANCE' });
  await assert.rejects(payloadPromise, { code: 'AGENT_BACKUP_MAINTENANCE' });
  await assert.rejects(capabilityPromise, { code: 'AGENT_BACKUP_MAINTENANCE' });
  await operation;
  const payload = await api.buildPayload();
  assert.equal(payload.success, true);
  assert.equal(payload.data.recoveryRequired, false);
  assert.ok(payload.data.tasks.length >= 1, '恢复完成后主读入口恢复可用');
  api.flushPendingTaskStore();
});

test('fork 分支清除消息分片损坏标记与签名', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-fork-corrupt-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const sourceTask = {
      id: 'task-fork-corrupt',
      title: '损坏源任务',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '损坏分支',
      promptPreview: '损坏分支',
      createdAt: now,
      updatedAt: now,
      messages: [{ id: 'm1', role: 'user', content: '历史', createdAt: now }],
      events: [],
      messagesCorrupt: true,
      messagesCorruptBackup: '/tmp/task-fork-corrupt.json.corrupt-x',
      _messagesShardUnreadable: true,
      messagesSignature: 'broken-signature',
    };
    const clone = consoleApi.__internals.buildForkedTaskClone(sourceTask, { id: 'ses_fork2' });
    assert.equal(clone.messagesCorrupt, false, '分支不能继承损坏标记');
    assert.equal(clone.messagesCorruptBackup, '', '分支不能继承损坏备份路径');
    assert.equal(clone._messagesShardUnreadable, false);
    assert.equal(clone.messagesSignature, '', '分支必须重置消息签名');
    assert.equal(clone.messagesDirty, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('启动清理无任务引用的旧孤儿分片，保留已引用/新分片/索引损坏场景', async () => {
  const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-orphan-shards-'));
  try {
    const live = path.join(root, 'live');
    const store = path.join(live, 'agent-workbench-sessions.json');
    const messagesDir = path.join(live, 'agent-workbench-messages');
    const attachmentsDir = path.join(live, 'agent-workbench-attachments');
    fs.mkdirSync(messagesDir, { recursive: true });
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(store, JSON.stringify([{
      id: 'task-keep', title: '保留任务', providerId: 'opencode', workspaceId: 'plugin',
      status: 'success', stage: 'done', mode: 'analyze', prompt: 'keep', promptPreview: 'keep',
      createdAt: now, updatedAt: now, messagesStored: true, messageCount: 1,
    }]), 'utf8');
    // 两份索引都存在且可解析时才允许孤儿清理；归档索引为空但必须真实存在
    fs.writeFileSync(path.join(live, 'agent-workbench-archived.json'), '[]', 'utf8');
    const keepShard = path.join(messagesDir, 'task-keep.json');
    const orphanOld = path.join(messagesDir, 'task-orphan-old.json');
    const orphanYoung = path.join(messagesDir, 'task-orphan-young.json');
    const orphanAttachment = path.join(attachmentsDir, 'task-orphan-old.json');
    for (const file of [keepShard, orphanOld, orphanYoung, orphanAttachment]) {
      fs.writeFileSync(file, '[]', 'utf8');
    }
    fs.utimesSync(keepShard, oldDate, oldDate);
    fs.utimesSync(orphanOld, oldDate, oldDate);
    fs.utimesSync(orphanAttachment, oldDate, oldDate);

    createConsole(store, { enabled: false });
    assert.equal(fs.existsSync(keepShard), true, '仍被任务索引引用的分片必须保留');
    assert.equal(fs.existsSync(orphanOld), false, '无引用且超过宽限期的孤儿消息分片应清理');
    assert.equal(fs.existsSync(orphanAttachment), false, '无引用的孤儿附件分片应清理');
    assert.equal(fs.existsSync(orphanYoung), true, '新分片可能尚未落记录，宽限期内不能删');

    // 索引损坏时禁止清理任何分片（可能仍可从 .corrupt 恢复）
    const corruptDir = path.join(root, 'corrupt');
    const corruptStore = path.join(corruptDir, 'agent-workbench-sessions.json');
    const corruptMessages = path.join(corruptDir, 'agent-workbench-messages');
    fs.mkdirSync(corruptMessages, { recursive: true });
    fs.writeFileSync(corruptStore, '[{"id":"broken"', 'utf8');
    const orphanCorrupt = path.join(corruptMessages, 'task-orphan-after-corrupt.json');
    fs.writeFileSync(orphanCorrupt, '[]', 'utf8');
    fs.utimesSync(orphanCorrupt, oldDate, oldDate);
    createConsole(corruptStore, { enabled: false });
    assert.equal(fs.existsSync(orphanCorrupt), true, '索引不可读时不能清理分片');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('启动清理超过一小时的存储临时文件，保留新鲜临时文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-stale-tmp-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    fs.writeFileSync(sessionStorePath, '[]', 'utf8');
    const oldTemp = path.join(dir, `agent-workbench-sessions.json.tmp-${Date.now()}-old`);
    const freshTemp = path.join(dir, `agent-workbench-sessions.json.tmp-${Date.now()}-fresh`);
    fs.writeFileSync(oldTemp, '{}', 'utf8');
    fs.writeFileSync(freshTemp, '{}', 'utf8');
    const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldTemp, oldDate, oldDate);

    createConsole(sessionStorePath, { enabled: false });
    assert.equal(fs.existsSync(oldTemp), false, '超过一小时的临时文件应清理');
    assert.equal(fs.existsSync(freshTemp), true, '新鲜临时文件可能仍在写入，必须保留');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('双任务索引缺失或为空时不清理任何旧分片', async () => {
  const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-orphan-empty-index-'));
  try {
    for (const name of ['missing-both', 'empty-both']) {
      const live = path.join(root, name);
      const messagesDir = path.join(live, 'agent-workbench-messages');
      fs.mkdirSync(messagesDir, { recursive: true });
      if (name === 'empty-both') {
        // 两份索引都存在且能解析为空数组：可能是任务刚被全部删除/迁移中，不能按孤儿清理
        fs.writeFileSync(path.join(live, 'agent-workbench-sessions.json'), '[]', 'utf8');
        fs.writeFileSync(path.join(live, 'agent-workbench-archived.json'), '[]', 'utf8');
      }
      const orphan = path.join(messagesDir, 'task-old-orphan.json');
      fs.writeFileSync(orphan, '[]', 'utf8');
      fs.utimesSync(orphan, oldDate, oldDate);
      createConsole(path.join(live, 'agent-workbench-sessions.json'), { enabled: false });
      assert.equal(fs.existsSync(orphan), true, `${name}: 索引缺失/为空时旧分片必须保留`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同一会话并发 createTask 创建新一轮时第二个请求 409，不产生幽灵消息', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-create-lock-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true, providers: { opencode: false } },
      { exposeInternals: true },
    );
    const task = {
      id: 'task-create-lock',
      title: '并发创建测试',
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'success',
      stage: 'done',
      mode: 'analyze',
      prompt: '上一轮',
      promptPreview: '上一轮',
      createdAt: now,
      updatedAt: now,
      messages: [],
      messagesLoaded: true,
      messagesStored: false,
      events: [],
      followUps: [],
    };
    consoleApi.__internals.tasks.set(task.id, task);
    const first = consoleApi.createTask({ sessionId: task.id, prompt: '并发第一条新轮次' });
    // 第一个请求仍在 probe/配置检查阶段时，第二个同会话请求必须被互斥拒绝
    assert.throws(
      () => consoleApi.createTask({ sessionId: task.id, prompt: '并发第二条新轮次' }),
      { code: 'AGENT_TASK_CREATING' },
      '并发创建新一轮不得都进入消息追加',
    );
    await assert.rejects(first, { code: 'AGENT_PROVIDER_DISABLED' });
    // 失败后锁必须释放，可再次进入（仍会因 provider 停用失败）
    await assert.rejects(
      consoleApi.createTask({ sessionId: task.id, prompt: '锁释放后重试' }),
      { code: 'AGENT_PROVIDER_DISABLED' },
    );
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('Command 在途时同一会话的创建/重试/管理/状态清理都被拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-command-guards-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true, providers: { opencode: false } },
      { exposeInternals: true },
    );
    const baseTask = {
      id: 'task-command-guard', title: 'Command 竞态', providerId: 'zcode', zcodeTaskId: 'zcode-guard',
      workspaceId: 'plugin', status: 'error', stage: 'error', mode: 'analyze',
      prompt: '守卫', promptPreview: '守卫', createdAt: now, updatedAt: now,
      events: [], followUps: [], sessionCommandInFlight: true,
    };
    consoleApi.__internals.tasks.set(baseTask.id, baseTask);

    assert.throws(
      () => consoleApi.createTask({ sessionId: baseTask.id, prompt: 'Command 期间的新消息' }),
      { code: 'AGENT_SESSION_COMMAND_IN_FLIGHT' },
    );
    assert.throws(() => consoleApi.retryTask(baseTask.id), { code: 'AGENT_SESSION_COMMAND_IN_FLIGHT' });
    await assert.rejects(consoleApi.manageSession(baseTask.id, 'rename', { title: '新名字' }), {
      code: 'AGENT_SESSION_COMMAND_IN_FLIGHT',
    });
    await assert.rejects(consoleApi.clearZcodeState(), { code: 'AGENT_SESSION_COMMAND_IN_FLIGHT' });
    consoleApi.__internals.tasks.delete(baseTask.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2xx 响应体解析失败标记失败且不自动重投；attempts 持久化不重置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-followup-parse-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const { server, requests, url } = await startFollowUpServer(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"id": broken');
  });
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = injectRunningTask(consoleApi, { openCodeServer: { url, username: 'user', password: 'pass' } });
    await consoleApi.__internals.enqueueTaskFollowUp(task, { prompt: '响应体损坏的补充要求' });
    const followUp = task.followUps[0];
    assert.equal(requests.length, 1, '解析失败不能触发第二次请求');
    assert.ok(!followUp, '解析失败必须从队列移除并标记失败');
    assert.ok(!task.followUpRetryTimer, '解析失败不能安排自动重试');
    const message = task.messages.find(item => item.role === 'user' && item.delivery === 'queue');
    assert.equal(message?.status, 'error');
    assert.ok((task.events || []).some(event => /手动重试/.test(event.message || '')));

    // attempts 随任务序列化/恢复保留
    const pendingTask = {
      id: 'task-attempts-persist', providerId: 'opencode', workspaceId: 'plugin', status: 'success',
      stage: 'done', mode: 'analyze', prompt: 'x', promptPreview: 'x', createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), events: [],
      followUps: [{ id: 'followup-attempts', messageId: 'msg_attempts', prompt: '重试次数', state: 'pending', attempts: 2, delivery: 'queue' }],
    };
    const serialized = consoleApi.serializeTask(pendingTask, { includeSecrets: true });
    assert.equal(serialized.pendingFollowUps[0].attempts, 2);
    consoleApi.flushPendingTaskStore({ force: true });
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('无 id 消息在分片加载与导入时生成稳定唯一 id，合并不丢旧消息', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-message-ids-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStorePath = path.join(dir, 'agent-workbench-messages', 'task-no-ids.json');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(messageStorePath), { recursive: true });
    fs.writeFileSync(messageStorePath, JSON.stringify([
      { role: 'user', content: '无 id 旧问题', createdAt: now },
      { role: 'assistant', content: '无 id 旧回答', createdAt: now },
    ]), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-no-ids', title: '无 id 分片', providerId: 'opencode', workspaceId: 'plugin',
      status: 'success', stage: 'done', mode: 'analyze', prompt: '无 id', promptPreview: '无 id',
      createdAt: now, updatedAt: now, messagesStored: true, messageCount: 2,
    }, {
      id: 'task-inline-no-ids', title: '内嵌无 id', providerId: 'opencode', workspaceId: 'plugin',
      status: 'success', stage: 'done', mode: 'analyze', prompt: '内嵌', promptPreview: '内嵌',
      createdAt: now, updatedAt: now,
      messages: [
        { role: 'user', content: '内嵌无 id 一', createdAt: now },
        { role: 'assistant', content: '内嵌无 id 二', createdAt: now },
      ],
    }]), 'utf8');

    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const first = consoleApi.getTask('task-no-ids');
    const firstIds = first.messages.map(message => message.id);
    assert.equal(firstIds.length, 2);
    assert.ok(firstIds.every(Boolean), '缺失 id 的消息必须补齐 id');
    assert.equal(new Set(firstIds).size, firstIds.length, '补齐的 id 必须唯一');
    assert.equal(first.messageCount, 2);
    const page = consoleApi.getTaskMessages('task-no-ids', { limit: 100 });
    assert.equal(page.total, 2, '分页 total 必须与可读消息一致');
    // 重复加载必须得到同一批稳定 id，不能每次生成新 id 造成重复
    const second = consoleApi.getTask('task-no-ids');
    assert.deepEqual(second.messages.map(message => message.id), firstIds);
    const inline = consoleApi.getTask('task-inline-no-ids');
    assert.equal(inline.messages.length, 2);
    assert.equal(new Set(inline.messages.map(message => message.id)).size, 2, '恢复内嵌无 id 消息也必须补齐唯一 id');
    assert.ok(inline.messages.every(message => message.id), '内嵌消息 id 不能为空');

    const imported = consoleApi.importTask({
      task: {
        title: '导入无 id 消息',
        providerId: 'opencode',
        workspaceId: 'plugin',
        prompt: '导入测试',
        messages: [
          { role: 'user', content: '导入一', createdAt: now },
          { role: 'assistant', content: '导入二', createdAt: now },
          { role: 'user', content: '导入三', createdAt: now },
        ],
      },
    });
    const importedIds = imported.messages.map(message => message.id);
    assert.equal(importedIds.filter(Boolean).length, 3);
    assert.equal(new Set(importedIds).size, 3);
    consoleApi.flushPendingTaskStore({ force: true });

    const reloaded = createConsole(sessionStorePath, { enabled: false });
    const importedPage = reloaded.getTaskMessages(imported.id, { limit: 100 });
    assert.equal(importedPage.total, 3, '导入消息落盘后不能被 id 去重挤掉');
    assert.equal(new Set(importedPage.messages.map(message => message.id)).size, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('分片损坏或缺失时 messageCount 收敛到实际可读条数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-count-corrupt-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const corruptShardPath = path.join(dir, 'agent-workbench-messages', 'task-count-corrupt.json');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(corruptShardPath), { recursive: true });
    fs.writeFileSync(corruptShardPath, '[{"id":"broken"', 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([
      {
        id: 'task-count-corrupt', title: '损坏计数', providerId: 'opencode', workspaceId: 'plugin',
        status: 'success', stage: 'done', mode: 'analyze', prompt: '损坏', promptPreview: '损坏',
        createdAt: now, updatedAt: now, messagesStored: true, messageCount: 5,
      },
      {
        id: 'task-count-missing', title: '缺失计数', providerId: 'opencode', workspaceId: 'plugin',
        status: 'success', stage: 'done', mode: 'analyze', prompt: '缺失', promptPreview: '缺失',
        createdAt: now, updatedAt: now, messagesStored: true, messageCount: 4,
      },
    ]), 'utf8');

    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const corrupt = consoleApi.getTask('task-count-corrupt');
    assert.equal(corrupt.messagesCorrupt, true, '损坏分片仍保留 corrupt 标记');
    assert.equal(corrupt.messageCount, 0, '不可读分片的 messageCount 必须收敛为 0');
    assert.equal(consoleApi.getTaskMessages('task-count-corrupt', { limit: 100 }).total, 0);

    const missing = consoleApi.getTask('task-count-missing');
    assert.equal(missing.messageCount, 0, '分片缺失时不能继续展示旧 messageCount');
    assert.equal(consoleApi.getTaskMessages('task-count-missing', { limit: 100 }).total, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('app-server 关闭失败标记持久化，并阻止重试/删除/清理状态', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-appserver-retained-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const stateMarker = path.join(dir, 'zcode-state-test', 'tasks', 'zcode-retained', 'marker.txt');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(stateMarker), { recursive: true });
    fs.writeFileSync(stateMarker, 'still-held', 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-retained', title: '关闭失败任务', providerId: 'zcode',
      zcodeTaskId: 'zcode-retained', zcodeSessionId: 'zcode-session-retained',
      workspaceId: 'plugin', status: 'error', stage: 'error', mode: 'analyze',
      prompt: '关闭失败', promptPreview: '关闭失败', createdAt: now, updatedAt: now,
      appServerCloseFailed: true, appServerStateRetained: true,
    }]), 'utf8');

    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const restored = consoleApi.getTask('task-retained');
    assert.equal(restored.appServerCloseFailed, true, '关闭失败标记必须持久化并恢复');
    assert.equal(restored.appServerStateRetained, true);

    assert.throws(() => consoleApi.retryTask('task-retained'), { code: 'AGENT_ZCODE_STATE_RETAINED' });
    assert.throws(
      () => consoleApi.createTask({ sessionId: 'task-retained', prompt: '继续复用状态目录' }),
      { code: 'AGENT_ZCODE_STATE_RETAINED' },
      '未确认旧进程退出前不能创建新一轮',
    );
    await assert.rejects(consoleApi.manageSession('task-retained', 'delete', { confirmed: true }), {
      code: 'AGENT_ZCODE_STATE_RETAINED',
    });
    await assert.rejects(consoleApi.clearZcodeState(), { code: 'AGENT_ZCODE_STATE_RETAINED' });
    const batch = await consoleApi.batchManageTasks({ action: 'delete', taskIds: ['task-retained'], confirmed: true });
    assert.equal(batch.done.length, 0);
    assert.match(batch.skipped[0].reason, /force 删除/);

    const live = consoleApi.__internals.tasks.get('task-retained');
    // 成功一轮（app-server 正常关闭）后解除保护
    consoleApi.__internals.applyAppServerCloseOutcome(live, { ok: true });
    assert.equal(live.appServerCloseFailed, undefined);
    assert.equal(consoleApi.getTask('task-retained').appServerCloseFailed, false);
    // 再次关闭失败 → 标记恢复
    consoleApi.__internals.applyAppServerCloseOutcome(live, { appServerCloseFailed: true, stateRetained: true });
    assert.equal(live.appServerCloseFailed, true);

    // force 删除允许移除记录，但不能主动删可能仍被旧进程占用的状态目录
    await consoleApi.manageSession('task-retained', 'delete', { confirmed: true, force: true });
    assert.equal(consoleApi.__internals.tasks.has('task-retained'), false);
    assert.equal(fs.existsSync(stateMarker), true, 'force 删除也不能清理仍可能被占用的状态目录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭失败后保持关闭态并暴露明确生命周期状态，允许重试关闭', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-lifecycle-state-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const initial = consoleApi.getLifecycleState();
    assert.equal(initial.shuttingDown, false);
    assert.equal(initial.shutdownFailed, false);

    await consoleApi.shutdownForLifecycle();
    const stopped = consoleApi.getLifecycleState();
    assert.equal(stopped.shuttingDown, true);
    assert.equal(stopped.shutdownFailed, false);
    // 再次调用允许（幂等重试），不会卡死或重复报错
    await consoleApi.shutdownForLifecycle();
    assert.equal(consoleApi.getLifecycleState().shuttingDown, true);
    // 关闭失败时才有 SHUTDOWN_FAILED；当前成功关闭仍是普通维护态错误
    assert.throws(() => consoleApi.setTaskPinned('task-any', true), { code: 'AGENT_BACKUP_MAINTENANCE' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('跟进 attempts 随任务持久化并跨重启保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-followup-attempts-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-attempt-persist', title: '重试次数持久化', providerId: 'opencode', workspaceId: 'plugin',
      status: 'success', stage: 'done', mode: 'analyze', prompt: 'x', promptPreview: 'x',
      createdAt: now, updatedAt: now,
      pendingFollowUps: [{
        id: 'followup-attempt', messageId: 'msg_attempt', prompt: '重试中的跟进',
        delivery: 'queue', state: 'pending', attempts: 2, createdAt: now,
      }],
      messages: [{
        id: 'msg_attempt', role: 'user', content: '重试中的跟进',
        status: 'queued', delivery: 'queue', createdAt: now,
      }],
    }]), 'utf8');
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const live = consoleApi.__internals.tasks.get('task-attempt-persist');
    assert.equal(live.followUps[0].attempts, 2, '重启恢复不能把 attempts 重置为 0');
    consoleApi.flushPendingTaskStore({ force: true });
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'))[0];
    assert.equal(stored.pendingFollowUps[0].attempts, 2, 'attempts 必须随任务落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeGuardTask(overrides = {}) {
  const now = new Date().toISOString();
  return {
    id: 'task-guard',
    title: '守卫任务',
    providerId: 'opencode',
    workspaceId: 'plugin',
    status: 'success',
    stage: 'done',
    mode: 'analyze',
    prompt: '上一轮提示',
    promptPreview: '上一轮提示',
    createdAt: now,
    updatedAt: now,
    messages: [],
    messagesLoaded: true,
    messagesStored: false,
    events: [],
    followUps: [],
    ...overrides,
  };
}

function createDeferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('单份任务索引缺失时不清理任何旧分片', async () => {
  const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-orphan-single-index-'));
  try {
    for (const present of ['active', 'archived']) {
      const live = path.join(root, present);
      const messagesDir = path.join(live, 'agent-workbench-messages');
      fs.mkdirSync(messagesDir, { recursive: true });
      const now = new Date().toISOString();
      const record = {
        id: `task-${present}-keep`, title: '单索引任务', providerId: 'opencode', workspaceId: 'plugin',
        status: 'success', stage: 'done', mode: 'analyze', prompt: 'keep', promptPreview: 'keep',
        createdAt: now, updatedAt: now,
      };
      const fileName = present === 'active' ? 'agent-workbench-sessions.json' : 'agent-workbench-archived.json';
      fs.writeFileSync(path.join(live, fileName), JSON.stringify([record]), 'utf8');
      const orphan = path.join(messagesDir, 'task-old-orphan.json');
      fs.writeFileSync(orphan, '[]', 'utf8');
      fs.utimesSync(orphan, oldDate, oldDate);
      createConsole(path.join(live, 'agent-workbench-sessions.json'), { enabled: false });
      assert.equal(
        fs.existsSync(orphan),
        true,
        `${present}: 另一份索引缺失时旧分片必须保留（另一份索引有记录也不例外）`,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createTask await 后复核：删除/归档/重试/压缩中的会话不能被复活或覆盖', async () => {
  for (const mode of ['delete', 'archive', 'retry', 'compacting']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `crystelf-agent-create-recheck-${mode}-`));
    const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
    const gate = createDeferred();
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true, providers: { opencode: false, zcode: true } },
      {
        exposeInternals: true,
        testHooks: {
          probeProvider: async () => {
            await gate.promise;
            return { available: true, label: '测试 ZCode', error: '' };
          },
        },
      },
    );
    const task = makeGuardTask({
      id: `task-create-recheck-${mode}`,
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-recheck',
      zcodeTaskId: 'zcode-task-recheck',
    });
    consoleApi.__internals.tasks.set(task.id, task);
    const pending = consoleApi.createTask({ sessionId: task.id, prompt: '并发复核的新消息' });
    // 模拟 probeProvider 期间用户/调度器并发操作
    if (mode === 'delete') {
      consoleApi.__internals.tasks.delete(task.id);
    } else if (mode === 'archive') {
      task.archived = true;
      task.updatedAt = new Date().toISOString();
    } else if (mode === 'retry') {
      task.status = 'pending';
      task.stage = 'pending';
      task.retryCount = 1;
    } else {
      task.compacting = true;
    }
    gate.resolve();
    await assert.rejects(pending, error => (
      error.statusCode === 409
      && ['AGENT_TASK_REMOVED', 'AGENT_SESSION_ARCHIVED', 'AGENT_SESSION_BUSY', 'AGENT_TASK_STATE_CHANGED', 'AGENT_SESSION_COMPACTING'].includes(error.code)
    ), `${mode}: await 之后必须中止并返回明确 409`);
    if (mode === 'delete') {
      assert.equal(consoleApi.__internals.tasks.has(task.id), false, '已删除任务不能被 tasks.set 复活');
    } else {
      assert.equal(consoleApi.__internals.tasks.get(task.id), task, '被复用的任务对象不能被替换');
      assert.equal(task.prompt, '上一轮提示', `${mode}: 不能覆盖上一轮 prompt`);
    }
    if (mode === 'archive') assert.equal(task.archived, true, '并发归档状态不能被创建流程覆盖');
    if (mode === 'retry') assert.equal(task.retryCount, 1, '并发重试计数/状态不能被覆盖');
    if (mode === 'compacting') task.compacting = false;
    await consoleApi.shutdownForLifecycle();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('压缩中的任务在归档/重试/恢复/删除/批量删除/goal/checkpoint 入口都按忙拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-compacting-guards-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = makeGuardTask({ id: 'task-compacting-guard', compacting: true });
    consoleApi.__internals.tasks.set(task.id, task);
    assert.throws(() => consoleApi.archiveTask(task.id, true), { code: 'AGENT_SESSION_COMPACTING' });
    assert.throws(() => consoleApi.retryTask(task.id), { code: 'AGENT_SESSION_COMPACTING' });
    assert.throws(() => consoleApi.resumeTask(task.id), { code: 'AGENT_SESSION_COMPACTING' });
    await assert.rejects(consoleApi.manageSession(task.id, 'rename', { title: '改名' }), {
      code: 'AGENT_SESSION_COMPACTING',
    });
    await assert.rejects(consoleApi.manageSession(task.id, 'delete', { confirmed: true }), {
      code: 'AGENT_SESSION_COMPACTING',
    });
    const batch = await consoleApi.batchManageTasks({ action: 'delete', taskIds: [task.id], confirmed: true });
    assert.equal(batch.done.length, 0);
    assert.match(batch.skipped[0].reason, /压缩/);
    assert.equal(consoleApi.__internals.tasks.has(task.id), true, '批量删除不能移除压缩中任务');

    const zcodeTask = makeGuardTask({
      id: 'task-compacting-zcode',
      providerId: 'zcode',
      compacting: true,
      zcodeSessionId: 'zcode-session-compacting',
      zcodeTaskId: 'zcode-task-compacting',
    });
    consoleApi.__internals.tasks.set(zcodeTask.id, zcodeTask);
    assert.throws(() => consoleApi.setZcodeGoal(zcodeTask.id, { action: 'pause' }), {
      code: 'AGENT_SESSION_COMPACTING',
    });
    assert.throws(
      () => consoleApi.runZcodeCheckpointAction(zcodeTask.id, { confirmed: true, action: 'rewind', checkpointId: 'latest' }),
      { code: 'AGENT_SESSION_COMPACTING' },
    );
    await assert.rejects(consoleApi.manageSession(zcodeTask.id, 'summarize', {}), {
      code: 'AGENT_SESSION_COMPACTING',
    });
    consoleApi.__internals.tasks.clear();
  } finally {
    await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('裁剪与落盘保留列表都保留压缩中的任务', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-compacting-prune-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: false, maxStoredTasks: 40, maxArchivedTasks: 0 },
      { exposeInternals: true },
    );
    const compacting = makeGuardTask({
      id: 'task-compacting-oldest',
      compacting: true,
      updatedAt: new Date(2020, 0, 1).toISOString(),
    });
    consoleApi.__internals.tasks.set(compacting.id, compacting);
    for (let index = 0; index < 40; index += 1) {
      const task = makeGuardTask({
        id: `task-prune-${index}`,
        updatedAt: new Date(2024, 0, 1, 0, 0, index).toISOString(),
      });
      consoleApi.__internals.tasks.set(task.id, task);
    }
    // importTask 会触发 pruneTasks：最老的压缩中任务超出 40 条保留窗口也必须留下
    consoleApi.importTask({
      task: { title: '触发裁剪', providerId: 'opencode', workspaceId: 'plugin', prompt: '触发裁剪' },
    });
    assert.equal(consoleApi.__internals.tasks.has(compacting.id), true, '压缩中任务不能被裁剪');
    consoleApi.flushPendingTaskStore({ force: true });
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(stored.some(item => item.id === compacting.id), true, '压缩中任务必须写入索引');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭会等待压缩/Command 收口，且关闭后的旧实例 flush 不会覆盖新实例索引', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-shutdown-store-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-old-instance', title: '旧实例任务', providerId: 'opencode', workspaceId: 'plugin',
      status: 'success', stage: 'done', mode: 'analyze', prompt: '旧', promptPreview: '旧',
      createdAt: now, updatedAt: now,
    }]), 'utf8');
    const oldConsole = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const waitingTask = oldConsole.__internals.tasks.get('task-old-instance');
    waitingTask.compacting = true;
    waitingTask.sessionCommandInFlight = true;
    setTimeout(() => {
      waitingTask.compacting = false;
      waitingTask.sessionCommandInFlight = false;
    }, 60);
    const startedAt = Date.now();
    await oldConsole.shutdownForLifecycle();
    assert.ok(Date.now() - startedAt >= 50, '关闭应有界等待压缩/Command 标记释放');
    assert.equal(waitingTask.compacting, false);
    assert.equal(waitingTask.sessionCommandInFlight, false);

    const fresh = createConsole(sessionStorePath, { enabled: false });
    fresh.importTask({
      task: { title: '新实例任务', providerId: 'opencode', workspaceId: 'plugin', prompt: '新实例' },
    });
    fresh.flushPendingTaskStore({ force: true });
    const before = fs.readFileSync(sessionStorePath, 'utf8');
    waitingTask.title = '旧实例迟到修改';
    assert.equal(oldConsole.flushPendingTaskStore({ force: true }), false, '关闭后旧实例 flush 必须被拒绝');
    const after = fs.readFileSync(sessionStorePath, 'utf8');
    assert.equal(after, before, '旧实例不能把新实例索引覆盖回旧快照');
    assert.equal(after.includes('旧实例迟到修改'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('后台关闭成功解除关闭失败标记，goal/压缩在标记存在时默认拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-close-success-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const task = makeGuardTask({
      id: 'task-close-success',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-close',
      zcodeTaskId: 'zcode-task-close',
      appServerCloseFailed: true,
      appServerStateRetained: true,
    });
    consoleApi.__internals.tasks.set(task.id, task);
    assert.equal(consoleApi.__internals.handleAppServerSessionClosed(task), true);
    assert.equal(task.appServerCloseFailed, undefined);
    assert.equal(task.appServerStateRetained, undefined);
    assert.ok(task.events.some(event => /已确认关闭/.test(event.message || '')));

    task.appServerCloseFailed = true;
    task.appServerStateRetained = true;
    assert.throws(() => consoleApi.setZcodeGoal(task.id, { action: 'pause' }), {
      code: 'AGENT_ZCODE_STATE_RETAINED',
    });
    assert.throws(
      () => consoleApi.runZcodeCheckpointAction(task.id, { confirmed: true, action: 'rewind', checkpointId: 'latest' }),
      { code: 'AGENT_ZCODE_STATE_RETAINED' },
    );
    await assert.rejects(consoleApi.manageSession(task.id, 'summarize', {}), {
      code: 'AGENT_ZCODE_STATE_RETAINED',
    });
    consoleApi.__internals.tasks.clear();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭调用失败但进程已退出并清理时不保留关闭失败标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-close-settled-'));
  try {
    const consoleApi = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false }, { exposeInternals: true });
    const task = makeGuardTask({
      id: 'task-close-settled',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-settled',
      zcodeTaskId: 'zcode-task-settled',
    });
    consoleApi.__internals.tasks.set(task.id, task);
    assert.equal(consoleApi.__internals.applyAppServerCloseOutcome(task, {
      ok: false,
      errorCode: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
      appServerCloseFailed: true,
      stateRetained: false,
    }), true);
    // 进程已确认退出且 finalize 完成：不能留下只能 force 才能解除的保护标记
    assert.equal(task.appServerCloseFailed, undefined);
    assert.equal(task.appServerStateRetained, undefined);
    assert.ok(task.events.some(event => /已确认退出并完成清理/.test(event.message || '')));
    consoleApi.__internals.tasks.clear();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭失败结果即使方法不支持也不回退 CLI', () => {
  assert.equal(shouldFallbackZcodeAppServerToCli({ ok: false, errorCode: 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED' }, [
    'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED',
  ]), true);
  assert.equal(shouldFallbackZcodeAppServerToCli({
    ok: false,
    errorCode: 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED',
    appServerCloseFailed: true,
    stateRetained: true,
  }, ['AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED']), false, '关闭失败 + 方法不支持不能回退');
  assert.equal(shouldFallbackZcodeAppServerToCli({
    ok: false,
    errorCode: 'AGENT_ZCODE_APP_SERVER_INVALID_PARAMS',
    stateRetained: true,
  }, ['AGENT_ZCODE_APP_SERVER_INVALID_PARAMS']), false, '附件 INVALID_PARAMS 且状态保留时不能回退');
});

test('共享 zcodeTaskId 的兄弟任务活跃时旧会话轮次不归属当前任务', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-zcode-sibling-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const parent = makeGuardTask({
      id: 'task-zcode-parent',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-shared',
      status: 'success',
    });
    parent._appServerRoundToken = 'round-parent';
    const sibling = makeGuardTask({
      id: 'task-zcode-sibling',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-shared',
      status: 'success',
    });
    consoleApi.__internals.tasks.set(parent.id, parent);
    assert.equal(consoleApi.__internals.isZcodeTaskSessionCurrent(parent, 'round-parent'), true, '同一任务正常轮次仍可清理');
    consoleApi.__internals.tasks.set(sibling.id, sibling);
    sibling.status = 'running';
    assert.equal(
      consoleApi.__internals.isZcodeTaskSessionCurrent(parent, 'round-parent'),
      false,
      '共享状态目录的兄弟任务运行时旧 finalize 不能清理',
    );
    sibling.status = 'success';
    sibling.compacting = true;
    assert.equal(consoleApi.__internals.isZcodeTaskSessionCurrent(parent, 'round-parent'), false, '兄弟任务压缩中也不能清理');
    sibling.compacting = false;
    assert.equal(consoleApi.__internals.isZcodeTaskSessionCurrent(parent, 'other-round'), false, '轮次令牌不匹配不能清理');
    consoleApi.__internals.tasks.clear();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clearZcodeState force 只清理无标记目录，保留关闭失败任务的状态目录', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-clear-force-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const tasksDir = path.join(dir, 'zcode-state-test', 'tasks');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.join(tasksDir, 'zcode-retained'), { recursive: true });
    fs.mkdirSync(path.join(tasksDir, 'zcode-orphan'), { recursive: true });
    fs.writeFileSync(path.join(tasksDir, 'zcode-retained', 'marker.txt'), 'held', 'utf8');
    fs.writeFileSync(path.join(tasksDir, 'zcode-orphan', 'marker.txt'), 'old', 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-clear-retained', title: '关闭失败任务', providerId: 'zcode',
      zcodeTaskId: 'zcode-retained', zcodeSessionId: 'zcode-session-retained',
      workspaceId: 'plugin', status: 'error', stage: 'error', mode: 'analyze',
      prompt: '关闭失败', promptPreview: '关闭失败', createdAt: now, updatedAt: now,
      appServerCloseFailed: true, appServerStateRetained: true,
    }]), 'utf8');
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    await assert.rejects(consoleApi.clearZcodeState(), { code: 'AGENT_ZCODE_STATE_RETAINED' });
    assert.equal(fs.existsSync(path.join(tasksDir, 'zcode-orphan')), true, '普通清理被拒绝时不能删除任何目录');

    const result = await consoleApi.clearZcodeState({ force: true });
    assert.equal(fs.existsSync(path.join(tasksDir, 'zcode-orphan')), false, 'force 可清理无标记目录');
    assert.equal(fs.existsSync(path.join(tasksDir, 'zcode-retained')), true, '标记任务的目录必须保留');
    assert.equal(result.protectedTaskCount, 1);
    const live = consoleApi.__internals.tasks.get('task-clear-retained');
    assert.equal(live.zcodeTaskId, 'zcode-retained', '目录保留时不能重置会话标识');
    consoleApi.__internals.tasks.clear();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('维护/关闭态拒绝 inspect 写分支与所有写入口，且自定义工作区不会先写配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-write-guards-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const setCalls = [];
  try {
    const consoleApi = createIsolatedConsole(sessionStorePath, {
      ConfigControl: {
        get: key => (key === 'coreConfig' ? { tools: { agentWorkbench: { enabled: false } } } : {}),
        set: (...args) => { setCalls.push(args); },
      },
    });
    await consoleApi.shutdownForLifecycle();
    const expectMaintenance = async (label, run) => {
      // guardMutation 包裹的入口会在调用时同步抛错，用 async 包装统一成 rejected promise
      await assert.rejects(async () => await run(), { code: 'AGENT_BACKUP_MAINTENANCE' }, `${label} 必须被维护态拒绝`);
    };
    await expectMaintenance('addCustomWorkspace', () => consoleApi.addCustomWorkspace({ directory: dir }));
    await expectMaintenance('saveCustomWorkspaceProject', () => consoleApi.saveCustomWorkspaceProject({ directories: [dir] }));
    await expectMaintenance('manageWorktree', () => consoleApi.manageWorktree('plugin', 'reset', { directory: dir, confirmed: true }));
    await expectMaintenance('testZcodeMcpServer', () => consoleApi.testZcodeMcpServer({ name: 'x', config: { command: 'x' } }));
    await expectMaintenance('manageOpenCodeMcp', () => consoleApi.manageOpenCodeMcp({ action: 'disconnect', name: 'x' }));
    await expectMaintenance('sendTerminalInput', () => consoleApi.sendTerminalInput('t1', { input: 'x' }));
    await expectMaintenance('resizeTerminal', () => consoleApi.resizeTerminal('t1', { rows: 30, cols: 100 }));
    assert.equal(setCalls.length, 0, 'addCustomWorkspace/saveProject 必须在写配置前就拒绝');
    await expectMaintenance('inspect workflow delete', () => consoleApi.inspectZcodeRuntime({
      action: 'workflow', operation: 'delete', confirmed: true,
    }));
    await expectMaintenance('inspect permissions revoke', () => consoleApi.inspectZcodeRuntime({
      action: 'permissions', operation: 'revoke', confirmed: true,
    }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复失败维护态下 inspect 只读分支保留，写分支明确拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-inspect-recovery-'));
  const live = path.join(dir, 'live');
  const sessionStorePath = path.join(live, 'agent-workbench-sessions.json');
  try {
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(sessionStorePath, JSON.stringify([]), 'utf8');
    fs.mkdirSync(path.join(live, '.agent-workbench-restore'));
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    await assert.rejects(consoleApi.inspectZcodeRuntime({
      action: 'workflow', operation: 'delete', confirmed: true,
    }), { code: 'AGENT_RECOVERY_REQUIRED' });
    await assert.rejects(consoleApi.inspectZcodeRuntime({
      action: 'mcp', operation: 'disconnect', confirmed: true,
    }), { code: 'AGENT_RECOVERY_REQUIRED' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除任务先落索引再删分片，避免崩溃后任务复活但历史为空', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-delete-order-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStoreDir = path.join(dir, 'agent-workbench-messages');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(messageStoreDir, { recursive: true });
    const tasks = ['task-delete-order-a', 'task-delete-order-b'];
    fs.writeFileSync(sessionStorePath, JSON.stringify(tasks.map((id, index) => ({
      id, title: `删除顺序 ${index}`, providerId: 'opencode', workspaceId: 'plugin',
      status: 'success', stage: 'done', mode: 'analyze', prompt: '删除顺序', promptPreview: '删除顺序',
      createdAt: now, updatedAt: now, messagesStored: true, messageCount: 1,
    }))), 'utf8');
    for (const id of tasks) fs.writeFileSync(path.join(messageStoreDir, `${id}.json`), '[]', 'utf8');
    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    await consoleApi.manageSession(tasks[0], 'delete', { confirmed: true });
    const storedAfterSingle = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(storedAfterSingle.some(item => item.id === tasks[0]), false, '单条删除必须立即写回索引');
    assert.equal(fs.existsSync(path.join(messageStoreDir, `${tasks[0]}.json`)), false, '索引写成功后删除分片');

    await consoleApi.batchManageTasks({ action: 'delete', taskIds: tasks, confirmed: true });
    const storedAfterBatch = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(storedAfterBatch.some(item => tasks.includes(item.id)), false, '批量删除必须立即写回索引');
    assert.equal(fs.existsSync(path.join(messageStoreDir, `${tasks[1]}.json`)), false, '批量删除同样先写索引再删分片');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('裁剪任务同样先写索引再删分片', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-prune-order-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const messageStoreDir = path.join(dir, 'agent-workbench-messages');
  const prunedShard = path.join(messageStoreDir, 'task-prune-order-0.json');
  try {
    fs.mkdirSync(messageStoreDir, { recursive: true });
    fs.writeFileSync(prunedShard, '[]', 'utf8');
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: false, maxStoredTasks: 40, maxArchivedTasks: 0 },
      { exposeInternals: true },
    );
    for (let index = 0; index < 41; index += 1) {
      const task = makeGuardTask({
        id: `task-prune-order-${index}`,
        updatedAt: new Date(2024, 0, 1, 0, 0, index).toISOString(),
        messagesStored: index === 0,
        messageCount: index === 0 ? 0 : undefined,
      });
      consoleApi.__internals.tasks.set(task.id, task);
    }
    consoleApi.importTask({
      task: { title: '触发裁剪写索引', providerId: 'opencode', workspaceId: 'plugin', prompt: '触发裁剪' },
    });
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(stored.some(item => item.id === 'task-prune-order-0'), false, '裁剪必须先写回索引');
    assert.equal(fs.existsSync(prunedShard), false, '索引写成功后才删除被裁剪任务的分片');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows 保留设备名不能作为消息/附件分片 id，导入时明确 400', async () => {
  for (const id of ['CON', 'con', 'NUL', 'AUX', 'PRN', 'COM1', 'com9', 'LPT1']) {
    assert.equal(isSafeTaskStoreId(id), false, `${id} 是 Windows 保留设备名`);
  }
  for (const id of ['agent-con', 'COM0', 'COM10', 'task-1', 'agent_import_1']) {
    assert.equal(isSafeTaskStoreId(id), true, `${id} 应允许作为分片 id`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-reserved-id-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: true }, { exposeInternals: true });
    assert.equal(consoleApi.__internals.taskMessageStorePath('CON'), '');
    assert.equal(consoleApi.__internals.taskMessageStorePath('NUL'), '');
    assert.notEqual(consoleApi.__internals.taskMessageStorePath('task-1'), '');
    assert.throws(() => consoleApi.importTask({
      task: {
        id: 'CON', title: '保留名导入', providerId: 'opencode', workspaceId: 'plugin', prompt: '导入',
      },
    }), { code: 'AGENT_TASK_ID_UNSAFE' });
    await assert.rejects(consoleApi.createTask({ sessionId: 'NUL', prompt: '保留名会话' }), {
      code: 'AGENT_TASK_ID_UNSAFE',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('分片完整但短于 messageCount 时收敛，加载更早不会永远取不到', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-count-short-shard-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const shardPath = path.join(dir, 'agent-workbench-messages', 'task-short-shard.json');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    fs.writeFileSync(shardPath, JSON.stringify([
      { id: 'm1', role: 'user', content: '一', createdAt: now },
      { id: 'm2', role: 'assistant', content: '二', createdAt: now },
      { id: 'm3', role: 'user', content: '三', createdAt: now },
    ]), 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([{
      id: 'task-short-shard', title: '短分片计数', providerId: 'opencode', workspaceId: 'plugin',
      status: 'success', stage: 'done', mode: 'analyze', prompt: '短分片', promptPreview: '短分片',
      createdAt: now, updatedAt: now, messagesStored: true, messageCount: 9,
    }]), 'utf8');
    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const task = consoleApi.getTask('task-short-shard');
    assert.equal(task.messageCount, 3, 'messageCount 必须收敛到分片实际条数');
    assert.equal(task.messages.length, 3);
    const page = consoleApi.getTaskMessages('task-short-shard', { limit: 100 });
    assert.equal(page.total, 3);
    assert.equal(page.hasMore, false, '没有更早历史时不能一直提示可加载');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fork 克隆清除 compacting 并恢复 messagesLoaded，避免分支永不落盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-fork-lazy-clone-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const sourceTask = makeGuardTask({
      id: 'task-fork-lazy',
      compacting: true,
      messagesLoaded: false,
      messagesStored: true,
      messagesWindowStart: 0,
      messageCount: 1,
      messages: [{ id: 'm1', role: 'user', content: '懒加载历史', createdAt: now }],
    });
    const clone = consoleApi.__internals.buildForkedTaskClone(sourceTask, { id: 'ses_forklazy' });
    assert.equal(clone.compacting, false, '分支不能继承压缩状态');
    assert.equal(clone.messagesLoaded, true, '克隆已复制消息数组，必须标记为已加载');
    assert.equal(clone.messagesDirty, true);
    assert.equal(clone.messagesStored, false);
    assert.deepEqual(clone.messages.map(message => message.content), ['懒加载历史']);
    assert.equal(sourceTask.compacting, true, '克隆不能修改源任务压缩状态');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('stateRetained=false 允许 CLI 回退，未结算的关闭失败仍阻止', () => {
  const codes = ['AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED'];
  assert.equal(shouldFallbackZcodeAppServerToCli({
    ok: false,
    errorCode: 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED',
    appServerCloseFailed: true,
    stateRetained: false,
  }, codes), true, '进程已退出并清理后方法不支持可以安全回退 CLI');
  assert.equal(shouldFallbackZcodeAppServerToCli({
    ok: false,
    errorCode: 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED',
    appServerCloseFailed: true,
  }, codes), false, '未结算的关闭失败仍可能占用状态目录，禁止回退');
  assert.equal(shouldFallbackZcodeAppServerToCli({
    ok: false,
    errorCode: 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED',
    appServerCloseFailed: true,
    stateRetained: true,
  }, codes), false);
});

test('force 重试保留关闭失败标记，本次运行成功后才解除', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-force-retry-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const task = makeGuardTask({
      id: 'task-force-retry',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-force',
      zcodeTaskId: 'zcode-task-force',
      status: 'error',
      stage: 'error',
      prompt: '需要重试的任务',
      appServerCloseFailed: true,
      appServerStateRetained: true,
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(task.id, task);

    assert.throws(() => consoleApi.retryTask(task.id), { code: 'AGENT_ZCODE_STATE_RETAINED' });
    assert.equal(consoleApi.retryTask(task.id, { force: true }).retried, true);
    // 保护标记必须保留到本次运行结果落定；只有瞬态 bypass 让本次入队通过
    assert.equal(task.appServerCloseFailed, true);
    assert.equal(task.appServerStateRetained, true);
    assert.equal(task.appServerForceBypass, true);
    assert.equal(consoleApi.getTask(task.id).appServerCloseFailed, true, 'API 视图仍暴露保护标记');

    // 本轮 app-server 仍关闭失败：保护标记不能消失
    task.status = 'running';
    consoleApi.__internals.applyAppServerCloseOutcome(task, {
      ok: false,
      appServerCloseFailed: true,
      stateRetained: true,
      errorCode: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    });
    assert.equal(task.appServerCloseFailed, true);
    assert.equal(task.appServerStateRetained, true);

    // 调度器在本轮结束时会清掉瞬态 bypass，但保护标记仍在
    task.status = 'error';
    task.stage = 'error';
    delete task.appServerForceBypass;
    assert.throws(() => consoleApi.retryTask(task.id), { code: 'AGENT_ZCODE_STATE_RETAINED' });

    // 再次 force 重试，模拟本次运行成功（app-server 正常关闭）
    consoleApi.retryTask(task.id, { force: true });
    task.status = 'running';
    consoleApi.__internals.applyAppServerCloseOutcome(task, { ok: true });
    assert.equal(task.appServerCloseFailed, undefined, '成功运行后才解除保护');
    assert.equal(task.appServerStateRetained, undefined);
    assert.equal(task.appServerForceBypass, undefined);
    assert.equal(consoleApi.getTask(task.id).appServerCloseFailed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('force 恢复支持关闭失败标记，取消不会清除保护', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-force-resume-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const task = makeGuardTask({
      id: 'task-force-resume',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-resume',
      zcodeTaskId: 'zcode-task-resume',
      status: 'interrupted',
      stage: 'interrupted',
      prompt: '中断的任务',
      appServerCloseFailed: true,
      appServerStateRetained: true,
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(task.id, task);

    assert.throws(() => consoleApi.resumeTask(task.id), { code: 'AGENT_ZCODE_STATE_RETAINED' });
    assert.equal(consoleApi.resumeTask(task.id, { force: true }).resumed, true);
    assert.equal(task.status, 'pending');
    assert.equal(task.appServerCloseFailed, true);
    assert.equal(task.appServerStateRetained, true);
    assert.equal(task.appServerForceBypass, true);

    // 取消排队中的 force 恢复：bypass 结束，但保护标记必须保留
    await consoleApi.cancelTask(task.id);
    assert.equal(task.appServerForceBypass, undefined);
    assert.equal(task.appServerCloseFailed, true);
    assert.equal(task.appServerStateRetained, true);
    assert.throws(() => consoleApi.resumeTask(task.id), { code: 'AGENT_ZCODE_STATE_RETAINED' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('并发 summarize 只有一个进入压缩，另一个 409；结束后释放压缩标记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-compact-concurrent-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  const gate = createDeferred();
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true, zcodeRuntimeMode: 'cli' },
      {
        testHooks: {
          runZcodeTask: async () => {
            await gate.promise;
            return { ok: true, contextUsed: 12, usage: { input: 12, output: 0, total: 12 } };
          },
        },
      },
    );
    const task = makeGuardTask({
      id: 'task-compact-concurrent',
      providerId: 'zcode',
      zcodeSessionId: 'zcode-session-compact',
      zcodeTaskId: 'zcode-task-compact',
      status: 'success',
      stage: 'complete',
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(task.id, task);

    const first = consoleApi.manageSession(task.id, 'summarize', {});
    assert.equal(task.compacting, true, '压缩标记必须在 await 之前置位');
    assert.ok(task._compactToken, '压缩必须持有任务级 token');
    await assert.rejects(consoleApi.manageSession(task.id, 'summarize', {}), {
      code: 'AGENT_SESSION_COMPACTING',
    }, '第二个并发 summarize 必须 409，不能互相清标志');

    gate.resolve();
    await first;
    assert.equal(task.compacting, false);
    assert.equal(task._compactToken, undefined, '压缩结束后必须释放 token');
    assert.ok(task.lastCompactedAt, '压缩结果仍正常落账');
  } finally {
    gate.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除会话在 OpenCode DELETE 后复核：并发重试不会被误删', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-delete-race-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const shardDir = path.join(dir, 'agent-workbench-messages');
  const shardPath = path.join(shardDir, 'task-delete-race.json');
  const now = new Date().toISOString();
  const gate = createDeferred();
  try {
    fs.mkdirSync(shardDir, { recursive: true });
    fs.writeFileSync(shardPath, '[]', 'utf8');
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, {
      testHooks: {
        requestTaskOpenCode: async () => {
          await gate.promise;
          return {};
        },
      },
    });
    const task = makeGuardTask({
      id: 'task-delete-race',
      opencodeSessionId: 'ses-delete-race',
      status: 'success',
      stage: 'done',
      prompt: '删除竞态',
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(task.id, task);

    const deletion = consoleApi.manageSession(task.id, 'delete', { confirmed: true });
    // DELETE 在途时用户重试：状态变化后删除必须放弃
    task.status = 'pending';
    task.stage = 'pending';
    task.retryCount = 1;
    gate.resolve();
    await assert.rejects(deletion, error => ['AGENT_SESSION_BUSY', 'AGENT_TASK_STATE_CHANGED'].includes(error.code));
    assert.equal(consoleApi.__internals.tasks.get(task.id), task, '状态变化后不能删除本地记录');
    assert.equal(fs.existsSync(shardPath), true, '状态变化后不能清理消息分片');
  } finally {
    gate.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除会话 DELETE 期间被归档时保留记录，不清理分片', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-delete-archive-race-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const shardDir = path.join(dir, 'agent-workbench-messages');
  const shardPath = path.join(shardDir, 'task-delete-archive.json');
  const now = new Date().toISOString();
  const gate = createDeferred();
  try {
    fs.mkdirSync(shardDir, { recursive: true });
    fs.writeFileSync(shardPath, '[]', 'utf8');
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, {
      testHooks: {
        requestTaskOpenCode: async () => {
          await gate.promise;
          return {};
        },
      },
    });
    const task = makeGuardTask({
      id: 'task-delete-archive',
      opencodeSessionId: 'ses-delete-archive',
      status: 'success',
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(task.id, task);

    const deletion = consoleApi.manageSession(task.id, 'delete', { confirmed: true });
    task.archived = true;
    task.updatedAt = new Date().toISOString();
    gate.resolve();
    await assert.rejects(deletion, { code: 'AGENT_SESSION_ARCHIVED' });
    assert.equal(consoleApi.__internals.tasks.get(task.id), task);
    assert.equal(fs.existsSync(shardPath), true);
  } finally {
    gate.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭前有界等待在途 mutation 收口，最终 flush 包含其修改', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-shutdown-mutation-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  const gate = createDeferred();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, {
      mutationDrainTimeoutMs: 2000,
      testHooks: {
        requestTaskOpenCode: async () => {
          await gate.promise;
          return {};
        },
      },
    });
    const task = makeGuardTask({
      id: 'task-shutdown-mutation',
      opencodeSessionId: 'ses-shutdown-mutation',
      status: 'success',
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(task.id, task);
    consoleApi.flushPendingTaskStore({ force: true });

    const renaming = consoleApi.manageSession(task.id, 'rename', { title: '关闭期间改名' });
    // 让 shutdown 开始时 mutation 仍在途；稍后放行
    setTimeout(() => gate.resolve(), 60);
    const startedAt = Date.now();
    await consoleApi.shutdownForLifecycle();
    assert.ok(Date.now() - startedAt >= 50, '关闭应等待在途 mutation，而不是立即 flush');
    await renaming;
    assert.equal(task.title, '关闭期间改名');
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(
      stored.find(item => item.id === task.id)?.title,
      '关闭期间改名',
      '最终 flush 必须包含在途 mutation 的修改',
    );
  } finally {
    gate.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('晚到 finalize 不会解除共享状态目录新轮次的保护标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-late-finalize-'));
  try {
    const consoleApi = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false });
    const parent = makeGuardTask({
      id: 'task-late-parent',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-shared-late',
      appServerCloseFailed: true,
      appServerStateRetained: true,
    });
    const sibling = makeGuardTask({
      id: 'task-late-sibling',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-shared-late',
      status: 'pending',
    });
    consoleApi.__internals.tasks.set(parent.id, parent);
    consoleApi.__internals.tasks.set(sibling.id, sibling);

    assert.equal(consoleApi.__internals.handleAppServerSessionClosed(parent), false, '兄弟任务排队时不能解除保护');
    assert.equal(parent.appServerCloseFailed, true);
    assert.equal(parent.appServerStateRetained, true);

    sibling.status = 'running';
    assert.equal(consoleApi.__internals.handleAppServerSessionClosed(parent), false, '兄弟任务运行时不能解除保护');
    assert.equal(parent.appServerCloseFailed, true);

    sibling.status = 'success';
    sibling.compacting = true;
    assert.equal(consoleApi.__internals.handleAppServerSessionClosed(parent), false, '兄弟任务压缩中不能解除保护');
    assert.equal(parent.appServerCloseFailed, true);

    sibling.compacting = false;
    assert.equal(consoleApi.__internals.handleAppServerSessionClosed(parent), true, '状态目录空闲后正常解除');
    assert.equal(parent.appServerCloseFailed, undefined);
    assert.equal(parent.appServerStateRetained, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('serializeTask 暴露结构化 errorCode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-error-code-'));
  try {
    const consoleApi = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false });
    const task = makeGuardTask({ id: 'task-error-code', errorCode: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED' });
    const serialized = consoleApi.serializeTask(task, { includeMessages: false });
    assert.equal(serialized.errorCode, 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createRouteHarness(overrides = {}) {
  const calls = { retry: [], resume: [], cleanup: [] };
  const routes = createAgentWorkbenchRoutes({
    getWebConsoleConfig: () => ({ readOnly: false }),
    sendJson: (res, payload, status) => res.sendJson(payload, status),
    parseRequestBody: async req => {
      if (req?.bodyError) {
        if (req.bodyError instanceof Error) throw req.bodyError;
        throw new SyntaxError('Unexpected token');
      }
      return req?.body;
    },
    retryAgentWorkbenchTask: (taskId, options) => {
      calls.retry.push({ taskId, options });
      return { retried: true };
    },
    resumeAgentWorkbenchTask: (taskId, options) => {
      calls.resume.push({ taskId, options });
      return { resumed: true };
    },
    clearAgentWorkbenchZcodeState: async options => {
      calls.cleanup.push(options);
      return { success: true };
    },
    ...overrides,
  });
  return { routes, calls };
}

async function callAgentRoute(routes, pathname, body, extra = {}) {
  const res = {
    calls: [],
    sendJson(payload, status) {
      this.calls.push({ payload, status });
    },
  };
  const req = { method: 'POST', body, bodyError: extra.bodyError };
  const handled = await routes.handle(req, res, new URL(pathname, 'http://127.0.0.1'));
  return { handled, res };
}

test('retry/resume/cleanup 路由：空 body/null/损坏 JSON 的 force 解析', async () => {
  const { routes, calls } = createRouteHarness();
  const retryPath = '/api/agent-workbench/tasks/task-route/retry';
  const resumePath = '/api/agent-workbench/tasks/task-route/resume';
  const cleanupPath = '/api/agent-workbench/zcode/cleanup-state';

  // 空 body（parseRequestBody 返回 {}）
  let result = await callAgentRoute(routes, retryPath, {});
  assert.equal(result.handled, true);
  assert.deepEqual(calls.retry.at(-1).options, { force: false });
  await callAgentRoute(routes, resumePath, {});
  assert.deepEqual(calls.resume.at(-1).options, { force: false });

  // null body：不能 TypeError
  result = await callAgentRoute(routes, retryPath, null);
  assert.equal(result.res.calls[0].status, undefined);
  assert.deepEqual(calls.retry.at(-1).options, { force: false });
  await callAgentRoute(routes, resumePath, null);
  assert.deepEqual(calls.resume.at(-1).options, { force: false });

  // force 显式传递
  await callAgentRoute(routes, retryPath, { force: true });
  assert.deepEqual(calls.retry.at(-1).options, { force: true });
  await callAgentRoute(routes, resumePath, { force: true });
  assert.deepEqual(calls.resume.at(-1).options, { force: true });

  // 损坏 JSON：retry/resume 明确 400，不能落成 409/TypeError
  const retryCountBefore = calls.retry.length;
  result = await callAgentRoute(routes, retryPath, undefined, { bodyError: true });
  assert.equal(result.res.calls[0].status, 400);
  assert.equal(result.res.calls[0].payload.code, 'AGENT_REQUEST_BODY_INVALID');
  assert.equal(calls.retry.length, retryCountBefore, '解析失败不能调用重试');
  result = await callAgentRoute(routes, resumePath, undefined, { bodyError: true });
  assert.equal(result.res.calls[0].status, 400);
  assert.equal(result.res.calls[0].payload.code, 'AGENT_REQUEST_BODY_INVALID');

  // cleanup：null body 按未确认处理（428），损坏 JSON 400，force 正常透传
  result = await callAgentRoute(routes, cleanupPath, null);
  assert.equal(result.res.calls[0].status, 428);
  assert.equal(calls.cleanup.length, 0);
  result = await callAgentRoute(routes, cleanupPath, undefined, { bodyError: true });
  assert.equal(result.res.calls[0].status, 400);
  assert.equal(result.res.calls[0].payload.code, 'AGENT_REQUEST_BODY_INVALID');
  await callAgentRoute(routes, cleanupPath, { confirmed: true, force: true });
  assert.deepEqual(calls.cleanup.at(-1), { force: true });
  await callAgentRoute(routes, cleanupPath, { confirmed: true, force: 'yes' });
  assert.deepEqual(calls.cleanup.at(-1), { force: false }, 'force 必须是严格 true');
});

test('测试控制台销毁定时器后，删除临时目录不会被防抖落盘重建', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-dispose-timers-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    consoleApi.importTask({ task: { title: '定时器测试', providerId: 'opencode', workspaceId: 'plugin', prompt: 'x' } });
    consoleApi.__internals.disposeTimers();
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(fs.existsSync(dir), false, '防抖落盘定时器不能在目录删除后重建目录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('在途 mutation 超时后关闭拒绝交接，收口后可重试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-shutdown-mutation-timeout-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const now = new Date().toISOString();
  const gate = createDeferred();
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, {
      mutationDrainTimeoutMs: 100,
      testHooks: {
        requestTaskOpenCode: async () => {
          await gate.promise;
          return {};
        },
      },
    });
    const task = makeGuardTask({
      id: 'task-shutdown-mutation-timeout',
      opencodeSessionId: 'ses-shutdown-mutation-timeout',
      status: 'success',
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(task.id, task);
    const renaming = consoleApi.manageSession(task.id, 'rename', { title: '超时后改名' });
    const startedAt = Date.now();
    await assert.rejects(consoleApi.shutdownForLifecycle(), { code: 'AGENT_WORKBENCH_SHUTDOWN_BUSY' });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 80, '必须执行有界等待');
    assert.ok(elapsed < 2000, '超时后不能继续无限等待');
    assert.equal(consoleApi.getLifecycleState().shutdownFailed, true);
    gate.resolve();
    await renaming;
    await consoleApi.shutdownForLifecycle();
    assert.equal(JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'))[0].title, '超时后改名');
  } finally {
    gate.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('批量 force 删除共享 zcodeTaskId 的兄弟任务：记录删除但状态目录保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-batch-shared-state-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const stateTaskId = 'zcode-shared-batch';
  const stateMarker = path.join(dir, 'zcode-state-test', 'tasks', stateTaskId, 'marker.txt');
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(stateMarker), { recursive: true });
    fs.writeFileSync(stateMarker, 'still-held', 'utf8');
    fs.writeFileSync(sessionStorePath, JSON.stringify([
      {
        id: 'task-batch-shared-marked', title: '带标记的兄弟', providerId: 'zcode',
        zcodeTaskId: stateTaskId, zcodeSessionId: 'zcode-session-marked',
        workspaceId: 'plugin', status: 'error', stage: 'error', mode: 'analyze',
        prompt: '标记任务', promptPreview: '标记任务', createdAt: now, updatedAt: now,
        appServerCloseFailed: true, appServerStateRetained: true,
      },
      {
        id: 'task-batch-shared-plain', title: '无标记的兄弟', providerId: 'zcode',
        zcodeTaskId: stateTaskId, zcodeSessionId: 'zcode-session-plain',
        workspaceId: 'plugin', status: 'success', stage: 'done', mode: 'analyze',
        prompt: '普通任务', promptPreview: '普通任务', createdAt: now, updatedAt: now,
      },
    ]), 'utf8');

    const consoleApi = createConsole(sessionStorePath, { enabled: false });
    const result = await consoleApi.batchManageTasks({
      action: 'delete',
      taskIds: ['task-batch-shared-marked', 'task-batch-shared-plain'],
      confirmed: true,
      force: true,
    });
    assert.deepEqual(result.done.sort(), ['task-batch-shared-marked', 'task-batch-shared-plain']);
    assert.equal(consoleApi.__internals.tasks.has('task-batch-shared-marked'), false, '带标记任务记录仍需删除');
    assert.equal(consoleApi.__internals.tasks.has('task-batch-shared-plain'), false, '无标记同组任务记录仍需删除');
    assert.equal(fs.existsSync(stateMarker), true, '同组任一任务保留状态目录时不能回收共享目录');
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(stored.some(item => item.zcodeTaskId === stateTaskId), false, '索引中也不能残留任务记录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyAppServerCloseOutcome 成功/结算分支清理旧 errorCode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-error-code-clear-'));
  try {
    const consoleApi = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false });
    const successTask = makeGuardTask({
      id: 'task-error-code-success',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-error-code-success',
      zcodeSessionId: 'zcode-session-success',
      appServerCloseFailed: true,
      appServerStateRetained: true,
      errorCode: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    });
    consoleApi.__internals.tasks.set(successTask.id, successTask);
    assert.equal(consoleApi.__internals.applyAppServerCloseOutcome(successTask, { ok: true }), true);
    assert.equal(successTask.errorCode, undefined, '成功运行后不能残留上一轮关闭失败错误码');
    assert.equal(successTask.appServerCloseFailed, undefined);

    const settledTask = makeGuardTask({
      id: 'task-error-code-settled',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-error-code-settled',
      zcodeSessionId: 'zcode-session-settled',
      errorCode: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    });
    consoleApi.__internals.tasks.set(settledTask.id, settledTask);
    assert.equal(consoleApi.__internals.applyAppServerCloseOutcome(settledTask, {
      ok: false,
      appServerCloseFailed: true,
      stateRetained: false,
    }), true);
    assert.equal(settledTask.errorCode, undefined, '进程已退出并清理时旧错误码也必须清除');
    assert.equal(settledTask.appServerCloseFailed, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('route 可选 body 保留请求体过大等既有 413 状态码/code', async () => {
  const { routes, calls } = createRouteHarness();
  const tooLarge = Object.assign(new Error('请求体过大，最大允许 1MB'), {
    statusCode: 413,
    code: 'REQUEST_BODY_TOO_LARGE',
  });
  for (const pathname of [
    '/api/agent-workbench/tasks/task-route/retry',
    '/api/agent-workbench/tasks/task-route/resume',
    '/api/agent-workbench/zcode/cleanup-state',
  ]) {
    const result = await callAgentRoute(routes, pathname, undefined, { bodyError: tooLarge });
    assert.equal(result.res.calls[0].status, 413, `${pathname}: 413 不能被包装成 400`);
    assert.equal(result.res.calls[0].payload.code, 'REQUEST_BODY_TOO_LARGE');
  }
  assert.equal(calls.retry.length + calls.resume.length + calls.cleanup.length, 0, '解析失败不能触发后续操作');
});

test('OpenCode summarize 并发：await 前原子占位，第二个请求 409 且 finally 只释放自己的 token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-opencode-compact-concurrent-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const gate = createDeferred();
  let summarizePosted = false;
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: true }, {
      testHooks: {
        requestTaskOpenCode: async (task, pathname) => {
          const target = String(pathname || '');
          if (target.includes('/summarize')) {
            summarizePosted = true;
            return {};
          }
          if (target.includes('/message?limit=200')) {
            return summarizePosted ? [{ info: { id: 'summary-message-1', summary: true } }] : [];
          }
          if (target.includes('/session/status')) return {};
          if (target.includes('/message?limit=20')) {
            await gate.promise;
            return [];
          }
          if (target === '/provider') return { all: [], connected: [] };
          return [];
        },
      },
    });
    const task = makeGuardTask({
      id: 'task-opencode-compact-concurrent',
      opencodeSessionId: 'ses-opencode-compact',
      status: 'success',
      stage: 'done',
    });
    consoleApi.__internals.tasks.set(task.id, task);

    const first = consoleApi.manageSession(task.id, 'summarize', {});
    // manageSession 在第一个 await（resolveSessionSummaryModel）前必须同步占位
    assert.equal(task.compacting, true, '压缩标记必须在进入 await 前占位');
    assert.ok(task._compactToken, 'OpenCode 压缩必须持有任务级 token');
    try {
      await assert.rejects(consoleApi.manageSession(task.id, 'summarize', {}), {
        code: 'AGENT_SESSION_COMPACTING',
      }, '第二个并发 summarize 必须 409，不能同时进入压缩');
    } finally {
      gate.resolve();
    }
    await first;
    assert.equal(task.compacting, false, '压缩结束后必须释放标记');
    assert.equal(task._compactToken, undefined, '压缩结束后必须释放 token');
    assert.ok(task.lastCompactedAt, '压缩结果仍正常落账');
  } finally {
    gate.resolve();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clearZcodeState 删除重试期间任务变为 pending 时停止清理并保留会话标识/controlCommand', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-clear-race-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const tasksDir = path.join(dir, 'zcode-state-test', 'tasks');
  const busyStateId = 'zcode-busy-race';
  const idleStateId = 'zcode-idle-race';
  const now = new Date().toISOString();
  const originalRmSync = fs.rmSync;
  try {
    fs.mkdirSync(path.join(tasksDir, busyStateId), { recursive: true });
    fs.mkdirSync(path.join(tasksDir, idleStateId), { recursive: true });
    fs.writeFileSync(path.join(tasksDir, busyStateId, 'marker.txt'), 'busy', 'utf8');
    fs.writeFileSync(path.join(tasksDir, idleStateId, 'marker.txt'), 'idle', 'utf8');
    const consoleApi = createConsole(sessionStorePath, { enabled: false }, { exposeInternals: true });
    const busyTask = makeGuardTask({
      id: 'task-clear-busy-race',
      providerId: 'zcode',
      zcodeTaskId: busyStateId,
      zcodeSessionId: 'zcode-session-busy',
      status: 'success',
      stage: 'done',
      controlCommand: { kind: 'goal', command: '/goal test', label: '测试目标' },
      createdAt: now,
      updatedAt: now,
    });
    const idleTask = makeGuardTask({
      id: 'task-clear-idle-race',
      providerId: 'zcode',
      zcodeTaskId: idleStateId,
      zcodeSessionId: 'zcode-session-idle',
      status: 'success',
      stage: 'done',
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(busyTask.id, busyTask);
    consoleApi.__internals.tasks.set(idleTask.id, idleTask);

    // 模拟目录删除期间 retry/resume 把任务改回 pending：删除第一个目录后必须立即停止。
    let triggered = false;
    fs.rmSync = function patchedRmSync(...args) {
      if (!triggered) {
        triggered = true;
        busyTask.status = 'pending';
        busyTask.stage = 'pending';
        busyTask._appServerSession = { id: 'in-flight-session' };
      }
      return originalRmSync.apply(fs, args);
    };
    const result = await consoleApi.clearZcodeState({ force: true });
    assert.equal(result.aborted, true, '检测到新一轮必须标记清理中止');
    assert.equal(result.abortCode, 'AGENT_ZCODE_STATE_BUSY');
    assert.ok(result.stoppedTaskIds.includes(busyTask.id), '必须回报被保留的忙碌任务');
    assert.equal(result.removedCount, 1, '删除第一个目录后必须停止，不能继续删后续目录');
    assert.equal(result.aborted, true);
    assert.equal(busyTask.zcodeTaskId, busyStateId, '忙碌任务的状态目录键不能被清空');
    assert.equal(busyTask.zcodeSessionId, 'zcode-session-busy', '忙碌任务的会话 ID 不能被清空');
    assert.equal(busyTask.controlCommand?.kind, 'goal', '忙碌任务的 controlCommand 必须保留');
    assert.equal(busyTask._appServerSession?.id, 'in-flight-session', '在途 app-server 会话不能被工作台改动');
    assert.equal(
      fs.existsSync(path.join(tasksDir, busyStateId)) || fs.existsSync(path.join(tasksDir, idleStateId)),
      true,
      '中止后至少保留一个未删除的状态目录',
    );
    consoleApi.__internals.tasks.clear();
  } finally {
    fs.rmSync = originalRmSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭后 search/diff/buildPayload/inspect 入口拒绝且不再启动 OpenCode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-shutdown-read-guards-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  let openCodeRequestCount = 0;
  try {
    const consoleApi = createConsole(sessionStorePath, { enabled: true }, {
      testHooks: {
        requestTaskOpenCode: async () => {
          openCodeRequestCount += 1;
          return [];
        },
      },
    });
    const task = makeGuardTask({
      id: 'task-shutdown-read-guard',
      opencodeSessionId: 'ses-shutdown-read-guard',
      status: 'success',
    });
    consoleApi.__internals.tasks.set(task.id, task);
    await consoleApi.shutdownForLifecycle();

    await assert.rejects(async () => await consoleApi.searchWorkspace({ query: 'guard' }), {
      code: 'AGENT_BACKUP_MAINTENANCE',
    }, '关闭后 search 必须按只读维护入口拒绝');
    await assert.rejects(async () => await consoleApi.getSessionDiff(task.id), {
      code: 'AGENT_BACKUP_MAINTENANCE',
    }, '关闭后 diff 必须拒绝');
    await assert.rejects(async () => await consoleApi.buildPayload({}), {
      code: 'AGENT_BACKUP_MAINTENANCE',
    }, '关闭后 payload 必须拒绝');
    await assert.rejects(async () => await consoleApi.inspectZcodeRuntime({
      action: 'mcp',
      operation: 'connect',
      mode: 'connect',
    }), {
      code: 'AGENT_BACKUP_MAINTENANCE',
    }, '关闭后 inspect connect 必须拒绝');

    assert.equal(openCodeRequestCount, 0, '关闭后所有入口都不能发起 OpenCode 请求');
    const runtimes = await consoleApi.listOpenCodeRuntimes();
    assert.equal(runtimes.runtimes.length, 0, '关闭后不能留下新启动的运行时');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('工作台收尾不删除同工作区 .env：兄弟任务与用户改写内容保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-env-finalize-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const envPath = path.join(dir, 'workspace-plugin', '.env');
  const envContent = '# crystelf zcode runtime: 阻断 CLI 向上查找 .env\nUSER_SECRET=keep-me\n';
  const now = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(envPath), { recursive: true });
    fs.writeFileSync(envPath, envContent, 'utf8');
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true, zcodeRuntimeMode: 'cli' },
      {
        testHooks: {
          runZcodeTask: async () => ({
            ok: true,
            output: '收尾完成',
            sessionId: 'zcode-session-env-finish',
            taskId: 'zcode-task-env-finish',
            filesChanged: [],
            usage: { input: 3, output: 2, total: 5 },
          }),
        },
      },
    );
    const sibling = makeGuardTask({
      id: 'task-env-sibling',
      providerId: 'zcode',
      workspaceId: 'plugin',
      zcodeTaskId: 'zcode-task-env-sibling',
      zcodeSessionId: 'zcode-session-env-sibling',
      status: 'success',
      stage: 'done',
      createdAt: now,
      updatedAt: now,
    });
    const task = makeGuardTask({
      id: 'task-env-finish',
      providerId: 'zcode',
      workspaceId: 'plugin',
      status: 'pending',
      stage: 'pending',
      mode: 'analyze',
      prompt: '验证收尾 .env',
      promptPreview: '验证收尾 .env',
      createdAt: now,
      updatedAt: now,
    });
    consoleApi.__internals.tasks.set(sibling.id, sibling);
    consoleApi.__internals.tasks.set(task.id, task);

    await consoleApi.__internals.runZcodeWorkbenchTask(task);

    assert.equal(fs.existsSync(envPath), true, '工作台收尾不能删除同工作区 .env');
    assert.equal(fs.readFileSync(envPath, 'utf8'), envContent, '用户/兄弟会话写入的 .env 内容必须原样保留');
    assert.equal(sibling.zcodeTaskId, 'zcode-task-env-sibling', '兄弟任务不能被收尾清理波及');
    assert.equal(sibling.zcodeSessionId, 'zcode-session-env-sibling');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘与裁剪保留只有 appServerStateRetained 的旧任务', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-state-retained-prune-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: false, maxStoredTasks: 40, maxArchivedTasks: 0 },
      { exposeInternals: true },
    );
    const retained = makeGuardTask({
      id: 'task-state-retained-oldest',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-state-retained-oldest',
      zcodeSessionId: 'zcode-session-retained-oldest',
      appServerStateRetained: true,
      status: 'success',
      updatedAt: new Date(2020, 0, 1).toISOString(),
    });
    consoleApi.__internals.tasks.set(retained.id, retained);
    for (let index = 0; index < 40; index += 1) {
      const task = makeGuardTask({
        id: `task-state-prune-${index}`,
        updatedAt: new Date(2024, 0, 1, 0, 0, index).toISOString(),
      });
      consoleApi.__internals.tasks.set(task.id, task);
    }
    // importTask 会触发 pruneTasks：只有 appServerStateRetained 的旧任务也必须保留
    consoleApi.importTask({
      task: { title: '触发裁剪', providerId: 'opencode', workspaceId: 'plugin', prompt: '触发裁剪' },
    });
    assert.equal(consoleApi.__internals.tasks.has(retained.id), true, '仅保留 appServerStateRetained 的任务不能被裁剪');
    consoleApi.flushPendingTaskStore({ force: true });
    const stored = JSON.parse(fs.readFileSync(sessionStorePath, 'utf8'));
    assert.equal(stored.some(item => item.id === retained.id), true, '仅保留 appServerStateRetained 的任务必须写入索引');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyAppServerCloseOutcome 本次关闭失败错误码覆盖旧 errorCode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-error-code-priority-'));
  try {
    const consoleApi = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false });
    const task = makeGuardTask({
      id: 'task-error-code-priority',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-error-code-priority',
      zcodeSessionId: 'zcode-session-priority',
      errorCode: 'AGENT_OLD_STALE_ERROR',
    });
    consoleApi.__internals.tasks.set(task.id, task);
    assert.equal(consoleApi.__internals.applyAppServerCloseOutcome(task, {
      ok: false,
      appServerCloseFailed: true,
      stateRetained: true,
      errorCode: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED',
    }), true);
    assert.equal(task.errorCode, 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED', '本次关闭失败错误码必须覆盖旧值');

    const fallbackTask = makeGuardTask({
      id: 'task-error-code-priority-fallback',
      providerId: 'zcode',
      zcodeTaskId: 'zcode-error-code-priority-fallback',
      zcodeSessionId: 'zcode-session-priority-fallback',
      errorCode: 'AGENT_OLD_STALE_ERROR',
    });
    consoleApi.__internals.tasks.set(fallbackTask.id, fallbackTask);
    consoleApi.__internals.applyAppServerCloseOutcome(fallbackTask, {
      ok: false,
      appServerCloseFailed: true,
      stateRetained: true,
    });
    assert.equal(fallbackTask.errorCode, 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED', '缺少运行时错误码时也必须写关闭失败码');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('所有 agent POST 路由的 body 解析统一容忍 null/数组并保留 400/413', async () => {
  const calls = {
    create: [], stopAll: [], goal: [], checkpoint: [], config: [], followUps: [], terminal: [], search: [],
  };
  const routes = createAgentWorkbenchRoutes({
    getWebConsoleConfig: () => ({ readOnly: false }),
    sendJson: (res, payload, status) => res.sendJson(payload, status),
    parseRequestBody: async req => {
      if (req?.bodyError) throw req.bodyError;
      return req?.body;
    },
    createAgentWorkbenchTask: payload => { calls.create.push(payload); return { id: 'task-created' }; },
    stopAllAgentWorkbenchTasks: async payload => { calls.stopAll.push(payload); return { canceled: [] }; },
    setAgentWorkbenchZcodeGoal: (taskId, payload) => { calls.goal.push(payload); return { id: taskId }; },
    runAgentWorkbenchZcodeCheckpoint: (taskId, payload) => { calls.checkpoint.push(payload); return { id: taskId }; },
    updateAgentWorkbenchZcodeSessionConfig: (taskId, payload) => { calls.config.push(payload); return { id: taskId }; },
    manageAgentWorkbenchFollowUps: (taskId, payload) => { calls.followUps.push(payload); return { id: taskId }; },
    createAgentWorkbenchTerminal: async payload => { calls.terminal.push(payload); return { id: 'terminal-created' }; },
    searchAgentWorkbenchWorkspace: async payload => { calls.search.push(payload); return { results: [] }; },
  });
  const cases = [
    { path: '/api/agent-workbench/tasks', key: 'create' },
    { path: '/api/agent-workbench/tasks/stop-all', key: 'stopAll' },
    { path: '/api/agent-workbench/tasks/task-route/goal', key: 'goal' },
    { path: '/api/agent-workbench/tasks/task-route/checkpoint', key: 'checkpoint' },
    { path: '/api/agent-workbench/tasks/task-route/session/config', key: 'config' },
    { path: '/api/agent-workbench/tasks/task-route/follow-ups', key: 'followUps' },
    { path: '/api/agent-workbench/terminals', key: 'terminal' },
    { path: '/api/agent-workbench/search', key: 'search' },
  ];
  for (const { path: pathname, key } of cases) {
    let before = calls[key].length;
    let result = await callAgentRoute(routes, pathname, null);
    assert.equal(result.handled, true, `${pathname}: 必须命中路由`);
    assert.equal(calls[key].length, before + 1, `${pathname}: null body 必须按 {} 继续`);
    assert.deepEqual(calls[key].at(-1), {}, `${pathname}: null body 不能产生 TypeError/500`);
    assert.notEqual(result.res.calls[0]?.status, 500, `${pathname}: null body 不能 500`);

    before = calls[key].length;
    result = await callAgentRoute(routes, pathname, undefined, { bodyError: new SyntaxError('Unexpected token') });
    assert.equal(result.res.calls[0].status, 400, `${pathname}: 损坏 JSON 必须 400`);
    assert.equal(result.res.calls[0].payload.code, 'AGENT_REQUEST_BODY_INVALID');
    assert.equal(calls[key].length, before, `${pathname}: 解析失败不能调用业务处理`);
  }

  // 请求体过大仍保留 413，不能改写成 400
  const tooLarge = Object.assign(new Error('请求体过大'), {
    statusCode: 413,
    code: 'REQUEST_BODY_TOO_LARGE',
  });
  for (const { path: pathname, key } of [cases[0], { path: '/api/agent-workbench/search', key: 'search' }]) {
    const before = calls[key].length;
    const result = await callAgentRoute(routes, pathname, undefined, { bodyError: tooLarge });
    assert.equal(result.res.calls[0].status, 413, `${pathname}: 413 必须原样返回`);
    assert.equal(result.res.calls[0].payload.code, 'REQUEST_BODY_TOO_LARGE');
    assert.equal(calls[key].length, before);
  }
});

test('ZCode 维护命令收尾把排队跟进落成失败终态', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-control-followup-'));
  try {
    const consoleApi = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false }, { exposeInternals: true });
    const task = injectRunningTask(consoleApi, {
      id: 'task-control-followup',
      providerId: 'zcode',
      status: 'success',
      stage: 'complete',
      zcodeTaskId: 'zcode-control',
      zcodeSessionId: 'zcode-session-control',
      followUps: [{
        id: 'followup-control', messageId: 'message-control', prompt: '维护命令期间排队的消息', state: 'pending', attempts: 0,
      }],
      messages: [{
        id: 'message-control', role: 'user', content: '维护命令期间排队的消息', status: 'queued',
        delivery: 'queue', createdAt: new Date().toISOString(),
      }],
    });
    assert.equal(consoleApi.__internals.finalizeZcodeQueuedFollowUps(task, { label: '设置目标' }), true);
    assert.deepEqual(task.followUps, []);
    const message = task.messages.find(item => item.id === 'message-control');
    assert.equal(message?.status, 'error');
    assert.match(message?.error || '', /会话操作.*未发送/);
    assert.ok((task.events || []).some(event => /未发送/.test(event.message || '')));
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('开始新一轮前清空排队跟进时同时落消息终态', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-discard-followup-'));
  try {
    const consoleApi = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: false }, { exposeInternals: true });
    const task = injectRunningTask(consoleApi, {
      id: 'task-discard-followup',
      providerId: 'zcode',
      status: 'success',
      stage: 'complete',
      followUps: [{
        id: 'followup-discard', messageId: 'message-discard', prompt: '新一轮前的排队消息', state: 'pending', attempts: 0,
      }],
      messages: [{
        id: 'message-discard', role: 'user', content: '新一轮前的排队消息', status: 'queued',
        delivery: 'queue', createdAt: new Date().toISOString(),
      }],
    });
    assert.equal(consoleApi.__internals.discardQueuedFollowUpsBeforeNewTurn(task, '发送新消息前，排队消息未发送'), true);
    assert.deepEqual(task.followUps, []);
    const message = task.messages.find(item => item.id === 'message-discard');
    assert.equal(message?.status, 'error');
    assert.match(message?.error || '', /发送新消息前/);
    consoleApi.__internals.tasks.delete(task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('ZCode control rounds reject follow-ups before creating a queued message', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-control-admission-'));
  try {
    const api = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: true });
    const task = injectRunningTask(api, { providerId: 'zcode', controlCommand: { kind: 'goal' } });
    for (const status of ['pending', 'running']) {
      task.status = status;
      await assert.rejects(api.createTask({ sessionId: task.id, prompt: 'synthetic follow-up' }), {
        statusCode: 409, code: 'AGENT_FOLLOW_UP_CLOSING',
      });
    }
    assert.deepEqual(task.followUps, []);
    assert.deepEqual(task.messages, []);
    assert.deepEqual(task.events, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart restores protected tasks beyond both limits and blocks unforced retained dispatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-retained-restart-'));
  const stores = getAgentBackupPaths(dir);
  const old = '2000-01-01T00:00:00Z';
  const shared = 'zcode-retained-directory';
  let runCalls = 0;
  try {
    const histories = Array.from({ length: 41 }, (_, i) => makeGuardTask({ id: `history-${i}` }));
    fs.writeFileSync(stores.sessions, JSON.stringify([...histories,
      makeGuardTask({ id: 'pending-self', providerId: 'zcode', status: 'pending', zcodeTaskId: 'zcode-legacy',
        appServerCloseFailed: true, appServerForceBypass: true, updatedAt: old }),
      makeGuardTask({ id: 'pending-sibling', providerId: 'zcode', status: 'pending', zcodeTaskId: shared, updatedAt: old }),
      makeGuardTask({ id: 'interrupted-on-boot', providerId: 'zcode', status: 'running', updatedAt: old }),
    ]));
    fs.writeFileSync(stores.archive, JSON.stringify([...histories.map(item => ({ ...item, id: `archived-${item.id}`, archived: true })),
      makeGuardTask({ id: 'retained-archived', providerId: 'zcode', status: 'error', archived: true,
        zcodeTaskId: shared, appServerStateRetained: true, updatedAt: old }),
    ]));
    const api = createConsole(stores.sessions, { enabled: true, maxStoredTasks: 40, maxArchivedTasks: 40, zcodeRuntimeMode: 'cli' }, {
      testHooks: { runZcodeTask: async () => { runCalls += 1; return { ok: false }; } },
    });
    assert.equal(api.getTask('interrupted-on-boot').status, 'interrupted');
    assert.equal(api.getTask('retained-archived').appServerStateRetained, true);
    assert.equal(api.__internals.tasks.get('pending-self').appServerForceBypass, undefined);
    await api.__internals.dispatchTaskQueue();
    for (const id of ['pending-self', 'pending-sibling']) {
      assert.equal(api.getTask(id).status, 'error');
      assert.equal(api.getTask(id).errorCode, 'AGENT_ZCODE_STATE_RETAINED');
    }
    assert.equal(runCalls, 0);
    api.flushPendingTaskStore({ force: true });
    assert.ok(JSON.parse(fs.readFileSync(stores.archive)).some(item => item.id === 'retained-archived'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a retained marker blocks ZCode promotion even when the finished round had a force bypass', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-retained-promotion-'));
  try {
    const api = createConsole(path.join(dir, 'agent-workbench-sessions.json'));
    const task = injectRunningTask(api, { providerId: 'zcode', zcodeTaskId: 'zcode-shared-retained' });
    for (const viaSibling of [false, true]) {
      task.status = 'running';
      await api.__internals.enqueueTaskFollowUp(task, { prompt: 'synthetic queued message' });
      const blocker = viaSibling ? makeGuardTask({ id: 'retained-sibling', providerId: 'zcode', zcodeTaskId: task.zcodeTaskId }) : task;
      blocker.appServerStateRetained = true;
      api.__internals.tasks.set(blocker.id, blocker);
      task.appServerForceBypass = true;
      task.status = 'success';
      api.__internals.finalizeZcodeQueuedFollowUps(task);
      assert.equal(task.status, 'success');
      assert.equal(task.followUps.length, 0);
      assert.equal(task.messages.at(-1).status, 'error');
      assert.match(task.messages.at(-1).error, /未确认关闭/);
      delete blocker.appServerStateRetained;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('late app-server close only clears its own marker and preserves unrelated error codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-close-owner-'));
  try {
    const api = createConsole(path.join(dir, 'agent-workbench-sessions.json'));
    const task = injectRunningTask(api, { providerId: 'zcode', zcodeTaskId: 'zcode-close-owner', _appServerRoundToken: 'round-new' });
    const { applyAppServerCloseOutcome, handleAppServerSessionClosed } = api.__internals;
    applyAppServerCloseOutcome(task, { stateRetained: true, errorCode: 'CLOSE_TIMEOUT' }, { owner: 'round-new' });
    applyAppServerCloseOutcome(task, { appServerCloseFailed: true, stateRetained: false }, { owner: 'round-old' });
    assert.equal(handleAppServerSessionClosed(task, 'round-old'), false);
    assert.equal(task.appServerStateRetained, true);
    assert.equal(task.errorCode, 'CLOSE_TIMEOUT');
    injectRunningTask(api, { id: 'queued-sibling', providerId: 'zcode', zcodeTaskId: task.zcodeTaskId, status: 'pending' });
    task.errorCode = 'UNRELATED_RUN_ERROR';
    assert.equal(handleAppServerSessionClosed(task, 'round-new'), true);
    assert.equal(task.appServerStateRetained, undefined);
    assert.equal(task.errorCode, 'UNRELATED_RUN_ERROR');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ZCode keeps the task busy during asynchronous usage fallback and honors cancellation', { timeout: 8000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-usage-finishing-'));
  const entered = createDeferred();
  const release = createDeferred();
  let run;
  try {
    const api = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: true, zcodeRuntimeMode: 'cli' }, {
      testHooks: {
        runZcodeTask: async () => ({ ok: false, error: 'synthetic runtime failure', sessionId: 'zcode-usage-session' }),
        readZcodeLastTurnUsage: async input => { entered.resolve(input); await release.promise; return null; },
      },
    });
    const task = injectRunningTask(api, { providerId: 'zcode', status: 'pending', stage: 'pending',
      zcodeTaskId: 'zcode-usage-finishing' });
    run = api.__internals.runZcodeWorkbenchTask(task);
    const { dbPath } = await Promise.race([entered.promise, run.then(() => assert.fail('usage fallback was skipped'))]);
    assert.ok(dbPath.startsWith(path.join(dir, 'zcode-state-test')));
    assert.equal(api.getTask(task.id).status, 'running');
    assert.equal(task.stage, 'verify');
    assert.equal(task.finishedAt, undefined);
    assert.throws(() => api.retryTask(task.id), { code: 'AGENT_SESSION_BUSY' });
    await assert.rejects(api.createTask({ sessionId: task.id, prompt: 'synthetic new turn' }), { code: 'AGENT_FOLLOW_UP_CLOSING' });
    await api.cancelTask(task.id);
    release.resolve();
    await run;
    assert.equal(task.status, 'canceled');
    assert.equal(task.messages.at(-1).status, 'canceled');
    assert.ok(task.finishedAt);
  } finally {
    release.resolve();
    await run?.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('queued follow-up attachments survive restart and promotion, and missing bytes fail closed', { timeout: 8000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-queued-attachments-'));
  const stores = getAgentBackupPaths(dir);
  const id = 'task-queued-attachment';
  const attachment = { name: 'synthetic.png', mime: 'image/png', url: 'data:image/png;base64,c3ludGhldGlj' };
  const config = { enabled: true, zcodeRuntimeMode: 'cli' };
  const hooks = { runZcodeTask: async () => assert.fail('unavailable attachment reached the runner') };
  try {
    const first = createConsole(stores.sessions, config, { testHooks: hooks });
    const task = injectRunningTask(first, { id, providerId: 'zcode', opencodeSessionId: '', status: 'pending', stage: 'pending' });
    await first.createTask({ sessionId: id, prompt: 'synthetic follow-up with attachment', attachments: [attachment] });
    await first.createTask({ sessionId: id, prompt: 'synthetic text follow-up' });
    first.flushPendingTaskStore({ force: true });
    first.__internals.disposeTimers();
    const shardPath = path.join(stores.attachments, `${id}.json`);
    const queuedIndex = fs.readFileSync(stores.sessions, 'utf8');
    const queuedShard = fs.readFileSync(shardPath, 'utf8');
    assert.ok(!queuedIndex.includes(attachment.url));
    assert.equal(JSON.parse(queuedIndex)[0].pendingFollowUps[0].attachmentCount, 1);
    assert.equal(JSON.parse(queuedShard).followUpAttachments[0].attachments[0].url, attachment.url);

    const restarted = createConsole(stores.sessions, config, { testHooks: hooks });
    const restored = restarted.__internals.tasks.get(id);
    assert.equal(restored.followUps[0].attachments[0].url, attachment.url);
    restored.status = 'success';
    restarted.__internals.finalizeZcodeQueuedFollowUps(restored);
    assert.equal(restored.status, 'pending');
    assert.equal(restored.currentAttachments[0].url, attachment.url);
    restarted.flushPendingTaskStore({ force: true });
    restarted.__internals.disposeTimers();
    const promotedShard = JSON.parse(fs.readFileSync(shardPath));
    assert.equal(promotedShard.currentFollowUpMessageId, restored.promotedFollowUp.messageId);
    // Another turn's valid same-count attachments are still the wrong payload.
    fs.writeFileSync(shardPath, JSON.stringify({ ...promotedShard, currentFollowUpMessageId: 'other-message' }));
    const promotedRestart = createConsole(stores.sessions, config, { testHooks: hooks });
    const promotedTask = promotedRestart.__internals.tasks.get(id);
    await assert.rejects(promotedRestart.__internals.runZcodeWorkbenchTask(promotedTask), {
      code: 'AGENT_FOLLOW_UP_ATTACHMENT_UNAVAILABLE',
    });
    promotedRestart.__internals.disposeTimers();
    fs.rmSync(shardPath);

    fs.writeFileSync(stores.sessions, queuedIndex);
    const missingRestart = createConsole(stores.sessions, config, { testHooks: hooks });
    const view = missingRestart.getTask(id);
    assert.equal(view.pendingFollowUps.length, 1);
    assert.equal(view.pendingFollowUps[0].prompt, 'synthetic text follow-up');
    assert.equal(view.messages[0].status, 'error');
    assert.match(view.messages[0].error, /无法恢复排队消息的附件/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('follow-up with an unwritable attachment shard is rejected before queue mutation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-queued-attachment-write-failure-'));
  const stores = getAgentBackupPaths(dir);
  try {
    fs.writeFileSync(stores.attachments, 'synthetic file blocks shard directory');
    const api = createConsole(stores.sessions, { enabled: true });
    const task = injectRunningTask(api, { providerId: 'zcode', status: 'pending' });
    await assert.rejects(api.createTask({ sessionId: task.id, prompt: 'synthetic follow-up', attachments: [
      { name: 'synthetic.png', mime: 'image/png', url: 'data:image/png;base64,c3ludGhldGlj' },
    ] }), { statusCode: 503, code: 'AGENT_FOLLOW_UP_ATTACHMENT_STORE_FAILED' });
    assert.deepEqual(task.followUps, []);
    assert.deepEqual(task.messages, []);
    assert.deepEqual(task.events, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode empty response auto-retry reopens follow-up admission', { timeout: 8000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-opencode-retry-closing-'));
  let promptSubmitted = false;
  const { server, url } = await startFollowUpServer(async ({ req, res }) => {
    const target = new URL(req.url, 'http://localhost');
    if (target.pathname.endsWith('/prompt_async')) promptSubmitted = true;
    const data = promptSubmitted && target.pathname.endsWith('/message') && target.searchParams.get('limit') === '20'
      ? [{ info: { id: 'msg_syntheticdone', role: 'assistant', time: { completed: 1 } }, parts: [] }]
      : target.pathname.endsWith('/message') ? [] : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  const runtime = { server: { url, username: 'synthetic', password: 'synthetic' }, activeTaskIds: new Set() };
  try {
    const api = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: true, autoCompactEnabled: false }, {
      testHooks: { getDirectoryRuntime: async () => runtime },
    });
    const task = injectRunningTask(api, {
      status: 'pending', stage: 'pending', openCodePromptAdmitted: false,
      customApi: { enabled: true, baseApi: `${url}/v1`, apiKey: 'synthetic', model: 'synthetic-model' },
    });
    await api.__internals.runTask(task);
    assert.equal(task.status, 'pending', task.error);
    assert.equal(task.retryCount, 1);
    assert.equal(task.followUpClosing, false);
    assert.equal(task.openCodePromptAdmitted, false);
    const view = await api.createTask({ sessionId: task.id, prompt: 'synthetic follow-up after retry' });
    assert.equal(view.pendingFollowUpCount, 1);
    assert.equal(view.messages.at(-1).status, 'queued');
    api.__internals.disposeTimers();
  } finally {
    clearTimeout(runtime.idleTimer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ZCode state GET projects onto a snapshot without updating the task or enforcing its budget', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-state-snapshot-'));
  try {
    const stores = getAgentBackupPaths(dir);
    const api = createConsole(stores.sessions, {}, {
      testHooks: { readZcodeSessionState: async () => ({ goal: null, usage: { turns: 1, total: 50 } }) },
    });
    const task = injectRunningTask(api, {
      providerId: 'zcode', zcodeTaskId: 'zcode-snapshot', zcodeSessionId: 'session-snapshot',
      tokenBudget: 1, zcodeGoal: { objective: 'previous goal', status: 'active' },
      messagesLoaded: false, messagesStored: true, messageCount: 1,
    });
    const shard = path.join(stores.messages, `${task.id}.json`);
    fs.mkdirSync(stores.messages);
    fs.writeFileSync(shard, JSON.stringify([{ id: 'message-snapshot', role: 'user', content: 'synthetic' }]));
    const result = await api.refreshZcodeSessionState(task.id, { persist: false });
    assert.equal(result.task.zcodeGoal, null);
    assert.equal(result.task.zcodeSessionUsage.total, 50);
    assert.equal(result.task.messages[0].id, 'message-snapshot');
    assert.equal(task.zcodeGoal.objective, 'previous goal');
    assert.equal(task.zcodeSessionUsage, undefined);
    assert.equal(task.zcodeStateRefreshedAt, undefined);
    assert.notEqual(task.budgetExceeded, true);
    assert.equal(task.messagesLoaded, false);
    assert.equal(fs.existsSync(stores.sessions), false);
    task.status = 'success';
    await api.refreshZcodeSessionState(task.id, { persist: true });
    assert.equal(task.zcodeGoal, null);
    assert.equal(task.zcodeSessionUsage.total, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('command discovery reserves its workspace before dispatch and blocks compaction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-command-reservation-'));
  const gate = createDeferred();
  let command;
  try {
    const requests = [];
    const api = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: true }, {
      testHooks: { requestTaskOpenCode: async (_task, endpoint) => {
        requests.push(endpoint);
        if (endpoint === '/command') {
          await gate.promise;
          return [{ name: 'synthetic-command' }];
        }
        return { info: { id: 'msg_synthetic' }, parts: [] };
      } },
    });
    const task = makeGuardTask({ opencodeSessionId: 'ses_synthetic' });
    const pending = makeGuardTask({ id: 'task-pending-reservation', status: 'pending' });
    const sibling = makeGuardTask({ id: 'task-compaction-reservation', opencodeSessionId: 'ses_sibling' });
    for (const record of [task, pending, sibling]) api.__internals.tasks.set(record.id, record);
    command = api.executeSessionCommand(task.id, { command: 'synthetic-command' });
    await api.__internals.dispatchTaskQueue();
    assert.equal(pending.status, 'pending');
    await assert.rejects(api.manageSession(sibling.id, 'summarize'), { code: 'AGENT_WORKSPACE_BUSY' });
    await assert.rejects(api.manageSession(task.id, 'summarize'), { code: 'AGENT_SESSION_COMMAND_IN_FLIGHT' });
    assert.deepEqual(requests, ['/command']);
    gate.resolve();
    await command;
    assert.equal(requests.length, 2);
    assert.equal(task.sessionCommandInFlight, false);
    api.__internals.disposeTimers();
  } finally {
    gate.resolve();
    await command?.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('single and batch deletion exclude continuation before the upstream delete begins', async () => {
  for (const batch of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-delete-exclusive-'));
    const gate = createDeferred();
    let deletion;
    try {
      let calls = 0;
      const api = createConsole(path.join(dir, 'agent-workbench-sessions.json'), { enabled: true }, {
        testHooks: { requestTaskOpenCode: async () => { calls++; await gate.promise; return {}; } },
      });
      const task = makeGuardTask({ status: 'error', stage: 'timeout', opencodeSessionId: 'ses_synthetic' });
      api.__internals.tasks.set(task.id, task);
      deletion = batch
        ? api.batchManageTasks({ action: 'delete', taskIds: [task.id], confirmed: true })
        : api.manageSession(task.id, 'delete', { confirmed: true });
      assert.equal(calls, 1);
      assert.throws(() => api.retryTask(task.id), { code: 'AGENT_SESSION_DELETING' });
      assert.throws(() => api.resumeTask(task.id), { code: 'AGENT_SESSION_DELETING' });
      assert.throws(() => api.createTask({ sessionId: task.id, prompt: 'continue synthetic session' }), { code: 'AGENT_SESSION_DELETING' });
      gate.resolve();
      await deletion;
      assert.equal(api.__internals.tasks.has(task.id), false);
    } finally {
      gate.resolve();
      await deletion?.catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('shutdown coalesces callers and retries both pending closes and a failed final store write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-shutdown-retry-'));
  try {
    const stores = getAgentBackupPaths(dir);
    const gate = createDeferred();
    let attempts = 0;
    const api = createConsole(stores.sessions, {}, {
      testHooks: { flushRetainedAppServerCloses: () => ++attempts === 1 ? gate.promise : { timeout: false, pending: 0 } },
    });
    const task = makeGuardTask();
    api.__internals.tasks.set(task.id, task);
    const first = api.shutdownForLifecycle();
    assert.equal(api.shutdownForLifecycle(), first);
    gate.resolve({ pending: 1, timeout: false });
    await assert.rejects(first, { code: 'AGENT_WORKBENCH_SHUTDOWN_PENDING_CLOSE' });
    assert.equal(api.getLifecycleState().shutdownFailed, true);
    assert.throws(() => api.getTask(task.id), { code: 'AGENT_WORKBENCH_SHUTDOWN_FAILED' });
    assert.equal(JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0].id, task.id);
    fs.rmSync(stores.sessions);
    fs.mkdirSync(stores.sessions);
    await assert.rejects(api.shutdownForLifecycle(), { code: 'AGENT_WORKBENCH_SHUTDOWN_STORE_FAILED' });
    assert.equal(api.getLifecycleState().shutdownFailed, true);
    fs.rmdirSync(stores.sessions);
    await api.shutdownForLifecycle();
    await api.shutdownForLifecycle();
    assert.equal(attempts, 3);
    assert.equal(api.getLifecycleState().shutdownFailed, false);
    assert.equal(JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0].id, task.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('text follow-up admission is immediate on disk and a store failure leaves the live queue unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-queue-durable-'));
  try {
    const stores = getAgentBackupPaths(dir);
    const api = createConsole(stores.sessions, { enabled: true });
    const task = injectRunningTask(api, { providerId: 'zcode', status: 'pending', opencodeSessionId: '' });
    const result = await api.createTask({ sessionId: task.id, prompt: 'persisted synthetic follow-up' });
    const messageId = result.messages.at(-1).id;
    assert.equal(JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0].pendingFollowUps[0].messageId, messageId);
    const messagePath = path.join(stores.messages, `${task.id}.json`);
    const previous = fs.readFileSync(messagePath, 'utf8');
    assert.equal(JSON.parse(previous).at(-1).status, 'queued');
    const restarted = createConsole(stores.sessions, { enabled: false });
    assert.equal(restarted.getTask(task.id).messages.at(-1).id, messageId);
    assert.equal(restarted.getTask(task.id).pendingFollowUps[0].messageId, messageId);
    restarted.__internals.disposeTimers();
    const { updatedAt, turnCount, events } = task;
    fs.rmSync(stores.sessions);
    fs.mkdirSync(stores.sessions);
    await assert.rejects(api.createTask({ sessionId: task.id, prompt: 'uncommitted follow-up' }), {
      statusCode: 503, code: 'AGENT_FOLLOW_UP_STORE_FAILED',
    });
    assert.equal(task.followUps.length, 1);
    assert.equal(task.messages.length, 1);
    assert.equal(task.updatedAt, updatedAt);
    assert.equal(task.turnCount, turnCount);
    assert.equal(task.events, events);
    assert.equal(fs.readFileSync(messagePath, 'utf8'), previous);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ZCode follow-up stays queued at runtime handoff and attachment retry keeps the bound payload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-follow-up-retry-'));
  try {
    const stores = getAgentBackupPaths(dir);
    const attachment = { name: 'synthetic.png', mime: 'image/png', url: 'data:image/png;base64,c3ludGhldGlj' };
    const config = { enabled: true, zcodeRuntimeMode: 'cli', autoCompactEnabled: false };
    let messageId;
    let task;
    const api = createConsole(stores.sessions, config, {
      testHooks: { runZcodeTask: async ({ attachments }) => {
        assert.equal(attachments[0].url, attachment.url);
        assert.equal(task.messages.find(item => item.id === messageId).status, 'queued');
        return { ok: false, error: 'synthetic startup failure' };
      } },
    });
    task = injectRunningTask(api, { providerId: 'zcode', status: 'pending', opencodeSessionId: '' });
    const queued = await api.createTask({ sessionId: task.id, prompt: 'synthetic attachment follow-up', attachments: [attachment] });
    messageId = queued.messages.at(-1).id;
    task.status = 'success';
    assert.equal(api.__internals.finalizeZcodeQueuedFollowUps(task), true);
    await api.__internals.runZcodeWorkbenchTask(task);
    assert.equal(task.messages.find(item => item.id === messageId).status, 'error');
    assert.equal(task.status, 'error');
    api.flushPendingTaskStore({ force: true });
    api.__internals.disposeTimers();

    let retryCalls = 0;
    const restarted = createConsole(stores.sessions, config, {
      testHooks: { runZcodeTask: async ({ attachments }) => {
        retryCalls++;
        assert.equal(attachments[0].url, attachment.url);
        return { ok: true, output: 'synthetic response' };
      } },
    });
    restarted.retryTask(task.id);
    const retry = restarted.__internals.tasks.get(task.id);
    assert.equal(retry.currentAttachments[0].url, attachment.url);
    await restarted.__internals.runZcodeWorkbenchTask(retry);
    assert.equal(retryCalls, 1);
    assert.equal(retry.status, 'success');
    restarted.flushPendingTaskStore({ force: true });
    restarted.__internals.disposeTimers();

    const index = JSON.parse(fs.readFileSync(stores.sessions, 'utf8'));
    index[0].status = 'error';
    index[0].stage = 'error';
    fs.writeFileSync(stores.sessions, JSON.stringify(index));
    const shard = path.join(stores.attachments, `${task.id}.json`);
    const stored = JSON.parse(fs.readFileSync(shard, 'utf8'));
    stored.promptAttachments[0].url = 'data:image/png;base64,b3RoZXJpbWc=';
    fs.writeFileSync(shard, JSON.stringify(stored));
    const mismatch = createConsole(stores.sessions, config);
    assert.throws(() => mismatch.retryTask(task.id), { code: 'AGENT_FOLLOW_UP_ATTACHMENT_UNAVAILABLE' });
    assert.equal(mismatch.__internals.tasks.get(task.id).status, 'error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function snapshotFollowUpTask(task) {
  return JSON.parse(JSON.stringify({
    followUps: task.followUps,
    messages: task.messages,
    events: task.events,
    status: task.status,
    stage: task.stage,
    prompt: task.prompt,
    currentPrompt: task.currentPrompt,
    turnCount: task.turnCount,
    retryCount: task.retryCount,
    resumeCount: task.resumeCount,
    followUpRevision: task.followUpRevision,
    updatedAt: task.updatedAt,
    promptAttachments: task.promptAttachments,
    currentAttachments: task.currentAttachments,
    attachmentsStored: task.attachmentsStored,
    attachmentsDirty: task.attachmentsDirty,
    attachmentsCurrentDropped: task.attachmentsCurrentDropped,
    promotedFollowUp: task.promotedFollowUp,
    followUpAttachmentBinding: task.followUpAttachmentBinding,
  }));
}

test('resume rejects attachment deletion failures without changing memory or stores', async t => {
  for (const code of ['EPERM', 'EBUSY']) {
    await t.test(code, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `crystelf-agent-resume-delete-${code}-`));
      const stores = getAgentBackupPaths(dir);
      const attachment = { name: 'old.png', mime: 'image/png', url: 'data:image/png;base64,b2xk' };
      let api;
      let rmMock;
      try {
        api = createConsole(stores.sessions, { enabled: false });
        const task = injectRunningTask(api, {
          id: `task-resume-delete-${code}`,
          providerId: 'zcode',
          opencodeSessionId: '',
          status: 'interrupted',
          stage: 'interrupted',
          promptAttachments: [attachment],
          currentAttachments: [attachment],
          attachmentsLoaded: true,
          attachmentsStored: false,
          attachmentsDirty: true,
          attachmentsCurrentDropped: false,
        });
        api.flushPendingTaskStore({ force: true });
        api.__internals.disposeTimers();
        const attachmentPath = path.join(stores.attachments, `${task.id}.json`);
        const beforeTask = snapshotFollowUpTask(task);
        const beforeIndex = fs.readFileSync(stores.sessions, 'utf8');
        const beforeMessages = fs.readFileSync(path.join(stores.messages, `${task.id}.json`), 'utf8');
        const beforeAttachments = fs.readFileSync(attachmentPath, 'utf8');
        const rm = fs.rmSync;
        rmMock = t.mock.method(fs, 'rmSync', (file, ...args) => {
          if (String(file) === attachmentPath) {
            throw Object.assign(new Error(`fixture attachment delete ${code}`), { code });
          }
          return rm(file, ...args);
        });

        assert.throws(
          () => api.resumeTask(task.id),
          error => error.statusCode === 503
            && ['AGENT_FOLLOW_UP_STORE_FAILED', 'AGENT_FOLLOW_UP_ATTACHMENT_STORE_FAILED'].includes(error.code),
        );
        rmMock.mock.restore();
        rmMock = null;
        assert.deepEqual(snapshotFollowUpTask(task), beforeTask, `${code}: 删除失败不得提交恢复候选`);
        assert.equal(fs.readFileSync(stores.sessions, 'utf8'), beforeIndex, `${code}: 索引必须不变`);
        assert.equal(fs.readFileSync(path.join(stores.messages, `${task.id}.json`), 'utf8'), beforeMessages);
        assert.equal(fs.readFileSync(attachmentPath, 'utf8'), beforeAttachments);
        assert.equal(api.__internals.hasScheduledTaskDispatch(), false);
      } finally {
        rmMock?.mock.restore();
        api?.__internals.disposeTimers();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test('index failure plus attachment rollback failure persists a recoverable journal and blocks auto-execution', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-rollback-journal-'));
  const stores = getAgentBackupPaths(dir);
  const journalPath = path.join(dir, '.agent-workbench-follow-up-rollback.json');
  const original = { name: 'original.png', mime: 'image/png', url: 'data:image/png;base64,b2xk' };
  const replacement = { name: 'replacement.png', mime: 'image/png', url: 'data:image/png;base64,bmV3' };
  let failIndex = false;
  let failAttachmentRollback = false;
  let runCalls = 0;
  let api;
  let blockedRestart;
  let recoveredRestart;
  const rename = fs.renameSync;
  const renameMock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (failIndex && String(to) === stores.sessions && String(from).startsWith(`${stores.sessions}.tmp-`)) {
      failAttachmentRollback = true;
      throw new Error('fixture follow-up index failure');
    }
    if (failAttachmentRollback && String(to) === path.join(stores.attachments, 'task-rollback-journal.json')
      && String(from).startsWith(`${path.join(stores.attachments, 'task-rollback-journal.json')}.tmp-`)) {
      throw Object.assign(new Error('fixture attachment rollback EBUSY'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  try {
    api = createConsole(stores.sessions, {
      enabled: true,
      providers: { opencode: false, zcode: true },
      zcodeRuntimeMode: 'cli',
    }, {
      testHooks: {
        probeProvider: async () => ({ available: true, label: '测试 ZCode', error: '' }),
        runZcodeTask: async () => { runCalls += 1; return { ok: true }; },
      },
    });
    const task = injectRunningTask(api, {
      id: 'task-rollback-journal',
      providerId: 'zcode',
      opencodeSessionId: '',
      zcodeTaskId: 'zcode-rollback-journal',
      status: 'success',
      stage: 'done',
      prompt: '原任务',
      promptAttachments: [original],
      currentAttachments: [original],
      attachmentsLoaded: true,
      attachmentsStored: false,
      attachmentsDirty: true,
      attachmentsCurrentDropped: false,
    });
    api.flushPendingTaskStore({ force: true });
    api.__internals.disposeTimers();
    const attachmentPath = path.join(stores.attachments, `${task.id}.json`);
    const messagePath = path.join(stores.messages, `${task.id}.json`);
    const beforeTask = snapshotFollowUpTask(task);
    const beforeIndex = fs.readFileSync(stores.sessions, 'utf8');
    const beforeMessages = fs.readFileSync(messagePath, 'utf8');
    const beforeAttachments = fs.readFileSync(attachmentPath, 'utf8');

    failIndex = true;
    await assert.rejects(
      api.createTask({ sessionId: task.id, prompt: '未提交的新轮次', attachments: [replacement] }),
      error => error.statusCode === 503 && error.code === 'AGENT_FOLLOW_UP_STORE_FAILED',
    );
    assert.deepEqual(snapshotFollowUpTask(task), beforeTask, '双重故障不得改动内存任务');
    assert.equal(fs.readFileSync(stores.sessions, 'utf8'), beforeIndex, '失败的索引写入必须保持原子');
    assert.equal(fs.readFileSync(messagePath, 'utf8'), beforeMessages, '消息分片应已回滚');
    assert.notEqual(fs.readFileSync(attachmentPath, 'utf8'), beforeAttachments, '附件回滚失败必须保留半提交现场');
    assert.equal(api.getLifecycleState().recoveryRequired, true);
    assert.match(api.getLifecycleState().recoveryError, /回滚|恢复/);
    assert.equal(api.__internals.hasScheduledTaskDispatch(), false);
    assert.equal(runCalls, 0);

    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    assert.equal(journal.version, 1);
    assert.equal(journal.phase, 'rollback-failed');
    assert.equal(journal.recoveryRequired, true);
    assert.equal(
      journal.entries.find(entry => entry.path === attachmentPath)?.before,
      Buffer.from(beforeAttachments, 'utf8').toString('base64'),
      'journal 必须保留附件 before buffer',
    );
    api.__internals.disposeTimers();

    // 启动恢复也遭遇附件 EBUSY：必须停在只读维护态，不能加载/调度半提交任务。
    failIndex = false;
    blockedRestart = createConsole(stores.sessions, { enabled: false });
    assert.equal(blockedRestart.getLifecycleState().recoveryRequired, true);
    assert.equal(blockedRestart.__internals.tasks.size, 0);
    assert.equal(blockedRestart.__internals.hasScheduledTaskDispatch(), false);
    assert.equal(fs.existsSync(journalPath), true);
    blockedRestart.__internals.disposeTimers();

    // 故障消失后重启优先重放 journal，附件恢复旧值后才允许加载任务库。
    failAttachmentRollback = false;
    recoveredRestart = createConsole(stores.sessions, { enabled: false });
    assert.equal(recoveredRestart.getLifecycleState().recoveryRequired, false);
    assert.equal(fs.existsSync(journalPath), false);
    assert.equal(fs.readFileSync(attachmentPath, 'utf8'), beforeAttachments);
    assert.equal(recoveredRestart.getTask(task.id).status, 'success');
    assert.equal(runCalls, 0, '恢复成功也不得自动执行历史任务');
  } finally {
    failIndex = false;
    failAttachmentRollback = false;
    renameMock.mock.restore();
    api?.__internals.disposeTimers();
    blockedRestart?.__internals.disposeTimers();
    recoveredRestart?.__internals.disposeTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startup quarantines a malformed follow-up rollback journal and remains read-only', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-rollback-journal-invalid-'));
  const stores = getAgentBackupPaths(dir);
  const journalPath = path.join(dir, '.agent-workbench-follow-up-rollback.json');
  const malformed = '{"version":1,"entries":';
  let api;
  try {
    fs.writeFileSync(stores.sessions, JSON.stringify([{
      id: 'task-journal-invalid', status: 'pending', workspaceId: 'plugin', providerId: 'opencode', mode: 'analyze',
    }]));
    fs.writeFileSync(journalPath, malformed, 'utf8');
    api = createConsole(stores.sessions, { enabled: false });
    assert.equal(api.getLifecycleState().recoveryRequired, true);
    assert.equal(api.__internals.tasks.size, 0);
    assert.equal(api.__internals.hasScheduledTaskDispatch(), false);
    assert.equal(fs.readFileSync(journalPath, 'utf8'), malformed);
    const backups = fs.readdirSync(dir).filter(name => name.startsWith('.agent-workbench-follow-up-rollback.json.corrupt-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), malformed);
  } finally {
    api?.__internals.disposeTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function captureTaskEvents(api) {
  const chunks = [];
  const res = {
    writableEnded: false,
    destroyed: false,
    writeHead() {},
    write(chunk) { chunks.push(chunk); return true; },
    once(event, listener) { if (event === 'close') this.closeListener = listener; },
    end() { this.writableEnded = true; this.closeListener?.(); },
  };
  api.subscribeEvents({ headers: {}, url: '/api/agent-workbench/events', once() {} }, res);
  chunks.length = 0;
  return { chunks, close: () => api.closeEventStreams() };
}

test('follow-up update/remove/reorder commit atomically before memory, audit, and events change', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-manage-atomic-'));
  const stores = getAgentBackupPaths(dir);
  const now = new Date().toISOString();
  const operations = [];
  let failIndex = false;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (failIndex && String(to) === stores.sessions && String(from).startsWith(`${stores.sessions}.tmp-`)) {
      throw new Error('fixture follow-up index failure');
    }
    return rename(from, to);
  });
  try {
    const api = createConsole(stores.sessions, { enabled: true }, {
      recordWebConsoleOperation: operation => operations.push(operation),
    });
    const task = injectRunningTask(api, {
      id: 'task-manage-atomic',
      providerId: 'opencode',
      status: 'pending',
      stage: 'pending',
      followUps: [
        { id: 'followup-a', messageId: 'message-a', prompt: '第一条补充', delivery: 'queue', state: 'pending', attempts: 0, createdAt: now },
        { id: 'followup-b', messageId: 'message-b', prompt: '第二条补充', delivery: 'queue', state: 'pending', attempts: 0, createdAt: now },
      ],
      messages: [
        { id: 'message-a', role: 'user', content: '第一条补充', status: 'queued', delivery: 'queue', createdAt: now },
        { id: 'message-b', role: 'user', content: '第二条补充', status: 'queued', delivery: 'queue', createdAt: now },
      ],
    });
    api.flushPendingTaskStore({ force: true });
    const messagePath = path.join(stores.messages, `${task.id}.json`);
    const stream = captureTaskEvents(api);
    try {
      const actions = [
        { action: 'update', followUpId: 'followup-a', prompt: '修改后的第一条', delivery: 'steer' },
        { action: 'remove', followUpId: 'followup-b' },
        { action: 'reorder', followUpIds: ['followup-b', 'followup-a'] },
      ];
      failIndex = true;
      for (const payload of actions) {
        const beforeTask = snapshotFollowUpTask(task);
        const beforeIndex = fs.readFileSync(stores.sessions, 'utf8');
        const beforeMessages = fs.readFileSync(messagePath, 'utf8');
        const beforeAudit = operations.length;
        const beforeEvents = stream.chunks.length;
        assert.throws(
          () => api.manageTaskFollowUps(task.id, payload),
          error => error.statusCode === 503 && error.code === 'AGENT_FOLLOW_UP_STORE_FAILED',
        );
        assert.deepEqual(snapshotFollowUpTask(task), beforeTask, `${payload.action}: 失败不得改动内存候选以外的状态`);
        assert.equal(fs.readFileSync(stores.sessions, 'utf8'), beforeIndex, `${payload.action}: 索引必须回滚`);
        assert.equal(fs.readFileSync(messagePath, 'utf8'), beforeMessages, `${payload.action}: 消息分片必须回滚`);
        assert.equal(operations.length, beforeAudit, `${payload.action}: 失败不得写成功审计`);
        assert.equal(stream.chunks.length, beforeEvents, `${payload.action}: 失败不得 emit`);
      }

      failIndex = false;
      const updated = api.manageTaskFollowUps(task.id, actions[0]);
      assert.equal(updated.pendingFollowUps[0].prompt, '修改后的第一条');
      assert.equal(JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0].pendingFollowUps[0].prompt, '修改后的第一条');
      assert.equal(JSON.parse(fs.readFileSync(messagePath, 'utf8'))[0].content, '修改后的第一条');
      assert.equal(JSON.parse(fs.readFileSync(messagePath, 'utf8'))[0].delivery, 'steer');

      const reordered = api.manageTaskFollowUps(task.id, actions[2]);
      assert.deepEqual(reordered.pendingFollowUps.map(item => item.id), ['followup-b', 'followup-a']);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0].pendingFollowUps.map(item => item.id),
        ['followup-b', 'followup-a'],
      );

      const removed = api.manageTaskFollowUps(task.id, actions[1]);
      assert.deepEqual(removed.pendingFollowUps.map(item => item.id), ['followup-a']);
      assert.deepEqual(JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0].pendingFollowUps.map(item => item.id), ['followup-a']);
      assert.equal(JSON.parse(fs.readFileSync(messagePath, 'utf8')).find(item => item.id === 'message-b').status, 'canceled');
      assert.equal(operations.length, 3);
      assert.ok(stream.chunks.some(chunk => chunk.includes('event: task\n')), '提交成功后才 emit task');
    } finally {
      stream.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('follow-up management is immediately durable across an abrupt process exit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-manage-crash-'));
  const stores = getAgentBackupPaths(dir);
  const now = new Date().toISOString();
  try {
    fs.writeFileSync(stores.sessions, JSON.stringify([{
      id: 'task-manage-crash',
      title: '崩溃恢复',
      providerId: 'zcode',
      workspaceId: 'plugin',
      status: 'pending',
      stage: 'pending',
      mode: 'analyze',
      prompt: '主任务',
      promptPreview: '主任务',
      createdAt: now,
      updatedAt: now,
      pendingFollowUps: [{
        id: 'followup-crash', messageId: 'message-crash', prompt: '崩溃前旧内容',
        delivery: 'queue', state: 'pending', attempts: 0, createdAt: now,
      }],
      messages: [{
        id: 'message-crash', role: 'user', content: '崩溃前旧内容',
        status: 'queued', delivery: 'queue', createdAt: now,
      }],
    }]));
    fs.mkdirSync(path.join(dir, 'workspace-plugin'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'workspace-yunzai', 'plugins'), { recursive: true });
    const moduleUrl = new URL('./agentWorkbenchConsole.js', import.meta.url).href;
    const options = {
      sessionStorePath: stores.sessions,
      pluginRoot: path.join(dir, 'workspace-plugin'),
      yunzaiRoot: path.join(dir, 'workspace-yunzai'),
      pluginsRoot: path.join(dir, 'workspace-yunzai', 'plugins'),
      zcodeStateRoot: path.join(dir, 'zcode-state-test'),
      disableStartupSweep: true,
      ConfigControl: { get: () => ({ tools: { agentWorkbench: { enabled: false } } }) },
      logger,
    };
    const script = `
      import { createAgentWorkbenchConsole } from ${JSON.stringify(moduleUrl)};
      const api = createAgentWorkbenchConsole(${JSON.stringify(options)});
      api.manageTaskFollowUps('task-manage-crash', {
        action: 'update', followUpId: 'followup-crash', prompt: '崩溃前已提交内容',
      });
      process.exit(0);
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    assert.equal(JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0].pendingFollowUps[0].prompt, '崩溃前已提交内容');
    assert.equal(JSON.parse(fs.readFileSync(path.join(stores.messages, 'task-manage-crash.json'), 'utf8'))[0].content, '崩溃前已提交内容');

    const restarted = createConsole(stores.sessions, { enabled: false });
    restarted.__internals.disposeTimers();
    assert.equal(restarted.getTask('task-manage-crash').pendingFollowUps[0].prompt, '崩溃前已提交内容');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('new turns, resume, and retry synchronously commit queue terminal states, counters, and attachments', async t => {
  let targetIndex = '';
  let failIndex = false;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (failIndex && String(to) === targetIndex && String(from).startsWith(`${targetIndex}.tmp-`)) {
      throw new Error('fixture new-turn index failure');
    }
    return rename(from, to);
  });

  for (const kind of ['create', 'resume', 'retry']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `crystelf-agent-${kind}-atomic-`));
    const stores = getAgentBackupPaths(dir);
    targetIndex = stores.sessions;
    failIndex = false;
    let runCalls = 0;
    try {
      const api = createConsole(stores.sessions, {
        enabled: true,
        providers: { opencode: false, zcode: true },
        zcodeRuntimeMode: 'cli',
      }, {
        testHooks: {
          probeProvider: async () => ({ available: true, label: '测试 ZCode', error: '' }),
          runZcodeTask: async () => { runCalls += 1; return { ok: true }; },
        },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      const original = { name: 'original.png', mime: 'image/png', url: 'data:image/png;base64,b2xk' };
      const replacement = { name: 'replacement.png', mime: 'image/png', url: 'data:image/png;base64,bmV3' };
      const now = new Date().toISOString();
      const task = injectRunningTask(api, {
        id: `task-${kind}-atomic`,
        providerId: 'zcode',
        opencodeSessionId: '',
        zcodeTaskId: `zcode-${kind}-atomic`,
        status: kind === 'create' ? 'success' : (kind === 'resume' ? 'interrupted' : 'error'),
        stage: kind === 'create' ? 'done' : (kind === 'resume' ? 'interrupted' : 'error'),
        prompt: '上一轮提示',
        promptPreview: '上一轮提示',
        turnCount: 4,
        retryCount: kind === 'retry' ? 1 : 0,
        resumeCount: kind === 'resume' ? 1 : 0,
        followUps: [{
          id: 'followup-old', messageId: 'message-old', prompt: '未发送的旧跟进',
          attachments: [original], attachmentCount: 1, delivery: 'queue', state: 'pending', attempts: 0, createdAt: now,
        }],
        messages: [{
          id: 'message-old', role: 'user', content: '未发送的旧跟进', status: 'queued', delivery: 'queue',
          attachments: [{ name: original.name, mime: original.mime }], createdAt: now,
        }],
        promptAttachments: [original],
        currentAttachments: [original],
        attachmentsLoaded: true,
        attachmentsStored: false,
        attachmentsDirty: true,
        attachmentsCurrentDropped: false,
      });
      api.flushPendingTaskStore({ force: true });
      const messagePath = path.join(stores.messages, `${task.id}.json`);
      const attachmentPath = path.join(stores.attachments, `${task.id}.json`);
      const beforeTask = snapshotFollowUpTask(task);
      const beforeIndex = fs.readFileSync(stores.sessions, 'utf8');
      const beforeMessages = fs.readFileSync(messagePath, 'utf8');
      const beforeAttachments = fs.readFileSync(attachmentPath, 'utf8');
      const invoke = () => {
        if (kind === 'create') return api.createTask({ sessionId: task.id, prompt: '新一轮提示', attachments: [replacement] });
        if (kind === 'resume') return api.resumeTask(task.id);
        return api.retryTask(task.id);
      };

      failIndex = true;
      if (kind === 'create') {
        await assert.rejects(invoke(), error => error.statusCode === 503);
      } else {
        assert.throws(invoke, error => error.statusCode === 503);
      }
      assert.deepEqual(snapshotFollowUpTask(task), beforeTask, `${kind}: 落盘失败必须保留原任务对象`);
      assert.equal(fs.readFileSync(stores.sessions, 'utf8'), beforeIndex, `${kind}: 索引必须回滚`);
      assert.equal(fs.readFileSync(messagePath, 'utf8'), beforeMessages, `${kind}: 消息终态必须回滚`);
      assert.equal(fs.readFileSync(attachmentPath, 'utf8'), beforeAttachments, `${kind}: 附件必须回滚`);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(runCalls, 0, `${kind}: 落盘失败不得调度`);
      assert.equal(api.__internals.hasScheduledTaskDispatch(), false, `${kind}: 失败不得留下调度定时器`);

      failIndex = false;
      await invoke();
      const stored = JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0];
      const storedMessages = JSON.parse(fs.readFileSync(messagePath, 'utf8'));
      assert.equal(stored.status, 'pending');
      assert.equal(stored.stage, 'pending');
      assert.deepEqual(stored.pendingFollowUps, []);
      assert.equal(stored.turnCount, kind === 'retry' ? 4 : 5);
      assert.equal(stored.retryCount, kind === 'retry' ? 2 : 0);
      assert.equal(stored.resumeCount, kind === 'resume' ? 2 : 0);
      assert.equal(storedMessages.find(item => item.id === 'message-old').status, 'error');
      assert.equal(storedMessages.at(-1).status, 'sent');
      assert.equal(stored.messageCount, 2);
      assert.equal(stored.followUpCount, 1);
      assert.equal(api.__internals.hasScheduledTaskDispatch(), true, `${kind}: 提交成功后才调度`);
      if (kind === 'resume') {
        assert.equal(fs.existsSync(attachmentPath), false, 'resume 应同步清除旧附件');
      } else {
        const shard = JSON.parse(fs.readFileSync(attachmentPath, 'utf8'));
        const expected = kind === 'create' ? replacement : original;
        assert.equal(shard.promptAttachments[0].url, expected.url);
        assert.equal(shard.currentAttachments[0].url, expected.url);
        assert.equal(shard.followUpAttachments, undefined);
      }

      api.__internals.disposeTimers();
      const restarted = createConsole(stores.sessions, { enabled: false });
      restarted.__internals.disposeTimers();
      assert.equal(restarted.__internals.tasks.has(task.id), true, `${kind}: 已提交任务未恢复；索引=${fs.readFileSync(stores.sessions, 'utf8')}`);
      const restored = restarted.getTask(task.id);
      assert.equal(restored.status, 'pending');
      assert.deepEqual(restored.pendingFollowUps || [], []);
      assert.equal(restored.messages.find(item => item.id === 'message-old').status, 'error');
      assert.equal(restored.messages.at(-1).status, 'sent');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('restore fails closed when pending follow-ups disagree with message terminal state or payload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-restore-followup-reconcile-'));
  const stores = getAgentBackupPaths(dir);
  const now = new Date().toISOString();
  const cases = [
    { id: 'canceled', status: 'canceled', expected: 'canceled' },
    { id: 'error', status: 'error', expected: 'error' },
    { id: 'sent', status: 'sent', expected: 'sent' },
    { id: 'sending', status: 'sending', expected: 'error' },
    { id: 'prompt-mismatch', status: 'queued', content: '另一段正文', expected: 'error' },
    { id: 'delivery-mismatch', status: 'queued', delivery: 'steer', expected: 'error' },
    { id: 'missing-message', status: null, expected: null },
    { id: 'valid', status: 'queued', expected: 'queued' },
  ];
  try {
    const records = cases.map(item => ({
      id: `task-reconcile-${item.id}`,
      title: `恢复对账 ${item.id}`,
      providerId: 'opencode',
      workspaceId: 'plugin',
      status: 'pending',
      stage: 'pending',
      mode: 'analyze',
      prompt: '主任务',
      promptPreview: '主任务',
      createdAt: now,
      updatedAt: now,
      pendingFollowUps: [{
        id: `followup-${item.id}`, messageId: `message-${item.id}`, prompt: '排队跟进正文',
        delivery: 'queue', state: 'pending', attempts: 0, createdAt: now,
      }],
      messages: item.status === null ? [] : [{
        id: `message-${item.id}`, role: 'user', content: item.content || '排队跟进正文',
        status: item.status, delivery: item.delivery || 'queue', createdAt: now,
      }],
    }));
    fs.writeFileSync(stores.sessions, JSON.stringify(records));
    const api = createConsole(stores.sessions, { enabled: false });
    for (const item of cases) {
      const view = api.getTask(`task-reconcile-${item.id}`);
      if (item.id === 'valid') {
        assert.equal(view.pendingFollowUps.length, 1);
        assert.equal(view.messages[0].status, 'queued');
      } else {
        assert.deepEqual(view.pendingFollowUps || [], [], `${item.id}: 不一致的 pending follow-up 不得恢复`);
        if (item.expected) assert.equal(view.messages[0].status, item.expected, `${item.id}: 消息终态必须安全收口`);
      }
    }
    api.flushPendingTaskStore({ force: true });
    api.__internals.disposeTimers();
    const restarted = createConsole(stores.sessions, { enabled: false });
    restarted.__internals.disposeTimers();
    assert.deepEqual(restarted.getTask('task-reconcile-sent').pendingFollowUps || [], []);
    assert.equal(restarted.getTask('task-reconcile-valid').pendingFollowUps.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('custom app-server close error codes survive restart and successful close preserves unrelated errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-close-code-restart-'));
  const stores = getAgentBackupPaths(dir);
  try {
    const first = createConsole(stores.sessions, { enabled: false }, { exposeInternals: true });
    const task = injectRunningTask(first, {
      id: 'task-close-code-restart', providerId: 'zcode', opencodeSessionId: '', zcodeTaskId: 'zcode-close-code-restart',
      status: 'error', stage: 'error', errorCode: 'UNRELATED_RUN_ERROR',
    });
    first.__internals.applyAppServerCloseOutcome(task, {
      appServerCloseFailed: true, stateRetained: true, errorCode: 'CUSTOM_CLOSE_TIMEOUT',
    }, { owner: 'round-custom' });
    assert.equal(first.serializeTask(task, { includeSecrets: true }).appServerCloseErrorCode, 'CUSTOM_CLOSE_TIMEOUT');
    assert.equal(Object.hasOwn(first.getTask(task.id), 'appServerCloseErrorCode'), false, '普通 API 不得暴露内部关闭码');
    assert.equal(Object.hasOwn(first.exportTask(task.id).task, 'appServerCloseErrorCode'), false, '导出文件也不得暴露内部关闭码');
    first.flushPendingTaskStore({ force: true });
    first.__internals.disposeTimers();

    const second = createConsole(stores.sessions, { enabled: false }, { exposeInternals: true });
    second.__internals.disposeTimers();
    assert.equal(second.__internals.tasks.has(task.id), true, `关闭码任务未恢复；索引=${fs.readFileSync(stores.sessions, 'utf8')}`);
    const restored = second.__internals.tasks.get(task.id);
    assert.equal(restored._appServerCloseErrorCode, 'CUSTOM_CLOSE_TIMEOUT');
    assert.equal(restored.errorCode, 'CUSTOM_CLOSE_TIMEOUT');
    assert.equal(Object.hasOwn(second.getTask(task.id), 'appServerCloseErrorCode'), false);
    restored.errorCode = 'UNRELATED_RUN_ERROR';
    assert.equal(second.__internals.handleAppServerSessionClosed(restored, undefined, { allowUnowned: true }), true);
    assert.equal(restored._appServerCloseErrorCode, undefined);
    assert.equal(restored.errorCode, 'UNRELATED_RUN_ERROR', '成功关闭不得误删无关错误');
    second.flushPendingTaskStore({ force: true });
    second.__internals.disposeTimers();

    const third = createConsole(stores.sessions, { enabled: false }, { exposeInternals: true });
    third.__internals.disposeTimers();
    assert.equal(third.__internals.tasks.get(task.id)._appServerCloseErrorCode, undefined);
    assert.equal(third.getTask(task.id).errorCode, 'UNRELATED_RUN_ERROR');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ZCode promotion persists attachment binding before publishing the pending index and only then schedules', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-promotion-order-'));
  const stores = getAgentBackupPaths(dir);
  const attachment = { name: 'promote.png', mime: 'image/png', url: 'data:image/png;base64,cHJvbW90ZQ==' };
  let observeIndexWrite = false;
  let attachmentAtIndexCommit = null;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (observeIndexWrite && String(to) === stores.sessions && String(from).startsWith(`${stores.sessions}.tmp-`)) {
      attachmentAtIndexCommit = JSON.parse(fs.readFileSync(path.join(stores.attachments, 'task-promotion-order.json'), 'utf8'));
    }
    return rename(from, to);
  });
  try {
    const api = createConsole(stores.sessions, { enabled: true, zcodeRuntimeMode: 'cli' });
    await new Promise(resolve => setTimeout(resolve, 0));
    const now = new Date().toISOString();
    const task = injectRunningTask(api, {
      id: 'task-promotion-order', providerId: 'zcode', zcodeTaskId: 'zcode-promotion-order',
      status: 'success', stage: 'done',
      followUps: [{
        id: 'followup-promote', messageId: 'message-promote', prompt: '提升后的跟进',
        attachments: [attachment], attachmentCount: 1, delivery: 'queue', state: 'pending', attempts: 0, createdAt: now,
      }],
      messages: [{
        id: 'message-promote', role: 'user', content: '提升后的跟进', status: 'queued', delivery: 'queue', createdAt: now,
      }],
      attachmentsLoaded: true,
      attachmentsStored: false,
      attachmentsDirty: true,
    });
    api.flushPendingTaskStore({ force: true });
    observeIndexWrite = true;
    assert.equal(api.__internals.finalizeZcodeQueuedFollowUps(task), true);
    assert.equal(attachmentAtIndexCommit.currentFollowUpMessageId, 'message-promote');
    assert.equal(attachmentAtIndexCommit.currentAttachments[0].url, attachment.url);
    assert.equal(attachmentAtIndexCommit.followUpAttachments, undefined);
    const stored = JSON.parse(fs.readFileSync(stores.sessions, 'utf8'))[0];
    assert.deepEqual(stored.pendingFollowUps, []);
    assert.equal(stored.promotedFollowUp.messageId, 'message-promote');
    assert.equal(JSON.parse(fs.readFileSync(path.join(stores.messages, `${task.id}.json`), 'utf8'))[0].status, 'queued');
    assert.equal(api.__internals.hasScheduledTaskDispatch(), true);
    api.__internals.disposeTimers();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Git 八进制转义路径还原为 UTF-8，状态与 numstat 使用同一路径', () => {
  const quoted = '"\\344\\270\\255\\346\\226\\207.js"';
  assert.equal(decodeGitQuotedPath(quoted), '中文.js');
  assert.equal(decodeGitQuotedPath('lib/normal.js'), 'lib/normal.js');
  assert.equal(decodeGitQuotedPath('"a\\tb\\n\\"c\\".js"'), 'a\tb\n"c".js');
  assert.deepEqual(parseGitChangedFiles(' M "a -> b.js"'), [{ status: 'M', path: 'a -> b.js' }]);
  const files = parseGitChangedFiles([
    ` M ${quoted}`,
    'R  "old.js" -> "new.js"',
  ].join('\n'));
  assert.deepEqual(files, [
    { status: 'M', path: '中文.js' },
    { status: 'R', path: 'new.js' },
  ]);
  const numstat = parseGitNumstat(`3\t1\t${quoted}`);
  assert.deepEqual(numstat.get('中文.js'), { additions: 3, deletions: 1 });
  assert.deepEqual(parseGitNumstat('-\t-\timage.bin').get('image.bin'), {
    additions: 0,
    deletions: 0,
    binary: true,
  });
});

test('任务基线记录中文路径和已删除文件，未变文件不会混入本轮改动', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-git-baseline-'));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  try {
    git('init');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Crystelf Test');
    fs.writeFileSync(path.join(dir, '中文.js'), 'const value = 1;\n');
    fs.writeFileSync(path.join(dir, 'deleted.js'), 'gone\n');
    git('add', '.');
    git('commit', '-m', 'initial');
    fs.writeFileSync(path.join(dir, '中文.js'), 'const value = 2;\n');
    fs.unlinkSync(path.join(dir, 'deleted.js'));

    // 模拟升级前已落盘的 Git 八进制转义状态：旧任务也必须能建立正确基线。
    const status = ' M "\\344\\270\\255\\346\\226\\207.js"\n D deleted.js';
    const baseline = await captureTaskGitBaseline(dir, status);
    assert.equal(baseline.available, true);
    const baselineByPath = new Map(baseline.files.map(item => [item.path, item.blob]));
    assert.match(baselineByPath.get('中文.js') || '', /^[0-9a-f]{40}$/);
    assert.equal(
      baselineByPath.get('deleted.js'),
      'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
      '任务开始时已删除的文件应记录空 blob，而不是让整份基线失效',
    );

    const audit = {
      changedFiles: [
        { path: '中文.js', status: 'M', additions: 1, deletions: 1 },
        { path: 'deleted.js', status: 'D', additions: 0, deletions: 1 },
      ],
      diffStat: 'synthetic',
      diffText: 'synthetic',
    };
    const unchanged = await filterChangedFilesSinceBaseline(dir, baseline, audit);
    assert.deepEqual(unchanged.changedFiles, [], '任务开始前已改/已删且本轮未再变化的文件必须被过滤');

    fs.writeFileSync(path.join(dir, '中文.js'), 'const value = 3;\n');
    const changed = await filterChangedFilesSinceBaseline(dir, baseline, audit);
    assert.deepEqual(changed.changedFiles.map(item => item.path), ['中文.js']);

    // 未跟踪文件也能用空 blob 生成真实补丁；不能再追加“Git diff 不包含内容”
    // 提示，否则前端会把 `- 文件名` 误渲染成删除行。
    fs.writeFileSync(path.join(dir, 'new-file.txt'), 'new line\n');
    const untracked = await filterChangedFilesSinceBaseline(dir, baseline, {
      changedFiles: [{ path: 'new-file.txt', status: '??', additions: 1, deletions: 0 }],
      diffStat: '',
      diffText: '',
    });
    assert.deepEqual(untracked.changedFiles.map(item => item.path), ['new-file.txt']);
    assert.match(untracked.diffText, /^\+new line$/m, '未跟踪文件补丁应包含实际新增内容');
    assert(!untracked.diffText.includes('未跟踪的新文件'), '已有补丁时不应再追加未跟踪提示');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode serve environment merges current runtime ownership and overrides stale values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-opencode-owner-env-'));
  try {
    const bundled = buildBundledOpenCodeEnvironment({
      runtimeRoot: path.join(dir, 'runtime'),
      aiConfig: {
        baseApi: 'http://127.0.0.1:1/v1',
        apiKey: 'synthetic',
        modelType: 'test-model',
        workingModel: 'test-model',
      },
      env: {
        CUSTOM_ENV: 'kept',
        CRYSTELF_RUNTIME_OWNER_PID: 'stale-pid',
        CRYSTELF_RUNTIME_OWNER_STARTED_AT: 'stale-time',
      },
    });
    const ownerEnv = buildRuntimeOwnerEnv();
    assert.equal(bundled.env.CUSTOM_ENV, 'kept');
    assert.equal(String(bundled.env.CRYSTELF_RUNTIME_OWNER_PID), String(process.pid));
    assert.equal(
      String(bundled.env.CRYSTELF_RUNTIME_OWNER_STARTED_AT),
      String(ownerEnv.CRYSTELF_RUNTIME_OWNER_STARTED_AT),
      'OpenCode serve 必须携带当前进程 owner，空 STARTED_AT 也要覆盖旧值',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ZCode 手动压缩使用调用方传入的新模型并更新任务记录，未传时沿用任务模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-zcode-compact-model-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  const calls = [];
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true, zcodeRuntimeMode: 'cli' },
      {
        testHooks: {
          runZcodeTask: async options => {
            calls.push(options);
            return { ok: true, contextUsed: 64, contextWindow: 200000 };
          },
        },
      },
    );
    const task = makeGuardTask({
      id: 'task-zcode-compact-model',
      providerId: 'zcode',
      model: 'old-model',
      modelProviderId: 'custom-old',
      zcodeSessionId: 'zcode-session-model',
      zcodeTaskId: 'zcode-task-model',
    });
    consoleApi.__internals.tasks.set(task.id, task);

    const result = await consoleApi.manageSession(task.id, 'summarize', {
      instructions: '保留待办',
      modelId: 'new-model',
      providerId: 'custom-new',
    });
    assert.equal(result.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'new-model', '压缩进程必须使用新模型，不能再用旧 task.model');
    assert.equal(calls[0].requestedProviderId, 'custom-new', '压缩进程必须使用新模型对应的渠道');
    assert.equal(calls[0].prompt, '/compact 保留待办');
    assert.equal(task.model, 'new-model', '压缩后任务记录模型同步为新模型');
    assert.equal(task.modelProviderId, 'custom-new');

    await consoleApi.manageSession(task.id, 'summarize', {});
    assert.equal(calls[1].model, 'new-model', '未显式传模型时沿用任务当前模型');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ZCode 手动压缩校验非法模型参数时不占用目录与压缩标记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-zcode-compact-invalid-model-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true, zcodeRuntimeMode: 'cli' },
      {
        testHooks: {
          runZcodeTask: async () => ({ ok: true, contextUsed: 10 }),
        },
      },
    );
    const task = makeGuardTask({
      id: 'task-zcode-compact-invalid-model',
      providerId: 'zcode',
      model: 'old-model',
      modelProviderId: 'custom-old',
      zcodeSessionId: 'zcode-session-invalid',
      zcodeTaskId: 'zcode-task-invalid',
    });
    consoleApi.__internals.tasks.set(task.id, task);

    await assert.rejects(consoleApi.manageSession(task.id, 'summarize', {
      modelId: 'bad model with spaces',
    }), { code: 'AGENT_MODEL_INVALID' });
    assert.equal(Boolean(task.compacting), false);
    assert.equal(task._compactToken, undefined);
    assert.equal(task.model, 'old-model', '参数非法时不能改写原模型');

    await consoleApi.manageSession(task.id, 'summarize', {});
    assert.equal(task.compacting, false, '失败清理后后续压缩仍可正常执行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode summarize 优先使用请求携带的新模型，不回落旧 task.model', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-opencode-compact-model-'));
  const sessionStorePath = path.join(dir, 'agent-workbench-sessions.json');
  let summarizePosted = false;
  const summarizeBodies = [];
  try {
    const consoleApi = createConsole(
      sessionStorePath,
      { enabled: true },
      {
        testHooks: {
          requestTaskOpenCode: async (task, pathname, options = {}) => {
            const target = String(pathname || '');
            if (target.includes('/summarize')) {
              summarizePosted = true;
              summarizeBodies.push(options.body);
              return {};
            }
            if (target.includes('/message?limit=200')) {
              return summarizePosted ? [{ info: { id: `summary-${summarizeBodies.length}`, summary: true } }] : [];
            }
            if (target.includes('/session/status')) return {};
            return [];
          },
        },
      },
    );
    const task = makeGuardTask({
      id: 'task-opencode-compact-model',
      opencodeSessionId: 'ses-opencode-compact-model',
      model: 'old-model',
      modelProviderId: 'custom-old',
    });
    consoleApi.__internals.tasks.set(task.id, task);

    await consoleApi.manageSession(task.id, 'summarize', {
      modelId: 'new-model',
      providerId: 'custom-new',
    });
    assert.deepEqual(summarizeBodies[0], { providerID: 'custom-new', modelID: 'new-model', auto: false });

    // model 自带 provider 前缀且 providerId 为空时按前缀拆分
    summarizePosted = false;
    await consoleApi.manageSession(task.id, 'summarize', { modelId: 'prov-x/model-y', providerId: '' });
    assert.deepEqual(summarizeBodies[1], { providerID: 'prov-x', modelID: 'model-y', auto: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
