'use strict';

// Run from any directory with:
// node <repository>/scripts/check-agent-workbench-refresh.cjs
// Reads only the source files below; never imports project modules, opens a
// browser, reads runtime configuration, makes network requests, or writes files.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test, after } = require('node:test');

const root = path.resolve(__dirname, '..');
const frontendPath = path.join(root, 'lib/webConsole/public/agent-workbench.js');
const backendPath = path.join(root, 'lib/webConsole/agentWorkbenchConsole.js');
const frontend = fs.readFileSync(frontendPath, 'utf8');
const backend = fs.readFileSync(backendPath, 'utf8');

function extract(source, filename, start, end) {
  const startAt = source.indexOf(start);
  assert(startAt >= 0, `Missing source boundary: ${start}`);
  assert.equal(source.indexOf(start, startAt + start.length), -1, `Ambiguous boundary: ${start}`);
  const endAt = source.indexOf(end, startAt + start.length);
  assert(endAt > startAt, `Missing end boundary: ${end}`);
  return {
    filename,
    lineOffset: source.slice(0, startAt).split('\n').length - 1,
    code: source.slice(startAt, endAt).trimEnd(),
  };
}

const stateBlock = extract(frontend, frontendPath, 'const agentWorkbenchState = {', 'const agentContextCollapsedStorageKey');
const frontendFunctions = [
  ['function setStatus(', 'function setButtonBusy('],
  ['function setButtonBusy(', 'function setSlashCommandBusy('],
  ['function getSelectedTask(', 'function normalizeAgentOutput('],
  ['function normalizeLiveOutputSegments(', 'function renderLiveStepBubbles('],
  ['function getConversationNodePath(', 'function renderNativeMessageActions('],
  ['function renderSelectedTask(', 'function renderTasks('],
  ['function renderPayload(', 'function setMobilePanel('],
  ['function buildAgentRefreshQuery(', 'function readSettingsDraft('],
  ['function nativeScope(', 'async function loadOpenCodeRuntimes('],
  ['function setStreamConnectionState(', '// TODO 报告卡锚点'],
  ['function resolveQuestionAnswers(', 'async function answerPendingQuestionsByText('],
  ['function agentCanWrite(', 'const agentWorkbenchState = {'],
  ['function updateRunState(', 'function renderPayload('],
].map(([start, end]) => extract(frontend, frontendPath, start, end));
const backendFunctions = [
  ['function getTaskElapsedMs(', 'function serializeAgentMessage('],
  ['function serializeAgentMessage(', '// OpenCode Todo'],
  ['function normalizeTodoItems(', '// 任务基线'],
  ['function serializeGitBaseline(', 'function serializeTask('],
  ['function serializeTask(', 'export function createAgentWorkbenchConsole('],
  ['  function collectTasks(', '  function buildUsageStats('],
].map(([start, end]) => extract(backend, backendPath, start, end));

// These helpers are unrelated to refresh ordering. Their substitutes accept
// only synthetic data. Serialization, selection and rendering remain real.
const backendSupport = {
  getTaskListLimitMax: () => 200,
  estimateAgentUsageCost: () => null,
  clampInteger(value, fallback, min, max) {
    const parsed = Number.parseInt(value, 10);
    return Math.min(max, Math.max(min, Number.isFinite(parsed) ? parsed : fallback));
  },
  normalizeSingleLine: (value = '', limit = 160) => String(value).replace(/[\r\n]+/g, ' ').trim().slice(0, limit),
  normalizeOpenCodeMessageId: (value = '') => String(value),
  normalizeModelVariant: (value = '') => String(value),
  normalizeAgentPriority: (value = '') => value || 'normal',
  normalizeAgentDelivery: (value = '') => value || 'steer',
  redactAgentText: (value = '') => String(value),
  // 上下文窗口查表依赖运行时模型库缓存，刷新顺序测试不涉及该行为，直接返回记录值
  resolveTaskContextLimit: (task = {}) => Math.max(0, Number(task?.contextLimit || 0)),
  // ZCode 会话新增的序列化字段与刷新顺序无关；给出同形状的轻量替身，
  // 避免 VM 沙箱因为缺少模块级辅助函数而把任务列表整体打成空。
  normalizeZcodeSessionUsage: value => (value && typeof value === 'object' ? value : null),
  normalizeIsoTimestamp: value => (value ? String(value) : ''),
  normalizeZcodeWorkflowRuns: value => (Array.isArray(value) ? value : []),
  normalizeZcodeGoal: value => (value && typeof value === 'object' ? value : null),
  normalizeZcodeCheckpointList: value => (Array.isArray(value) ? value : []),
  normalizeUsageReported: value => (value && typeof value === 'object' ? value : undefined),
  // 消息分片加载在刷新顺序测试里没有真实磁盘，按已加载/空消息处理
  ensureTaskMessagesLoaded: task => {
    if (task?.messagesLoaded === false && typeof task._loadMessages === 'function') task._loadMessages();
    return Array.isArray(task?.messages) ? task.messages : [];
  },
};
const constants = {};
for (const name of ['AGENT_TASK_STORE_DEFAULT', 'AGENT_ARCHIVED_STORE_DEFAULT', 'AGENT_TASK_STORE_MIN', 'AGENT_TASK_STORE_MAX', 'AGENT_TASK_LIST_DEFAULT', 'AGENT_MESSAGE_LIMIT', 'AGENT_MESSAGE_TOOL_LIMIT', 'AGENT_EVENT_LIMIT', 'AGENT_PERMISSION_LIMIT', 'AGENT_QUESTION_LIMIT', 'AGENT_ATTACHMENT_LIMIT', 'AGENT_FOLLOW_UP_LIMIT', 'AGENT_SEARCH_MESSAGE_SCAN_LIMIT']) {
  const match = backend.match(new RegExp(`^const ${name} = (\\d+);`, 'm'));
  assert(match, `Missing numeric constant: ${name}`);
  constants[name] = Number(match[1]);
}

