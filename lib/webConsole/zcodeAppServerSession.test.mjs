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
  buildUserInputResponse,
  resolvePermissionAlwaysScope,
  flushRetainedAppServerCloses,
  mapMode,
  runZcodeAppServerForkTask,
  runZcodeAppServerTask,
  terminateRetainedAppServerConnection,
} from './zcodeAppServerSession.js';
import {
  buildBundledZcodeEnvironment,
  ensureWorkspaceEnvBlock,
  listBundledZcodeCapabilities,
  markZcodeSessionWorkspaceBlocks,
  registerZcodeStateSession,
  runZcodeTask,
  scrubZcodeTaskProviderConfigs,
  terminateZcodeCliTaskSync,
  unregisterZcodeStateSession,
} from './bundledZcodeRuntime.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';

function assertRuntimeOwnerEnv(env) {
  const expected = buildRuntimeOwnerEnv();
  assert.equal(String(env.CRYSTELF_RUNTIME_OWNER_PID), String(process.pid));
  assert.equal(String(env.CRYSTELF_RUNTIME_OWNER_STARTED_AT), String(expected.CRYSTELF_RUNTIME_OWNER_STARTED_AT));
}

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
const planApprovalMode = process.env.FAKE_SESSION_PLAN_APPROVAL === '1';
const interactiveToolName = planApprovalMode ? 'ExitPlanMode' : (questionMode ? 'AskUserQuestion' : 'Bash');
const historyTool = process.env.FAKE_SESSION_HISTORY_TOOL === '1';
const multiTextMode = process.env.FAKE_SESSION_MULTI_TEXT === '1';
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
// 上下文实时回读：任务先跑够一段时间再结束，期间 session/read 的 projection 逐步上涨，
// 用来验证运行中会周期性推送 context_usage，而不是只在收尾给一次。
const liveContextMode = process.env.FAKE_SESSION_LIVE_CONTEXT === '1';
const liveContextStepMs = Number(process.env.FAKE_SESSION_LIVE_CONTEXT_STEP_MS) || 400;
let liveContextUsed = 100;
let liveContextReads = 0;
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
    toolName: interactiveToolName,
    result: questionMode ? { content: '继续' } : { content: 'permission-ok' },
  });
  if (process.env.FAKE_SESSION_TURN_FAILED) {
    // '1' 保持旧的最小 payload；传 JSON 则按协议 zcodeProtocolErrorDetailSchema 注入，
    // 用于验证 underlyingErrorMessage / detail / code / attribution 能进错误文案
    let error = { message: 'mock turn failure' };
    if (process.env.FAKE_SESSION_TURN_FAILED !== '1') {
      try { error = JSON.parse(process.env.FAKE_SESSION_TURN_FAILED); } catch { /* 回退最小 payload */ }
    }
    emit('turn.failed', { error });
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
    if (process.env.FAKE_SESSION_FORK_SERVER_REQUEST === '1') {
      sendRequest('fork-prefs-1', 'session/requestRuntimePreferences', {});
    }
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
    if (liveContextMode) {
      // 任务保持运行一段时间：期间不发任何事件，只让 session/read 的 projection 上涨。
      // 结束时的终态走最小 turn.completed，验证收尾值不会被中途推送覆盖。
      setTimeout(() => {
        emit('turn.completed', {
          response: '完成。',
          resultType: 'success',
          usage: { input: 10, output: 5, total: 15 },
          toolCallCount: 0,
        });
      }, liveContextStepMs * 4);
      return;
    }
    if (multiTextMode) {
      // 模拟上游只推 text_delta、不推 text_start/text_end 的多段回复
      emit('model.streaming', { kind: 'text_delta', assistantMessageId: 'msg-a', delta: '第一段' });
      emit('model.streaming', { kind: 'text_delta', assistantMessageId: 'msg-b', delta: '第二段' });
      turnFinished = true;
      emit('turn.completed', {
        response: '第二段',
        resultType: 'success',
        usage: { input: 10, output: 5, total: 15 },
        toolCallCount: 0,
      });
      return;
    }
    emit('tool.updated', {
      kind: 'scheduled',
      toolCallId: 'call-1',
      toolName: interactiveToolName,
      input: questionMode ? { questions: [] } : { command: 'echo permission-ok' },
    });
    setTimeout(() => {
      if (permissionSent) return;
      permissionSent = true;
      if (planApprovalMode) {
        sendRequest('question-1', 'interaction/requestUserInput', {
          requestId: 'question-1',
          prompt: 'Review this implementation plan.',
          schema: { interaction: 'plan_approval', toolName: 'ExitPlanMode' },
          questions: [{
            header: 'Plan',
            question: 'Review this implementation plan.',
            multiSelect: false,
            options: [{ label: 'Approve', value: 'approve', description: 'Exit plan mode and start implementation.' }],
          }],
        });
      } else if (questionMode) {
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
    if (multiTextMode) {
      const now = Date.now();
      send(message.id, {
        messages: [
          { id: 'msg-a', role: 'assistant', time: { created: now }, parts: [{ type: 'text', text: '第一段' }] },
          { id: 'msg-b', role: 'assistant', time: { created: now }, parts: [{ type: 'text', text: '第二段' }] },
        ],
      });
      return;
    }
    if (liveContextMode) {
      // 每次回读都上涨：projection.contextUsed 是「当前上下文已用」的唯一来源
      liveContextReads += 1;
      liveContextUsed += 1000;
      send(message.id, {
        projection: { contextUsed: liveContextUsed, contextWindow: 200000 },
        messages: [],
      });
      return;
    }
    const parts = [{
      type: 'tool',
      callID: 'call-1',
      tool: interactiveToolName,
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

// 能力探测用的假 CLI：skills/commands 直接输出 JSON；FAKE_CAPABILITY_HOLD=1 时
// skills 探测挂起，直到测试写入 release 文件，用来复现“探测与任务收尾并发”的窗口。
function createFakeCapabilityRuntime() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-capability-'));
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
  const startedFile = path.join(root, 'probe-started');
  const releaseFile = path.join(root, 'probe-release');
  fs.writeFileSync(path.join(runtimeRoot, 'runtime', 'zcode.cjs'), String.raw`
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(startedFile)}, argv.join(' ') + '\n');
const respond = () => {
  if (argv[0] === 'skills') {
    process.stdout.write(JSON.stringify({ skills: [{ name: 'probe-skill', description: '探测技能' }], totalDiscovered: 1 }) + '\n');
    return;
  }
  if (argv[0] === 'commands') {
    process.stdout.write(JSON.stringify({ commands: [{ name: 'probe-command' }], totalDiscovered: 1 }) + '\n');
    return;
  }
  process.exitCode = 2;
};
if (argv[0] === 'skills' && process.env.FAKE_CAPABILITY_HOLD === '1') {
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(releaseFile)})) return;
    clearInterval(timer);
    respond();
  }, 20);
} else {
  respond();
}
`);
  return { root, runtimeRoot, stateRoot, workspaceDir, startedFile, releaseFile };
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

test('ZCode personal provider config is tightened to 0600 even when it already exists', async () => {
  const fake = createFakeRuntime();
  const taskId = 'task-private-config';
  const configPath = path.join(fake.stateRoot, 'tasks', taskId, 'config', 'provider_config.json');
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{"stale":true}', { mode: 0o666 });
    if (process.platform !== 'win32') fs.chmodSync(configPath, 0o666);
    const built = buildBundledZcodeEnvironment({ ...taskOptions(fake), taskId });
    assert.equal(built.personalConfigPath, configPath);
    assert.equal(fs.existsSync(configPath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600, '已存在的凭据文件必须收紧权限');
    }
  } finally {
    await removeTestDir(fake.root);
  }
});

test('ZCode startup scrub never widens provider_config permissions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-scrub-permissions-'));
  const stateRoot = path.join(root, 'state');
  const taskDir = path.join(stateRoot, 'tasks', 'task-scrub-permissions');
  const configPath = path.join(taskDir, 'config', 'provider_config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, '{"apiKey":"synthetic-secret"}', { mode: 0o666 });
  if (process.platform !== 'win32') fs.chmodSync(configPath, 0o666);
  const modes = [];
  const realChmod = fs.chmodSync;
  const realRm = fs.rmSync;
  const chmod = t.mock.method(fs, 'chmodSync', (target, mode) => {
    if (path.resolve(String(target)) === path.resolve(configPath)) modes.push(mode);
    return realChmod.call(fs, target, mode);
  });
  const rm = t.mock.method(fs, 'rmSync', (target, ...args) => {
    if (path.resolve(String(target)) === path.resolve(configPath)) {
      throw Object.assign(new Error('fixture delete failure'), { code: 'EACCES' });
    }
    return realRm.call(fs, target, ...args);
  });
  try {
    const result = scrubZcodeTaskProviderConfigs({ stateRoot });
    assert.deepEqual(result.removed, ['task-scrub-permissions']);
    assert.equal(result.failed.length, 0);
    assert.ok(modes.length >= 1);
    assert.ok(modes.every(mode => mode === 0o600), `不得把凭据文件放宽为：${modes.map(mode => mode.toString(8)).join(',')}`);
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{}\n', '删除失败时也必须先清空明文');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    }
  } finally {
    chmod.mock.restore();
    rm.mock.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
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

test('权限 always 作用域与 sessionPermissionUpdates 正确回传', () => {
  const project = {
    toolName: 'Bash',
    options: [
      { kind: 'allow_once', optionId: 'allow_once', response: { decision: 'allow', reason: 'once' } },
      {
        kind: 'allow_always',
        optionId: 'allow_project',
        name: 'Always allow in this project',
        response: {
          decision: 'allow',
          reason: 'project',
          permissionUpdates: [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'git status' }] }],
        },
      },
      { kind: 'deny', optionId: 'deny', response: { decision: 'deny', reason: 'no' } },
    ],
  };
  assert.equal(resolvePermissionAlwaysScope(project), 'project');
  assert.equal(buildPermissionResponse(project, 'always').reason, 'project');
  assert.equal(buildPermissionResponse(project, 'always').sessionPermissionUpdates, undefined);

  const session = {
    toolName: 'Bash',
    options: [
      {
        kind: 'allow_session',
        optionId: 'allowSession',
        name: 'Always allow in this session',
        response: { decision: 'allow', reason: 'session' },
      },
      { kind: 'deny', optionId: 'deny', response: { decision: 'deny', reason: 'no' } },
    ],
  };
  assert.equal(resolvePermissionAlwaysScope(session), 'session');
  assert.deepEqual(buildPermissionResponse(session, 'always').sessionPermissionUpdates, [
    { behavior: 'allow', rules: [{ toolName: 'Bash' }], type: 'addRules' },
  ]);
  assert.equal(resolvePermissionAlwaysScope({ options: [] }), '');
});

test('Plan 审批提问把展示 label 映射回协议 value', () => {
  const planParams = {
    schema: { interaction: 'plan_approval', toolName: 'ExitPlanMode' },
    questions: [{ header: 'Plan', question: 'Review this implementation plan.', options: [{ label: 'Approve', value: 'approve' }] }],
  };
  assert.deepEqual(buildUserInputResponse(planParams, [['Approve']]), {
    action: 'accept',
    content: { answer: 'approve' },
  });
  assert.deepEqual(buildUserInputResponse(planParams, ['approve']), {
    action: 'accept',
    content: { answer: 'approve' },
  });
  // 用户没有选择 Approve、而是填写计划反馈时，必须原样回传，不能误当成批准。
  assert.deepEqual(buildUserInputResponse(planParams, [['先补充测试步骤']]), {
    action: 'accept',
    content: { answer: '先补充测试步骤' },
  });
  // 普通 AskUserQuestion 仍提交展示 label，不受 Plan 映射影响。
  assert.deepEqual(buildUserInputResponse({ questions: [{ options: [{ label: '继续', value: 'continue' }] }] }, [['继续']]), {
    action: 'accept',
    content: { answer: '继续' },
  });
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

test('app-server 任务：Plan 审批按协议 value 回传，不再把 Approve 当反馈拒绝', async () => {
  const fake = createFakeRuntime();
  const requestsPath = path.join(fake.root, 'requests.jsonl');
  const previousRequests = process.env.FAKE_SESSION_REQUESTS;
  const previousPlan = process.env.FAKE_SESSION_PLAN_APPROVAL;
  process.env.FAKE_SESSION_REQUESTS = requestsPath;
  process.env.FAKE_SESSION_PLAN_APPROVAL = '1';
  try {
    const questions = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      permissionMode: 'plan',
      onSessionCreated: value => { controller = value; },
      onQuestionRequest: item => {
        questions.push(item);
        assert.equal(controller?.replyQuestion(item.id, [['Approve']]), true);
      },
    }));
    assert.equal(result.ok, true, result.error || '任务应成功');
    assert.equal(questions.length, 1);
    assert.equal(questions[0].questions[0].header, 'Plan');
    assert.equal(questions[0].questions[0].options[0].label, 'Approve');
    const requests = fs.readFileSync(requestsPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const createRequest = requests.find(item => item.method === 'session/create');
    assert.equal(createRequest.params.mode, 'plan');
    const response = requests.find(item => String(item.id) === 'question-1' && item.method === undefined);
    assert.deepEqual(response.result, { action: 'accept', content: { answer: 'approve' } });
  } finally {
    if (previousRequests === undefined) delete process.env.FAKE_SESSION_REQUESTS;
    else process.env.FAKE_SESSION_REQUESTS = previousRequests;
    if (previousPlan === undefined) delete process.env.FAKE_SESSION_PLAN_APPROVAL;
    else process.env.FAKE_SESSION_PLAN_APPROVAL = previousPlan;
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

test('app-server 多段正文缺少 text_start 时按消息 ID 自动补段', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_MULTI_TEXT;
  process.env.FAKE_SESSION_MULTI_TEXT = '1';
  try {
    const received = [];
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => received.push(event),
    }));
    assert.equal(result.ok, true, result.error || '多段正文任务应成功');
    const textEvents = received.filter(event => ['text_start', 'text', 'text_end'].includes(event.type));
    assert.deepEqual(
      textEvents.map(event => event.type),
      ['text_start', 'text', 'text_end', 'text_start', 'text'],
      `多段正文边界异常：${JSON.stringify(textEvents)}`,
    );
    assert.deepEqual(
      textEvents.filter(event => event.type === 'text').map(event => event.text),
      ['第一段', '第二段'],
    );
    // 最终回复以 session/read 的持久化消息为准，过程分段只保留前面的消息。
    assert.equal(result.output, '第二段');
    assert.equal(result.finalOutput, '第二段');
    assert.deepEqual(result.processSegments, ['第一段']);
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_MULTI_TEXT;
    else process.env.FAKE_SESSION_MULTI_TEXT = previous;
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

test('app-server 原生附件：按协议 schema（kind/filename/mimeType/dataBase64）传 session/send.attachments', async () => {
  const fake = createFakeRuntime();
  const requestsPath = path.join(fake.root, 'attachment-requests.jsonl');
  const previous = process.env.FAKE_SESSION_REQUESTS;
  process.env.FAKE_SESSION_REQUESTS = requestsPath;
  try {
    let controller = null;
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==';
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      attachments: [{
        name: 'dot.png',
        mime: 'image/png',
        size: 68,
        url: `data:image/png;base64,${base64}`,
      }],
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, true, result.error || '附件任务应成功');
    const messages = fs.readFileSync(requestsPath, 'utf8').trim().split(/\n/).map(line => JSON.parse(line));
    const send = messages.find(message => message.method === 'session/send');
    assert.equal(send?.params?.attachments?.length, 1);
    const attachment = send.params.attachments[0];
    // 协议 zcodePromptAttachmentSchema 是 { kind, filename, mimeType, sizeBytes?, dataBase64?, localPath? }；
    // 早期实现发的是 { type, content }，字段名不对会被 mapProtocolPromptAttachment 静默丢弃，
    // 表现为任务成功但模型回「没有收到图片」。
    assert.equal(attachment.kind, 'image');
    assert.equal(attachment.filename, 'dot.png');
    assert.equal(attachment.mimeType, 'image/png');
    assert.equal(attachment.dataBase64, base64, 'dataBase64 必须是裸 base64（上游自己拼 data: 前缀）');
    assert.equal(attachment.type, undefined, '不能残留旧的 type 字段');
    assert.equal(attachment.content, undefined, '不能残留旧的 content 字段');
    assert.equal(typeof attachment.sizeBytes, 'number');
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

test('app-server 分叉：响应 session/requestRuntimePreferences 反向请求', async () => {
  const fake = createFakeRuntime();
  const requestsPath = path.join(fake.root, 'fork-server-requests.jsonl');
  const previousRequests = process.env.FAKE_SESSION_REQUESTS;
  const previousFlag = process.env.FAKE_SESSION_FORK_SERVER_REQUEST;
  process.env.FAKE_SESSION_REQUESTS = requestsPath;
  process.env.FAKE_SESSION_FORK_SERVER_REQUEST = '1';
  try {
    const result = await runZcodeAppServerForkTask(taskOptions(fake, {
      resumeSessionId: 'sess-existing',
    }));
    assert.equal(result.ok, true, result.error || '分叉应成功');
    const requests = fs.readFileSync(requestsPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const response = requests.find(item => String(item.id) === 'fork-prefs-1' && item.method === undefined);
    assert.ok(response, '分叉连接必须响应 app-server 反向请求');
    assert.equal(response.result.nativeSearchEnhancementsEnabled, true);
    assert.equal(response.result.askUserQuestionAutoResolutionEnabled, false);
  } finally {
    if (previousRequests === undefined) delete process.env.FAKE_SESSION_REQUESTS;
    else process.env.FAKE_SESSION_REQUESTS = previousRequests;
    if (previousFlag === undefined) delete process.env.FAKE_SESSION_FORK_SERVER_REQUEST;
    else process.env.FAKE_SESSION_FORK_SERVER_REQUEST = previousFlag;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 分叉：resume 阶段取消能结束并返回 canceled', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SLOW_RESUME_MS;
  process.env.FAKE_SESSION_SLOW_RESUME_MS = '5000';
  try {
    let controller = null;
    let stopped = false;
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
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_SLOW_RESUME_MS;
    else process.env.FAKE_SESSION_SLOW_RESUME_MS = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});

test('app-server 任务：创建会话阶段取消能结束并返回 canceled', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SLOW_CREATE_MS;
  process.env.FAKE_SESSION_SLOW_CREATE_MS = '5000';
  try {
    let controller = null;
    let stopped = false;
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
    let permissionSeenAt = 0;
    let permissionExpiredAt = 0;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      permissionRequestTimeoutMs: 250,
      onPermissionRequest: () => { permissionSeenAt = Date.now(); },
      onPermissionExpired: item => {
        permissionExpiredAt = Date.now();
        expired.push(item);
      },
    }));
    assert.equal(result.ok, true, result.error || '任务应继续完成');
    assert.equal(expired.length, 1);
    assert.equal(expired[0].action, 'Bash');
    assert.ok(permissionSeenAt > 0 && permissionExpiredAt >= permissionSeenAt);
    assert.ok(permissionExpiredAt - permissionSeenAt < 2000, '权限超时拒绝不应等待整体任务超时');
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

test('app-server 任务：关闭失败后后台重试成功并执行 finalize，首次结果仍保留 stateRetained', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  let killCount = 0;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9201;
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
    const taskId = 'task-close-retry';
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      taskId,
      keepStateOnSuccess: false,
      closeRetryMs: 20,
      closeRetryMax: 3,
    }));
    assert.equal(result.appServerCloseFailed, true);
    assert.equal(result.stateRetained, true);
    const personalConfig = path.join(fake.stateRoot, 'tasks', taskId, 'config', 'provider_config.json');
    const taskState = path.join(fake.stateRoot, 'tasks', taskId);
    assert.equal(fs.existsSync(personalConfig), true, '关闭失败时保留明文配置');
    exitAllowed = true;
    // 后台重试成功：finalize 删除配置/owner/状态目录，但首次调用结果仍是 stateRetained。
    for (let attempt = 0; attempt < 200 && fs.existsSync(personalConfig); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(fs.existsSync(personalConfig), false);
    assert.equal(fs.existsSync(path.join(taskState, 'runtime-owner.json')), false);
    assert.equal(fs.existsSync(taskState), false);
    assert.equal(result.stateRetained, true);
    assert.ok(killCount >= 2);
  } finally {
    exitAllowed = true;
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('app-server 关闭耗尽时进程存活保留槽；显式 stop 成功后 finalize 并释放', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  const logs = [];
  let controller = null;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9301;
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
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-slot-1',
      keepStateOnSuccess: false,
      // 重试上限 0：立即进入耗尽态，不留下无限定时器。
      closeRetryMax: 0,
      logger: { warn: message => logs.push(String(message)), info() {}, error() {} },
      onSessionCreated: value => { controller = value; },
    }));
    assert.equal(first.appServerCloseFailed, true);
    assert.ok(logs.some(message => /后台关闭重试已达上限/.test(message)), '应记录重试耗尽');
    assert.ok(logs.some(message => /进程仍存活，保留并发槽/.test(message)), '进程未退出时不能释放槽');
    // 同一 stateRoot（相同 taskId）仍必须互斥，避免两个进程抢同一 sqlite。
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-slot-1' })), {
      code: 'AGENT_ZCODE_TASK_BUSY',
    });
    // closing 槽不再永久占满所有其他状态目录：不同 stateRoot 可以继续执行。
    exitAllowed = true;
    const differentState = await runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-slot-2' }));
    assert.equal(differentState.ok, true, differentState.error || '不同 stateRoot 不应被 closing 槽永久阻断');
    // 旧 closing 槽仍占用它自己的状态目录，直到进程确认退出。
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-slot-1' })), {
      code: 'AGENT_ZCODE_TASK_BUSY',
    });
    const taskState = path.join(fake.stateRoot, 'tasks', 'task-slot-1');
    const personalConfig = path.join(taskState, 'config', 'provider_config.json');
    assert.equal(fs.existsSync(personalConfig), true);
    // 进程退出后再显式 stop：成功关闭并执行 finalize，释放槽。
    await controller.stop();
    assert.equal(fs.existsSync(personalConfig), false, 'stop 成功后应执行 finalize');
    const third = await runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-slot-3' }));
    assert.equal(third.ok, true, third.error || 'finalize 后任务应可继续运行');
  } finally {
    exitAllowed = true;
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('关闭失败旧轮次归属跳过 finalize，但无其他活动会话时回收明文配置', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  let sessionOwner = 'old';
  let closedCalls = 0;
  let controller = null;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9701;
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
    const taskId = 'task-old-session';
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId,
      keepStateOnSuccess: false,
      closeRetryMax: 0,
      isSessionCurrent: () => sessionOwner === 'old',
      onSessionClosed: () => { closedCalls += 1; },
      onSessionCreated: value => { controller = value; },
    }));
    assert.equal(first.stateRetained, true);
    const taskState = path.join(fake.stateRoot, 'tasks', taskId);
    const personalConfig = path.join(taskState, 'config', 'provider_config.json');
    const ownerFile = path.join(taskState, 'runtime-owner.json');
    assert.equal(fs.existsSync(personalConfig), true);
    // 新 controller/轮次接管后，旧 close 记录成功关闭也不能执行完整 finalize（不删状态目录），
    // 但该 stateRoot 已无其他活动会话，旧轮次遗留的明文配置与 owner 必须安全回收。
    sessionOwner = 'new';
    exitAllowed = true;
    await controller.stop();
    assert.equal(closedCalls, 1, '进程已退出时必须通知任务层解除 appServerCloseFailed，而不是永久保留');
    assert.equal(fs.existsSync(personalConfig), false, '无其他活动会话时旧轮次明文配置必须回收');
    assert.equal(fs.existsSync(ownerFile), false, '无其他活动会话时旧轮次 owner 必须回收');
    // 槽已释放：同一 taskId 可以重新运行，不会被旧 closing 槽永久 BUSY。
    const second = await runZcodeAppServerTask(taskOptions(fake, { taskId }));
    assert.equal(second.ok, true, second.error || '旧轮次 settle 后应释放并发槽');
  } finally {
    exitAllowed = true;
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('归属不符但 stateRoot 仍有其他活动会话时保留明文配置与 owner', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  let sessionOwner = 'old';
  let closedCalls = 0;
  let controller = null;
  let sibling = null;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9702;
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
  const taskId = 'task-old-session-shared';
  const taskState = path.join(fake.stateRoot, 'tasks', taskId);
  const personalConfig = path.join(taskState, 'config', 'provider_config.json');
  const ownerFile = path.join(taskState, 'runtime-owner.json');
  try {
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId,
      keepStateOnSuccess: false,
      closeRetryMax: 0,
      isSessionCurrent: () => sessionOwner === 'old',
      onSessionClosed: () => { closedCalls += 1; },
      onSessionCreated: value => { controller = value; },
    }));
    assert.equal(first.stateRetained, true);
    assert.equal(fs.existsSync(personalConfig), true);
    // 分叉兄弟/CLI 回退仍在使用同一 stateRoot：归属不符也不能回收它的明文配置。
    sibling = registerZcodeStateSession({
      stateRoot: taskState,
      workspaceDir: fake.workspaceDir,
      kind: 'cli',
    });
    sessionOwner = 'new';
    exitAllowed = true;
    await controller.stop();
    assert.equal(closedCalls, 1);
    assert.equal(fs.existsSync(personalConfig), true, '其他活动会话仍在使用的明文配置不能删除');
    assert.equal(fs.existsSync(ownerFile), true, '其他活动会话仍在使用的 owner 不能删除');
  } finally {
    exitAllowed = true;
    unregisterZcodeStateSession(sibling);
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('关闭耗尽时进程确认退出才释放并发槽', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const logs = [];
  let killCount = 0;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9711;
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
      // 第一次 close 的 kill 不退出；耗尽时的强制 terminate（第二次 kill）才退出。
      if (killCount >= 2) {
        child.signalCode = signal;
        queueMicrotask(() => child.emit('exit', null, signal));
      }
      return true;
    };
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
  syncBuiltinESMExports();
  try {
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-exit-confirmed',
      closeRetryMax: 0,
      logger: { warn: message => logs.push(String(message)), info() {}, error() {} },
    }));
    assert.equal(first.appServerCloseFailed, true);
    assert.equal(first.stateRetained, false, '进程已确认退出并完成清理时不能宣称保留状态');
    assert.ok(logs.some(message => /进程已退出，已释放并发槽/.test(message)), '确认退出后才允许释放槽');
    const second = await runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-after-exit-confirmed' }));
    assert.equal(second.ok, true, second.error || '进程退出后应允许重建');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('关闭耗尽时进程仍存活保留 BUSY；退出后 acquire 清理残留槽', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const children = [];
  let exitAllowed = false;
  const logs = [];
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9721;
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
      if (exitAllowed) {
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
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-still-alive',
      keepStateOnSuccess: false,
      closeRetryMax: 0,
      logger: { warn: message => logs.push(String(message)), info() {}, error() {} },
    }));
    assert.equal(first.appServerCloseFailed, true);
    assert.ok(logs.some(message => /进程仍存活，保留并发槽/.test(message)));
    // 同 stateRoot 仍 BUSY；不同 stateRoot 不再被 closing 槽永久阻断。
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-still-alive' })), {
      code: 'AGENT_ZCODE_TASK_BUSY',
    });
    exitAllowed = true;
    const different = await runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-different-state' }));
    assert.equal(different.ok, true, different.error || '不同 stateRoot 应可运行');
    // 子进程已退出但 exit 事件丢失：acquire 前的兜底清理应 settle 残留记录并清理明文配置。
    const personalConfig = path.join(fake.stateRoot, 'tasks', 'task-still-alive', 'config', 'provider_config.json');
    assert.equal(fs.existsSync(personalConfig), true);
    children[0].exitCode = 0;
    const after = await runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-after-alive-exit' }));
    assert.equal(after.ok, true, after.error || '退出后应允许重建');
    assert.equal(fs.existsSync(personalConfig), false, '已退出的残留连接必须 settle/finalize，删除明文配置');
  } finally {
    exitAllowed = true;
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('flushRetainedAppServerCloses 有界等待并最终 finalize 残留连接', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9731;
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
    const taskId = 'task-flush-retained';
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId,
      keepStateOnSuccess: false,
      closeRetryMax: 0,
    }));
    assert.equal(first.appServerCloseFailed, true);
    const personalConfig = path.join(fake.stateRoot, 'tasks', taskId, 'config', 'provider_config.json');
    assert.equal(fs.existsSync(personalConfig), true);
    const timedOut = await flushRetainedAppServerCloses(100);
    assert.equal(timedOut.timeout, true);
    assert.ok(timedOut.pending >= 1);
    exitAllowed = true;
    const done = await flushRetainedAppServerCloses(3000);
    assert.equal(done.timeout, false);
    assert.equal(done.pending, 0);
    assert.equal(fs.existsSync(personalConfig), false, '最终关闭成功后应执行 finalize');
  } finally {
    exitAllowed = true;
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('app-server 任务：BUSY 前不写 provider_config/.env，占槽后早期错误释放槽', async t => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SLOW_CREATE_MS;
  process.env.FAKE_SESSION_SLOW_CREATE_MS = '3000';
  try {
    const secondWorkspace = path.join(fake.root, 'workspace-busy');
    fs.mkdirSync(secondWorkspace);
    let controller = null;
    const first = runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-busy-first',
      onSessionCreated: value => { controller = value; },
    }));
    for (let attempt = 0; attempt < 100 && !controller; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(controller, '第一个任务应已占槽');
    const secondId = 'task-busy-second';
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, {
      taskId: secondId,
      workspaceDir: secondWorkspace,
    })), { code: 'AGENT_ZCODE_TASK_BUSY' });
    // BUSY 必须发生在 buildBundledZcodeEnvironment/ensureWorkspaceEnvBlock 之前。
    assert.equal(fs.existsSync(path.join(fake.stateRoot, 'tasks', secondId)), false);
    assert.equal(fs.existsSync(path.join(secondWorkspace, '.env')), false);
    await controller.stop();
    await first;
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_SLOW_CREATE_MS;
    else process.env.FAKE_SESSION_SLOW_CREATE_MS = previous;
    await removeTestDir(fake.root);
  }
});

