import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import {
  buildPermissionResponse,
  buildToolDenylist,
  mapMode,
  runZcodeAppServerForkTask,
  runZcodeAppServerTask,
} from './zcodeAppServerSession.js';

// Windows 上子进程退出后 cwd/sqlite 句柄可能还会被 Defender/索引器短暂持有；
// 测试清理用短重试，避免把正常的句柄释放延迟误判成产品失败。
async function removeTestDir(target) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  fs.rmSync(target, { recursive: true, force: true });
}

function createFakeRuntime() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-session-'));
  const runtimeRoot = path.join(root, 'runtime-root');
  const stateRoot = path.join(root, 'state');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(path.join(runtimeRoot, 'runtime', 'provider'), { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'manifest.json'), JSON.stringify({ version: 'test' }));
  fs.writeFileSync(
    path.join(runtimeRoot, 'runtime', 'provider', 'zcode-builtin.json'),
    JSON.stringify({ schemaVersion: 1, revision: 1, config: {} }),
  );
  fs.writeFileSync(path.join(runtimeRoot, 'runtime', 'zcode.cjs'), String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\n');
const sendRequest = (id, method, params) => process.stdout.write(JSON.stringify({ id, method, params }) + '\n');
const questionMode = process.env.FAKE_SESSION_QUESTION === '1';
const historyTool = process.env.FAKE_SESSION_HISTORY_TOOL === '1';
const usageFallback = process.env.FAKE_SESSION_USAGE_FALLBACK === '1';
const slowCreateMs = Number(process.env.FAKE_SESSION_SLOW_CREATE_MS) || 30;
const slowResumeMs = Number(process.env.FAKE_SESSION_SLOW_RESUME_MS) || 0;
const events = [];
let seq = 0;
let eventsCalls = 0;
let permissionSent = false;
let turnFinished = false;
const pushEvents = process.env.FAKE_SESSION_PUSH_EVENTS === '1';
const dropPushSeq = Number(process.env.FAKE_SESSION_DROP_PUSH_SEQ) || 0;
const holdEventsUntilTurnEnd = process.env.FAKE_SESSION_HOLD_EVENTS_UNTIL_TURN_END === '1';
const emit = (type, payload) => {
  const event = { seq: ++seq, type, payload, timestamp: Date.now() };
  events.push(event);
  if (pushEvents && event.seq !== dropPushSeq) {
    process.stdout.write(JSON.stringify({ method: 'session/event', params: event }) + '\n');
  }
};
const finish = () => {
  turnFinished = true;
  if (process.env.FAKE_SESSION_EXTRA_EVENTS === '1') {
    emit('target_changed', { action: 'set', target: { targetID: 'goal-1', objective: '完成集成测试' } });
    emit('dynamic_workflow_run_progress', { runId: 'run-1', eventType: 'run-started', payload: { runId: 'run-1', eventType: 'run-started' } });
  }
  if (process.env.FAKE_SESSION_TITLE === '1') {
    emit('session.titleUpdated', { title: '自动生成的标题', source: 'generated' });
  }
  if (process.env.FAKE_SESSION_RESOLVED_EVENTS === '1') {
    emit('permission.resolved', { requestId: 'permission-1', toolCallId: 'call-1', decision: 'allow' });
    emit('userInput.resolved', { requestId: 'question-1', value: '继续' });
  }
  if (process.env.FAKE_SESSION_AUTO_COMPACT === '1') {
    emit('session.updated', {
      operationId: 'compact-auto-1',
      status: 'completed',
      trigger: 'auto',
      preCompactTokenCount: 120,
      postCompactTokenCount: 40,
    });
  }
  emit('tool.updated', {
    kind: 'result',
    toolCallId: 'call-1',
    toolName: questionMode ? 'AskUserQuestion' : 'Bash',
    result: questionMode ? { content: '继续' } : { content: 'permission-ok' },
  });
  if (process.env.FAKE_SESSION_TURN_FAILED === '1') {
    emit('turn.failed', { error: { message: 'mock turn failure' } });
    return;
  }
  emit('turn.completed', {
    response: '完成。',
    resultType: 'success',
    ...(usageFallback
      ? { tokenCount: 42, cacheStats: { totalMessages: 2, cachedMessages: 1, lastCacheHit: true, cacheReadTokens: 7 } }
      : { usage: { input: 10, output: 5, total: 15 } }),
    toolCallCount: 1,
  });
};
rl.on('line', line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (process.env.FAKE_SESSION_REQUESTS) {
    require('fs').appendFileSync(process.env.FAKE_SESSION_REQUESTS, JSON.stringify(message) + '\n');
  }
  if (process.env.FAKE_SESSION_UNSUPPORTED === '1' && message.method === 'session/create') {
    process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Method not found' } }) + '\n');
    return;
  }
  if (message.method === 'session/create') {
    sendRequest('prefs-1', 'session/requestRuntimePreferences', {});
    setTimeout(() => send(message.id, {
      session: { sessionId: 'sess-fake' },
      projection: { contextUsed: 12, contextWindow: 2000 },
    }), slowCreateMs);
    return;
  }
  if (message.method === 'session/resume') {
    setTimeout(() => send(message.id, {}), slowResumeMs);
    return;
  }
  if (message.method === 'session/subscribe') {
    send(message.id, { eventSeq: 0, snapshot: { session: { sessionId: 'sess-fake' } } });
    return;
  }
  if (message.method === 'session/goal') {
    send(message.id, { response: 'Goal paused', startedTurn: false, snapshot: { session: { sessionId: 'sess-fake' } } });
    return;
  }
  if (message.method === 'session/compact') {
    send(message.id, { compact: { state: 'accepted' }, snapshot: { session: { sessionId: 'sess-fake' } } });
    setTimeout(() => emit('session.updated', {
      operationId: 'compact-test-1',
      status: 'completed',
      preCompactTokenCount: 120,
      postCompactTokenCount: 24,
      reason: '',
    }), 30);
    return;
  }
  if (message.method === 'session/fork') {
    send(message.id, {
      forkedSessionId: 'sess-forked',
      parentSessionId: 'sess-fake',
      targetMessageId: 'msg-1',
      targetCheckpointId: message.params.target?.checkpointId || 'checkpoint_latest',
      response: 'Forked session',
      snapshot: { session: { sessionId: 'sess-forked' } },
    });
    return;
  }
  if (message.method === 'session/send') {
    send(message.id, {});
    emit('tool.updated', {
      kind: 'scheduled',
      toolCallId: 'call-1',
      toolName: questionMode ? 'AskUserQuestion' : 'Bash',
      input: questionMode ? { questions: [] } : { command: 'echo permission-ok' },
    });
    setTimeout(() => {
      if (permissionSent) return;
      permissionSent = true;
      if (questionMode) {
        sendRequest('question-1', 'interaction/requestUserInput', {
          requestId: 'question-1',
          questions: [{ header: '确认', question: '是否继续？', multiSelect: false, options: [{ label: '继续' }] }],
        });
      } else {
        sendRequest('permission-1', 'interaction/requestPermission', {
          requestId: 'permission-1',
          toolName: 'Bash',
          input: { command: 'echo permission-ok' },
          options: [
            { kind: 'allow_once', name: 'Allow once', optionId: 'allow_once', response: { decision: 'allow' } },
            { kind: 'deny', name: 'Deny', optionId: 'deny', response: { decision: 'deny', reason: 'denied' } },
          ],
        });
      }
    }, 40);
    return;
  }
  if (message.method === 'session/events') {
    eventsCalls += 1;
    if (process.env.FAKE_SESSION_EVENTS_FAIL_ONCE === '1' && eventsCalls === 1) {
      process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32000, message: 'temporary events failure' } }) + '\n');
      return;
    }
    send(message.id, { events: holdEventsUntilTurnEnd && !turnFinished ? [] : events.splice(0) });
    return;
  }
  if (message.method === 'session/read') {
    const parts = [{
      type: 'tool',
      callID: 'call-1',
      tool: questionMode ? 'AskUserQuestion' : 'Bash',
      state: {
        status: 'completed',
        input: questionMode ? { questions: [] } : { command: 'echo permission-ok' },
        output: questionMode ? { content: '继续' } : { content: 'permission-ok' },
      },
    }];
    if (historyTool) {
      parts.unshift({
        type: 'tool',
        callID: 'old-call',
        tool: 'Bash',
        state: { status: 'completed', input: { command: 'history command' }, output: { content: 'history output' } },
      });
    }
    send(message.id, { messages: [{ role: 'assistant', parts }] });
    return;
  }
  if (message.method === 'session/stop') {
    send(message.id, {});
    finish();
    return;
  }
  if (message.method === 'session/setModel' || message.method === 'session/setThoughtLevel' || message.method === 'session/setMode') {
    if (message.method === 'session/setMode' && process.env.FAKE_SESSION_SET_MODE_FAIL === '1') {
      process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32000, message: 'mode sync failed' } }) + '\n');
      return;
    }
    send(message.id, {});
    return;
  }
  if (message.id !== undefined && message.method === undefined) {
    if (String(message.id) === 'prefs-1') return;
    if (String(message.id) === 'permission-1' || String(message.id) === 'question-1') {
      finish();
    }
  }
});
setInterval(() => {}, 1 << 20);
`);
  return { root, runtimeRoot, stateRoot, workspaceDir };
}

const aiConfig = {
  baseApi: 'http://127.0.0.1:1/v1',
  apiKey: 'test-key',
  modelType: 'test-model',
  workingModel: 'test-model',
  multimodalEnabled: false,
  maxSessions: 1,
};

function taskOptions(fake, overrides = {}) {
  return {
    runtimeRoot: fake.runtimeRoot,
    stateRoot: fake.stateRoot,
    workspaceDir: fake.workspaceDir,
    taskId: `task-${Date.now().toString(36)}`,
    prompt: '测试任务',
    permissionMode: 'build',
    allowTerminal: true,
    aiConfig,
    requestedProviderId: 'custom',
    customApi: {
      enabled: true,
      baseApi: 'http://127.0.0.1:1/v1',
      apiProtocol: 'openai',
      apiKey: 'test-key',
      model: 'test-model',
      userAgent: '',
    },
    model: 'test-model',
    timeoutMs: 30000,
    keepStateOnSuccess: true,
    ...overrides,
  };
}

test('权限映射与 deny 列表保持兼容，app-server 在受控终端下把 Bash 交给审批', () => {
  assert.equal(mapMode('plan'), 'plan');
  assert.equal(mapMode('build'), 'edit');
  assert.equal(mapMode('full'), 'yolo');
  assert.deepEqual(buildToolDenylist('full', false, false), []);
  assert.deepEqual(buildToolDenylist('build', false, false), ['WebFetch', 'WebSearch', 'Bash']);
  assert.deepEqual(buildToolDenylist('build', false, true), ['WebFetch', 'WebSearch']);
  assert.deepEqual(buildToolDenylist('plan', false, true), ['WebSearch', 'WebFetch', 'Agent', 'Task']);
  assert.deepEqual(buildToolDenylist('plan', true, true), ['WebSearch', 'Agent', 'Task']);
});

test('权限响应优先匹配 allow once / always / deny 选项', () => {
  const params = {
    options: [
      { kind: 'allow_always', name: 'Always allow', optionId: 'allow_project', response: { decision: 'allow', permissionUpdates: [{ type: 'addRules' }] } },
      { kind: 'allow_once', name: 'Allow once', optionId: 'allow_once', response: { decision: 'allow', reason: 'once' } },
      { kind: 'deny', name: 'Deny', optionId: 'deny', response: { decision: 'deny', reason: 'no' } },
    ],
  };
  // allow_always 排在前面时，「允许一次」必须仍选中 allow_once，不能被 allow 子串误匹配。
  assert.equal(buildPermissionResponse(params, 'once').reason, 'once');
  assert.equal(buildPermissionResponse(params, 'always').permissionUpdates.length, 1);
  assert.equal(buildPermissionResponse(params, 'reject').decision, 'deny');
  // 无法识别的选项一律拒绝，不能静默放行。
  assert.equal(buildPermissionResponse({}, 'once').decision, 'deny');
  assert.equal(buildPermissionResponse({ options: [{ name: 'weird' }] }, 'always').decision, 'deny');
  assert.equal(buildPermissionResponse({}, 'reject').decision, 'deny');
});

test('app-server 任务：权限请求被允许后继续执行并回填工具输出', async () => {
  const fake = createFakeRuntime();
  const requestsPath = path.join(fake.root, 'requests.jsonl');
  const previous = process.env.FAKE_SESSION_REQUESTS;
  process.env.FAKE_SESSION_REQUESTS = requestsPath;
  try {
    const events = [];
    const permissions = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => events.push(event),
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => {
        permissions.push(item);
        assert.equal(controller?.replyPermission(item.id, 'once'), true);
      },
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    assert.equal(result.sessionId, 'sess-fake');
    assert.equal(permissions.length, 1);
    assert.equal(permissions[0].action, 'Bash');
    assert.match(permissions[0].metadata, /echo permission-ok/);
    assert.ok(events.some(event => event.type === 'tool_call' && event.toolName === 'Bash'));
    assert.ok(events.some(event => event.type === 'tool_result' && event.ok === true && /permission-ok/.test(event.summary)));
    const toolCall = events.find(event => event.type === 'tool_call' && event.toolName === 'Bash');
    assert.match(toolCall.input, /echo permission-ok/);
    const requests = fs.readFileSync(requestsPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const createRequest = requests.find(item => item.method === 'session/create');
    assert.equal(createRequest.params.mode, 'edit');
    assert.deepEqual(createRequest.params.toolDenylist, ['WebFetch', 'WebSearch']);
    const prefs = requests.find(item => item.id === 'prefs-1' && item.method === undefined);
    assert.equal(prefs.result.nativeSearchEnhancementsEnabled, true);
    assert.equal(prefs.result.askUserQuestionAutoResolutionEnabled, false);
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_REQUESTS;
    else process.env.FAKE_SESSION_REQUESTS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：AskUserQuestion 回答后继续执行', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_QUESTION;
  process.env.FAKE_SESSION_QUESTION = '1';
  try {
    const questions = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => {
        questions.push(item);
        assert.equal(controller?.replyQuestion(item.id, ['继续']), true);
      },
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    assert.equal(questions.length, 1);
    assert.equal(questions[0].questions[0].question, '是否继续？');
    assert.equal(questions[0].questions[0].options[0].label, '继续');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：session.titleUpdated 进入事件流', async () => {
  const fake = createFakeRuntime();
  const previousQuestion = process.env.FAKE_SESSION_QUESTION;
  const previousTitle = process.env.FAKE_SESSION_TITLE;
  process.env.FAKE_SESSION_QUESTION = '1';
  process.env.FAKE_SESSION_TITLE = '1';
  try {
    const events = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => events.push(event),
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => controller?.replyQuestion(item.id, ['继续']),
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    const title = events.find(event => event.type === 'title');
    assert.equal(title?.title, '自动生成的标题');
    assert.equal(title?.source, 'generated');
  } finally {
    if (previousQuestion === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previousQuestion;
    if (previousTitle === undefined) delete process.env.FAKE_SESSION_TITLE;
    else process.env.FAKE_SESSION_TITLE = previousTitle;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：轮次中的自动压缩不会提前结束任务', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_AUTO_COMPACT;
  process.env.FAKE_SESSION_AUTO_COMPACT = '1';
  try {
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    assert.equal(result.output, '完成。', '自动压缩后应继续等待 turn.completed');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_AUTO_COMPACT;
    else process.env.FAKE_SESSION_AUTO_COMPACT = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：成功/失败都不保留明文 provider_config', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_TURN_FAILED;
  try {
    let controller = null;
    const success = await runZcodeAppServerTask(taskOptions(fake, {
      keepStateOnSuccess: true,
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(success.ok, true, success.error || '任务应成功');
    const successConfig = path.join(fake.stateRoot, 'tasks', success.taskId, 'config', 'provider_config.json');
    assert.equal(fs.existsSync(successConfig), false, '成功任务不应保留 provider_config.json');
    assert.equal(fs.existsSync(path.join(fake.stateRoot, 'tasks', success.taskId, 'runtime-owner.json')), false, '成功任务应清理 owner 标记');
    assert.equal(fs.existsSync(path.join(fake.stateRoot, 'tasks', success.taskId)), true, 'keepStateOnSuccess 应保留会话状态目录');

    process.env.FAKE_SESSION_TURN_FAILED = '1';
    controller = null;
    const failed = await runZcodeAppServerTask(taskOptions(fake, {
      keepStateOnSuccess: true,
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(failed.ok, false, '失败任务应返回 ok=false');
    const failedConfig = path.join(fake.stateRoot, 'tasks', failed.taskId, 'config', 'provider_config.json');
    assert.equal(fs.existsSync(failedConfig), false, '失败任务也不应保留 provider_config.json');
    assert.equal(fs.existsSync(path.join(fake.stateRoot, 'tasks', failed.taskId, 'runtime-owner.json')), false, '失败任务也应清理 owner 标记');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_TURN_FAILED;
    else process.env.FAKE_SESSION_TURN_FAILED = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：消费 session/event 推送并正常收尾', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_PUSH_EVENTS;
  process.env.FAKE_SESSION_PUSH_EVENTS = '1';
  try {
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, true, result.error || '推送事件任务应成功');
    assert.equal(result.output, '完成。');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_PUSH_EVENTS;
    else process.env.FAKE_SESSION_PUSH_EVENTS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：推送丢行后通过补拉恢复，终态前不丢工具事件', async () => {
  const fake = createFakeRuntime();
  const previousPush = process.env.FAKE_SESSION_PUSH_EVENTS;
  const previousDrop = process.env.FAKE_SESSION_DROP_PUSH_SEQ;
  const previousHold = process.env.FAKE_SESSION_HOLD_EVENTS_UNTIL_TURN_END;
  process.env.FAKE_SESSION_PUSH_EVENTS = '1';
  process.env.FAKE_SESSION_DROP_PUSH_SEQ = '1';
  process.env.FAKE_SESSION_HOLD_EVENTS_UNTIL_TURN_END = '1';
  try {
    const received = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => received.push(event),
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, true, result.error || '丢推送后任务仍应成功');
    assert.equal(result.output, '完成。');
    assert.ok(
      received.some(event => event.type === 'tool_call' && /Bash/.test(event.toolName || '')),
      `丢失的推送事件应由补拉恢复：${JSON.stringify(received)}`,
    );
  } finally {
    if (previousPush === undefined) delete process.env.FAKE_SESSION_PUSH_EVENTS;
    else process.env.FAKE_SESSION_PUSH_EVENTS = previousPush;
    if (previousDrop === undefined) delete process.env.FAKE_SESSION_DROP_PUSH_SEQ;
    else process.env.FAKE_SESSION_DROP_PUSH_SEQ = previousDrop;
    if (previousHold === undefined) delete process.env.FAKE_SESSION_HOLD_EVENTS_UNTIL_TURN_END;
    else process.env.FAKE_SESSION_HOLD_EVENTS_UNTIL_TURN_END = previousHold;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 原生附件：图片以 data URL 通过 session/send.attachments 传递', async () => {
  const fake = createFakeRuntime();
  const requestsPath = path.join(fake.root, 'attachment-requests.jsonl');
  const previous = process.env.FAKE_SESSION_REQUESTS;
  process.env.FAKE_SESSION_REQUESTS = requestsPath;
  try {
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      attachments: [{
        name: 'dot.png',
        mime: 'image/png',
        size: 68,
        url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==',
      }],
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, true, result.error || '附件任务应成功');
    const messages = fs.readFileSync(requestsPath, 'utf8').trim().split(/\n/).map(line => JSON.parse(line));
    const send = messages.find(message => message.method === 'session/send');
    assert.equal(send?.params?.attachments?.length, 1);
    assert.equal(send.params.attachments[0].type, 'image');
    assert.match(send.params.attachments[0].content, /^data:image\/png;base64,/);
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_REQUESTS;
    else process.env.FAKE_SESSION_REQUESTS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：模式同步失败会发出警告而不是静默忽略', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SET_MODE_FAIL;
  process.env.FAKE_SESSION_SET_MODE_FAIL = '1';
  try {
    const events = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      resumeSessionId: 'sess-existing',
      onEvent: event => events.push(event),
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, true, result.error || '模式同步失败不应中断任务');
    const warning = events.find(event => event.type === 'warn' && /会话模式同步失败/.test(event.message || ''));
    assert.ok(warning, `缺少模式同步警告：${JSON.stringify(events)}`);
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_SET_MODE_FAIL;
    else process.env.FAKE_SESSION_SET_MODE_FAIL = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 原生目标：pause 不启动后台轮次并返回响应', async () => {
  const fake = createFakeRuntime();
  try {
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      prompt: '',
      resumeSessionId: 'sess-existing',
      nativeControl: { type: 'goal', action: 'pause' },
    }));
    assert.equal(result.ok, true, result.error || '目标操作应成功');
    assert.equal(result.output, 'Goal paused');
    assert.deepEqual(result.command, ['zcode', 'app-server', 'session/goal', '[GOAL]']);
  } finally {
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 原生压缩：等待 compact session.updated 完成并更新上下文', async () => {
  const fake = createFakeRuntime();
  try {
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      prompt: '',
      resumeSessionId: 'sess-existing',
      nativeControl: { type: 'compact', instructions: '保留关键结论' },
    }));
    assert.equal(result.ok, true, result.error || '压缩应成功');
    assert.ok(result.contextUsed >= 24);
    assert.deepEqual(result.command, ['zcode', 'app-server', 'session/compact', '[INSTRUCTIONS]']);
  } finally {
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 分叉：session/fork 返回分叉会话与检查点', async () => {
  const fake = createFakeRuntime();
  const requestsPath = path.join(fake.root, 'fork-requests.jsonl');
  const previous = process.env.FAKE_SESSION_REQUESTS;
  process.env.FAKE_SESSION_REQUESTS = requestsPath;
  try {
    const result = await runZcodeAppServerForkTask(taskOptions(fake, {
      resumeSessionId: 'sess-existing',
      targetCheckpointId: 'checkpoint_demo',
    }));
    assert.equal(result.ok, true, result.error || '分叉应成功');
    assert.equal(result.sessionId, 'sess-existing');
    assert.equal(result.forkedSessionId, 'sess-forked');
    assert.equal(result.targetCheckpointId, 'checkpoint_demo');
    assert.deepEqual(result.command, ['zcode', 'app-server', 'session/fork', '[TARGET]']);
    const requests = fs.readFileSync(requestsPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const fork = requests.find(item => item.method === 'session/fork');
    assert.deepEqual(fork.params.target, { kind: 'checkpoint', checkpointId: 'checkpoint_demo' });
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_REQUESTS;
    else process.env.FAKE_SESSION_REQUESTS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 分叉：resume 阶段取消可以立即结束', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SLOW_RESUME_MS;
  process.env.FAKE_SESSION_SLOW_RESUME_MS = '5000';
  try {
    let controller = null;
    let stopped = false;
    const startedAt = Date.now();
    const result = await runZcodeAppServerForkTask(taskOptions(fake, {
      resumeSessionId: 'sess-existing',
      onSessionCreated: value => {
        controller = value;
        setTimeout(() => {
          stopped = true;
          controller?.stop().catch(() => {});
        }, 150);
      },
    }));
    assert.equal(stopped, true);
    assert.equal(result.canceled, true);
    assert.ok(Date.now() - startedAt < 3000, '分叉启动阶段取消不应等待 resume 完成');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_SLOW_RESUME_MS;
    else process.env.FAKE_SESSION_SLOW_RESUME_MS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：创建会话阶段取消可以立即结束', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SLOW_CREATE_MS;
  process.env.FAKE_SESSION_SLOW_CREATE_MS = '5000';
  try {
    let controller = null;
    let stopped = false;
    const startedAt = Date.now();
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => {
        controller = value;
        setTimeout(() => {
          stopped = true;
          controller?.stop().catch(() => {});
        }, 150);
      },
    }));
    assert.equal(stopped, true);
    assert.equal(result.canceled, true);
    assert.ok(Date.now() - startedAt < 3000, '启动阶段取消不应等待 session/create 完成');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_SLOW_CREATE_MS;
    else process.env.FAKE_SESSION_SLOW_CREATE_MS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：事件轮询瞬时失败会重试', async () => {
  const fake = createFakeRuntime();
  const previousQuestion = process.env.FAKE_SESSION_QUESTION;
  const previousFail = process.env.FAKE_SESSION_EVENTS_FAIL_ONCE;
  process.env.FAKE_SESSION_QUESTION = '1';
  process.env.FAKE_SESSION_EVENTS_FAIL_ONCE = '1';
  try {
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => controller?.replyQuestion(item.id, ['继续']),
    }));
    assert.equal(result.ok, true, result.error || '事件重试后任务应成功');
    assert.match(result.output, /完成/);
  } finally {
    if (previousQuestion === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previousQuestion;
    if (previousFail === undefined) delete process.env.FAKE_SESSION_EVENTS_FAIL_ONCE;
    else process.env.FAKE_SESSION_EVENTS_FAIL_ONCE = previousFail;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：缺少 usage 时用 tokenCount/cacheStats 兜底', async () => {
  const fake = createFakeRuntime();
  const previousQuestion = process.env.FAKE_SESSION_QUESTION;
  const previousUsage = process.env.FAKE_SESSION_USAGE_FALLBACK;
  process.env.FAKE_SESSION_QUESTION = '1';
  process.env.FAKE_SESSION_USAGE_FALLBACK = '1';
  try {
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => controller?.replyQuestion(item.id, ['继续']),
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    assert.equal(result.usage.total, 42);
    assert.equal(result.usage.cacheRead, 7);
  } finally {
    if (previousQuestion === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previousQuestion;
    if (previousUsage === undefined) delete process.env.FAKE_SESSION_USAGE_FALLBACK;
    else process.env.FAKE_SESSION_USAGE_FALLBACK = previousUsage;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：最终读取不会回填历史轮次工具', async () => {
  const fake = createFakeRuntime();
  const previousQuestion = process.env.FAKE_SESSION_QUESTION;
  const previousHistory = process.env.FAKE_SESSION_HISTORY_TOOL;
  process.env.FAKE_SESSION_QUESTION = '1';
  process.env.FAKE_SESSION_HISTORY_TOOL = '1';
  try {
    const events = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => events.push(event),
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => controller?.replyQuestion(item.id, ['继续']),
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    assert.ok(!events.some(event => /old-call|history output/.test(JSON.stringify(event))), '历史工具不应进入本轮事件');
  } finally {
    if (previousQuestion === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previousQuestion;
    if (previousHistory === undefined) delete process.env.FAKE_SESSION_HISTORY_TOOL;
    else process.env.FAKE_SESSION_HISTORY_TOOL = previousHistory;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：权限/问答 resolved 事件通知任务层', async () => {
  const fake = createFakeRuntime();
  const previousQuestion = process.env.FAKE_SESSION_QUESTION;
  const previousResolved = process.env.FAKE_SESSION_RESOLVED_EVENTS;
  process.env.FAKE_SESSION_QUESTION = '1';
  process.env.FAKE_SESSION_RESOLVED_EVENTS = '1';
  try {
    const permissionResolved = [];
    const questionResolved = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => controller?.replyQuestion(item.id, ['继续']),
      onPermissionResolved: payload => permissionResolved.push(payload),
      onQuestionResolved: payload => questionResolved.push(payload),
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    assert.equal(permissionResolved[0]?.requestId, 'permission-1');
    assert.equal(questionResolved[0]?.requestId, 'question-1');
  } finally {
    if (previousQuestion === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previousQuestion;
    if (previousResolved === undefined) delete process.env.FAKE_SESSION_RESOLVED_EVENTS;
    else process.env.FAKE_SESSION_RESOLVED_EVENTS = previousResolved;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：权限请求超时自动拒绝并通知任务层', async () => {
  const fake = createFakeRuntime();
  try {
    const expired = [];
    const startedAt = Date.now();
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      permissionRequestTimeoutMs: 250,
      onPermissionRequest: () => {},
      onPermissionExpired: item => expired.push(item),
    }));
    assert.equal(result.ok, true, result.error || '任务应继续完成');
    assert.equal(expired.length, 1);
    assert.equal(expired[0].action, 'Bash');
    assert.ok(Date.now() - startedAt < 5000, '超时拒绝不应等待整体任务超时');
  } finally {
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：目标变更与动态工作流进度进入事件流', async () => {
  const fake = createFakeRuntime();
  const previousQuestion = process.env.FAKE_SESSION_QUESTION;
  const previousExtra = process.env.FAKE_SESSION_EXTRA_EVENTS;
  process.env.FAKE_SESSION_QUESTION = '1';
  process.env.FAKE_SESSION_EXTRA_EVENTS = '1';
  try {
    const events = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => events.push(event),
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => controller?.replyQuestion(item.id, ['继续']),
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    const goal = events.find(event => event.type === 'goal');
    assert.equal(goal?.action, 'set');
    assert.equal(goal?.target?.objective, '完成集成测试');
    const workflow = events.find(event => event.type === 'workflow');
    assert.equal(workflow?.workflow?.runId, 'run-1');
    assert.equal(workflow?.workflow?.eventType, 'run-started');
  } finally {
    if (previousQuestion === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previousQuestion;
    if (previousExtra === undefined) delete process.env.FAKE_SESSION_EXTRA_EVENTS;
    else process.env.FAKE_SESSION_EXTRA_EVENTS = previousExtra;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：续接会话走 session/resume', async () => {
  const fake = createFakeRuntime();
  const requestsPath = path.join(fake.root, 'resume-requests.jsonl');
  const previous = process.env.FAKE_SESSION_REQUESTS;
  const previousQuestion = process.env.FAKE_SESSION_QUESTION;
  process.env.FAKE_SESSION_REQUESTS = requestsPath;
  process.env.FAKE_SESSION_QUESTION = '1';
  try {
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      resumeSessionId: 'sess-existing',
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => controller?.replyQuestion(item.id, ['继续']),
    }));
    assert.equal(result.ok, true, result.error || '续接任务应成功');
    assert.equal(result.sessionId, 'sess-existing');
    const requests = fs.readFileSync(requestsPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.ok(!requests.some(item => item.method === 'session/create'));
    const resume = requests.find(item => item.method === 'session/resume');
    assert.equal(resume.params.sessionId, 'sess-existing');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_REQUESTS;
    else process.env.FAKE_SESSION_REQUESTS = previous;
    if (previousQuestion === undefined) delete process.env.FAKE_SESSION_QUESTION;
    else process.env.FAKE_SESSION_QUESTION = previousQuestion;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：停止会话后返回取消而不是失败超时', async () => {
  const fake = createFakeRuntime();
  try {
    let controller = null;
    let stopped = false;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onSessionCreated: value => {
        controller = value;
        setTimeout(() => {
          stopped = true;
          controller?.stop().catch(() => {});
        }, 250);
      },
    }));
    assert.equal(stopped, true);
    assert.equal(result.ok, false);
    assert.equal(result.canceled, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.error, '任务已取消');
  } finally {
    await removeTestDir(fake.root);
  }
});

test('app-server 任务：方法不支持时返回可回退的错误码', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_UNSUPPORTED;
  process.env.FAKE_SESSION_UNSUPPORTED = '1';
  try {
    const result = await runZcodeAppServerTask(taskOptions(fake));
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED');
    assert.match(result.error, /Method not found|不支持/i);
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_UNSUPPORTED;
    else process.env.FAKE_SESSION_UNSUPPORTED = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：关闭失败返回失败并保留配置，controller.stop 可重试', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  let killCount = 0;
  let controller = null;
  let sessionClosed = false;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9001;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(chunk);
        const result = message.method === 'session/create'
          ? { session: { sessionId: 'sess-fake' }, projection: {} }
          : message.method === 'session/events'
            ? { events: [{ seq: 1, type: 'turn.completed', payload: { response: '完成。', resultType: 'success' } }] }
            : {};
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`));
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
  try {
    const taskId = 'task-close-fail';
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      taskId,
      keepStateOnSuccess: false,
      onSessionCreated: value => { controller = value; },
      onSessionClosed: () => { sessionClosed = true; },
    }));
    assert.equal(result.ok, false, '关闭失败必须把任务标记为失败');
    assert.equal(result.appServerCloseFailed, true);
    assert.equal(result.stateRetained, true);
    assert.match(result.error, /关闭 ZCode app-server 失败/);
    assert.equal(sessionClosed, false, '关闭失败时保留控制器以便重试');
    const personalConfig = path.join(fake.stateRoot, 'tasks', taskId, 'config', 'provider_config.json');
    assert.equal(fs.existsSync(personalConfig), true, '关闭失败时不能删除仍可能被进程使用的配置');
    assert.equal(fs.existsSync(path.join(fake.stateRoot, 'tasks', taskId)), true);
    assert.equal(typeof controller?.stop, 'function');
    // 再次关闭仍失败：stop 必须 reject，而不是静默成功。
    await assert.rejects(controller.stop(), { code: 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED' });
    // 允许进程退出后重试 stop 成功。
    exitAllowed = true;
    await controller.stop();
    assert.ok(killCount >= 2);
  } finally {
    exitAllowed = true;
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});