function fixtureTask(id, overrides = {}) {
  const createdAt = `2026-10-15T${String(20 - id.charCodeAt(0) + 65).padStart(2, '0')}:00:00Z`;
  return {
    id, title: `Task ${id} searchable-${id}`, prompt: `${id} QUESTION`,
    providerId: 'zcode', providerLabel: 'ZCode', zcodeSessionId: `session-${id}`,
    workspaceId: 'fixture', workspaceLabel: 'Synthetic workspace',
    agent: 'plan', mode: 'analyze', status: 'success',
    createdAt, updatedAt: createdAt, startedAt: createdAt, finishedAt: createdAt,
    outputText: `${id} ANSWER`, stderrText: `${id} STDERR`,
    diffText: `${id} DIFF`, events: [{ message: `${id} EVENT` }],
    messages: [
      { id: `${id}-user`, role: 'user', content: `${id} QUESTION`, createdAt },
      { id: `${id}-assistant`, role: 'assistant', content: `${id} ANSWER`, createdAt, status: 'success' },
    ],
    ...overrides,
  };
}

function element() {
  const classes = new Set();
  return {
    innerHTML: '', textContent: '', title: '', className: '', value: '',
    disabled: false, checked: false, options: [], dataset: {},
    setAttribute() {}, querySelector: () => null, contains: () => false,
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle(name, force) {
        const active = force === undefined ? !classes.has(name) : Boolean(force);
        if (active) classes.add(name);
        else classes.delete(name);
        return active;
      },
    },
  };
}

function runBlock(context, block, suffix = '') {
  new vm.Script(`${block.code}\n${suffix}`, {
    filename: block.filename, lineOffset: block.lineOffset,
  }).runInContext(context, { timeout: 1000 });
}

function harness({ search = '?task=A', taskItems = null, synchronousFetchError = null } = {}) {
  const tasks = new Map((taskItems || [
    fixtureTask('A'), fixtureTask('B'), fixtureTask('C'), fixtureTask('D', { archived: true }),
  ]).map(task => [task.id, task]));
  const elements = new Map();
  const requests = [];
  const rendered = [];
  const buttons = [];
  const statuses = [];
  const calls = [];
  let clock = 1000;
  class FixtureDate extends Date {
    static now() { return clock; }
  }
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
  const context = vm.createContext({
    ...backendSupport, ...constants, tasks, URLSearchParams, Date: FixtureDate,
    location: { search }, getElement, escapeHtml,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    window: { getSelection: () => null, setTimeout, clearTimeout },
    document: { activeElement: null, querySelectorAll: () => [], addEventListener: () => {} },
    CSS: { escape: value => String(value) },
    agentFetchJson: (url, init) => context.fetchJson(url, init),
    agentPostJson: (url, payload, init) => context.postJson(url, payload, init),
    webConsoleAlert: async () => {},
    webConsoleConfirm: async () => true,
    // Presentation and unrelated settings panels are inert; no browser exists.
    applySettings() {}, renderSummary() {}, renderProviders() {}, renderStorageWarnings() {},
    renderZcodeSettingHint() {}, renderWorkspaces() {}, renderTasks() {},
    renderContext() {}, updateModelVariantOptions() {}, getSelectedWorkspaceTask: () => context.getSelectedTask(context.__state.payload || {}),
    closeNativeCenter() {}, closeZcodeSessionDialog() {}, setTimeout, clearTimeout,
    getStatusMeta: status => ({ label: status || 'none', tone: 'neutral' }),
    isFullAccessMode: mode => mode === 'full',
    isWriteMode: mode => mode === 'build' || mode === 'full',
    getModeLabel: mode => mode, getVariantLabel: value => value,
    formatDuration: value => String(value || 0), formatTime: value => String(value || ''),
    buildTaskMetaText: () => '',
    updateThinkingBar() {}, captureConversationDetails: () => ({}),
    restoreConversationDetails() {}, upgradeMermaidCodeBlocks() {},
    applyContentSearchHighlights() {}, scrollConversationToBottom() {},
    updateConversationFollowButton() {}, loadTodoAnchors: () => new Map(),
    renderPlanConfirmCard: () => '', renderAssistantArtifacts: () => '',
    renderInlineToolImages: () => '', renderFileChangesCard: () => '',
    renderZcodeGoalBanner: () => '', renderWorkflowCard: () => '', isZcodeTaskBusy: () => false,
    renderZcodeSessionDialog: () => '', renderZcodeGoalBannerActions: () => '',
    refreshZcodeSessionStateFromServer: () => Promise.resolve(false),
    renderNativeMessageActions: () => '', renderMessageAttachments: () => '',
    formatAgentMarkdown: escapeHtml, normalizeAgentOutput: value => String(value || ''),
    countLiveFollowUps: () => 0,
    fetchJson(url) {
      if (synchronousFetchError) throw synchronousFetchError;
      const query = new URL(url, 'https://fixture.invalid').searchParams;
      // A snapshot made at request time, so late responses remain genuinely old.
      const packet = { success: true, data: {
        generatedAt: '2026-10-15T20:00:00Z',
        tasks: context.listTasks({
          limit: 30, taskId: query.get('task') || '', query: query.get('q') || '',
          includeArchived: query.get('archived') === '1',
        }),
      } };
      let resolve;
      let reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      const request = {
        url, query, packet, settled: false,
        resolve(value = packet) {
          assert.equal(request.settled, false, 'Request already settled');
          request.settled = true;
          resolve(value);
        },
        reject(error) {
          assert.equal(request.settled, false, 'Request already settled');
          request.settled = true;
          reject(error);
        },
      };
      requests.push(request);
      return promise;
    },
    // 会话库刷新走 POST，但刷新顺序测试不关心它；返回失败让调用方自行兜底，
    // 不能同步抛错，否则会打断 renderSelectedTask。
    postJson: async () => { throw new Error('postJson is not used in refresh ordering tests'); },
  });
  runBlock(context, stateBlock, 'globalThis.__state = agentWorkbenchState;');
  for (const block of [...frontendFunctions, ...backendFunctions]) runBlock(context, block);
  const state = context.__state;
  const actualRender = context.renderPayload;
  context.renderPayload = packet => {
    actualRender(packet);
    rendered.push({ packet, selected: state.selectedTaskId, html: getElement('agent-output').innerHTML });
  };
  const actualButton = context.setButtonBusy;
  context.setButtonBusy = (...args) => {
    actualButton(...args);
    buttons.push({ id: args[0], busy: args[1], text: getElement(args[0]).textContent });
  };
  const actualStatus = context.setStatus;
  context.setStatus = (...args) => { actualStatus(...args); statuses.push({ text: args[0], tone: args[1] }); };

  return {
    context, state, tasks, requests, rendered, buttons, statuses, calls, getElement,
    setTime(value) { clock = value; },
    prime(id = 'A') {
      state.selectedTaskId = id;
      state.payload = { tasks: context.listTasks({ limit: 30, taskId: id }) };
      context.renderSelectedTask(state.payload);
    },
    select(id) {
      state.selectedTaskId = id;
      state.newSession = false;
      state.formTaskId = '';
      if (state.payload) context.renderSelectedTask(state.payload);
    },
    refresh(options = { quiet: true }) {
      const call = { outcome: null, promise: context.refreshAgentWorkbench(options) };
      // Observe rejection immediately, including joiners, to avoid unhandled rejections.
      call.done = call.promise.then(value => {
        call.outcome = { status: 'fulfilled', value };
        return call.outcome;
      }, reason => {
        call.outcome = { status: 'rejected', reason };
        return call.outcome;
      });
      calls.push(call);
      return call;
    },
    assertClean() {
      assert.equal(state.refreshing, false, 'refreshing must clear');
      assert.equal(state.refreshPromise, null, 'refreshPromise must clear');
      assert.equal(state.refreshPending, null, 'refreshPending must clear');
      const button = getElement('agent-refresh-btn');
      assert.equal(button.disabled, false, 'Refresh button must be enabled');
      assert.equal(button.textContent, '刷新状态', 'Refresh button text must reset');
    },
    assertConversation(id) {
      const selected = context.getSelectedTask(state.payload);
      assert.equal(selected?.id, id);
      assert.equal(selected.messageCount, 2);
      assert.equal(selected.messages.length, 2);
      assert.match(getElement('agent-output').innerHTML, new RegExp(`${id} ANSWER`));
      assert.doesNotMatch(getElement('agent-output').innerHTML, /正在加载会话/);
    },
    async assertFulfilled(packet) {
      for (const call of calls) {
        const outcome = await call.done;
        assert.equal(outcome.status, 'fulfilled', `refresh rejected: ${outcome.reason?.stack || outcome.reason}`);
        assert.equal(outcome.value, packet, 'All joiners must receive the latest result');
      }
      this.assertClean();
    },
    async assertRejected(error) {
      for (const call of calls) {
        const outcome = await call.done;
        assert.equal(outcome.status, 'rejected');
        assert.equal(outcome.reason, error);
      }
      this.assertClean();
    },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const scenario = (name, fn) => test(name, { timeout: 3000 }, fn);

scenario('首次 URL task=B：首个请求直接包含 B，实际会话渲染出 B 消息', async () => {
  const h = harness({ search: '?unrelated=1&task=B' });
  assert.equal(h.state.selectedTaskId, 'B');
  h.refresh();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].query.get('task'), 'B');
  h.requests[0].resolve();
  await h.assertFulfilled(h.requests[0].packet);
  assert.equal(h.requests.length, 1);
  h.assertConversation('B');
});