test('app-server 任务：onSessionClosed 抛错也会释放并发槽', async t => {
  const fake = createFakeRuntime();
  try {
    let firstController = null;
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-close-callback-throw',
      onSessionCreated: value => { firstController = value; },
      onPermissionRequest: item => firstController?.replyPermission(item.id, 'once'),
      onSessionClosed: () => { throw new Error('closed callback boom'); },
    })), /closed callback boom/);
    // 回调抛错不能把槽永久占住：后续任务必须能正常运行。
    let secondController = null;
    const second = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-after-callback-throw',
      onSessionCreated: value => { secondController = value; },
      onPermissionRequest: item => secondController?.replyPermission(item.id, 'once'),
    }));
    assert.equal(second.ok, true, second.error || '槽位应已释放');
  } finally {
    await removeTestDir(fake.root);
  }
});

test('app-server 分叉与普通任务共享并发槽', async t => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SLOW_RESUME_MS;
  process.env.FAKE_SESSION_SLOW_RESUME_MS = '3000';
  try {
    let controller = null;
    const fork = runZcodeAppServerForkTask(taskOptions(fake, {
      resumeSessionId: 'sess-existing',
      onSessionCreated: value => { controller = value; },
    }));
    for (let attempt = 0; attempt < 100 && !controller; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(controller, '分叉任务应已占用并发槽');
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-fork-busy' })), {
      code: 'AGENT_ZCODE_TASK_BUSY',
    });
    await controller.stop();
    const result = await fork;
    assert.equal(result.ok, false);
    assert.equal(result.canceled, true);
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_SLOW_RESUME_MS;
    else process.env.FAKE_SESSION_SLOW_RESUME_MS = previous;
    await removeTestDir(fake.root);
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

test('exit 钩子：已退出的子进程不对 -pid 发信号，避免 PID 复用误杀', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const signals = [];
  const childKills = [];
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const kill = t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); });
  t.after(() => {
    kill.mock.restore();
    Object.defineProperty(process, 'platform', platform);
  });
  // connection.exited=true：已经退出，禁止对可能被复用的 -pid 发信号。
  terminateRetainedAppServerConnection({
    exited: true,
    pid: 9401,
    child: { pid: 9401, exitCode: 0, signalCode: null, killed: false, kill: signal => childKills.push(signal) },
  });
  assert.deepEqual(signals, []);
  // connection.exited 未标记，但 child.exitCode 已非空，同样不能发组信号。
  terminateRetainedAppServerConnection({
    exited: false,
    pid: 9402,
    child: { pid: 9402, exitCode: 0, signalCode: null, killed: false, kill: signal => childKills.push(signal) },
  });
  assert.deepEqual(signals, []);
  // 存活子进程：POSIX 对进程组发 SIGTERM/SIGKILL。
  terminateRetainedAppServerConnection({
    exited: false,
    pid: 9403,
    child: { pid: 9403, exitCode: null, signalCode: null, killed: false, kill: signal => childKills.push(signal) },
  });
  assert.deepEqual(signals, [[-9403, 'SIGTERM'], [-9403, 'SIGKILL']]);
  // child.killed=true 只表示信号已发送，不代表进程已退出：仍必须对进程组发信号。
  terminateRetainedAppServerConnection({
    exited: false,
    pid: 9404,
    child: { pid: 9404, exitCode: null, signalCode: null, killed: true, kill: signal => childKills.push(signal) },
  });
  assert.deepEqual(signals, [
    [-9403, 'SIGTERM'],
    [-9403, 'SIGKILL'],
    [-9404, 'SIGTERM'],
    [-9404, 'SIGKILL'],
  ]);
});