scenario('无 URL task：一次请求即展示默认首项，不产生自触发补刷', async () => {
  const h = harness({ search: '' });
  assert.equal(h.state.selectedTaskId, '');
  h.refresh();
  assert.equal(h.requests[0].query.has('task'), false);
  h.requests[0].resolve();
  await h.assertFulfilled(h.requests[0].packet);
  assert.equal(h.requests.length, 1);
  h.assertConversation('A');
});

scenario('A 进行中切 B：旧 A 不渲染、不更新时间，立即补拉 B，调用者共同等待 B', async () => {
  const h = harness();
  h.prime('A');
  h.state.lastFullRefreshAt = 12;
  h.refresh();
  h.select('B');
  assert.match(h.getElement('agent-output').innerHTML, /正在加载会话/);
  h.refresh();
  h.requests[0].resolve();
  await flush();
  assert.equal(h.rendered.length, 0);
  assert.equal(h.state.lastFullRefreshAt, 12);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('task'), 'B');
  assert(h.calls.every(call => call.outcome === null));
  h.setTime(2000);
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  assert.equal(h.rendered.length, 1);
  assert.equal(h.state.lastFullRefreshAt, 2000);
  h.assertConversation('B');
});

scenario('快速 A-B-C：只请求 A、C，B 不发出，旧 A 不渲染', async () => {
  const h = harness();
  h.prime();
  h.refresh();
  h.select('B'); h.refresh();
  h.select('C'); h.refresh();
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve();
  await flush();
  assert.deepEqual(h.requests.map(request => request.query.get('task')), ['A', 'C']);
  assert.equal(h.rendered.length, 0);
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  h.assertConversation('C');
});

scenario('筛选变化：丢弃未筛选响应，补拉最新 q，保留选中 A 并补回消息', async () => {
  const h = harness();
  h.prime(); h.refresh();
  h.state.sessionQuery = 'searchable-B';
  h.refresh();
  h.requests[0].resolve();
  await flush();
  assert.equal(h.rendered.length, 0);
  assert.equal(h.requests[1].query.get('q'), 'searchable-B');
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  h.assertConversation('A');
});

for (const [initial, final] of [[false, true], [true, false]]) {
  scenario(`归档变化 ${initial}->${final}：响应按最新 archived 重拉且旧响应不渲染`, async () => {
    const h = harness();
    h.state.includeArchived = initial;
    h.refresh();
    h.state.includeArchived = final;
    h.refresh();
    h.requests[0].resolve();
    await flush();
    assert.equal(h.rendered.length, 0);
    assert.equal(h.requests[1].query.has('archived'), final);
    h.requests[1].resolve();
    await h.assertFulfilled(h.requests[1].packet);
    assert.equal(h.state.payload.tasks.some(task => task.id === 'D'), final);
    h.assertConversation('A');
  });
}

scenario('任务/筛选/归档连续变化：中间组合不请求，只请求最终组合', async () => {
  const h = harness();
  h.prime(); h.refresh();
  h.state.sessionQuery = 'searchable-B'; h.refresh();
  h.state.includeArchived = true; h.refresh();
  // Select a task already present in the sidebar; archived D is not visible yet.
  h.select('C'); h.state.sessionQuery = 'searchable-C'; h.refresh();
  h.requests[0].resolve();
  await flush();
  assert.equal(h.requests.length, 2);
  const query = h.requests[1].query;
  assert.equal(query.get('task'), 'C');
  assert.equal(query.get('q'), 'searchable-C');
  assert.equal(query.get('archived'), '1');
  assert.equal(h.rendered.length, 0);
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  h.assertConversation('C');
});

scenario('同查询并发去重：多个调用共享进行中队列，只发一次请求', async () => {
  const h = harness();
  h.refresh({ quiet: false });
  const shared = h.state.refreshPromise;
  for (let i = 0; i < 8; i++) h.refresh({ quiet: i % 2 === 0 });
  assert.equal(h.state.refreshPromise, shared);
  assert.equal(h.state.refreshPending, null);
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve();
  await h.assertFulfilled(h.requests[0].packet);
  assert.equal(h.requests.length, 1);
  assert.equal(h.rendered.length, 1);
});

scenario('force 首次请求保留，普通同查询 join 不产生额外 force 请求', async () => {
  const h = harness();
  h.refresh({ force: true, quiet: false });
  h.refresh();
  assert.equal(h.requests[0].query.get('force'), '1');
  assert.equal(h.state.refreshQuery.includes('force'), false);
  assert.equal(h.state.refreshPending, null);
  h.requests[0].resolve();
  await h.assertFulfilled(h.requests[0].packet);
  assert.equal(h.requests.length, 1);
});

scenario('同查询显式 force：排队补一次强制请求，多次 force 合并', async () => {
  const h = harness();
  h.refresh();
  h.refresh({ force: true, quiet: true });
  h.refresh({ force: true, quiet: true });
  h.requests[0].resolve();
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('force'), '1');
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  assert.equal(h.requests.length, 2);
});

scenario('force 保留：待补刷 force 不被 B/C 普通请求覆盖，非 quiet 意图也保留', async () => {
  const h = harness();
  h.prime(); h.refresh();
  h.refresh({ force: true, quiet: true });
  h.select('B'); h.refresh({ quiet: false });
  h.select('C'); h.refresh({ quiet: true });
  assert.equal(h.state.refreshPending.force, true);
  assert.equal(h.state.refreshPending.quiet, false);
  h.requests[0].resolve();
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('task'), 'C');
  assert.equal(h.requests[1].query.get('force'), '1');
  assert.equal(h.getElement('agent-refresh-btn').disabled, true);
  assert.equal(h.rendered.length, 0);
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  h.assertConversation('C');
});

scenario('A 失败但已有 pending B：继续 B，全部调用取得 B，旧失败不显示错误', async () => {
  const h = harness();
  h.prime(); h.refresh({ quiet: false });
  h.select('B'); h.refresh();
  h.requests[0].reject(new Error('synthetic A failure'));
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('task'), 'B');
  assert.equal(h.statuses.some(status => status.tone === 'error'), false);
  assert.equal(h.rendered.length, 0);
  assert.equal(h.getElement('agent-refresh-btn').disabled, true);
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  h.assertConversation('B');
});

scenario('失败后 pending 继续时保留最新任务、筛选、归档和 force', async () => {
  const h = harness();
  h.prime(); h.refresh();
  h.select('B'); h.refresh({ force: true, quiet: true });
  h.select('C');
  h.state.sessionQuery = 'searchable-C'; h.state.includeArchived = true;
  h.refresh();
  h.requests[0].reject(new Error('synthetic obsolete failure'));
  await flush();
  assert.equal(h.requests.length, 2);
  const query = h.requests[1].query;
  assert.equal(query.get('task'), 'C');
  assert.equal(query.get('q'), 'searchable-C');
  assert.equal(query.get('archived'), '1');
  assert.equal(query.get('force'), '1');
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  h.assertConversation('C');
});

scenario('无 pending 的失败：所有 joiner 拒绝，标志/按钮清理，后续请求可重试', async () => {
  const h = harness();
  const failure = new Error('synthetic final failure');
  h.state.lastFullRefreshAt = 17;
  h.refresh({ quiet: false }); h.refresh();
  assert.equal(h.getElement('agent-refresh-btn').disabled, true);
  assert.equal(h.getElement('agent-refresh-btn').textContent, '刷新中...');
  h.requests[0].reject(failure);
  await h.assertRejected(failure);
  assert.equal(h.state.lastFullRefreshAt, 17);
  assert.equal(h.rendered.length, 0);
  assert.match(h.getElement('agent-workbench-status').textContent, /加载失败：synthetic final failure/);
  const retry = h.refresh({ quiet: false });
  h.requests[1].resolve();
  assert.equal((await retry.done).status, 'fulfilled');
  h.assertClean();
  h.assertConversation('A');
});