test('exit 钩子 Windows 使用 taskkill /T 杀进程树', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const calls = [];
  const childKills = [];
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const spawn = t.mock.method(childProcess, 'spawnSync', (command, args) => {
    calls.push([command, ...args]);
    return { status: 0 };
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });
  terminateRetainedAppServerConnection({
    exited: false,
    pid: 9501,
    child: { pid: 9501, exitCode: null, signalCode: null, killed: false, kill: signal => childKills.push(signal) },
  });
  assert.deepEqual(calls, [['taskkill', '/PID', '9501', '/T', '/F']]);
  assert.deepEqual(childKills, [], 'taskkill 成功后不再重复 child.kill');
  // 组长已退出（即使刚退出）：Windows taskkill /PID 有 PID 复用误杀风险，明确不再调用。
  terminateRetainedAppServerConnection({
    exited: true,
    pid: 9502,
    child: {
      pid: 9502,
      exitCode: 0,
      signalCode: null,
      zcodeExitedAt: Date.now(),
      killed: false,
      kill: signal => childKills.push(signal),
    },
  });
  assert.deepEqual(calls, [['taskkill', '/PID', '9501', '/T', '/F']], '组长退出后不再按 PID taskkill');
});

test('进程组组长刚退出时 POSIX 仍补发组 SIGKILL；超过窗口后不再发', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const signals = [];
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const kill = t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); });
  t.after(() => {
    kill.mock.restore();
    Object.defineProperty(process, 'platform', platform);
  });
  // 组长已退出但仍在 10 秒窗口内：同组 MCP/工具子进程可能存活，补发组信号。
  terminateZcodeCliTaskSync({
    pid: 9801,
    exitCode: 0,
    signalCode: null,
    zcodeExitedAt: Date.now(),
    kill: () => {},
  });
  assert.deepEqual(signals, [[-9801, 'SIGKILL']]);
  terminateRetainedAppServerConnection({
    exited: true,
    pid: 9802,
    child: {
      pid: 9802,
      exitCode: 0,
      signalCode: null,
      zcodeExitedAt: Date.now(),
      kill: () => {},
    },
  });
  assert.deepEqual(signals, [[-9801, 'SIGKILL'], [-9802, 'SIGKILL']]);
  // 超过窗口：PID/组 ID 可能已被复用，绝不再发信号。
  signals.length = 0;
  terminateZcodeCliTaskSync({
    pid: 9803,
    exitCode: 0,
    signalCode: null,
    zcodeExitedAt: Date.now() - 60_000,
    kill: () => {},
  });
  terminateRetainedAppServerConnection({
    exited: true,
    pid: 9804,
    child: {
      pid: 9804,
      exitCode: 0,
      signalCode: null,
      zcodeExitedAt: Date.now() - 60_000,
      kill: () => {},
    },
  });
  assert.deepEqual(signals, [], '超出退出窗口后不得对可能复用的进程组发信号');
});