scenario('队列最后一次也失败：旧失败被忽略、最终错误传播，标志/按钮清理', async () => {
  const h = harness();
  h.refresh();
  h.select('B'); h.refresh({ quiet: false });
  h.requests[0].reject(new Error('synthetic first failure'));
  await flush();
  assert.equal(h.getElement('agent-refresh-btn').disabled, true);
  const failure = new Error('synthetic B failure');
  h.requests[1].reject(failure);
  await h.assertRejected(failure);
  assert.equal(h.statuses.filter(status => status.tone === 'error').length, 1);
  assert.match(h.getElement('agent-workbench-status').textContent, /synthetic B failure/);
});

scenario('渲染异常：拒绝并清理 refreshing/promise/pending 和刷新按钮', async () => {
  const h = harness();
  const failure = new Error('synthetic render failure');
  h.context.renderPayload = () => { throw failure; };
  h.refresh({ quiet: false });
  h.requests[0].resolve();
  await h.assertRejected(failure);
  assert.equal(h.state.lastFullRefreshAt, 0);
});

scenario('新建会话切换：移除 task 后补刷，不把旧任务响应画回会话区', async () => {
  const h = harness();
  h.prime(); h.refresh();
  h.state.newSession = true;
  h.context.renderSelectedTask(h.state.payload);
  h.refresh();
  h.requests[0].resolve();
  await flush();
  assert.equal(h.rendered.length, 0);
  assert.equal(h.requests[1].query.has('task'), false);
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
  assert.match(h.getElement('agent-output').innerHTML, /准备好开始工作/);
  assert.doesNotMatch(h.getElement('agent-output').innerHTML, /A ANSWER/);
});

for (const kind of ['filtered', 'archived', 'outside-limit']) {
  scenario(`selected 在 ${kind} 之外：保留选中会话并补回完整消息/详情`, async () => {
    const h = harness({ search: `?task=${kind === 'archived' ? 'D' : 'A'}` });
    if (kind === 'filtered') h.state.sessionQuery = 'searchable-B';
    if (kind === 'outside-limit') {
      // Keep requested A in storage but move it beyond the actual 30-row API limit.
      for (let index = 0; index < 31; index++) {
        const id = `new-${String(index).padStart(2, '0')}`;
        h.tasks.set(id, fixtureTask('C', { id, updatedAt: `2026-10-16T00:00:${String(index).padStart(2, '0')}Z` }));
      }
    }
    h.refresh();
    const items = h.requests[0].packet.data.tasks;
    const selectedId = h.state.selectedTaskId;
    const selectedItem = items.find(task => task.id === selectedId);
    assert.ok(selectedItem, '选中会话没有被补进结果');
    assert.equal(selectedItem.id, kind === 'archived' ? 'D' : 'A');
    assert.equal(selectedItem.messageCount, 2);
    assert.equal(selectedItem.messages.length, 2);
    assert(selectedItem.outputText);
    assert(selectedItem.diffText);
    assert.equal(selectedItem.events.length, 1);
    // 当前筛选之外的其他会话仍按普通元数据返回，不能全部带完整正文。
    for (const item of items.filter(task => task.id !== selectedId)) {
      assert.equal(item.messageCount, 2);
      assert.equal(Object.hasOwn(item, 'messages'), false);
      assert.equal(item.outputText, '');
      assert.equal(item.diffText, '');
      assert.equal(item.events.length, 0);
    }
    h.requests[0].resolve();
    await h.assertFulfilled(h.requests[0].packet);
    assert.equal(h.state.selectedTaskId, selectedId);
    assert.doesNotMatch(h.getElement('agent-output').innerHTML, /正在加载会话/);
    assert.match(h.getElement('agent-output').innerHTML, /ANSWER/);
    assert.equal(h.requests.length, 1);
  });
}

scenario('selected 已不存在：保留 selectedTaskId 并显示筛选占位，不切到首项', async () => {
  const h = harness({ search: '?task=gone' });
  h.refresh();
  const items = h.requests[0].packet.data.tasks;
  assert.equal(items.some(task => task.id === 'gone'), false);
  h.requests[0].resolve();
  await h.assertFulfilled(h.requests[0].packet);
  assert.equal(h.state.selectedTaskId, 'gone');
  assert.match(h.getElement('agent-output').innerHTML, /会话不在当前筛选结果中/);
  assert.doesNotMatch(h.getElement('agent-output').innerHTML, /正在加载会话/);
  assert.equal(h.requests.length, 1);
});

scenario('列表为空且未选任务：不抛错，不生成加载占位，也不无限补刷', async () => {
  const h = harness({ search: '', taskItems: [] });
  h.refresh();
  assert.equal(h.requests[0].packet.data.tasks.length, 0);
  h.requests[0].resolve();
  await h.assertFulfilled(h.requests[0].packet);
  assert.equal(h.requests.length, 1);
  assert.match(h.getElement('agent-output').innerHTML, /准备好开始工作/);
});

scenario('补充边界 A-B-A：回到进行中的同查询且没有 force，不应多发重复 A', async () => {
  const h = harness();
  h.prime(); h.refresh();
  h.select('B'); h.refresh();
  h.select('A'); h.refresh();
  h.requests[0].resolve();
  await flush();
  const sent = h.requests.map(request => request.query.get('task'));
  // Settle any unexpected extra request before reporting the regression.
  for (const request of h.requests.slice(1)) if (!request.settled) request.resolve();
  await h.assertFulfilled(h.requests[h.requests.length - 1].packet);
  h.assertConversation('A');
  assert.deepEqual(sent, ['A'], 'Pending B must not survive a return to already in-flight A without force');
});

scenario('A-B-A 但 pending 有 force：应保留一次强制补刷', async () => {
  const h = harness();
  h.prime(); h.refresh();
  h.select('B'); h.refresh({ force: true, quiet: true });
  h.select('A'); h.refresh();
  h.requests[0].resolve();
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('task'), 'A');
  assert.equal(h.requests[1].query.get('force'), '1');
  h.requests[1].resolve();
  await h.assertFulfilled(h.requests[1].packet);
});

scenario('a synchronous fetch failure also clears the refresh promise and busy state', async () => {
  const error = new Error('synthetic fetch failure');
  const h = harness({ synchronousFetchError: error });
  h.refresh();
  await h.assertRejected(error);
});

scenario('filter generation discards a late deep-search response after A-B-A', async () => {
  const h = harness();
  h.prime();
  h.state.sessionQuery = 'A';
  const searching = h.context.deepSearchSessions();
  assert.equal(h.requests[0].query.get('deep'), '1');
  h.state.sessionQuery = 'B';
  h.state.sessionFilterGeneration += 1;
  h.state.sessionQuery = 'A';
  h.state.sessionFilterGeneration += 1;
  h.requests[0].resolve();
  await flush();
  assert.equal(h.rendered.length, 0);
  assert.equal(h.requests[1].query.get('deep'), null);
  h.requests[1].resolve();
  assert.equal(await searching, true);
  assert.equal(h.rendered.length, 1);
  assert.equal(h.getElement('agent-session-deep-search').disabled, false);
});

scenario('earlier-message pages advance by server cursor and stop at hasMore=false', async () => {
  const h = harness();
  h.prime();
  const page = h.context.loadEarlierAgentMessages('A');
  await h.context.loadEarlierAgentMessages('A');
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].query.get('before'), 'A-user');
  h.requests[0].resolve({ messages: [{ id: 'older' }, { id: 'older' }], hasMore: true });
  await page;
  assert.equal(h.state.earlierMessagesByTask.get('A').length, 1);
  const lastPage = h.context.loadEarlierAgentMessages('A');
  assert.equal(h.requests[1].query.get('before'), 'older');
  h.requests[1].resolve({ messages: [{ id: 'oldest' }], hasMore: false });
  await lastPage;
  await h.context.loadEarlierAgentMessages('A');
  assert.equal(h.requests.length, 2);
  assert.equal(h.state.messagePaginationByTask.get('A').hasMore, false);
});

scenario('a stale message cursor clears only that conversation and refreshes its latest page', async () => {
  const h = harness();
  h.prime();
  h.state.earlierMessagesByTask.set('A', [{ id: 'expired' }]);
  h.state.earlierMessagesByTask.set('B', [{ id: 'other' }]);
  const page = h.context.loadEarlierAgentMessages('A');
  h.requests[0].reject(Object.assign(new Error('expired'), { code: 'AGENT_MESSAGE_CURSOR_STALE' }));
  await flush();
  assert.equal(h.requests[1].query.get('force'), '1');
  assert.equal(h.requests[1].query.get('task'), 'A');
  h.requests[1].resolve();
  await page;
  assert.equal(h.state.earlierMessagesByTask.has('A'), false);
  assert.equal(h.state.earlierMessagesByTask.has('B'), true);
  assert.equal(h.state.messagePaginationByTask.has('A'), false);
});

scenario('selection generations discard an earlier-message response after A-B-A', async () => {
  const h = harness();
  h.prime();
  const page = h.context.loadEarlierAgentMessages('A');
  h.context.setAgentSelectedTaskId('B');
  h.context.setAgentSelectedTaskId('A');
  h.requests[0].resolve({ messages: [{ id: 'stale' }], hasMore: true });
  await page;
  assert.equal(h.state.earlierMessagesByTask.has('A'), false);
});

scenario('native responses respect workspace generations and newer terminal events', async () => {
  const h = harness();
  h.prime();
  const render = [];
  h.context.renderNativePayload = data => render.push(data);
  const workspace = h.getElement('agent-workspace');
  workspace.value = 'fixture';
  const stale = h.context.loadNativePayload();
  workspace.value = 'other';
  h.state.nativeGeneration += 1;
  workspace.value = 'fixture';
  h.state.nativeGeneration += 1;
  h.requests[0].resolve({ terminals: [{ id: 'stale' }] });
  assert.equal(await stale, null);
  const current = h.context.loadNativePayload();
  h.state.nativeWorkspaceId = 'fixture';
  h.state.nativePayload = { terminals: [{ id: 'event' }] };
  h.state.terminalEventGeneration += 1;
  h.requests[1].resolve({ terminals: [{ id: 'snapshot' }] });
  await current;
  assert.equal(render.length, 1);
  assert.equal(render[0].terminals[0].id, 'event');
});

scenario('完整历史按 messageCount/status 值比较：成功写缓存、清分页缓存并渲染', async () => {
  const h = harness();
  h.prime();
  const task = h.state.payload.tasks.find(item => item.id === 'A');
  task.opencodeSessionId = 'opencode-A';
  h.state.earlierMessagesByTask.set('A', [{ id: 'older' }]);
  h.state.messagePaginationByTask.set('A', { before: 'older', hasMore: true });
  let requested = '';
  h.context.agentFetchJson = async url => {
    requested = url;
    // 普通任务事件只更新 updatedAt：不能因此丢弃完整历史
    task.updatedAt = '2026-10-15T21:30:00Z';
    return { messages: [{ id: 'history-1', role: 'assistant', content: '完整历史内容' }], loadedCount: 1, hasMore: false };
  };
  const ok = await h.context.loadSessionHistory();
  assert.match(requested, /\/tasks\/A\/history\?limit=500$/);
  assert.equal(ok, true, '值未变化时 loadSessionHistory 必须返回 true');
  assert.equal(h.state.nativeHistoryByTask.get('A').length, 1);
  assert.match(h.getElement('agent-output').innerHTML, /完整历史内容/);
  // 完整历史刷新后旧的“加载更早”分页缓存必须失效
  assert.equal(h.state.earlierMessagesByTask.has('A'), false);
  assert.equal(h.state.messagePaginationByTask.has('A'), false);
  // stamp 每次都是新对象：源码不能再用对象身份比较
  assert.doesNotMatch(frontend, /nativeHistoryStamp\(getSelectedWorkspaceTask\(\)\)\s*!==\s*stamp/);
});