test('共享工作区阻断文件由创建者登记：创建者先结束不删，最后一个会话结束清理', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-workspace-blocks-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const envFile = path.join(workspaceDir, '.env');
  const mcpFile = path.join(workspaceDir, '.mcp.json');
  fs.writeFileSync(envFile, '# crystelf zcode runtime: 阻断 CLI 向上查找 .env\n', 'utf8');
  fs.writeFileSync(mcpFile, '{}\n', 'utf8');
  const creator = registerZcodeStateSession({
    stateRoot: path.join(root, 'state-a', 'tasks', 'task-a'),
    workspaceDir,
    kind: 'cli',
    workspaceBlocks: { env: true, mcp: true },
  });
  const sibling = registerZcodeStateSession({
    stateRoot: path.join(root, 'state-b', 'tasks', 'task-b'),
    workspaceDir,
    kind: 'app-server',
    // 后启动的会话看到文件已存在，不是创建者。
    workspaceBlocks: { env: false, mcp: false },
  });
  try {
    assert.equal(unregisterZcodeStateSession(creator), true);
    assert.equal(fs.existsSync(envFile), true, '创建者先结束、兄弟会话仍活跃时不能删除 .env');
    assert.equal(fs.existsSync(mcpFile), true, '创建者先结束、兄弟会话仍活跃时不能删除 .mcp.json');
    assert.equal(unregisterZcodeStateSession(sibling), true);
    assert.equal(fs.existsSync(envFile), false, '最后一个工作区会话结束应清理 .env');
    assert.equal(fs.existsSync(mcpFile), false, '最后一个工作区会话结束应清理 .mcp.json');
  } finally {
    unregisterZcodeStateSession(creator);
    unregisterZcodeStateSession(sibling);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('运行期间改写 .env/.mcp.json 时保留用户内容，未改写的仍清理', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-workspace-modified-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const envFile = path.join(workspaceDir, '.env');
  const mcpFile = path.join(workspaceDir, '.mcp.json');
  fs.writeFileSync(envFile, '# crystelf zcode runtime: 阻断 CLI 向上查找 .env\n', 'utf8');
  fs.writeFileSync(mcpFile, '{}\n', 'utf8');
  const creator = registerZcodeStateSession({
    stateRoot: path.join(root, 'state-a', 'tasks', 'task-a'),
    workspaceDir,
    kind: 'cli',
    workspaceBlocks: { env: true, mcp: true },
  });
  const sibling = registerZcodeStateSession({
    stateRoot: path.join(root, 'state-b', 'tasks', 'task-b'),
    workspaceDir,
    kind: 'app-server',
    workspaceBlocks: { env: false, mcp: false },
  });
  const userEnvContent = 'REAL_API_KEY=user-value\n';
  try {
    // 模拟运行期间用户/写档 Agent 把真实内容写进 .env；.mcp.json 保持运行时内容。
    fs.writeFileSync(envFile, userEnvContent, 'utf8');
    unregisterZcodeStateSession(creator);
    assert.equal(fs.existsSync(envFile), true, '兄弟会话活跃时 .env 必须保留');
    assert.equal(fs.existsSync(mcpFile), true, '兄弟会话活跃时 .mcp.json 必须保留');
    unregisterZcodeStateSession(sibling);
    assert.equal(fs.readFileSync(envFile, 'utf8'), userEnvContent, '被改写的 .env 不能删除用户内容');
    assert.equal(fs.existsSync(mcpFile), false, '未被改写的 .mcp.json 仍应清理');
  } finally {
    unregisterZcodeStateSession(creator);
    unregisterZcodeStateSession(sibling);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('两个阻断文件都被改写时最后会话结束仍保留', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-workspace-modified-both-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const envFile = path.join(workspaceDir, '.env');
  const mcpFile = path.join(workspaceDir, '.mcp.json');
  fs.writeFileSync(envFile, '# crystelf zcode runtime: 阻断 CLI 向上查找 .env\n', 'utf8');
  fs.writeFileSync(mcpFile, '{}\n', 'utf8');
  const session = registerZcodeStateSession({
    stateRoot: path.join(root, 'state', 'tasks', 'task'),
    workspaceDir,
    kind: 'cli',
    workspaceBlocks: { env: true, mcp: true },
  });
  const userEnvContent = 'USER_ENV=keep\n';
  const userMcpContent = '{"mcpServers":{"user":{"type":"stdio","command":"node"}}}\n';
  try {
    fs.writeFileSync(envFile, userEnvContent, 'utf8');
    fs.writeFileSync(mcpFile, userMcpContent, 'utf8');
    assert.equal(unregisterZcodeStateSession(session), true);
    assert.equal(fs.readFileSync(envFile, 'utf8'), userEnvContent);
    assert.equal(fs.readFileSync(mcpFile, 'utf8'), userMcpContent);
  } finally {
    unregisterZcodeStateSession(session);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('工作区阻断文件被删除后重建：接管新签名，最后一个会话清理新文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-workspace-rebuild-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const envFile = path.join(workspaceDir, '.env');
  const creator = registerZcodeStateSession({
    stateRoot: path.join(root, 'state-a', 'tasks', 'task-a'),
    workspaceDir,
    kind: 'cli',
    workspaceBlocks: { env: ensureWorkspaceEnvBlock(workspaceDir) },
  });
  let rebuilder = null;
  try {
    // 运行期间 .env 被外部删除，随后另一个会话重新创建（内容与首次不同）。
    fs.rmSync(envFile, { force: true });
    fs.writeFileSync(envFile, '# rebuilt by second session\n', 'utf8');
    rebuilder = registerZcodeStateSession({
      stateRoot: path.join(root, 'state-b', 'tasks', 'task-b'),
      workspaceDir,
      kind: 'app-server',
      workspaceBlocks: { env: true },
    });
    assert.equal(fs.existsSync(envFile), true);
    assert.equal(unregisterZcodeStateSession(creator), true);
    assert.equal(fs.existsSync(envFile), true, '重建会话仍活跃时不能删除 .env');
    // 登记签名必须已更新为重建内容，否则最后一个会话会拿旧哈希比对失败、永久残留。
    assert.equal(unregisterZcodeStateSession(rebuilder), true);
    assert.equal(fs.existsSync(envFile), false, '最后一个会话结束应清理重建后的 .env');
  } finally {
    unregisterZcodeStateSession(creator);
    unregisterZcodeStateSession(rebuilder);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('工作区阻断文件重建后被用户改写：最后一个会话结束保留用户内容', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-workspace-rebuild-modified-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const envFile = path.join(workspaceDir, '.env');
  const creator = registerZcodeStateSession({
    stateRoot: path.join(root, 'state-a', 'tasks', 'task-a'),
    workspaceDir,
    kind: 'cli',
    workspaceBlocks: { env: ensureWorkspaceEnvBlock(workspaceDir) },
  });
  let rebuilder = null;
  const userContent = 'USER_API_KEY=keep-after-rebuild\n';
  try {
    fs.rmSync(envFile, { force: true });
    fs.writeFileSync(envFile, '# rebuilt by second session\n', 'utf8');
    rebuilder = registerZcodeStateSession({
      stateRoot: path.join(root, 'state-b', 'tasks', 'task-b'),
      workspaceDir,
      kind: 'app-server',
      workspaceBlocks: { env: true },
    });
    // 重建之后用户/写档 Agent 又写入了真实配置：即使签名已接管也不能删除。
    fs.writeFileSync(envFile, userContent, 'utf8');
    unregisterZcodeStateSession(creator);
    assert.equal(unregisterZcodeStateSession(rebuilder), true);
    assert.equal(fs.readFileSync(envFile, 'utf8'), userContent, '被改写的重建文件不能删除用户内容');
  } finally {
    unregisterZcodeStateSession(creator);
    unregisterZcodeStateSession(rebuilder);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('app-server 任务运行期间改写 .env：收尾保留用户内容', async () => {
  const fake = createFakeRuntime();
  const envBlock = path.join(fake.workspaceDir, '.env');
  const userContent = 'USER_SECRET=1\n';
  let controller = null;
  try {
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-env-modified',
      keepStateOnSuccess: false,
      onSessionCreated: value => {
        controller = value;
        assert.equal(fs.existsSync(envBlock), true, '任务启动时应已创建阻断 .env');
        fs.writeFileSync(envBlock, userContent, 'utf8');
      },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, true, result.error || '任务应正常完成');
    assert.equal(fs.existsSync(envBlock), true, '被改写的 .env 不能在收尾时删除');
    assert.equal(fs.readFileSync(envBlock, 'utf8'), userContent);
  } finally {
    await removeTestDir(fake.root);
  }
});

test('工作区原有 .env/.mcp.json 不登记也不删除', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-zcode-workspace-preserve-'));
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const envFile = path.join(workspaceDir, '.env');
  const mcpFile = path.join(workspaceDir, '.mcp.json');
  const envContent = 'USER_ENV=keep-me\n';
  const mcpContent = '{"mcpServers":{"user":{}}}\n';
  fs.writeFileSync(envFile, envContent, 'utf8');
  fs.writeFileSync(mcpFile, mcpContent, 'utf8');
  // 已有 .env 时 ensureWorkspaceEnvBlock 返回 false，注册表不会把它登记成“我们的”。
  assert.equal(ensureWorkspaceEnvBlock(workspaceDir), false);
  const session = registerZcodeStateSession({
    stateRoot: path.join(root, 'state', 'tasks', 'task'),
    workspaceDir,
    kind: 'cli',
    workspaceBlocks: { env: ensureWorkspaceEnvBlock(workspaceDir), mcp: false },
  });
  try {
    assert.equal(unregisterZcodeStateSession(session), true);
    assert.equal(fs.readFileSync(envFile, 'utf8'), envContent);
    assert.equal(fs.readFileSync(mcpFile, 'utf8'), mcpContent);
  } finally {
    unregisterZcodeStateSession(session);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('app-server 同一 stateRoot 在 maxConcurrent>=2 时也必须 BUSY，不同 stateRoot 可并发', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_SLOW_CREATE_MS;
  process.env.FAKE_SESSION_SLOW_CREATE_MS = '2500';
  try {
    let controller = null;
    let otherController = null;
    const first = runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-shared-state-root',
      maxConcurrent: 2,
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    for (let attempt = 0; attempt < 100 && !controller; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(controller, '首个任务应已占槽');
    // 相同 taskId => 相同 stateRoot：maxConcurrent=2 也必须互斥（避免 sqlite 双进程）。
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-shared-state-root',
      maxConcurrent: 2,
    })), { code: 'AGENT_ZCODE_TASK_BUSY' });
    // 不同 stateRoot 仍可并发到上限。
    const other = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-other-state-root',
      maxConcurrent: 2,
      onSessionCreated: value => { otherController = value; },
      onPermissionRequest: item => otherController?.replyPermission(item.id, 'once'),
    }));
    assert.equal(other.ok, true, other.error || '不同 stateRoot 应允许并发');
    await controller.stop();
    await first;
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_SLOW_CREATE_MS;
    else process.env.FAKE_SESSION_SLOW_CREATE_MS = previous;
    await removeTestDir(fake.root);
  }
});

test('关闭重试耗尽后进程自行退出，exit 监听必须 settle/finalize 并清理临时配置', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  let firstChild = null;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9601;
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
      if (exitAllowed) {
        queueMicrotask(() => {
          child.signalCode = signal;
          child.emit('exit', null, signal);
        });
      }
      return true;
    };
    if (!firstChild) firstChild = child;
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 1 }));
  syncBuiltinESMExports();
  try {
    const taskId = 'task-late-exit';
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId,
      keepStateOnSuccess: false,
      closeRetryMax: 0,
    }));
    assert.equal(first.appServerCloseFailed, true);
    const taskState = path.join(fake.stateRoot, 'tasks', taskId);
    const personalConfig = path.join(taskState, 'config', 'provider_config.json');
    const ownerFile = path.join(taskState, 'runtime-owner.json');
    assert.equal(fs.existsSync(personalConfig), true);
    // 关闭重试已耗尽，但进程随后自行退出：exit 监听必须执行 finalize（而不是只释放槽）。
    firstChild.signalCode = 'SIGKILL';
    firstChild.emit('exit', null, 'SIGKILL');
    assert.equal(fs.existsSync(personalConfig), false, '进程退出后必须删除明文配置');
    assert.equal(fs.existsSync(ownerFile), false, '进程退出后必须清理 owner 标记');
    // 槽已释放：同一 taskId 可以重新运行。
    exitAllowed = true;
    const second = await runZcodeAppServerTask(taskOptions(fake, { taskId }));
    assert.equal(second.ok, true, second.error || '退出后应允许同 taskId 重建');
  } finally {
    exitAllowed = true;
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('迟到 finalize 不删除其他活动会话共享的 stateRoot 配置', async t => {
  const fake = createFakeRuntime();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitAllowed = false;
  let controller = null;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 9611;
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
  const taskId = 'task-shared-late-finalize';
  const taskState = path.join(fake.stateRoot, 'tasks', taskId);
  const personalConfig = path.join(taskState, 'config', 'provider_config.json');
  const ownerFile = path.join(taskState, 'runtime-owner.json');
  const envBlock = path.join(fake.workspaceDir, '.env');
  let sibling = null;
  try {
    const first = await runZcodeAppServerTask(taskOptions(fake, {
      taskId,
      keepStateOnSuccess: false,
      closeRetryMax: 0,
      onSessionCreated: value => { controller = value; },
    }));
    assert.equal(first.appServerCloseFailed, true);
    assert.equal(fs.existsSync(personalConfig), true);
    // 模拟 CLI 回退/分叉兄弟仍在同一 stateRoot 上运行。
    sibling = registerZcodeStateSession({
      stateRoot: taskState,
      workspaceDir: fake.workspaceDir,
      kind: 'cli',
    });
    exitAllowed = true;
    await controller.stop();
    assert.equal(fs.existsSync(personalConfig), true, '共享 stateRoot 的明文配置不能被迟到 finalize 删除');
    assert.equal(fs.existsSync(ownerFile), true, '共享 stateRoot 的 owner 不能被迟到 finalize 删除');
    assert.equal(fs.existsSync(envBlock), true, '仍被其他会话使用的工作区 .env 不能被删除');
  } finally {
    exitAllowed = true;
    unregisterZcodeStateSession(sibling);
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDir(fake.root);
  }
});

test('app-server onSessionCreated 抛错时清理临时配置/.env 并释放槽', async () => {
  const fake = createFakeRuntime();
  let controller = null;
  try {
    await assert.rejects(runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-created-throw',
      onSessionCreated: () => { throw new Error('created boom'); },
    })), /created boom/);
    const taskState = path.join(fake.stateRoot, 'tasks', 'task-created-throw');
    assert.equal(fs.existsSync(path.join(taskState, 'config', 'provider_config.json')), false);
    assert.equal(fs.existsSync(path.join(taskState, 'runtime-owner.json')), false);
    assert.equal(fs.existsSync(path.join(fake.workspaceDir, '.env')), false);
    const second = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-after-created-throw',
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(second.ok, true, second.error || '回调抛错后槽位必须释放');
  } finally {
    await removeTestDir(fake.root);
  }
});