scenario('完整历史请求期间消息数变化时丢弃旧响应且不写缓存', async () => {
  const h = harness();
  h.prime();
  const task = h.state.payload.tasks.find(item => item.id === 'A');
  task.opencodeSessionId = 'opencode-A';
  h.context.agentFetchJson = async () => {
    task.messageCount = 3;
    return { messages: [{ id: 'history-1', role: 'assistant', content: '过期历史' }], loadedCount: 1, hasMore: false };
  };
  const ok = await h.context.loadSessionHistory();
  assert.equal(ok, false);
  assert.equal(h.state.nativeHistoryByTask.has('A'), false);
  assert.doesNotMatch(h.getElement('agent-output').innerHTML, /过期历史/);
});

scenario('删除消息类操作清空“更早消息”分页缓存', () => {
  const h = harness();
  h.prime();
  h.state.earlierMessagesByTask.set('A', [{ id: 'older' }]);
  h.state.messagePaginationByTask.set('A', { before: 'older', hasMore: true });
  h.context.clearEarlierMessageCache('A');
  assert.equal(h.state.earlierMessagesByTask.has('A'), false);
  assert.equal(h.state.messagePaginationByTask.has('A'), false);
});

scenario('存储告警内容未变时不重建 DOM，变更时保留展开状态', () => {
  const h = harness();
  const box = h.getElement('agent-storage-warnings');
  const warnings = [{ time: '2026-10-15T20:00:00Z', message: '磁盘写入失败' }];
  h.context.renderStorageWarnings(warnings);
  const firstHtml = box.innerHTML;
  assert.match(firstHtml, /磁盘写入失败/);
  assert.doesNotMatch(firstHtml, /<details open/);
  // 模拟用户展开“查看全部告警”后，周期刷新不应重建 DOM
  box.querySelector = () => ({ open: true });
  let writes = 0;
  let value = firstHtml;
  Object.defineProperty(box, 'innerHTML', {
    configurable: true,
    get: () => value,
    set: next => { writes += 1; value = next; },
  });
  h.context.renderStorageWarnings(warnings);
  assert.equal(writes, 0, '内容未变化时不能重写 innerHTML');
  h.context.renderStorageWarnings([...warnings, { time: '2026-10-15T20:01:00Z', message: '第二条告警' }]);
  assert.equal(writes, 1);
  assert.match(value, /<details open>/);
  assert.match(value, /第二条告警/);
});

scenario('ready reconciles on connect/reconnect and reloaded clears stale caches and selection', async () => {
  const h = harness();
  h.prime();
  h.getElement('agent-native-mask').classList.add('hidden');
  h.context.EventSource = class {
    listeners = new Map();
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    send(name, data = {}) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
    close() {}
  };
  h.context.connectAgentEventStream();
  const stream = h.state.eventSource;
  // 首次 ready 也要补一次轻量全量刷新，覆盖初始 GET 到 EventSource 建连之间的事件窗口
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].query.get('force'), '1');
  h.requests[0].resolve();
  await flush();
  h.state.earlierMessagesByTask.set('A', [{ id: 'older' }]);
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('force'), '1');
  h.requests[1].resolve();
  await flush();
  assert.equal(h.state.earlierMessagesByTask.has('A'), true);
  stream.send('ready', { replayGap: true });
  // replayGap 需要立即丢弃可能与缺口重叠的分页/完整历史缓存
  assert.equal(h.state.earlierMessagesByTask.has('A'), false);
  assert.equal(h.requests.length, 3);
  h.requests[2].resolve();
  await flush();
  stream.send('reloaded');
  assert.equal(h.state.selectedTaskId, '');
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3].query.has('task'), false);
  h.requests[3].resolve();
  await flush();
  assert.equal(h.state.newSession, true);
});

scenario('read-only run state stays disabled and only read POSTs pass the request guard', async () => {
  const h = harness();
  h.prime();
  h.state.accessMode = 'readonly';
  h.state.payload.config = { enabled: true };
  h.state.payload.tasks[0].status = 'running';
  h.context.updateRunState(h.state.payload);
  assert.equal(h.getElement('agent-run-btn').disabled, true);
  assert.equal(h.getElement('agent-run-btn').classList.contains('is-stop'), false);
  const sent = [];
  h.context.agentRequestSignal = () => null;
  h.context.postJson = async (url, payload) => { sent.push({ url, payload }); };
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/tasks', {}));
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'permissions', operation: 'revoke' }));
  await h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'permissions' });
  await h.context.agentPostJson('/api/agent-workbench/search', { type: 'file', query: 'name' });
  assert.equal(sent.length, 2);
});

scenario('question selections send display labels with positional option IDs', () => {
  const h = harness();
  const question = { multiple: true, options: [{ id: 'option-0', label: 'Same' }, { id: 'option-1', label: 'Same' }] };
  const result = h.context.resolveQuestionAnswers(question, 'B,custom');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { answers: ['Same', 'custom'], optionIds: ['option-1', null] });
});

scenario('single-select custom text overrides the checked option, multi-select appends', () => {
  const h = harness();
  const single = h.context.mergeQuestionAnswerSelection(['甲'], ['option-1'], '自定义回答', false);
  assert.deepEqual(JSON.parse(JSON.stringify(single)), { values: ['自定义回答'], optionIds: [null] });
  const multiple = h.context.mergeQuestionAnswerSelection(['甲'], ['option-1'], '自定义回答', true);
  assert.deepEqual(JSON.parse(JSON.stringify(multiple)), { values: ['甲', '自定义回答'], optionIds: ['option-1', null] });
  const byText = h.context.resolveQuestionAnswers(
    { multiple: false, custom: true, options: [{ id: 'option-1', label: '甲' }, { id: 'option-2', label: '乙' }] },
    '甲 补充说明',
  );
  assert.deepEqual(JSON.parse(JSON.stringify(byText)), { answers: ['甲 补充说明'], optionIds: [null] });
  // 题目不允许自定义时仍只提交匹配到的选项，避免把讨论文字当成答案
  const optionOnly = h.context.resolveQuestionAnswers(
    { multiple: false, custom: false, options: [{ id: 'option-1', label: '甲' }, { id: 'option-2', label: '乙' }] },
    '甲 补充说明',
  );
  assert.deepEqual(JSON.parse(JSON.stringify(optionOnly)), { answers: ['甲'], optionIds: ['option-1'] });
});

scenario('only the submitted composer draft is cleared by a successful response', () => {
  const h = harness();
  h.prime();
  const prompt = h.getElement('agent-prompt');
  prompt.value = 'submitted';
  h.context.saveCurrentComposerDraft();
  h.context.setAgentSelectedTaskId('B');
  h.context.syncComposerDraftSession();
  prompt.value = 'new conversation draft';
  h.context.clearSentComposerDraft('A', 'submitted');
  assert.equal(prompt.value, 'new conversation draft');
  assert.equal(h.state.composerDrafts.has('A'), false);
  h.context.clearSentComposerDraft('B', 'older version');
  assert.equal(prompt.value, 'new conversation draft');
  // 附件没有 id，只能按 name/mime/size/url 比较：数量相同但内容不同不能清草稿
  h.context.syncComposerDraftSession();
  prompt.value = 'attachment draft';
  h.state.composerAttachments = [{ name: 'a.png', mime: 'image/png', size: 10, url: 'data:a' }];
  h.context.saveCurrentComposerDraft();
  h.context.clearSentComposerDraft('B', 'attachment draft', [{ name: 'b.png', mime: 'image/png', size: 10, url: 'data:b' }]);
  assert.equal(h.state.composerDrafts.has('B'), true);
  h.context.clearSentComposerDraft('B', 'attachment draft', [{ name: 'a.png', mime: 'image/png', size: 10, url: 'data:a' }]);
  assert.equal(h.state.composerDrafts.has('B'), false);
});

scenario('system restore confirms selected files only and Escape cancels without a request', async () => {
  const settingsPath = path.join(root, 'lib/webConsole/public/system-settings.js');
  const settings = fs.readFileSync(settingsPath, 'utf8');
  const nodes = new Map();
  const files = [{ checked: true, dataset: { restoreFile: 'one' } }, { checked: true, dataset: { restoreFile: 'two' } }];
  const getElementById = id => {
    if (!nodes.has(id)) {
      const node = element();
      node.events = new Map();
      node.addEventListener = (name, fn) => node.events.set(name, fn);
      node.focus = () => { context.focused = id; };
      node.showModal = () => { node.open = true; };
      node.close = () => { node.open = false; };
      node.querySelectorAll = selector => selector.endsWith(':checked') ? files.filter(file => file.checked) : files;
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  const posted = [];
  const context = vm.createContext({
    document: { getElementById },
    window: {
      CrystelfConfigBackup: {
        previewRestoreConfigBackup: async () => ({ parsed: { source: 'fixture' }, preview: {} }),
        renderRestorePreviewHtml: () => '',
        postJson: async (url, body) => { posted.push({ url, body }); return {}; },
      },
      CrystelfRequest: {
        fetchJson: async url => url === '/api/auth/status' ? { authorized: true, canWrite: true } : { items: [] },
      },
    },
  });
  const block = extract(settings, settingsPath, '(function () {', '  // ===== 本地控制台设置');
  runBlock(context, block, '})();');
  await flush();
  const input = getElementById('sys-restore-input');
  const modal = getElementById('modal-mask');
  const confirm = getElementById('modal-confirm-btn');
  const content = getElementById('modal-content');
  const start = () => input.events.get('change')({ target: { files: [{}], value: 'chosen' } });
  const cancelled = start();
  await flush();
  assert.equal(context.focused, 'modal-cancel-btn');
  modal.events.get('cancel')({ preventDefault() {} });
  await cancelled;
  assert.equal(posted.length, 0);
  const selected = start();
  await flush();
  files.forEach(file => { file.checked = false; });
  content.events.get('change')();
  assert.equal(confirm.disabled, true);
  confirm.events.get('click')();
  assert.equal(posted.length, 0);
  files[1].checked = true;
  content.events.get('change')();
  confirm.events.get('click')();
  await flush();
  assert.equal(posted.length, 1);
  assert.deepEqual(Array.from(posted[0].body.selectedFiles), ['two']);
  confirm.events.get('click')();
  await selected;
  assert.equal(context.focused, 'sys-restore-btn');
});

scenario('用量上报基线只随持久化载荷落盘', () => {
  const h = harness();
  const task = fixtureTask('A', { _usageReported: { input: 10, output: 2, total: 12 } });
  const stored = h.context.serializeTask(task, { includeMessages: true, includeSecrets: true });
  assert.deepEqual(JSON.parse(JSON.stringify(stored.usageReported)), { input: 10, output: 2, total: 12 });
  const api = h.context.serializeTask(task, { includeMessages: true });
  assert.equal(api.usageReported, undefined, 'API 载荷不应暴露内部用量基线');
});

after(() => {
  assert.equal(fs.readFileSync(frontendPath, 'utf8'), frontend, 'Frontend source changed during test');
  assert.equal(fs.readFileSync(backendPath, 'utf8'), backend, 'Backend source changed during test');
  process.stdout.write('Frontend scenarios used source snapshots and synthetic responses.\n');
});