test('app-server spawn 同步抛错时清理临时配置/.env 并释放槽', async t => {
  const fake = createFakeRuntime();
  let controller = null;
  const spawnMock = t.mock.method(childProcess, 'spawn', (_command, _args, options) => {
    assertRuntimeOwnerEnv(options.env);
    throw new Error('spawn boom');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      runZcodeAppServerTask(taskOptions(fake, { taskId: 'task-spawn-throw' })),
      /spawn boom/,
    );
  } finally {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
  }
  try {
    const taskState = path.join(fake.stateRoot, 'tasks', 'task-spawn-throw');
    assert.equal(fs.existsSync(path.join(taskState, 'config', 'provider_config.json')), false);
    assert.equal(fs.existsSync(path.join(taskState, 'runtime-owner.json')), false);
    assert.equal(fs.existsSync(path.join(fake.workspaceDir, '.env')), false);
    const second = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-after-spawn-throw',
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(second.ok, true, second.error || 'spawn 失败后槽位必须释放');
  } finally {
    await removeTestDir(fake.root);
  }
});

test('app-server 分叉 spawn 同步抛错时也清理临时配置并释放槽', async t => {
  const fake = createFakeRuntime();
  let controller = null;
  const spawnMock = t.mock.method(childProcess, 'spawn', (_command, _args, options) => {
    assertRuntimeOwnerEnv(options.env);
    throw new Error('fork spawn boom');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      runZcodeAppServerForkTask(taskOptions(fake, {
        taskId: 'task-fork-spawn-throw',
        resumeSessionId: 'sess-existing',
      })),
      /fork spawn boom/,
    );
  } finally {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
  }
  try {
    const taskState = path.join(fake.stateRoot, 'tasks', 'task-fork-spawn-throw');
    assert.equal(fs.existsSync(path.join(taskState, 'config', 'provider_config.json')), false);
    assert.equal(fs.existsSync(path.join(taskState, 'runtime-owner.json')), false);
    assert.equal(fs.existsSync(path.join(fake.workspaceDir, '.env')), false);
    const second = await runZcodeAppServerTask(taskOptions(fake, {
      taskId: 'task-after-fork-spawn-throw',
      onSessionCreated: value => { controller = value; },
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(second.ok, true, second.error || '分叉 spawn 失败后槽位必须释放');
  } finally {
    await removeTestDir(fake.root);
  }
});

test('CLI 构建阶段写 AGENTS.md 失败时清理 provider_config/owner', async t => {
  const fake = createFakeRuntime();
  const taskId = 'cli-build-agents-fail';
  const originalWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function writeFileSyncMock(file, ...rest) {
    if (String(file).endsWith(path.join('.zcode', 'AGENTS.md'))) {
      throw new Error('agents write boom');
    }
    return originalWrite.call(fs, file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      runZcodeTask(taskOptions(fake, {
        taskId,
        prompt: '测试任务',
        zcodeInstructions: '自定义指令',
      })),
      /agents write boom/,
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  try {
    const taskState = path.join(fake.stateRoot, 'tasks', taskId);
    assert.equal(
      fs.existsSync(path.join(taskState, 'config', 'provider_config.json')),
      false,
      '构建中途失败必须删除已写入的明文 provider 配置',
    );
    assert.equal(fs.existsSync(path.join(taskState, 'runtime-owner.json')), false);
    assert.equal(fs.existsSync(path.join(fake.workspaceDir, '.env')), false);
  } finally {
    await removeTestDir(fake.root);
  }
});

test('CLI 构建阶段写 .mcp.json 失败时清理本次创建的 .env 与明文配置', async t => {
  const fake = createFakeRuntime();
  const taskId = 'cli-build-mcp-fail';
  const originalWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function writeFileSyncMock(file, ...rest) {
    if (String(file).endsWith('.mcp.json')) throw new Error('mcp write boom');
    return originalWrite.call(fs, file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      runZcodeTask(taskOptions(fake, {
        taskId,
        prompt: '测试任务',
        zcodeMcpServers: JSON.stringify({ mcpServers: { demo: { command: 'node', args: [] } } }),
      })),
      /mcp write boom/,
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  try {
    const taskState = path.join(fake.stateRoot, 'tasks', taskId);
    assert.equal(fs.existsSync(path.join(taskState, 'config', 'provider_config.json')), false);
    assert.equal(fs.existsSync(path.join(taskState, 'runtime-owner.json')), false);
    assert.equal(fs.existsSync(path.join(fake.workspaceDir, '.env')), false, '失败兜底必须清理本次创建且未改写的 .env');
    assert.equal(fs.existsSync(path.join(fake.workspaceDir, '.mcp.json')), false);
  } finally {
    await removeTestDir(fake.root);
  }
});

test('能力探测登记短生命周期工作区会话：任务收尾不删探测使用的 .env，探测结束注销', async () => {
  const fake = createFakeCapabilityRuntime();
  const previous = process.env.FAKE_CAPABILITY_HOLD;
  process.env.FAKE_CAPABILITY_HOLD = '1';
  const envFile = path.join(fake.workspaceDir, '.env');
  fs.writeFileSync(envFile, '# crystelf zcode runtime: 阻断 CLI 向上查找 .env\n', 'utf8');
  const taskSession = registerZcodeStateSession({
    stateRoot: path.join(fake.root, 'task-state'),
    workspaceDir: fake.workspaceDir,
    kind: 'cli',
    workspaceBlocks: { env: true },
  });
  let probing = null;
  try {
    probing = listBundledZcodeCapabilities({
      runtimeRoot: fake.runtimeRoot,
      stateRoot: path.join(fake.root, 'probe-state'),
      workspaceDir: fake.workspaceDir,
      totalTimeoutMs: 15000,
      timeoutMs: 8000,
    });
    // 等 skills 探测真正启动后再结束任务会话，复现“探测与最后任务收尾并发”。
    let started = '';
    for (let attempt = 0; attempt < 150; attempt += 1) {
      started = fs.existsSync(fake.startedFile) ? fs.readFileSync(fake.startedFile, 'utf8') : '';
      if (started.includes('skills')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.match(started, /skills/, '能力探测应已启动');
    assert.equal(unregisterZcodeStateSession(taskSession), true);
    assert.equal(fs.existsSync(envFile), true, '探测仍在运行，最后一个任务收尾不能删除 .env');
    fs.writeFileSync(fake.releaseFile, 'go');
    const result = await probing;
    assert.equal(result.failed.skills, false, JSON.stringify(result.diagnostics || []));
    assert.equal(result.failed.commands, false, JSON.stringify(result.diagnostics || []));
    assert.equal(result.skills[0]?.name, 'probe-skill');
    assert.equal(result.commands[0]?.name, 'probe-command');
    // 探测结束立即注销：它是最后一个工作区会话，登记过的阻断文件按内容哈希清理。
    assert.equal(fs.existsSync(envFile), false, '探测结束应注销并让最后会话清理 .env');
  } finally {
    if (previous === undefined) delete process.env.FAKE_CAPABILITY_HOLD;
    else process.env.FAKE_CAPABILITY_HOLD = previous;
    unregisterZcodeStateSession(taskSession);
    if (probing) await probing.catch(() => {});
    await removeTestDir(fake.root);
  }
});

test('app-server 运行中周期性推送实时上下文占用（不是只在收尾给一次）', async () => {
  const fake = createFakeRuntime();
  const previousMode = process.env.FAKE_SESSION_LIVE_CONTEXT;
  const previousStep = process.env.FAKE_SESSION_LIVE_CONTEXT_STEP_MS;
  process.env.FAKE_SESSION_LIVE_CONTEXT = '1';
  process.env.FAKE_SESSION_LIVE_CONTEXT_STEP_MS = '400';
  try {
    const events = [];
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => events.push(event),
      timeoutMs: 30000,
    }));
    const contextEvents = events.filter(event => event?.type === 'context_usage');
    // 任务运行约 1.6 秒，5 秒轮询间隔下至少应推到 1 条；0 条说明实时回读没生效
    assert.ok(contextEvents.length >= 1, `运行中应至少推送 1 条上下文占用，实际 ${contextEvents.length} 条`);
    const usages = contextEvents.map(event => Number(event.contextUsed) || 0);
    assert.ok(usages.every(value => value > 0), '推送的占用必须是正值，不能把未知当 0 推上去');
    // projection 每次回读都上涨：推送值必须严格递增，否则说明读到的是陈旧快照
    for (let index = 1; index < usages.length; index += 1) {
      assert.ok(usages[index] > usages[index - 1], `占用应递增，实际 ${usages.join(' → ')}`);
    }
    assert.equal(Number(contextEvents[0].contextWindow), 200000, '窗口值应随 projection 一起带出');
    // 收尾仍以 finalRead 为准：最终结果里的占用不能小于运行中推送过的最大值
    assert.ok(Number(result.contextUsed || 0) >= Math.max(...usages), '收尾值不应小于运行中推送值');
    assert.equal(result.ok, true);
  } finally {
    if (previousMode === undefined) delete process.env.FAKE_SESSION_LIVE_CONTEXT;
    else process.env.FAKE_SESSION_LIVE_CONTEXT = previousMode;
    if (previousStep === undefined) delete process.env.FAKE_SESSION_LIVE_CONTEXT_STEP_MS;
    else process.env.FAKE_SESSION_LIVE_CONTEXT_STEP_MS = previousStep;
    await removeTestDir(fake.root);
  }
});

// ── 失败原因要能定位：事件流里的 turn.failed 常只有通用文案 ──────────────────
test('app-server 任务：turn.failed 的真实原因（underlyingErrorMessage/detail）进入错误文案', async () => {
  const fake = createFakeRuntime();
  const previous = process.env.FAKE_SESSION_TURN_FAILED;
  process.env.FAKE_SESSION_TURN_FAILED = JSON.stringify({
    type: 'ProviderNotConfigured',
    message: 'Provider authentication failed.',
    code: 'provider_not_configured',
    underlyingErrorMessage: 'Invalid token',
    underlyingErrorDetail: '401 Unauthorized',
    attribution: { source: 'provider' },
  });
  try {
    const events = [];
    let controller = null;
    const result = await runZcodeAppServerTask(taskOptions(fake, {
      onEvent: event => events.push(event),
      onSessionCreated: value => { controller = value; },
      // 假运行时会先发权限请求：不应答会一直等到任务超时，测不到 turn.failed
      onPermissionRequest: item => controller?.replyPermission(item.id, 'once'),
    }));
    assert.equal(result.ok, false, '鉴权失败必须是失败任务');
    const text = String(result.error || '');
    assert.match(text, /Invalid token/, '错误文案必须含真实原因，而不是只剩通用文案');
    assert.doesNotMatch(text, /^Provider authentication failed\.$/, '不能只回通用文案');
    assert.match(String(result.upstreamError || ''), /Invalid token/);
    assert.match(String(result.upstreamErrorDetail || ''), /401 Unauthorized/, '底层细节要落到 upstreamErrorDetail');
    const warn = events.find(event => event.type === 'warn' || event.type === 'error');
    assert.ok(warn, '实时界面也要收到失败事件');
    assert.match(String(warn.message || ''), /Invalid token/, '实时事件同样要带真实原因');
  } finally {
    if (previous === undefined) delete process.env.FAKE_SESSION_TURN_FAILED;
    else process.env.FAKE_SESSION_TURN_FAILED = previous;
    fs.rmSync(fake.root, { recursive: true, force: true });
  }
});
