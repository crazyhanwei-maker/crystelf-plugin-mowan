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
  ['function renderRecoveryRequiredBanner(', 'function setSlashCommandBusy('],
  ['function getConversationNodePath(', 'function renderNativeMessageActions('],
  ['function renderSelectedTask(', 'function renderTasks('],
  ['function renderPayload(', 'function setMobilePanel('],
  ['function buildAgentRefreshQuery(', 'function readSettingsDraft('],
  ['function nativeScope(', 'async function loadOpenCodeRuntimes('],
  ['function setStreamConnectionState(', '// TODO 报告卡锚点'],
  ['function resolveQuestionAnswers(', 'async function answerPendingQuestionsByText('],
  ['function agentCanWrite(', 'const agentWorkbenchState = {'],
  ['function agentRequestTimeoutError(', 'function agentFetchJson('],
  ['function updateRunState(', 'function renderPayload('],
  ['function agentLoginRedirectHref(', 'async function applyAgentAccessMode('],
  ['async function applyAgentAccessMode(', 'function startAgentAccessModeRefresh('],
  ['async function cleanupZcodeState(', 'function buildAgentRefreshQuery('],
  ['async function resumeSelectedTask(', 'async function stopAllAgentTasks('],
].map(([start, end]) => extract(frontend, frontendPath, start, end));
// 超时组合器测试单独加载顶层请求辅助函数；不进入主合成场景的请求队列。
const requestHelperBlock = extract(frontend, frontendPath, 'function agentRequestTimeoutError(', 'function agentWriteBlockedMessage(');
const frontendTimeouts = {};
for (const name of ['AGENT_REQUEST_TIMEOUT_MS', 'AGENT_FETCH_TIMEOUT_MS']) {
  const match = frontend.match(new RegExp(`^const ${name} = (\\d+);`, 'm'));
  assert(match, `Missing frontend timeout: ${name}`);
  frontendTimeouts[name] = Number(match[1]);
}
const timeoutCodeMatch = frontend.match(/^const AGENT_REQUEST_TIMEOUT_CODE = '([^']+)';/m);
assert(timeoutCodeMatch, 'Missing frontend timeout code');
const frontendRequestConstants = { ...frontendTimeouts, AGENT_REQUEST_TIMEOUT_CODE: timeoutCodeMatch[1] };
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

function matchesFixtureSelector(node, selector) {
  return String(selector || '').split(',').some(raw => {
    const part = raw.trim();
    if (!part) return false;
    let rest = part;
    let ok = true;
    const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch) {
      ok = ok && node.id === idMatch[1];
      rest = rest.replace(idMatch[0], '');
    }
    for (const match of rest.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
      ok = ok && node.classList.contains(match[1]);
    }
    for (const match of rest.matchAll(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g)) {
      const name = match[1];
      const expected = match[2];
      let actual;
      if (name.startsWith('data-')) {
        const prop = name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase());
        actual = node.dataset?.[prop];
      }
      if (actual === undefined) actual = node.getAttribute?.(name);
      ok = ok && (expected === undefined
        ? actual !== undefined && actual !== null
        : String(actual) === expected);
    }
    return ok;
  });
}

function element(options = {}) {
  const classes = new Set(Array.isArray(options.classes) ? options.classes : []);
  const attributes = new Map(Object.entries(options.attributes || {}));
  const node = {
    id: String(options.id || ''),
    innerHTML: '', textContent: '', title: String(options.title || ''), className: '', value: '',
    disabled: options.disabled === true, checked: false, options: [], dataset: { ...(options.dataset || {}) },
    setAttribute(name, value) { attributes.set(String(name), String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    hasAttribute(name) { return attributes.has(name); },
    removeAttribute(name) { attributes.delete(name); },
    get attributes() { return [...attributes.entries()].map(([name, value]) => ({ name, value })); },
    matches(selector) { return matchesFixtureSelector(node, selector); },
    querySelector: () => null, contains: () => false,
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
  return node;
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
  const controls = [];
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
    ...backendSupport, ...constants, ...frontendRequestConstants, tasks, URLSearchParams, Date: FixtureDate,
    location: { pathname: '/agent-workbench.html', search }, getElement, escapeHtml,
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    window: { getSelection: () => null, setTimeout, clearTimeout },
    document: {
      activeElement: null, body: element(),
      querySelectorAll: selector => controls.filter(control => typeof control.matches !== 'function' || control.matches(selector)),
      addEventListener: () => {},
    },
    AbortController,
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
    context, state, tasks, requests, rendered, buttons, statuses, calls, getElement, controls,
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

function createAuthHarness() {
  const file = path.join(root, 'lib/webConsole/public/auth.js');
  const source = fs.readFileSync(file, 'utf8');
  const requests = [];
  const timers = [];
  const cleared = [];
  let timerId = 0;
  const fakeSetTimeout = (fn, ms) => {
    const id = ++timerId;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = id => {
    const timer = timers.find(item => item.id === id);
    if (timer) timer.cleared = true;
    cleared.push(id);
  };
  const location = {
    origin: 'https://fixture.invalid',
    pathname: '/index.html',
    search: '',
    hash: '',
    href: 'https://fixture.invalid/index.html',
  };
  const nativeFetch = (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input || '');
    const method = String(init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let resolve;
    let reject;
    let settled = false;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const request = {
      url, method, init, input, promise,
      resolve(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      },
      reject(error) {
        if (settled) return;
        settled = true;
        reject(error);
      },
    };
    const signal = init?.signal;
    const abort = () => request.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) abort();
    else signal?.addEventListener?.('abort', abort, { once: true });
    requests.push(request);
    return promise;
  };
  const window = { fetch: nativeFetch, location, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout };
  const context = vm.createContext({
    window,
    location,
    document: { body: element(), addEventListener() {} },
    URL,
    URLSearchParams,
    Headers,
    Request,
    console,
    AbortController,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
  const block = extract(source, file, '(function () {', 'function buildRequestHeaders(');
  const errorHelpers = extract(source, file, 'function createRequestError(', 'function getErrorMessage(');
  const requestErrorBuilder = extract(source, file, 'function buildRequestError(', 'async function requestJson(');
  runBlock(context, {
    filename: file,
    lineOffset: 0,
    code: `${block.code}\n${errorHelpers.code}\n${requestErrorBuilder.code}\n`,
  }, `
window.CrystelfAuth = {
  fetchAuthStatus,
  login,
  consumeLoginTicket,
  logout,
  getCsrfToken() { return String(state.status?.csrfToken || ''); },
  get status() { return state.status; },
};
globalThis.__authState = state;
})();`);
  return {
    context,
    window,
    requests,
    timers,
    cleared,
    state: context.__authState,
    auth: window.CrystelfAuth,
    respond(index, data, options = {}) {
      const status = Number(options.status || 200);
      requests[index].resolve({
        ok: options.ok ?? (status >= 200 && status < 300),
        status,
        headers: options.headers ? new Headers(options.headers) : new Headers(),
        json: async () => data,
      });
    },
  };
}

function createApiSettingsHarness() {
  const file = path.join(root, 'lib/webConsole/public/api-settings-utils.js');
  const source = fs.readFileSync(file, 'utf8');
  class FixtureElement {}
  class FixtureButton extends FixtureElement {}
  class FixtureInput extends FixtureElement {}
  class FixtureTextArea extends FixtureElement {}
  const nodes = new Map();
  const controls = [];
  let authResponder = async () => ({ authorized: true, canWrite: true, readOnly: false });
  let fetchResponder = null;
  let postResponder = null;
  const getElementById = id => nodes.get(id) || null;
  const addElement = (id, options = {}, kind = 'element') => {
    const Node = kind === 'button' ? FixtureButton : (kind === 'input' ? FixtureInput : (kind === 'textarea' ? FixtureTextArea : FixtureElement));
    const node = Object.assign(new Node(), element({ id, ...options }));
    const setAttribute = node.setAttribute;
    const removeAttribute = node.removeAttribute;
    node.setAttribute = (name, value) => {
      if (name === 'disabled') node.disabled = true;
      if (name === 'title') node.title = String(value || '');
      setAttribute(name, value);
    };
    node.removeAttribute = name => {
      if (name === 'disabled') node.disabled = false;
      if (name === 'title') node.title = '';
      removeAttribute(name);
    };
    nodes.set(id, node);
    if (kind === 'button') controls.push(node);
    return node;
  };
  const body = addElement('body');
  const context = vm.createContext({
    document: {
      body,
      hidden: false,
      getElementById,
      querySelectorAll: selector => controls.filter(control => control.matches(selector)),
      addEventListener() {},
    },
    window: {
      addEventListener() {},
      setInterval: () => 0,
      setTimeout,
      clearTimeout,
      CrystelfAuth: {
        fetchAuthStatus: () => Promise.resolve().then(() => authResponder()),
      },
      CrystelfRequest: {
        buildHeaders: value => value || {},
        fetchJson: (url, init) => fetchResponder ? fetchResponder(url, init) : Promise.resolve({}),
        postJson: (url, payload, init) => postResponder ? postResponder(url, payload, init) : Promise.resolve({}),
      },
    },
    HTMLElement: FixtureElement,
    HTMLButtonElement: FixtureButton,
    HTMLInputElement: FixtureInput,
    HTMLTextAreaElement: FixtureTextArea,
    performance: { now: () => 0 },
    navigator: { userAgent: 'fixture' },
    console,
    setTimeout,
    clearTimeout,
  });
  new vm.Script(`${source}\nglobalThis.__apiSettingsState = apiSettingsState;\nglobalThis.postJson = postJson;\nglobalThis.fetchJson = fetchJson;`, { filename: file }).runInContext(context);
  return {
    context,
    state: context.__apiSettingsState,
    controls,
    addElement,
    addButton: (id, dataset = {}) => addElement(id, { dataset }, 'button'),
    setAuth(value) {
      authResponder = typeof value === 'function' ? value : () => Promise.resolve(value);
    },
    setFetch(fn) { fetchResponder = fn; },
    setPost(fn) { postResponder = fn; },
  };
}

scenario('auth 状态代际：登录使旧状态失效且旧 finally 不清理新 statusPromise', async () => {
  const h = createAuthHarness();
  const staleStatus = h.auth.fetchAuthStatus();
  assert.equal(h.requests[0].url, '/api/auth/status');
  const login = h.auth.login('synthetic-token');
  assert.equal(h.requests[1].url, '/api/auth/login');
  h.respond(1, { authorized: true, csrfToken: 'login-csrf' });
  await login;

  const currentStatus = h.auth.fetchAuthStatus();
  assert.equal(h.requests[2].url, '/api/auth/status');
  h.respond(0, { authorized: false, csrfToken: 'stale-csrf' });
  await assert.rejects(staleStatus, error => error?.code === 'AUTH_STATUS_STALE');
  assert.equal(h.auth.getCsrfToken(), 'login-csrf');

  const joinedStatus = h.auth.fetchAuthStatus();
  assert.equal(h.requests.length, 3, '旧请求 finally 不得清掉新 statusPromise 并诱发重复请求');
  h.respond(2, { authorized: true, csrfToken: 'current-csrf' });
  await currentStatus;
  await joinedStatus;
  assert.equal(h.auth.getCsrfToken(), 'current-csrf');
});

scenario('auth 票据登录使旧状态响应失效', async () => {
  const h = createAuthHarness();
  const staleStatus = h.auth.fetchAuthStatus();
  const ticketLogin = h.auth.consumeLoginTicket('synthetic-ticket');
  assert.match(h.requests[1].url, /^\/api\/auth\/login-ticket\?ticket=/);
  h.respond(1, { authorized: true, csrfToken: 'ticket-csrf' });
  await ticketLogin;
  h.respond(0, { authorized: false, csrfToken: 'stale-ticket-csrf' });
  await assert.rejects(staleStatus, error => error?.code === 'AUTH_STATUS_STALE');
  assert.equal(h.auth.getCsrfToken(), 'ticket-csrf');
});

scenario('auth 退出清除 CSRF 并使在途状态响应失效', async () => {
  const h = createAuthHarness();
  const initialStatus = h.auth.fetchAuthStatus();
  h.respond(0, { authorized: true, csrfToken: 'before-logout-csrf' });
  await initialStatus;
  const staleStatus = h.auth.fetchAuthStatus();
  const logout = h.auth.logout();
  assert.equal(h.requests[2].url, '/api/auth/logout');
  assert.equal(h.requests[2].init.headers.get('X-Crystelf-CSRF'), 'before-logout-csrf');
  assert.equal(h.auth.status, null);
  assert.equal(h.auth.getCsrfToken(), '');
  h.respond(1, { authorized: true, csrfToken: 'stale-logout-csrf' });
  await assert.rejects(staleStatus, error => error?.code === 'AUTH_STATUS_STALE');
  h.respond(2, {});
  await logout;
  assert.equal(h.auth.status, null);
  assert.equal(h.auth.getCsrfToken(), '');
});

scenario('auth 状态 8 秒超时：中止请求、清理 timer/statusPromise，后续可重试', async () => {
  const h = createAuthHarness();
  const pending = h.auth.fetchAuthStatus().catch(error => error);
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.length, 1, 'auth 状态请求必须设置超时 timer');
  assert.equal(h.timers[0].ms, 8000);
  assert.ok(h.requests[0].init.signal, 'auth 状态请求必须携带 AbortController signal');
  h.timers[0].fn();
  const error = await pending;
  assert.equal(error.code, 'AUTH_STATUS_TIMEOUT');
  assert.equal(h.requests[0].init.signal.aborted, true);
  assert.equal(h.state.statusPromise, null, '超时后必须清理 statusPromise');
  assert.equal(h.timers[0].cleared, true, '超时 settle 后必须清理 timer');

  const retry = h.auth.fetchAuthStatus();
  assert.equal(h.requests.length, 2, '超时后的下一次调用必须发起新状态请求');
  h.respond(1, { authorized: true, canWrite: true, csrfToken: 'after-timeout-csrf' });
  await retry;
  assert.equal(h.auth.getCsrfToken(), 'after-timeout-csrf');
  assert.equal(h.timers[1].cleared, true, '成功响应也必须清理 timer');
});

scenario('写请求无法确认 auth 时抛出 AUTH_STATUS_UNAVAILABLE，超时恢复后可继续', async () => {
  const h = createAuthHarness();
  const blocked = h.window.fetch('/api/fixture/write', {
    method: 'POST',
    body: JSON.stringify({ fixture: true }),
  }).catch(error => error);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, '/api/auth/status');
  assert.equal(h.timers.length, 1);
  h.timers[0].fn();
  const error = await blocked;
  assert.equal(error.code, 'AUTH_STATUS_UNAVAILABLE');
  assert.match(error.message, /未发送|无法确认/);
  assert.equal(h.requests.length, 1, '未确认 auth 时不得发送写请求');
  assert.equal(h.state.statusPromise, null);

  const retry = h.window.fetch('/api/fixture/write', {
    method: 'POST',
    body: JSON.stringify({ fixture: true }),
  });
  assert.equal(h.requests.length, 2);
  h.respond(1, { authorized: true, canWrite: true, csrfToken: 'retry-csrf' });
  await flush();
  assert.equal(h.requests.length, 3);
  assert.equal(h.requests[2].method, 'POST');
  assert.equal(h.requests[2].init.headers.get('X-Crystelf-CSRF'), 'retry-csrf');
  h.respond(2, { success: true });
  assert.equal((await retry).status, 200);
});

scenario('bootstrap 初始化接口允许无 CSRF 写入，其他写接口仍被拒绝', async () => {
  const h = createAuthHarness();
  const save = h.window.fetch('/api/plugin-settings/save', {
    method: 'POST',
    body: JSON.stringify({ data: { 'config.webConsoleToken': 'synthetic' } }),
  });
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, '/api/auth/status');
  h.respond(0, {
    authorized: false,
    canWrite: true,
    bootstrapMode: true,
    mustChangeToken: true,
    csrfToken: '',
  });
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].url, '/api/plugin-settings/save');
  assert.equal(h.requests[1].init.headers, undefined, 'bootstrap 写请求不得带空 CSRF');
  h.respond(1, { success: true });
  assert.equal((await save).status, 200);

  const blocked = h.window.fetch('/api/agent/workbench', {
    method: 'POST',
    body: JSON.stringify({ fixture: true }),
  }).catch(error => error);
  assert.equal(h.requests.length, 3);
  h.respond(2, { authorized: false, canWrite: true, bootstrapMode: true, csrfToken: '' });
  await flush();
  const error = await blocked;
  assert.equal(error.code, 'AUTH_STATUS_UNAVAILABLE');
  assert.equal(h.requests.length, 3, 'bootstrap 之外的写接口不得发送');
});

scenario('CSRF 403 刷新鉴权且新 token 变化后只重试一次写请求', async () => {
  const h = createAuthHarness();
  const initial = h.auth.fetchAuthStatus();
  h.respond(0, { authorized: true, canWrite: true, csrfToken: 'old-csrf' });
  await initial;

  const write = h.window.fetch('/api/fixture/write', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'preserved' }),
  });
  assert.equal(h.requests[1].init.headers.get('X-Crystelf-CSRF'), 'old-csrf');
  h.respond(1, { success: false, error: 'CSRF invalid' }, {
    status: 403,
    headers: { 'X-Crystelf-CSRF-Invalid': '1' },
  });
  await flush();
  assert.equal(h.auth.status, null, 'CSRF 403 必须立即使旧鉴权状态失效');
  assert.equal(h.requests.length, 3);
  assert.equal(h.requests[2].url, '/api/auth/status');
  h.respond(2, { authorized: true, canWrite: true, csrfToken: 'new-csrf' });
  await flush();
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3].method, 'POST');
  assert.equal(h.requests[3].init.headers.get('X-Crystelf-CSRF'), 'new-csrf');
  assert.equal(h.requests[3].init.body, JSON.stringify({ value: 'preserved' }));
  h.respond(3, { success: true });
  assert.equal((await write).status, 200);
});

scenario('并发 CSRF 403 共享单飞刷新，并按各自载荷重试一次', async () => {
  const h = createAuthHarness();
  const initial = h.auth.fetchAuthStatus();
  h.respond(0, { authorized: true, canWrite: true, csrfToken: 'shared-old-csrf' });
  await initial;

  const first = h.window.fetch('/api/fixture/first', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'first' }),
  });
  const second = h.window.fetch('/api/fixture/second', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'second' }),
  });
  h.respond(1, { success: false }, { status: 403, headers: { 'X-Crystelf-CSRF-Invalid': '1' } });
  await flush();
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3].url, '/api/auth/status');
  assert.ok(h.state.csrfRefreshPromise, '首个 403 必须发布共享刷新 promise');
  const sharedStatusPromise = h.state.statusPromise;

  h.respond(2, { success: false }, { status: 403, headers: { 'X-Crystelf-CSRF-Invalid': '1' } });
  await flush();
  assert.equal(h.requests.length, 4, '第二个并发 403 必须加入同一刷新，不得互相 invalidate');
  assert.equal(h.state.statusPromise, sharedStatusPromise, '共享刷新不得被第二个 403 吊销');

  h.respond(3, { authorized: true, canWrite: true, csrfToken: 'shared-new-csrf' });
  await flush();
  assert.equal(h.requests.length, 6, '两个写请求应各自重试一次');
  assert.deepEqual(h.requests.slice(4).map(request => request.url), ['/api/fixture/first', '/api/fixture/second']);
  assert.deepEqual(h.requests.slice(4).map(request => request.init.headers.get('X-Crystelf-CSRF')), [
    'shared-new-csrf', 'shared-new-csrf',
  ]);
  assert.deepEqual(h.requests.slice(4).map(request => request.init.body), [
    JSON.stringify({ value: 'first' }), JSON.stringify({ value: 'second' }),
  ]);
  h.respond(4, { success: true });
  h.respond(5, { success: true });
  assert.deepEqual(await Promise.all([first, second]).then(responses => responses.map(response => response.status)), [200, 200]);
  assert.equal(h.state.csrfRefreshPromise, null, '共享刷新结束后必须清理');
});

scenario('CSRF 403 重试使用 Request clone，保留方法、请求体和旧请求对象', async () => {
  const h = createAuthHarness();
  const initial = h.auth.fetchAuthStatus();
  h.respond(0, { authorized: true, canWrite: true, csrfToken: 'request-old-csrf' });
  await initial;
  const request = new Request('https://fixture.invalid/api/fixture/write', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'request-body',
  });
  const write = h.window.fetch(request);
  h.respond(1, { success: false }, { status: 403, headers: { 'X-Crystelf-CSRF-Invalid': '1' } });
  await flush();
  assert.equal(h.requests.length, 3);
  h.respond(2, { authorized: true, canWrite: true, csrfToken: 'request-new-csrf' });
  await flush();
  assert.equal(h.requests.length, 4);
  const retried = h.requests[3].input;
  assert.ok(retried instanceof Request);
  assert.notEqual(retried, request, '重试必须使用 clone，不能复用已消费的 Request');
  assert.equal(retried.method, 'POST');
  assert.equal(retried.headers.get('X-Crystelf-CSRF'), 'request-new-csrf');
  assert.equal(await retried.clone().text(), 'request-body');
  h.respond(3, { success: true });
  await write;
});

scenario('Request 的 init.method 覆盖也按写请求执行 auth 与 CSRF 预检', async () => {
  const h = createAuthHarness();
  const request = new Request('https://fixture.invalid/api/fixture/write');
  const write = h.window.fetch(request, { method: 'POST', body: 'override-body' });
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, '/api/auth/status');
  h.respond(0, { authorized: true, canWrite: true, csrfToken: 'override-csrf' });
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].method, 'POST');
  assert.equal(h.requests[1].init.headers?.get('X-Crystelf-CSRF') || h.requests[1].input?.headers?.get('X-Crystelf-CSRF'), 'override-csrf');
  assert.equal(await h.requests[1].input.clone().text(), 'override-body');
  h.respond(1, { success: true });
  await write;
});

scenario('普通 403 不刷新鉴权也不重试', async () => {
  const h = createAuthHarness();
  const initial = h.auth.fetchAuthStatus();
  h.respond(0, { authorized: true, canWrite: true, csrfToken: 'ordinary-csrf' });
  await initial;
  const write = h.window.fetch('/api/fixture/write', { method: 'POST', body: '{}' });
  h.respond(1, { success: false }, { status: 403 });
  assert.equal((await write).status, 403);
  assert.equal(h.requests.length, 2);
  assert.equal(h.auth.getCsrfToken(), 'ordinary-csrf');
});

for (const [label, status] of [
  ['新 CSRF 未变化', { authorized: true, canWrite: true, csrfToken: 'same-csrf' }],
  ['新快照只读', { authorized: true, canWrite: false, csrfToken: 'readonly-csrf' }],
  ['新快照缺少可写标记', { authorized: true, csrfToken: 'unknown-csrf' }],
  ['新快照未登录', { authorized: false, canWrite: false, csrfToken: '' }],
]) {
  scenario(`CSRF 403 在${label}时不重试`, async () => {
    const h = createAuthHarness();
    const initial = h.auth.fetchAuthStatus();
    h.respond(0, { authorized: true, canWrite: true, csrfToken: 'same-csrf' });
    await initial;
    const write = h.window.fetch('/api/fixture/write', { method: 'POST', body: '{}' });
    h.respond(1, { success: false }, { status: 403, headers: { 'X-Crystelf-CSRF-Invalid': '1' } });
    await flush();
    assert.equal(h.requests.length, 3);
    h.respond(2, status);
    assert.equal((await write).status, 403);
    assert.equal(h.requests.length, 3, '新 token 未变化或仍不可写时不得重试');
  });
}

scenario('CSRF 重试再次返回 403 时不发起第三次写请求', async () => {
  const h = createAuthHarness();
  const initial = h.auth.fetchAuthStatus();
  h.respond(0, { authorized: true, canWrite: true, csrfToken: 'first-csrf' });
  await initial;
  const write = h.window.fetch('/api/fixture/write', { method: 'POST', body: '{}' });
  h.respond(1, { success: false }, { status: 403, headers: { 'X-Crystelf-CSRF-Invalid': '1' } });
  await flush();
  h.respond(2, { authorized: true, canWrite: true, csrfToken: 'second-csrf' });
  await flush();
  assert.equal(h.requests.length, 4);
  h.respond(3, { success: false }, { status: 403, headers: { 'X-Crystelf-CSRF-Invalid': '1' } });
  assert.equal((await write).status, 403);
  await flush();
  assert.equal(h.requests.length, 4, '每个写请求最多刷新并重试一次');
});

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

scenario('完整历史单飞：A 加载中切 B 再切回 A 不会重复发起同一会话请求', async () => {
  const h = harness({
    taskItems: [
      fixtureTask('A', { opencodeSessionId: 'opencode-A' }),
      fixtureTask('B', { opencodeSessionId: 'opencode-B' }),
      fixtureTask('C'),
    ],
  });
  h.prime('A');
  const pending = [];
  h.context.agentFetchJson = url => new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
  const firstA = h.context.loadSessionHistory();
  assert.equal(pending.length, 1);
  assert.match(pending[0].url, /\/tasks\/A\/history\?limit=500$/);
  assert.equal(h.state.nativeHistoryRequests.has('A'), true);
  // 切到 B 并加载 B：A 的在途记录不能被清掉，B 可以独立发起
  h.context.setAgentSelectedTaskId('B');
  h.context.renderSelectedTask(h.state.payload);
  const firstB = h.context.loadSessionHistory();
  assert.equal(pending.length, 2);
  assert.match(pending[1].url, /\/tasks\/B\/history\?limit=500$/);
  // 切回 A：按钮根据按 taskId 的在途记录保持 loading，再次点击被单飞拦截
  h.context.setAgentSelectedTaskId('A');
  h.context.renderSelectedTask(h.state.payload);
  assert.equal(h.getElement('agent-history-load-btn').disabled, true);
  assert.equal(h.getElement('agent-history-load-btn').textContent, '加载中...');
  const duplicateA = h.context.loadSessionHistory();
  assert.equal(await duplicateA, false);
  assert.equal(pending.length, 2);
  // 旧 A 响应被代际守卫丢弃，但只清理自己的在途条目；B 仍在途
  pending[0].resolve({ messages: [{ id: 'a-history', role: 'assistant', content: 'A 历史' }], loadedCount: 1, hasMore: false });
  assert.equal(await firstA, false);
  assert.equal(h.state.nativeHistoryRequests.has('A'), false);
  assert.equal(h.state.nativeHistoryRequests.has('B'), true);
  assert.equal(h.state.nativeHistoryByTask.has('A'), false);
  // 当前仍停在 A：按钮应从 loading 恢复，允许重新加载
  assert.equal(h.getElement('agent-history-load-btn').disabled, false);
  pending[1].resolve({ messages: [{ id: 'b-history', role: 'assistant', content: 'B 历史' }], loadedCount: 1, hasMore: false });
  assert.equal(await firstB, false);
  assert.equal(h.state.nativeHistoryRequests.size, 0);
  // 请求结束后再次点击才会发起新的 A 请求
  const retryA = h.context.loadSessionHistory();
  assert.equal(pending.length, 3);
  assert.match(pending[2].url, /\/tasks\/A\/history\?limit=500$/);
  pending[2].resolve({ messages: [{ id: 'a-history', role: 'assistant', content: 'A 历史' }], loadedCount: 1, hasMore: false });
  assert.equal(await retryA, true);
  assert.equal(h.state.nativeHistoryRequests.size, 0);
  assert.equal(h.state.nativeHistoryByTask.has('A'), true);
});

scenario('完整历史缓存 TTL：过期仍展示旧缓存并后台重拉，失败保留缓存，冷却后可重试', async () => {
  const h = harness({ taskItems: [fixtureTask('A', { opencodeSessionId: 'opencode-A' }), fixtureTask('B')] });
  h.prime('A');
  const task = h.state.payload.tasks.find(item => item.id === 'A');
  let requests = 0;
  let failRequest = null;
  h.context.agentFetchJson = () => {
    requests += 1;
    if (requests === 2) {
      return new Promise((resolve, reject) => { failRequest = reject; });
    }
    return Promise.resolve({ messages: [{ id: `history-${requests}`, role: 'assistant', content: `完整历史${requests}` }], loadedCount: 1, hasMore: false });
  };
  h.setTime(1000);
  assert.equal(await h.context.loadSessionHistory(), true);
  assert.equal(requests, 1);
  const meta = h.state.nativeHistoryMetaByTask.get('A');
  assert.equal(meta.cachedAt, 1000);
  // TTL 内继续使用缓存，不额外请求
  h.setTime(1000 + 5 * 60 * 1000 - 1);
  assert.equal(h.context.readCachedNativeHistory(task).length, 1);
  assert.equal(requests, 1);
  // 达到 TTL：本次渲染仍返回旧缓存，同时排一次后台重拉（稍后失败）
  h.setTime(1000 + 5 * 60 * 1000);
  const stale = h.context.readCachedNativeHistory(task);
  assert.equal(stale.length, 1);
  assert.equal(h.state.nativeHistoryByTask.get('A'), stale);
  await flush();
  await flush();
  assert.equal(requests, 2);
  assert.equal(typeof failRequest, 'function');
  // 模拟慢失败（30s 后），冷却应从失败时刻重新计算
  h.setTime(1000 + 5 * 60 * 1000 + 30000);
  failRequest(new Error('fixture history down'));
  await flush();
  await flush();
  // 失败后旧缓存与 meta.cachedAt 都保留，页面不会闪回普通消息
  assert.equal(h.state.nativeHistoryByTask.get('A').length, 1);
  assert.equal(h.state.nativeHistoryMetaByTask.get('A').cachedAt, 1000);
  // 失败后 60s 内再次查看：仍返回旧缓存，且不重复请求
  h.setTime(1000 + 5 * 60 * 1000 + 30000 + 59999);
  assert.equal(h.context.readCachedNativeHistory(task).length, 1);
  await flush();
  await flush();
  assert.equal(requests, 2);
  // 失败满 60s 后允许重试；成功替换缓存并刷新 cachedAt
  h.setTime(1000 + 5 * 60 * 1000 + 30000 + 60000);
  assert.equal(h.context.readCachedNativeHistory(task).length, 1);
  await flush();
  await flush();
  assert.equal(requests, 3);
  assert.equal(h.state.nativeHistoryByTask.get('A').length, 1);
  assert.match(h.state.nativeHistoryByTask.get('A')[0].content, /完整历史3/);
  assert.equal(h.state.nativeHistoryMetaByTask.get('A').cachedAt, 1000 + 5 * 60 * 1000 + 30000 + 60000);
});

scenario('任务删除中止该会话的完整历史请求，不影响其他会话在途记录', async () => {
  const h = harness({
    taskItems: [
      fixtureTask('A', { opencodeSessionId: 'opencode-A' }),
      fixtureTask('B', { opencodeSessionId: 'opencode-B' }),
    ],
  });
  h.prime('A');
  h.getElement('agent-native-mask').classList.add('hidden');
  h.context.EventSource = class {
    listeners = new Map();
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    send(name, data = {}) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
    close() {}
  };
  const pending = [];
  h.context.agentFetchJson = (url, init) => new Promise((resolve, reject) => {
    const entry = { url, signal: init?.signal, resolve, reject };
    pending.push(entry);
    const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (entry.signal?.aborted) abort();
    else entry.signal?.addEventListener?.('abort', abort, { once: true });
  });
  h.context.connectAgentEventStream();
  const firstA = h.context.loadSessionHistory();
  h.context.setAgentSelectedTaskId('B');
  h.context.renderSelectedTask(h.state.payload);
  const firstB = h.context.loadSessionHistory();
  assert.equal(pending.length, 2);
  h.state.eventSource.send('task_removed', { taskId: 'A' });
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].signal.aborted, false);
  assert.equal(h.state.nativeHistoryRequests.has('A'), false);
  assert.equal(h.state.nativeHistoryRequests.has('B'), true);
  assert.equal(await firstA, false);
  pending[1].resolve({ messages: [{ id: 'b-history', role: 'assistant', content: 'B 历史' }], loadedCount: 1, hasMore: false });
  assert.equal(await firstB, true);
  assert.equal(h.state.nativeHistoryRequests.size, 0);
});

scenario('replayGap 先中止在途完整历史请求，再清空缓存和 Map', async () => {
  const h = harness({
    taskItems: [
      fixtureTask('A', { opencodeSessionId: 'opencode-A' }),
      fixtureTask('B', { opencodeSessionId: 'opencode-B' }),
    ],
  });
  h.prime('A');
  h.getElement('agent-native-mask').classList.add('hidden');
  const originalFetch = h.context.agentFetchJson;
  const pending = [];
  h.context.agentFetchJson = (url, init) => {
    if (/\/tasks\/[AB]\/history\?limit=500$/.test(url)) {
      return new Promise((resolve, reject) => {
        const entry = { url, signal: init?.signal, resolve, reject };
        pending.push(entry);
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (entry.signal?.aborted) abort();
        else entry.signal?.addEventListener?.('abort', abort, { once: true });
      });
    }
    return originalFetch(url, init);
  };
  const firstA = h.context.loadSessionHistory();
  h.context.setAgentSelectedTaskId('B');
  h.context.renderSelectedTask(h.state.payload);
  const firstB = h.context.loadSessionHistory();
  assert.equal(pending.length, 2);
  h.state.nativeHistoryByTask.set('A', [{ id: 'cached-a' }]);
  h.state.nativeHistoryMetaByTask.set('A', { messageCount: 2, status: 'success', cachedAt: 1000 });
  const recovery = h.context.recoverAgentStream({ replayGap: true });
  // abortNativeHistory 在同步阶段完成；随后才进入全量刷新
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].signal.aborted, true);
  assert.equal(h.state.nativeHistoryRequests.size, 0);
  assert.equal(h.state.nativeHistoryByTask.has('A'), false);
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve();
  await recovery;
  assert.equal(await firstA, false);
  assert.equal(await firstB, false);
});

scenario('recoveryRequired 使用独立持久告警并锁定写操作，恢复后解除', () => {
  const h = harness();
  h.prime('A');
  h.state.accessMode = 'write';
  const control = element({ id: 'agent-zcode-goal-save', title: '保存目标' });
  h.controls.push(control);
  const base = h.state.payload;
  h.context.renderPayload({ data: { ...base, recoveryRequired: true, recoveryError: '任务分片校验失败，已保留现场' } });
  const banner = h.getElement('agent-recovery-banner');
  assert.equal(banner.classList.contains('hidden'), false);
  assert.match(banner.innerHTML, /Agent 数据恢复失败，需人工处理\/重启后重试/);
  assert.match(banner.innerHTML, /任务分片校验失败，已保留现场/);
  // 独立 recoveryLocked 叠加在 auth 之上：即使 auth 可写也禁用全部写入口
  assert.equal(h.state.recoveryLocked, true);
  assert.equal(h.context.agentCanWrite(), false);
  assert.equal(h.context.document.body.classList.contains('agent-readonly'), true);
  assert.equal(h.getElement('agent-prompt').disabled, true);
  assert.match(h.getElement('agent-prompt').placeholder, /数据恢复失败/);
  assert.equal(h.getElement('agent-run-btn').disabled, true);
  assert.match(h.getElement('agent-composer-hint').textContent, /数据恢复失败/);
  assert.equal(control.disabled, true);
  // 恢复锁定不是“全局只读”，权限横幅保持隐藏，避免误导
  assert.equal(h.getElement('agent-readonly-banner').classList.contains('hidden'), true);
  // 周期性刷新仍然显示；恢复后解除锁定并恢复 auth 可写状态
  h.context.renderPayload({ data: { ...base, recoveryRequired: true, recoveryError: '任务分片校验失败，已保留现场' } });
  assert.equal(banner.classList.contains('hidden'), false);
  h.context.renderPayload({ data: { ...base, recoveryRequired: false, recoveryError: '' } });
  assert.equal(banner.classList.contains('hidden'), true);
  assert.equal(banner.innerHTML, '');
  assert.equal(h.state.recoveryLocked, false);
  assert.equal(h.context.agentCanWrite(), true);
  assert.equal(h.context.document.body.classList.contains('agent-readonly'), false);
  assert.equal(h.getElement('agent-prompt').disabled, false);
  assert.equal(control.disabled, false);
});

scenario('维护/关闭失败 409 进入锁定横幅，而不是只显示加载失败，重新加载成功后解除', async () => {
  const h = harness();
  h.prime('A');
  h.state.accessMode = 'write';
  const originalFetch = h.context.fetchJson;
  const control = element({ id: 'agent-zcode-goal-save', title: '保存目标' });
  h.controls.push(control);
  h.context.fetchJson = async () => {
    throw Object.assign(new Error('Agent 存储正在维护，请稍后重试'), {
      status: 409,
      code: 'AGENT_BACKUP_MAINTENANCE',
    });
  };
  const maintenance = h.refresh({ quiet: true });
  const maintenanceOutcome = await maintenance.done;
  assert.equal(maintenanceOutcome.status, 'rejected');
  const banner = h.getElement('agent-maintenance-banner');
  assert.equal(banner.classList.contains('hidden'), false);
  assert.match(banner.innerHTML, /Agent 存储正在维护/);
  assert.match(banner.innerHTML, /data-agent-maintenance-retry/);
  assert.equal(h.state.maintenanceLocked, true);
  assert.equal(h.state.maintenanceCode, 'AGENT_BACKUP_MAINTENANCE');
  assert.equal(h.context.agentCanWrite(), false);
  assert.equal(h.getElement('agent-prompt').disabled, true);
  assert.match(h.getElement('agent-prompt').placeholder, /维护\/关闭/);
  assert.equal(h.getElement('agent-run-btn').disabled, true);
  assert.equal(control.disabled, true);
  // 维护锁不是“全局只读”，权限横幅保持隐藏，避免误导
  assert.equal(h.getElement('agent-readonly-banner').classList.contains('hidden'), true);
  assert.match(h.statuses[h.statuses.length - 1].text, /存储正在维护/);

  // 关闭失败使用更明确的文案与错误码
  h.context.fetchJson = async () => {
    throw Object.assign(new Error('Agent 工作台关闭失败，实例不可用'), {
      status: 409,
      code: 'AGENT_WORKBENCH_SHUTDOWN_FAILED',
    });
  };
  const shutdown = h.refresh({ quiet: true });
  assert.equal((await shutdown.done).status, 'rejected');
  assert.equal(h.state.maintenanceCode, 'AGENT_WORKBENCH_SHUTDOWN_FAILED');
  assert.match(banner.innerHTML, /关闭失败/);

  // 后端恢复后成功载荷自动解除维护锁并恢复写入口
  h.context.fetchJson = originalFetch;
  const recovered = h.refresh({ quiet: true });
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve();
  assert.equal((await recovered.done).status, 'fulfilled');
  assert.equal(h.state.maintenanceLocked, false);
  assert.equal(h.context.agentCanWrite(), true);
  assert.equal(banner.classList.contains('hidden'), true);
  assert.equal(h.getElement('agent-prompt').disabled, false);
  assert.equal(control.disabled, false);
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
  // 重连 ready 同样要核对状态；推进时钟越过 10s 节流窗口
  h.setTime(12000);
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('force'), '1');
  h.requests[1].resolve();
  await flush();
  assert.equal(h.state.earlierMessagesByTask.has('A'), true);
  stream.send('ready', { replayGap: true });
  // replayGap 需要立即丢弃可能与缺口重叠的分页/完整历史缓存，且不受 ready 节流影响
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

scenario('ready 全量刷新节流：10s 窗口内重复 ready 不重复请求，窗口外恢复', async () => {
  const h = harness();
  h.prime();
  h.getElement('agent-native-mask').classList.add('hidden');
  h.context.EventSource = class {
    listeners = new Map();
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    send(name, data = {}) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
    close() {}
  };
  h.setTime(1000);
  h.context.connectAgentEventStream();
  const stream = h.state.eventSource;
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve();
  await flush();
  assert.equal(h.state.lastReadyRecoveryAt, 1000);
  assert.equal(h.state.lastFullRefreshAt, 1000);
  // 网络抖动：1s 后又收到 ready，10s 窗口内直接跳过
  h.setTime(2000);
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 1);
  h.setTime(10999);
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 1);
  // 越过窗口后恢复一次恢复性刷新
  h.setTime(11000);
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].query.get('force'), '1');
  h.requests[1].resolve();
  await flush();
  assert.equal(h.state.lastFullRefreshAt, 11000);
});

scenario('首个 ready 始终补窗口；紧随其后的 ready 落在 10s 窗口内时跳过，replayGap 不受影响', async () => {
  const h = harness();
  h.prime();
  h.getElement('agent-native-mask').classList.add('hidden');
  h.context.EventSource = class {
    listeners = new Map();
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    send(name, data = {}) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
    close() {}
  };
  h.setTime(1000);
  // 模拟初始 refreshAgentWorkbench 刚完成（lastFullRefreshAt=1000），首个 ready 紧随其后：
  // 首个 ready 仍要补一次窗口，不能因为初始 GET 刚完成就丢掉事件缺口。
  h.state.lastFullRefreshAt = 1000;
  h.context.connectAgentEventStream();
  const stream = h.state.eventSource;
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].query.get('force'), '1');
  h.requests[0].resolve();
  await flush();
  // 后续 ready 在同一 10s 窗口内直接跳过
  stream.send('ready', { replayGap: false });
  assert.equal(h.requests.length, 1);
  // replayGap 不受节流：仍要立即恢复并清空缓存
  h.state.earlierMessagesByTask.set('A', [{ id: 'older' }]);
  stream.send('ready', { replayGap: true });
  assert.equal(h.requests.length, 2);
  assert.equal(h.state.earlierMessagesByTask.has('A'), false);
  h.requests[1].resolve();
  await flush();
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
  h.context.postJson = async (url, payload) => { sent.push({ url, payload }); };
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/tasks', {}));
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'permissions', operation: 'revoke' }));
  // MCP connect（含缺省 mode）会启动检查进程，只读下必须拒绝；status 才是纯读取
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'mcp', mode: 'connect' }));
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'mcp' }));
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'mcp', operation: 'disconnect' }));
  await h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'permissions' });
  await h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'mcp', mode: 'status' });
  // operation 非空即使写着 status 也不算纯读取
  await assert.rejects(h.context.agentPostJson('/api/agent-workbench/zcode/inspect', { action: 'mcp', operation: 'status' }));
  await h.context.agentPostJson('/api/agent-workbench/search', { type: 'file', query: 'name' });
  assert.equal(sent.length, 3);
});

scenario('只读同步：写入口禁用，会话控制与目标管理入口保留，恢复时保留业务 disabled/title', () => {
  const h = harness();
  h.prime('A');
  const sessionButton = element({ id: 'agent-zcode-session-btn', title: '会话控制' });
  const manageGoal = element({ dataset: { zcodeGoalAction: 'manage' }, title: '管理' });
  const pauseGoal = element({ dataset: { zcodeGoalAction: 'pause' }, title: '暂停' });
  const resumeGoal = element({ dataset: { zcodeGoalAction: 'resume' }, title: '继续' });
  const sessionSave = element({ id: 'agent-zcode-session-save', title: '应用运行配置' });
  const busyGoalSave = element({ id: 'agent-zcode-goal-save', disabled: true, title: '执行中' });
  const busyGoalResume = element({ id: 'agent-zcode-goal-resume', disabled: true, title: '等待执行结束' });
  const workflowDelete = element({ dataset: { zcodeWorkflowDelete: 'release', zcodeWorkflowScope: 'project' }, title: '删除' });
  const mcpConnect = element({ dataset: { opencodeMcpAction: 'connect' }, title: '连接' });
  const mcpAuth = element({ dataset: { opencodeMcpAction: 'auth' }, title: '授权' });
  const mcpAuthenticate = element({ dataset: { opencodeMcpAction: 'authenticate' }, title: '完成授权' });
  const mcpDisconnect = element({ dataset: { opencodeMcpAction: 'disconnect' }, title: '断开' });
  const zcodeMcpReconnect = element({ dataset: { zcodeMcpReconnect: '' }, title: '重连' });
  const zcodeMcpDisconnect = element({ dataset: { zcodeMcpDisconnect: '' }, title: '断开' });
  const zcodeMcpRefresh = element({ dataset: { zcodeMcpRefresh: '' }, title: '刷新 MCP' });
  const zcodeMcpTest = element({ dataset: { zcodeMcpTestIndex: '0' }, title: '检查' });
  const zcodeMcpAuthLink = element({ dataset: { zcodeMcpAuth: '1' }, title: '授权链接' });
  const worktreeReset = element({ dataset: { worktreeAction: 'reset' }, title: '重置' });
  const worktreeRemove = element({ dataset: { worktreeAction: 'remove' }, title: '删除' });
  const projectSave = element({ id: 'agent-project-save', title: '保存' });
  const projectDelete = element({ id: 'agent-project-delete', title: '删除项目' });
  const newProject = element({ id: 'agent-new-project-btn', title: '新建项目' });
  const editProject = element({ dataset: { editProject: 'custom-1' }, title: '编辑项目' });
  const taskPriority = element({ id: 'agent-task-priority', title: '排队优先级' });
  h.controls.push(
    sessionButton, manageGoal, pauseGoal, resumeGoal, sessionSave, busyGoalSave, busyGoalResume, workflowDelete,
    mcpConnect, mcpAuth, mcpAuthenticate, mcpDisconnect, zcodeMcpReconnect, zcodeMcpDisconnect,
    zcodeMcpRefresh, zcodeMcpTest, zcodeMcpAuthLink,
    worktreeReset, worktreeRemove, projectSave, projectDelete, newProject, editProject, taskPriority,
  );
  h.state.accessMode = 'readonly';
  h.context.syncAgentWriteControls();
  // “会话控制”和能力中心的写操作被启用/禁用；目标横幅只隐藏 pause/resume，“管理”仍可打开
  assert.equal(sessionButton.disabled, false);
  assert.equal(sessionButton.title, '会话控制');
  assert.equal(manageGoal.disabled, false);
  assert.equal(manageGoal.title, '管理');
  assert.equal(pauseGoal.disabled, true);
  assert.equal(pauseGoal.getAttribute('aria-disabled'), 'true');
  assert.match(pauseGoal.title, /全局只读模式/);
  assert.equal(resumeGoal.disabled, true);
  assert.equal(sessionSave.disabled, true);
  assert.equal(busyGoalSave.disabled, true);
  assert.equal(busyGoalResume.disabled, true);
  assert.equal(workflowDelete.disabled, true);
  // OpenCode MCP 的连接/授权/完成授权/断开，以及 ZCode MCP 重连/断开都是写入口
  for (const control of [mcpConnect, mcpAuth, mcpAuthenticate, mcpDisconnect, zcodeMcpReconnect, zcodeMcpDisconnect]) {
    assert.equal(control.disabled, true);
    assert.equal(control.getAttribute('aria-disabled'), 'true');
  }
  // MCP 刷新会以 connect 启动检查进程、检查会执行握手：两者都是写入口。
  // 外部授权链接仍保留，避免把“查看授权地址”误当成写操作。
  for (const control of [zcodeMcpRefresh, zcodeMcpTest]) {
    assert.equal(control.disabled, true);
    assert.equal(control.getAttribute('aria-disabled'), 'true');
    assert.match(control.title, /全局只读模式/);
  }
  assert.equal(zcodeMcpAuthLink.disabled, false);
  // Worktree 重置/删除、项目保存/删除、新建/编辑项目与排队优先级在只读下全部禁用
  for (const control of [worktreeReset, worktreeRemove, projectSave, projectDelete, newProject, editProject, taskPriority]) {
    assert.equal(control.disabled, true);
    assert.equal(control.getAttribute('aria-disabled'), 'true');
  }
  // 只读期间业务结束 busy / 改写标题：恢复时不能覆盖当前业务状态
  busyGoalSave.disabled = false;
  pauseGoal.title = '业务恢复提示';
  h.state.accessMode = 'write';
  h.context.syncAgentWriteControls();
  assert.equal(pauseGoal.disabled, false);
  assert.equal(pauseGoal.getAttribute('aria-disabled'), null);
  assert.equal(pauseGoal.title, '业务恢复提示');
  // 原 disabled=true 的控件保留当前业务值；原 disabled=false 的恢复可点击
  assert.equal(busyGoalSave.disabled, false);
  assert.equal(busyGoalResume.disabled, true);
  assert.equal(busyGoalResume.title, '等待执行结束');
  assert.equal(sessionSave.disabled, false);
  assert.equal(sessionSave.title, '应用运行配置');
  assert.equal(workflowDelete.disabled, false);
  assert.equal(sessionButton.disabled, false);
  assert.equal(manageGoal.disabled, false);
  for (const control of [
    zcodeMcpRefresh, zcodeMcpTest, worktreeReset, worktreeRemove,
    projectSave, projectDelete, newProject, editProject, taskPriority,
  ]) {
    assert.equal(control.disabled, false);
    assert.equal(control.getAttribute('aria-disabled'), null);
  }
});

scenario('只读期间业务改 enabled/新标题，周期 sync 后恢复 write 以最近业务状态为准', () => {
  const h = harness();
  const busyGoalSave = element({ id: 'agent-zcode-goal-save', disabled: true, title: '执行中' });
  const newlyBusy = element({ id: 'agent-zcode-goal-clear', disabled: false, title: '清除' });
  h.controls.push(busyGoalSave, newlyBusy);
  h.state.accessMode = 'readonly';
  h.context.syncAgentWriteControls();
  assert.equal(busyGoalSave.disabled, true);
  assert.match(busyGoalSave.title, /全局只读模式/);
  // 两次周期权限刷新之间，业务结束 busy 并更新标题
  busyGoalSave.disabled = false;
  busyGoalSave.title = '业务新标题';
  // 另一个控件在只读期间新进入 busy（disabled=true + 新 title），不能恢复成可点击
  newlyBusy.disabled = true;
  newlyBusy.title = '业务执行中';
  // 30s 后的下一次只读 sync：基线必须更新为当前业务状态
  h.context.syncAgentWriteControls();
  assert.equal(busyGoalSave.disabled, true);
  assert.match(busyGoalSave.title, /全局只读模式/);
  h.state.accessMode = 'write';
  h.context.syncAgentWriteControls();
  assert.equal(busyGoalSave.disabled, false);
  assert.equal(busyGoalSave.title, '业务新标题');
  assert.equal(busyGoalSave.getAttribute('aria-disabled'), null);
  // 只读期间新进入 busy 的控件：恢复后保持业务 disabled 与业务标题
  assert.equal(newlyBusy.disabled, true);
  assert.equal(newlyBusy.title, '业务执行中');
});

scenario('setButtonBusy 操作结束不会解除只读禁用', () => {
  const h = harness();
  const button = h.getElement('agent-project-save');
  button.id = 'agent-project-save';
  button.title = '保存项目';
  h.controls.push(button);
  h.state.accessMode = 'readonly';
  h.context.setButtonBusy('agent-project-save', true, '保存项目', '保存中...');
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '保存中...');
  h.context.setButtonBusy('agent-project-save', false, '保存项目', '保存中...');
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '保存项目');
  assert.match(button.title, /全局只读模式/);
  h.state.accessMode = 'write';
  h.context.syncAgentWriteControls();
  assert.equal(button.disabled, false);
  assert.equal(button.title, '保存项目');
});

scenario('模型管理测试连接 finally 重新套用只读禁用', async () => {
  const h = harness();
  h.state.accessMode = 'readonly';
  const button = element({ dataset: { managerProviderTest: '1' }, title: '测试连接' });
  h.controls.push(button);
  const editor = {
    querySelector: selector => ({
      '[data-manager-test-mode]': { value: 'chat' },
      '[data-manager-test-model]': { value: 'fixture-model' },
      '[data-manager-provider-test]': button,
    })[selector] || null,
  };
  const originalGetElement = h.context.getElement;
  h.context.getElement = id => id === 'agent-model-manager-editor' ? editor : originalGetElement(id);
  h.context.getActiveModelProviderDraft = () => ({
    name: 'fixture', baseApi: 'https://fixture.invalid/v1', models: [{ name: 'fixture-model' }],
  });
  let completeRequest;
  h.context.agentPostJson = () => new Promise(resolve => { completeRequest = resolve; });
  const file = path.join(root, 'lib/webConsole/public/agent-workbench-model-manager.js');
  const source = fs.readFileSync(file, 'utf8');
  runBlock(h.context, extract(source, file, 'async function testModelProvider()', 'function openProviderModels('));
  h.context.setProviderHealth = () => {};
  h.context.setProviderTestStatus = () => {};
  h.context.formatProviderHealthText = () => '连接正常';
  const pending = h.context.testModelProvider();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '测试中...');
  completeRequest({ ok: true });
  await pending;
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '测试连接');
  assert.match(button.title, /全局只读模式/);
});

scenario('模型获取 finally 重新同步写控件', async () => {
  const h = harness();
  h.state.accessMode = 'readonly';
  const fetchButton = element({ dataset: { managerModelFetchBtn: '1' }, title: '获取模型' });
  h.controls.push(fetchButton);
  const provider = { name: 'fixture', baseApi: 'https://fixture.invalid/v1', models: [] };
  h.context.getActiveModelProviderDraft = () => provider;
  h.context.clearProviderModelsError = () => {};
  h.context.showProviderModelsError = () => {};
  h.context.renderProviderModelsList = () => {};
  h.context.setProviderModelsBusy = busy => { h.state.providerModelsLoading = busy === true; };
  let completeRequest;
  h.context.agentPostJson = () => new Promise(resolve => { completeRequest = resolve; });
  let syncCalls = 0;
  const actualSync = h.context.syncAgentWriteControls;
  h.context.syncAgentWriteControls = () => { syncCalls += 1; actualSync(); };
  const file = path.join(root, 'lib/webConsole/public/agent-workbench-model-manager.js');
  const source = fs.readFileSync(file, 'utf8');
  runBlock(h.context, extract(source, file, 'function getProviderModelsIdentity(', '// 与后端同一套匹配：'));
  runBlock(h.context, extract(source, file, 'async function requestProviderModels()', 'function setProviderTestStatus('));
  const pending = h.context.requestProviderModels();
  assert.equal(h.state.providerModelsLoading, true);
  syncCalls = 0;
  completeRequest({ models: ['fixture-model'] });
  await pending;
  assert.equal(h.state.providerModelsLoading, false);
  assert(syncCalls >= 1, '模型获取结束后必须在 finally 同步写控件');
  assert.equal(fetchButton.disabled, true);
});

function createModelManagerHarness() {
  const h = harness();
  const file = path.join(root, 'lib/webConsole/public/agent-workbench-model-manager.js');
  const source = fs.readFileSync(file, 'utf8');
  runBlock(h.context, extract(source, file, 'function getProviderModelsIdentity(', '// 与后端同一套匹配：'));
  runBlock(h.context, extract(source, file, 'function modelEntryName(', '// 供应商连接健康状态'));
  runBlock(h.context, extract(source, file, 'function showProviderModelsError(', 'function setProviderTestStatus('));
  runBlock(h.context, extract(source, file, 'function openProviderModels(', 'function syncModelManagerBulkBar('));
  runBlock(h.context, extract(source, file, 'async function saveModelProviders(', '// 左栏：'));
  const managerStart = source.indexOf('function openModelManager()');
  assert(managerStart >= 0, 'Missing openModelManager');
  runBlock(h.context, {
    filename: file,
    lineOffset: source.slice(0, managerStart).split('\n').length - 1,
    code: source.slice(managerStart),
  });

  h.state.modelManagerSaving = false;
  h.state.modelManagerSaveVersion = 0;
  h.state.modelManagerActiveIndex = 0;
  h.state.modelProviderDraft = [
    { name: 'A', baseApi: 'https://a.example/v1', apiKey: '', apiProtocol: '', models: [] },
    { name: 'B', baseApi: 'https://b.example/v1', apiKey: '', apiProtocol: '', models: [] },
  ];
  h.state.modelManagerDirty = false;
  h.state.providerModelsRemote = [];
  h.state.providerModelsSelected = new Set();
  h.state.providerModelsLoading = false;
  h.state.payload = {};
  h.context.collectProviderKeyConflicts = () => [];
  h.context.getModelProviders = () => h.state.modelProviderDraft.map(provider => ({
    ...provider,
    models: provider.models.map(model => (typeof model === 'object' ? { ...model } : model)),
  }));
  h.context.readSettingsDraft = () => ({ fixture: 'draft' });
  h.context.refreshAgentWorkbench = async () => {};
  h.context.focusModelProviderApiKey = () => {};
  h.context.renderModelManager = () => { h.renderCalls += 1; };
  h.context.applySettings = config => { h.applied.push(config); };
  h.context.webConsoleAlert = async message => { h.alerts.push(message); };
  h.renderCalls = 0;
  h.applied = [];
  h.alerts = [];
  h.queuePosts = () => {
    const posts = [];
    h.context.agentPostJson = (url, payload) => new Promise((resolve, reject) => {
      posts.push({ url, payload, resolve, reject });
    });
    return posts;
  };
  return h;
}

scenario('模型拉取 A/B 乱序：旧供应商响应不覆盖新列表或 loading', async () => {
  const h = createModelManagerHarness();
  const posts = h.queuePosts();
  const requestA = h.context.requestProviderModels();
  h.state.modelManagerActiveIndex = 1;
  const requestB = h.context.requestProviderModels();
  assert.equal(posts.length, 2);
  posts[1].resolve({ models: ['model-b'] });
  await requestB;
  assert.deepEqual(h.state.providerModelsRemote, ['model-b']);
  assert.equal(h.state.providerModelsLoading, false);

  posts[0].resolve({ models: ['model-a'] });
  await requestA;
  assert.deepEqual(h.state.providerModelsRemote, ['model-b'], '旧 A 响应不得覆盖 B 的模型列表');
  assert.equal(h.state.providerModelsLoading, false, '旧 A 响应不得改写 B 的 loading');
});

scenario('模型拉取关闭重开：旧失败不清掉新请求的 loading，旧成功不写入新列表', async () => {
  const h = createModelManagerHarness();
  const posts = h.queuePosts();
  const oldRequest = h.context.requestProviderModels();
  h.context.closeProviderModels();
  h.context.openProviderModels();
  assert.equal(posts.length, 2);
  posts[0].reject(new Error('obsolete A failure'));
  await oldRequest;
  assert.equal(h.state.providerModelsLoading, true, '旧失败不得结束新请求的 loading');
  assert.deepEqual([...h.state.providerModelsRemote], []);

  posts[1].resolve({ models: ['fresh-a'] });
  await flush();
  assert.deepEqual(h.state.providerModelsRemote, ['fresh-a']);
  assert.equal(h.state.providerModelsLoading, false);
});

scenario('模型拉取供应商身份变化：旧响应与旧勾选结果不得应用到新身份', async () => {
  const h = createModelManagerHarness();
  const posts = h.queuePosts();
  const provider = h.state.modelProviderDraft[0];
  const pending = h.context.requestProviderModels();
  provider.baseApi = 'https://changed.example/v1';
  posts[0].resolve({ models: ['obsolete-model'] });
  await pending;
  assert.deepEqual([...h.state.providerModelsRemote], [], 'Base URL 改变后旧模型列表必须失效');

  const current = h.context.requestProviderModels();
  posts[1].resolve({ models: ['current-model'] });
  await current;
  h.state.modelManagerActiveIndex = 1;
  h.context.applyProviderModels();
  assert.deepEqual(h.state.modelProviderDraft[1].models, [], '旧供应商的勾选结果不得并入切换后的供应商');
});

scenario('模型保存防并发：第二次点击被拦截且只发送一次', async () => {
  const h = createModelManagerHarness();
  h.state.modelManagerDirty = true;
  h.getElement('agent-model-manager-mask').classList.remove('hidden');
  const posts = h.queuePosts();
  const providers = h.state.modelProviderDraft;
  const first = h.context.saveModelProviders(providers);
  assert.equal(h.state.modelManagerSaving, true);
  assert.equal(h.getElement('agent-model-manager-mask').inert, true, '保存期间必须锁定编辑与关闭');
  const second = h.context.saveModelProviders(providers);
  assert.equal(posts.length, 1, '保存进行中不得发起第二次设置请求');
  posts[0].resolve({ data: { config: { fixture: 'saved' } } });
  await Promise.all([first, second]);
  assert.equal(h.state.modelManagerSaving, false);
  assert.equal(h.getElement('agent-model-manager-mask').inert, false, '保存结束后必须解除锁定');
  assert.equal(posts.length, 1);
  assert.equal(h.getElement('agent-model-manager-mask').classList.contains('hidden'), true);
});

scenario('模型保存期间关闭和重开被锁定，迟到响应不清掉新草稿', async () => {
  const h = createModelManagerHarness();
  h.state.modelManagerDirty = true;
  const mask = h.getElement('agent-model-manager-mask');
  mask.classList.remove('hidden');
  const posts = h.queuePosts();
  const originalDraft = h.state.modelProviderDraft;
  const saving = h.context.saveModelProviders(originalDraft);
  await h.context.closeModelManager();
  h.context.openModelManager();
  assert.equal(mask.classList.contains('hidden'), false, '保存期间不得关闭管理弹层');
  assert.equal(h.state.modelProviderDraft, originalDraft, '保存期间重开不得替换当前草稿');

  // 即使存在绕过 DOM 锁的迟到编辑，保存响应也必须保留新草稿。
  originalDraft[0].name = 'new-draft-name';
  originalDraft[0].models.push({ name: 'new-draft-model' });
  h.state.modelManagerDirty = true;
  posts[0].resolve({ data: { config: { fixture: 'saved-old-draft' } } });
  await saving;
  assert.equal(h.state.modelProviderDraft, originalDraft);
  assert.equal(originalDraft[0].name, 'new-draft-name');
  assert.deepEqual(originalDraft[0].models, [{ name: 'new-draft-model' }]);
  assert.equal(h.state.modelManagerDirty, true, '新草稿仍必须标记为未保存');
  assert.equal(mask.classList.contains('hidden'), false, '存在新草稿时不得自动关闭');
});

scenario('模型保存失败后解除锁并可再次保存', async () => {
  const h = createModelManagerHarness();
  const posts = h.queuePosts();
  const first = h.context.saveModelProviders(h.state.modelProviderDraft);
  posts[0].reject(new Error('fixture save failed'));
  await first;
  assert.equal(h.state.modelManagerSaving, false);
  assert.equal(h.alerts.length, 1);

  const second = h.context.saveModelProviders(h.state.modelProviderDraft);
  assert.equal(posts.length, 2, '失败后必须允许第二次保存');
  posts[1].resolve({ data: { config: { fixture: 'saved' } } });
  await second;
  assert.equal(h.state.modelManagerSaving, false);
});

scenario('权限快照：瞬时失败保留上次已知模式，首次失败才 unavailable，恢复后解除只读', async () => {
  const h = harness();
  h.prime();
  // 首次失败：页面还没确认过权限，进入 unavailable，但仍可浏览
  h.context.agentFetchJson = async () => { throw new Error('fixture auth down'); };
  await h.context.applyAgentAccessMode();
  assert.equal(h.state.accessMode, 'unavailable');
  assert.equal(h.context.document.body.classList.contains('agent-readonly'), true);
  assert.match(h.getElement('agent-readonly-banner-text').textContent, /无法确认控制台写入权限/);
  assert.match(h.getElement('agent-prompt').placeholder, /无法确认写入权限/);
  assert.equal(h.getElement('agent-prompt').disabled, true);
  assert.equal(h.getElement('agent-run-btn').disabled, true);
  // 已知只读/可写时瞬时失败必须保留上次状态，不能把所有写操作永久锁死
  h.state.accessMode = 'readonly';
  await h.context.applyAgentAccessMode();
  assert.equal(h.state.accessMode, 'readonly');
  h.state.accessMode = 'write';
  await h.context.applyAgentAccessMode();
  assert.equal(h.state.accessMode, 'write');
  assert.equal(h.context.document.body.classList.contains('agent-readonly'), false);
  assert.equal(h.getElement('agent-prompt').disabled, false);
  assert.equal(h.getElement('agent-readonly-banner').classList.contains('hidden'), true);
  // 恢复成功后从 unavailable 回到 write
  h.state.accessMode = 'unavailable';
  h.context.agentFetchJson = async url => ({ url, authorized: true, canWrite: true });
  await h.context.applyAgentAccessMode();
  assert.equal(h.state.accessMode, 'write');
  assert.equal(h.context.document.body.classList.contains('agent-readonly'), false);
  // 另一标签页切换全局只读：下一次刷新要把输入框、运行键和横幅一起切过去
  h.context.agentFetchJson = async () => ({ authorized: true, canWrite: false });
  await h.context.applyAgentAccessMode();
  assert.equal(h.state.accessMode, 'readonly');
  assert.equal(h.context.document.body.classList.contains('agent-readonly'), true);
  assert.equal(h.getElement('agent-prompt').disabled, true);
  assert.match(h.getElement('agent-prompt').placeholder, /全局只读模式/);
  assert.equal(h.getElement('agent-run-btn').disabled, true);
  assert.equal(h.getElement('agent-readonly-banner').classList.contains('hidden'), false);
  assert.match(h.getElement('agent-readonly-banner-text').textContent, /全局只读模式/);
  // 并发刷新去重：同一时刻只保留一个在途请求
  let resolveStatus;
  let authRequests = 0;
  h.context.agentFetchJson = () => {
    authRequests += 1;
    return new Promise(resolve => { resolveStatus = resolve; });
  };
  const first = h.context.applyAgentAccessMode();
  const sharedRequest = h.state.accessModeRequest;
  const second = h.context.applyAgentAccessMode();
  assert.equal(h.state.accessModeRequest, sharedRequest);
  assert.equal(authRequests, 1);
  resolveStatus({ authorized: true, canWrite: true });
  await first;
  await second;
  assert.equal(h.state.accessMode, 'write');
});

scenario('未登录/会话失效显示重新登录入口，不伪装成全局只读', async () => {
  const h = harness();
  h.prime();
  h.context.agentFetchJson = async () => ({ authorized: false, canWrite: false });
  await h.context.applyAgentAccessMode();
  assert.equal(h.state.accessMode, 'unauthorized');
  assert.equal(h.context.agentCanWrite(), false);
  assert.equal(h.context.document.body.classList.contains('agent-readonly'), true);
  const banner = h.getElement('agent-readonly-banner');
  assert.equal(banner.classList.contains('hidden'), false);
  assert.match(h.getElement('agent-readonly-banner-text').textContent, /重新登录/);
  assert.doesNotMatch(h.getElement('agent-readonly-banner-text').textContent, /全局只读模式/);
  assert.equal(h.getElement('agent-access-login').classList.contains('hidden'), false);
  // 登录回跳必须带当前页面（含 task 查询），不能回首页丢失会话
  assert.equal(
    h.getElement('agent-access-login').getAttribute('href'),
    `/login.html?redirect=${encodeURIComponent('/agent-workbench.html?task=A')}`,
  );
  assert.equal(h.getElement('agent-access-retry').classList.contains('hidden'), true);
  assert.equal(h.getElement('agent-prompt').disabled, true);
  assert.match(h.getElement('agent-prompt').placeholder, /重新登录/);
  // 已登录但全局只读：回到只读提示，隐藏重新登录入口
  h.context.agentFetchJson = async () => ({ authorized: true, canWrite: false });
  await h.context.applyAgentAccessMode();
  assert.equal(h.state.accessMode, 'readonly');
  assert.match(h.getElement('agent-readonly-banner-text').textContent, /全局只读模式/);
  assert.equal(h.getElement('agent-access-login').classList.contains('hidden'), true);
});

scenario('lifecycle 关闭失败详情兼容 shutdownError/code/message 字段', () => {
  const h = harness();
  const lock = h.context.getAgentLifecycleLock({}, {
    lifecycle: {
      shuttingDown: true,
      shutdownFailed: true,
      code: 'AGENT_WORKBENCH_SHUTDOWN_FAILED',
      shutdownError: '端口 3000 仍被旧进程占用',
    },
  });
  assert.equal(lock.locked, true);
  assert.equal(lock.code, 'AGENT_WORKBENCH_SHUTDOWN_FAILED');
  assert.equal(lock.message, '端口 3000 仍被旧进程占用');
  // message 优先于 shutdownError，后端补字段后应直接透传到维护横幅
  h.context.renderAgentMaintenanceBanner({}, {
    lifecycle: { shutdownFailed: true, code: 'AGENT_WORKBENCH_SHUTDOWN_FAILED', message: '关闭超时', shutdownError: '旧进程占用' },
  }, { fromPayload: true });
  assert.equal(h.state.maintenanceLocked, true);
  assert.match(h.getElement('agent-maintenance-banner').innerHTML, /关闭超时/);
});

scenario('retry/resume/cleanup 遇 AGENT_ZCODE_STATE_RETAINED 二次确认后带 force 重发', async () => {
  const h = harness();
  h.prime('A');
  h.state.accessMode = 'write';
  h.context.invalidateNativeHistory = () => {};
  h.context.mergeStreamTask = () => {};
  h.context.refreshAgentWorkbench = async () => {};
  h.context.webConsoleAlert = async () => {};
  const confirms = [];
  h.context.webConsoleConfirm = async (message, options = {}) => {
    confirms.push({ message, options });
    return true;
  };
  let calls = [];
  let retains = 1;
  h.context.agentPostJson = async (url, payload = {}) => {
    calls.push({ url, payload });
    if (retains > 0 && payload.force !== true) {
      retains -= 1;
      throw Object.assign(new Error('旧进程未确认关闭'), { code: 'AGENT_ZCODE_STATE_RETAINED', status: 409 });
    }
    return { task: { id: 'A' }, message: '已清理', removedCount: 1 };
  };
  const forceCalls = () => calls.filter(call => call.payload.force === true);

  await h.context.retrySelectedTask();
  assert.equal(calls.length, 2);
  assert.equal(forceCalls().length, 1);
  assert.match(confirms[0].options.confirmText, /已确认旧进程退出/);

  calls = [];
  retains = 1;
  await h.context.resumeSelectedTask();
  assert.equal(calls.length, 2);
  assert.equal(forceCalls().length, 1);

  calls = [];
  retains = 1;
  confirms.length = 0;
  await h.context.cleanupZcodeState();
  // 第一次是破坏性清理确认，第二次才是旧进程退出确认
  assert.equal(confirms.length, 2);
  assert.match(confirms[0].options.confirmText, /清理/);
  assert.match(confirms[1].options.confirmText, /已确认旧进程退出/);
  assert.equal(calls.length, 2);
  assert.equal(forceCalls()[0].payload.force, true);
  assert.equal(forceCalls()[0].payload.confirmed, true);
});

function fixtureExternalSignal() {
  const listeners = new Set();
  return {
    aborted: false, reason: undefined,
    addEventListener(name, fn) { if (name === 'abort') listeners.add(fn); },
    removeEventListener(name, fn) { if (name === 'abort') listeners.delete(fn); },
    abort(reason) {
      this.aborted = true;
      this.reason = reason;
      for (const fn of [...listeners]) fn();
    },
    listenerCount: () => listeners.size,
  };
}

function requestTimeoutHarness() {
  const timers = [];
  const cleared = [];
  const requests = [];
  let timerSeq = 0;
  const fakeSetTimeout = (fn, ms) => {
    const id = ++timerSeq;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = id => {
    const timer = timers.find(item => item.id === id);
    if (timer) timer.cleared = true;
    cleared.push(id);
  };
  const fixtureRequest = (url, init) => {
    const entry = { url, init };
    requests.push(entry);
    return new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
      const signal = init?.signal;
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) abort();
      else signal?.addEventListener?.('abort', abort, { once: true });
    });
  };
  const context = vm.createContext({
    ...frontendRequestConstants,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    AbortController,
    agentWorkbenchState: { accessMode: 'write' },
    fetchJson: fixtureRequest,
    postJson: (url, payload, init) => fixtureRequest(url, init),
  });
  runBlock(context, requestHelperBlock);
  return { context, timers, cleared, requests };
}

scenario('请求超时兜底：AbortController+setTimeout 替代 AbortSignal.timeout，外部 signal 转发并清理', async () => {
  const t = requestTimeoutHarness();
  const external = fixtureExternalSignal();
  const fetchPromise = t.context.agentFetchJson('/fixture/fetch', { signal: external });
  assert.equal(t.timers.length, 1);
  assert.equal(t.timers[0].ms, frontendTimeouts.AGENT_FETCH_TIMEOUT_MS);
  assert.equal(t.requests.length, 1);
  assert.notEqual(t.requests[0].init.signal, external);
  assert.equal(external.listenerCount(), 1);
  external.abort();
  const externalError = await fetchPromise.catch(error => error);
  assert.equal(externalError.message, 'aborted');
  assert.notEqual(externalError.code, 'AGENT_REQUEST_TIMEOUT');
  assert.equal(t.requests[0].init.signal.aborted, true);
  assert.equal(t.timers[0].cleared, true, '请求 settle 后必须清理定时器');
  assert.equal(external.listenerCount(), 0, '请求 settle 后必须移除外部 signal 监听');
  // GET 默认 30s 超时：错误码必须是 AGENT_REQUEST_TIMEOUT，而不是“已取消”
  const fetchTimeoutPromise = t.context.agentFetchJson('/fixture/fetch-timeout');
  assert.equal(t.timers[1].ms, frontendTimeouts.AGENT_FETCH_TIMEOUT_MS);
  t.timers[1].fn();
  const fetchTimeoutError = await fetchTimeoutPromise.catch(error => error);
  assert.equal(fetchTimeoutError.message, '请求超时');
  assert.equal(fetchTimeoutError.code, 'AGENT_REQUEST_TIMEOUT');
  // POST 默认 90s 超时；超时后通过 AbortController 让 fetch 进入 reject
  const postPromise = t.context.agentPostJson('/fixture/post', {});
  assert.equal(t.timers[2].ms, frontendTimeouts.AGENT_REQUEST_TIMEOUT_MS);
  t.timers[2].fn();
  const postTimeoutError = await postPromise.catch(error => error);
  assert.equal(postTimeoutError.message, '请求超时');
  assert.equal(postTimeoutError.code, 'AGENT_REQUEST_TIMEOUT');
  assert.equal(t.requests[2].init.signal.aborted, true);
  // 显式长超时（关闭服务/清理状态）不能被默认 90s 截断
  const longPromise = t.context.agentPostJson('/fixture/long', {}, { timeoutMs: 600000 });
  assert.equal(t.timers[3].ms, 600000);
  t.timers[3].fn();
  const longTimeoutError = await longPromise.catch(error => error);
  assert.equal(longTimeoutError.code, 'AGENT_REQUEST_TIMEOUT');
  assert.equal(t.requests[3].init.signal.aborted, true);
});

scenario('完整历史超时提示“请求超时”，主动取消仍保持“请求已取消”', async () => {
  const h = harness({ taskItems: [fixtureTask('A', { opencodeSessionId: 'opencode-A' })] });
  h.prime('A');
  const alerts = [];
  h.context.webConsoleAlert = async message => { alerts.push(String(message || '')); };
  const timeoutError = Object.assign(new Error('请求已取消'), { code: 'AGENT_REQUEST_TIMEOUT' });
  h.context.agentFetchJson = async () => { throw timeoutError; };
  assert.equal(await h.context.loadSessionHistory(), false);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /请求超时/);
  assert.doesNotMatch(alerts[0], /已取消/);
  const canceledError = Object.assign(new Error('请求已取消'), { code: 'REQUEST_ABORTED' });
  h.context.agentFetchJson = async () => { throw canceledError; };
  assert.equal(await h.context.loadSessionHistory(), false);
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /请求已取消/);
  assert.doesNotMatch(alerts[1], /请求超时/);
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

scenario('system restore confirms selected files, refreshes the draft, and blocks stale saves on refresh failure', async () => {
  const settingsPath = path.join(root, 'lib/webConsole/public/system-settings.js');
  const settings = fs.readFileSync(settingsPath, 'utf8');
  const nodes = new Map();
  const files = [{ checked: true, dataset: { restoreFile: 'one' } }, { checked: true, dataset: { restoreFile: 'two' } }];
  const getElementById = id => {
    if (!nodes.has(id)) {
      const node = element();
      node.events = new Map();
      node.addEventListener = (name, fn) => node.events.set(name, fn);
      node.closest = () => null;
      node.focus = () => { context.focused = id; };
      node.showModal = () => { node.open = true; };
      node.close = () => { node.open = false; };
      node.querySelectorAll = selector => id === 'modal-content'
        ? (selector.endsWith(':checked') ? files.filter(file => file.checked) : files)
        : (id === 'plugin-settings-console-box' ? [{ dataset: { field: 'config.webConsoleHost' } }] : []);
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  const posted = [];
  const saves = [];
  let currentHost = 'initial.example.invalid';
  let settingsFailure = false;
  let resolveSettings;
  let holdSettings = false;
  let holdAuth = false;
  const timers = new Map();
  let timerId = 0;
  const field = 'config.webConsoleHost';
  const settingsPayload = () => ({ items: [{ field, label: 'Host', value: currentHost }] });
  const context = vm.createContext({
    AbortController,
    document: { getElementById, addEventListener() {} },
    pluginSettingsState: { payload: null, draft: {} },
    window: {
      setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
      clearTimeout: id => timers.delete(id),
      CrystelfConfigBackup: {
        readConfigBackupFile: async () => ({ source: 'fixture' }),
        renderRestoreSelectionHtml: () => '',
        previewRestoreConfigBackup: async (_parsed, selected) => {
          assert.deepEqual(Array.from(selected), ['two']);
          return { preview: {} };
        },
        renderRestorePreviewHtml: () => '',
        postJson: async (url, body) => {
          posted.push({ url, body });
          currentHost = 'restored.example.invalid';
          return {};
        },
      },
      CrystelfRequest: {
        fetchJson: async (url, { signal } = {}) => {
          if (url === '/api/auth/status') {
            if (holdAuth) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
            return { authorized: true, canWrite: true };
          }
          if (url !== '/api/plugin-settings') return { items: [] };
          if (settingsFailure) throw new Error('fixture settings read failure');
          if (holdSettings) return new Promise(resolve => { resolveSettings = () => resolve(settingsPayload()); });
          return settingsPayload();
        },
        postJson: async (url, { data }) => {
          saves.push({ url, data });
          return { data: settingsPayload() };
        },
      },
    },
  });
  const block = extract(settings, settingsPath, '(function () {', '})();');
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
  context.pluginSettingsState.draft[field] = 'draft.example.invalid';
  holdSettings = true;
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
  assert.equal(getElementById('modal-title').textContent, '恢复预览');
  assert.equal(posted.length, 0);
  holdAuth = true;
  confirm.events.get('click')();
  await flush();
  assert.equal(posted.length, 1);
  assert.deepEqual(Array.from(posted[0].body.selectedFiles), ['two']);
  const save = getElementById('sys-console-save-btn');
  assert.equal(save.disabled, true);
  assert.equal(context.pluginSettingsState.draft[field], undefined);
  await save.events.get('click')();
  assert.equal(saves.length, 0);
  holdSettings = false;
  resolveSettings();
  await flush();
  assert.match(getElementById('plugin-settings-console-box').innerHTML, /restored\.example\.invalid/);
  assert.equal(getElementById('modal-title').textContent, '恢复完成');
  assert.match(content.textContent, /正在重新确认控制台权限/);
  confirm.events.get('click')();
  await selected;
  assert.equal(context.focused, 'sys-restore-btn');
  assert.equal(save.disabled, true);
  const authTimeout = [...timers.values()].find(timer => timer.delay === 8000);
  assert.ok(authTimeout);
  authTimeout.fn();
  await flush();
  assert.equal(save.disabled, true);
  holdAuth = false;
  const retry = [...timers.values()].find(timer => timer.delay === 20000);
  assert.ok(retry);
  retry.fn();
  await flush();
  assert.equal(save.disabled, false);
  await save.events.get('click')();
  assert.equal(saves[0].data[field], 'restored.example.invalid');
  await flush();

  context.pluginSettingsState.draft[field] = 'another-draft.example.invalid';
  settingsFailure = true;
  const refreshFailed = start();
  await flush();
  confirm.events.get('click')();
  await flush();
  confirm.events.get('click')();
  await flush();
  assert.equal(getElementById('modal-title').textContent, '恢复完成');
  assert.match(content.textContent, /配置已生效，但控制台设置刷新失败/);
  confirm.events.get('click')();
  await refreshFailed;
  assert.equal(save.disabled, true);
  assert.equal(context.pluginSettingsState.payload, null);
  await save.events.get('click')();
  assert.equal(saves.length, 1);
});

scenario('dashboard 回滚权限乱序响应沿用 auth 代际且不覆盖最新只读状态', async () => {
  const auth = createAuthHarness();
  const file = path.join(root, 'lib/webConsole/public/dashboard-events.js');
  const source = fs.readFileSync(file, 'utf8');
  assert.equal((source.match(/CrystelfAuth\?\.fetchAuthStatus/g) || []).length >= 2, true, '刷新与点击预检都必须走共享鉴权');
  assert.doesNotMatch(source, /fetchJson\(['"]\/api\/auth\/status['"]\)/, 'dashboard 不得再绕过共享 auth 代际');
  let directAuthFetches = 0;
  const context = vm.createContext({
    window: { CrystelfAuth: auth.auth },
    fetchJson: () => { directAuthFetches += 1; throw new Error('不得直接请求 auth/status'); },
  });
  const block = extract(source, file, 'let configHistoryRollbackBusy', 'document.addEventListener(');
  runBlock(context, block, 'globalThis.getDashboardRollbackWritable = () => dashboardRollbackWritable;');
  const button = element();
  button.isConnected = true;

  const staleRefresh = context.refreshDashboardRollbackWritable(button);
  const login = auth.auth.login('synthetic-token');
  auth.respond(1, { authorized: true, canWrite: true, readOnly: false });
  await login;
  const latestRefresh = context.refreshDashboardRollbackWritable(button);
  auth.respond(2, { authorized: true, canWrite: false, readOnly: true });
  await latestRefresh;
  assert.equal(context.getDashboardRollbackWritable(), false);
  assert.equal(button.disabled, true);

  auth.respond(0, { authorized: true, canWrite: true, readOnly: false });
  await staleRefresh;
  assert.equal(context.getDashboardRollbackWritable(), false, '旧可写响应不得覆盖最新只读快照');
  assert.equal(button.disabled, true);
  assert.equal(directAuthFetches, 0);
});

scenario('dashboard 回滚在 auth 获取失败且未知权限时阻止确认框', async () => {
  const file = path.join(root, 'lib/webConsole/public/dashboard-events.js');
  const source = fs.readFileSync(file, 'utf8');
  const clickListeners = [];
  const modals = [];
  let rollbackRequests = 0;
  class FixtureElement {}
  const button = Object.assign(new FixtureElement(), {
    isConnected: true,
    disabled: false,
    title: '',
    dataset: { configHistoryRollback: 'history-1' },
    closest: selector => selector === '[data-config-history-rollback]' ? button : null,
  });
  const target = Object.assign(new FixtureElement(), {
    dataset: { configHistoryRollback: 'history-1' },
    closest: selector => selector === '[data-config-history-rollback]' ? button : null,
  });
  const context = vm.createContext({
    HTMLElement: FixtureElement,
    window: {
      CrystelfAuth: {
        fetchAuthStatus: async () => { throw new Error('fixture auth unavailable'); },
      },
    },
    document: {
      addEventListener(name, fn) {
        if (name === 'click') clickListeners.push(fn);
      },
    },
    openModal: async (title, message, options) => {
      modals.push({ title, message, options });
      return false;
    },
    rollbackConfigHistory: async () => { rollbackRequests += 1; },
    refresh: async () => {},
  });
  runBlock(context, extract(source, file, 'let configHistoryRollbackBusy', 'document.addEventListener('));
  runBlock(context, extract(source, file, "document.addEventListener('click'", "document.addEventListener('change'"));
  await clickListeners[0]({ target });
  assert.equal(rollbackRequests, 0);
  assert.equal(modals.some(modal => modal.title === '回滚配置'), false, '未知权限不得继续破坏性确认框');
  assert.equal(modals.some(modal => /无法确认.*权限|权限.*无法确认/.test(modal.title)), true);
  assert.equal(button.disabled, true, '未知权限应保持回滚入口禁用');
});

scenario('dashboard auth 刷新失败但已有可写快照时仍允许进入回滚确认', async () => {
  const file = path.join(root, 'lib/webConsole/public/dashboard-events.js');
  const source = fs.readFileSync(file, 'utf8');
  const clickListeners = [];
  const modals = [];
  let authFails = false;
  class FixtureElement {}
  const button = Object.assign(new FixtureElement(), {
    isConnected: true,
    disabled: false,
    title: '',
    closest: selector => selector === '[data-config-history-rollback]' ? button : null,
  });
  const target = Object.assign(new FixtureElement(), {
    dataset: { configHistoryRollback: 'history-1' },
    closest: selector => selector === '[data-config-history-rollback]' ? button : null,
  });
  const context = vm.createContext({
    HTMLElement: FixtureElement,
    window: {
      CrystelfAuth: {
        fetchAuthStatus: async () => {
          if (authFails) throw new Error('fixture auth unavailable');
          return { authorized: true, canWrite: true, readOnly: false };
        },
      },
    },
    document: {
      addEventListener(name, fn) {
        if (name === 'click') clickListeners.push(fn);
      },
    },
    openModal: async (title, message, options) => {
      modals.push({ title, message, options });
      return false;
    },
    rollbackConfigHistory: async () => { throw new Error('确认取消后不得回滚'); },
    refresh: async () => {},
  });
  runBlock(context, extract(source, file, 'let configHistoryRollbackBusy', 'document.addEventListener('));
  runBlock(context, extract(source, file, "document.addEventListener('click'", "document.addEventListener('change'"));
  await context.refreshDashboardRollbackWritable(button);
  authFails = true;
  await clickListeners[0]({ target });
  assert.equal(modals.length, 1);
  assert.equal(modals[0].title, '回滚配置');
  assert.equal(button.disabled, false, '已知可写快照不因本次刷新失败被永久锁死');
});

scenario('系统设置只读禁用保存；回滚成功后历史刷新失败仍报告回滚完成并展示 omitted/history 警告', async () => {
  const settingsPath = path.join(root, 'lib/webConsole/public/system-settings.js');
  const settings = fs.readFileSync(settingsPath, 'utf8');
  const nodes = new Map();
  const clickListeners = [];
  const createNode = id => {
    const node = element({ id });
    node.events = new Map();
    node.addEventListener = (name, fn) => node.events.set(name, fn);
    node.closest = () => null;
    node.focus = () => {};
    node.showModal = () => { node.open = true; };
    node.close = () => { node.open = false; };
    node.querySelectorAll = () => [];
    nodes.set(id, node);
    return node;
  };
  const getElementById = id => nodes.get(id) || createNode(id);
  const savePosts = [];
  const rollbackPosts = [];
  const focusListeners = [];
  let authReadOnly = true;
  const settingsField = 'config.webConsoleHost';
  let storedHost = 'before.example.invalid';
  let resolveRollback;
  let rollbackRequested = 0;
  const context = vm.createContext({
    document: {
      getElementById,
      addEventListener(name, fn) {
        if (name === 'click') clickListeners.push(fn);
      },
    },
    AbortController,
    window: {
      setTimeout: (fn, delay) => { if (delay !== 8000) fn(); return 0; },
      clearTimeout() {},
      location: { reload: () => {} },
      addEventListener(name, fn) {
        if (name === 'focus') focusListeners.push(fn);
      },
      CrystelfRequest: {
        fetchJson: async url => {
          if (url === '/api/auth/status') return { authorized: true, canWrite: !authReadOnly, readOnly: authReadOnly };
          if (url === '/api/agent-workbench/backups') return { items: [] };
          if (url === '/api/plugin-settings') {
            return { success: true, meta: { webConsoleReadOnly: true }, items: [{ field: settingsField, value: storedHost }] };
          }
          return { items: [] };
        },
        postJson: async (url, payload) => {
          savePosts.push({ url, payload });
          return { data: { items: [], meta: { webConsoleReadOnly: true } } };
        },
      },
      CrystelfConfigBackup: {},
      CrystelfTheme: {},
      CrystelfLocalCache: {},
    },
    pluginSettingsState: { payload: null, draft: {} },
    postJson: (url, payload) => {
      rollbackRequested += 1;
      rollbackPosts.push({ url, payload });
      return new Promise(resolve => { resolveRollback = resolve; });
    },
    refreshConfigHistoryPanel: async () => { throw new Error('历史接口不可用'); },
  });
  const block = extract(settings, settingsPath, '(function () {', '})();');
  runBlock(context, block, '})();');
  await flush();
  await flush();
  // 只读模式下保存按钮禁用，程序化触发监听器也只提示不请求
  const saveBtn = getElementById('sys-console-save-btn');
  assert.equal(saveBtn.disabled, true);
  assert.match(saveBtn.title, /只读/);
  saveBtn.events.get('click')();
  assert.match(getElementById('sys-console-save-status').textContent, /只读/);
  assert.equal(savePosts.some(item => item.url === '/api/plugin-settings/save'), false);

  // 只读下回滚入口同样必须被点击守卫拦住，不能先弹确认再等后端 403
  const rollbackButton = element({ dataset: { configHistoryRollback: 'history-1' }, title: '回滚' });
  const clickEvent = {
    target: {
      dataset: { configHistoryRollback: 'history-1' },
      closest: selector => selector === '[data-config-history-rollback]' ? rollbackButton : null,
    },
  };
  for (const listener of clickListeners) listener(clickEvent);
  await flush();
  assert.equal(rollbackRequested, 0);
  assert.equal(getElementById('modal-title').textContent, '只读模式');
  // 关闭只读提示弹窗，释放 openModal 的 modalResolver
  getElementById('modal-cancel-btn').events.get('click')();
  await flush();
  // 模拟回到页面时权限快照更新为可写：focus 刷新后回滚入口恢复
  authReadOnly = false;
  for (const listener of focusListeners) listener();
  await flush();
  await flush();
  assert.equal(rollbackButton.disabled, false);
  // 触发所有文档 click 监听器（系统设置的每个监听器都会自行判断 selector）
  for (const listener of clickListeners) listener(clickEvent);
  await flush();
  // 确认框：点击确认后才会真正回滚
  getElementById('modal-confirm-btn').events.get('click')();
  await flush();
  assert.equal(rollbackRequested, 1);
  // 在途保护：确认后请求未完成时再次点击不能重复回滚
  for (const listener of clickListeners) listener(clickEvent);
  await flush();
  assert.equal(rollbackRequested, 1);
  const rollbackSave = getElementById('sys-console-save-btn');
  assert.equal(rollbackSave.disabled, true);
  context.pluginSettingsState.draft[settingsField] = 'unsaved.example.invalid';
  storedHost = 'after-rollback.example.invalid';
  resolveRollback({
    count: 1,
    restoredKeys: ['config.json'],
    credentialOmitted: [{ path: 'search.apiKey', message: '当前无值，请手动填写。' }],
    historyPersisted: false,
    historyWarning: '磁盘只读',
  });
  await flush();
  await flush();
  assert.equal(getElementById('modal-title').textContent, '回滚完成');
  assert.equal(context.pluginSettingsState.draft[settingsField], 'after-rollback.example.invalid');
  assert.match(getElementById('plugin-settings-console-box').innerHTML, /after-rollback\.example\.invalid/);
  const content = getElementById('modal-content').textContent;
  assert.match(content, /已恢复 1 个配置文件：config\.json/);
  assert.match(content, /search\.apiKey：当前无值，请手动填写。/);
  assert.match(content, /配置历史记录写入失败：磁盘只读/);
  assert.match(content, /配置回滚已成功，但配置变更历史刷新失败：历史接口不可用/);
  assert.doesNotMatch(content, /^回滚失败/);
});

scenario('保存只读设置成功后立即刷新权限并禁用恢复入口', async () => {
  const settingsPath = path.join(root, 'lib/webConsole/public/system-settings.js');
  const settings = fs.readFileSync(settingsPath, 'utf8');
  const nodes = new Map();
  const createNode = id => {
    const node = element({ id });
    node.events = new Map();
    node.addEventListener = (name, fn) => node.events.set(name, fn);
    node.closest = () => null;
    node.focus = () => {};
    node.showModal = () => { node.open = true; };
    node.close = () => { node.open = false; };
    node.querySelectorAll = () => [];
    nodes.set(id, node);
    return node;
  };
  const getElementById = id => nodes.get(id) || createNode(id);
  const savePosts = [];
  let readOnly = false;
  const context = vm.createContext({
    document: { getElementById, addEventListener() {} },
    AbortController,
    window: {
      setTimeout: (fn, delay) => { if (delay !== 8000) fn(); return 0; },
      clearTimeout() {},
      location: { reload: () => {} },
      addEventListener() {},
      CrystelfRequest: {
        fetchJson: async url => {
          if (url === '/api/auth/status') return { authorized: true, canWrite: !readOnly, readOnly };
          if (url === '/api/agent-workbench/backups') return { items: [] };
          if (url === '/api/plugin-settings') return { success: true, meta: { webConsoleReadOnly: readOnly }, items: [] };
          return { items: [] };
        },
        postJson: async (url, payload) => {
          savePosts.push({ url, payload });
          // 模拟保存 config.webConsoleReadOnly=true 后服务端立即进入只读
          readOnly = true;
          return { data: { items: [], meta: { webConsoleReadOnly: true } } };
        },
      },
      CrystelfConfigBackup: {}, CrystelfTheme: {}, CrystelfLocalCache: {},
    },
    pluginSettingsState: { payload: null, draft: {} },
    refreshConfigHistoryPanel: async () => {},
  });
  const block = extract(settings, settingsPath, '(function () {', '})();');
  runBlock(context, block, '})();');
  await flush();
  await flush();
  const saveBtn = getElementById('sys-console-save-btn');
  const restoreBtn = getElementById('sys-restore-btn');
  const backupRestoreBtn = getElementById('agent-backup-restore-btn');
  assert.equal(saveBtn.disabled, false);
  assert.equal(restoreBtn.disabled, false);
  getElementById('agent-backup-select').value = 'backup-1.zip';
  await saveBtn.events.get('click')();
  await flush();
  await flush();
  assert.equal(savePosts.length, 1);
  assert.equal(savePosts[0].url, '/api/plugin-settings/save');
  assert.match(getElementById('sys-console-save-status').textContent, /保存成功/);
  // 保存成功后 consoleReadOnly/canRestore 立即刷新：保存、恢复、Agent 备份恢复全部禁用
  assert.equal(saveBtn.disabled, true);
  assert.match(saveBtn.title, /只读/);
  assert.equal(restoreBtn.disabled, true);
  assert.match(restoreBtn.title, /只读/);
  assert.equal(backupRestoreBtn.disabled, true);
  assert.match(backupRestoreBtn.title, /只读/);
});

scenario('workbench OAuth links and popups accept only HTTP(S) and the runtime version renders as text', async () => {
  const opened = [];
  const elements = new Map();
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const blockedUrl = 'ftp://auth.example.invalid/start';
  const allowedUrl = 'https://auth.example.invalid/start?scope=read&state=fixture';
  let authorizationUrl = blockedUrl;
  const runtime = { fetchedAt: '2026-01-01T00:00:00Z', runtimeVersion: '1.2.3 <candidate> & preview' };
  const context = vm.createContext({
    URL,
    ui: {},
    window: { open: (...args) => opened.push(args) },
    getElement,
    agentWorkbenchState: { zcodeCapabilities: { runtime }, selectedTaskId: '' },
    getZcodeCapabilityContext: () => ({ task: null }),
    parseMcpServerText: () => [{ name: 'fixture', config: {} }],
    isZcodeTaskBusy: () => false,
    renderChangeSummary: () => '',
    agentCanWrite: () => true,
    getNativeWorkspaceId: () => '',
    openCodeMcpAuthPollToken: 0,
    agentPostJson: async () => ({ result: { authorizationUrl } }),
    loadNativePayload: async () => {},
    setStatus: () => {},
    webConsoleAlert: () => {},
    pollOpenCodeMcpAuth: async () => {},
  });
  for (const [start, end] of [
    ['function escapeHtml(', 'function formatCompactRelativeTime('],
    ['function renderNativeList(', 'function renderNativePayload('],
    ['function renderNativeTools(', 'function renderOpenCodeRuntimes('],
    ['function renderZcodeRuntimeState(', 'async function refreshZcodeRuntimeState('],
    ['async function manageOpenCodeMcpAction(', 'async function manageNativeWorktree('],
  ]) runBlock(context, extract(frontend, frontendPath, start, end));
  for (const unsupported of [blockedUrl, '//auth.example.invalid/start', '/local', 'http://', 'https://user@auth.example.invalid/']) {
    assert.equal(context.safeAgentAuthorizationUrl(unsupported), '');
  }
  assert.equal(context.safeAgentAuthorizationUrl('http://127.0.0.1:4200/authorize'), 'http://127.0.0.1:4200/authorize');
  const renderNativeAuth = url => {
    context.renderNativeTools({ mcp: [{ name: 'fixture', status: 'needs_auth', authorizationUrl: url }] });
    return getElement('agent-native-mcp-list').innerHTML;
  };
  assert.doesNotMatch(renderNativeAuth(blockedUrl), /href=/);
  assert.match(renderNativeAuth(allowedUrl), /scope=read&amp;state=fixture/);
  runtime.mcpStatuses = [{ name: 'fixture', authorizationUrl: blockedUrl }];
  const runtimeHtml = context.renderZcodeRuntimeState();
  assert.doesNotMatch(runtimeHtml, /data-zcode-mcp-auth|<candidate>/);
  assert.match(runtimeHtml, /1\.2\.3 &lt;candidate&gt; &amp; preview/);
  runtime.mcpStatuses[0].authorizationUrl = allowedUrl;
  assert.match(context.renderZcodeRuntimeState(), /scope=read&amp;state=fixture/);
  await context.manageOpenCodeMcpAction('auth', 'fixture');
  assert.deepEqual(opened, []);
  authorizationUrl = allowedUrl;
  await context.manageOpenCodeMcpAction('auth', 'fixture');
  assert.deepEqual(opened, [[allowedUrl, '_blank', 'noopener,noreferrer']]);
});

scenario('工作台只读写入口、模型管理请求与恢复预览标签保持统一契约', () => {
  const modelManagerPath = path.join(root, 'lib/webConsole/public/agent-workbench-model-manager.js');
  const modelManager = fs.readFileSync(modelManagerPath, 'utf8');
  // 保存设置/获取模型/测试连接不能再用裸 postJson 绕过只读与生命周期处理
  assert.doesNotMatch(modelManager, /await postJson\(/);
  for (const endpoint of ['settings', 'provider-models', 'provider-test']) {
    assert.match(modelManager, new RegExp(`agentPostJson\\('/api/agent-workbench/${endpoint}'`), `${endpoint} 必须走 agentPostJson`);
  }
  assert.match(modelManager, /syncAgentWriteControls\(\)/, '模型管理重绘后必须同步只读禁用');
  for (const selector of ['#agent-zcode-cleanup-btn', '#agent-custom-workspace-add', '#agent-use-worktree', '#agent-mobile-worktree', '#agent-model-manager-save', '[data-manager-model-fetch-btn]', '[data-manager-provider-test]']) {
    assert(frontend.includes(selector), `写入口选择器缺少 ${selector}`);
  }
  const css = fs.readFileSync(path.join(root, 'lib/webConsole/public/agent-workbench.css'), 'utf8');
  for (const selector of ['#agent-zcode-cleanup-btn', '#agent-custom-workspace-add', '#agent-use-worktree', '#agent-mobile-worktree', '#agent-model-manager-save', '[data-manager-model-fetch-btn]', '[data-manager-provider-test]']) {
    assert(css.includes(selector), `只读 CSS 隐藏列表缺少 ${selector}`);
  }
  const html = fs.readFileSync(path.join(root, 'lib/webConsole/public/agent-workbench.html'), 'utf8');
  assert.match(html, /id="agent-access-login"[^>]*href="\/login\.html\?redirect=/, '登录入口必须带 redirect');
  // 恢复预览保持主线程语义：非敏感缺失删除、敏感缺失保留凭据
  const backup = fs.readFileSync(path.join(root, 'lib/webConsole/public/config-backup-shared.js'), 'utf8');
  assert.match(backup, /'将删除'/, '非敏感缺失项必须提示将删除');
  assert.match(backup, /'保留凭据'/, '敏感缺失项必须提示保留凭据');
  assert.doesNotMatch(backup, /保留（不会删除）/, '不能回退为“不会删除”语义');
});

scenario('API 设置包装器实际委托共享 fetchJsonRequest/postJsonRequest', async () => {
  const h = createApiSettingsHarness();
  const fetchCalls = [];
  const postCalls = [];
  h.setFetch(async (url, init) => {
    fetchCalls.push({ url, init });
    return { source: 'fetch' };
  });
  h.setPost(async (url, payload, init) => {
    postCalls.push({ url, payload, init });
    return { source: 'post' };
  });
  assert.equal((await h.context.fetchJson('/api/fixture/read', { cache: 'no-store' })).source, 'fetch');
  assert.equal((await h.context.postJson('/api/fixture/write', { value: 1 }, { cache: 'no-cache' })).source, 'post');
  assert.deepEqual(JSON.parse(JSON.stringify(fetchCalls)), [{ url: '/api/fixture/read', init: { cache: 'no-store' } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(postCalls)), [{ url: '/api/fixture/write', payload: { value: 1 }, init: { cache: 'no-cache' } }]);
});

scenario('API 设置 busy 与权限刷新统一同步，未登录保持禁用', async () => {
  const h = createApiSettingsHarness();
  const primary = h.addButton('fixture-primary', { apiTestTarget: 'ai-main', apiTestRole: 'primary' });
  const fallback = h.addButton('fixture-fallback', { apiTestTarget: 'ai-main', apiTestRole: 'fallback' });
  const mainTest = h.addButton('api-settings-test-btn');
  const batch = h.addButton('api-settings-batch-test-btn');
  const memeTest = h.addButton('meme-test-btn');
  const memePull = h.addButton('meme-pull-btn');
  const memeScan = h.addButton('meme-local-scan-btn');
  const imageRuntime = h.addButton('image-runtime-test-run-btn');
  const save = h.addButton('api-settings-save-btn');
  await h.context.detectApiSettingsReadOnly();
  assert.equal(primary.disabled, false);

  let completePost;
  h.setPost(() => new Promise(resolve => { completePost = resolve; }));
  const pending = h.context.postJson('/api/api-settings/test-target', { target: 'ai-main', role: 'primary' });
  assert.equal(primary.disabled, true);
  assert.equal(mainTest.disabled, true);
  assert.equal(fallback.disabled, false);
  assert.equal(h.state.busyOperations.size, 1);
  h.setAuth({ authorized: true, canWrite: true, readOnly: false });
  await h.context.detectApiSettingsReadOnly();
  assert.equal(primary.disabled, true, 'busy 中权限刷新不得重新启用操作按钮');
  completePost({ success: true });
  await pending;
  assert.equal(primary.disabled, false);
  assert.equal(h.state.busyOperations.size, 0);

  h.setAuth({ authorized: true, canWrite: false, readOnly: true });
  await h.context.detectApiSettingsReadOnly();
  for (const button of [primary, fallback, mainTest, batch, memeTest, memePull, memeScan, imageRuntime, save]) {
    assert.equal(button.disabled, true);
  }
  h.state.imageRuntimeTestRunning = true;
  h.context.applyApiSettingsReadOnlyState();
  assert.equal(imageRuntime.disabled, true);
  h.state.imageRuntimeTestRunning = false;
  h.context.applyApiSettingsReadOnlyState();
  assert.equal(imageRuntime.disabled, true, '只读优先级高于 imageRuntimeTestRunning');

  h.setAuth({ authorized: false, canWrite: false, readOnly: false });
  await h.context.detectApiSettingsReadOnly();
  assert.equal(primary.disabled, true, '未登录状态不得按可写处理');
  assert.match(h.context.apiSettingsWriteBlockedMessage(), /登录/);
  h.setAuth({ authorized: true, canWrite: true, readOnly: false });
  await h.context.detectApiSettingsReadOnly();
  assert.equal(primary.disabled, false);
  h.state.imageRuntimeTestRunning = true;
  h.context.applyApiSettingsReadOnlyState();
  assert.equal(imageRuntime.disabled, true);
  h.state.imageRuntimeTestRunning = false;
  h.context.applyApiSettingsReadOnlyState();
  assert.equal(imageRuntime.disabled, false);
});

scenario('API 表情、生图及旧测试请求结束统一清理 busy', async () => {
  const h = createApiSettingsHarness();
  const buttons = {
    'meme-test': h.addButton('meme-test-btn'),
    'meme-pull': h.addButton('meme-pull-btn'),
    'meme-scan': h.addButton('meme-local-scan-btn'),
    'image-runtime-test': h.addButton('image-runtime-test-run-btn'),
    'ai-image': h.addButton('fixture-image', { apiTestTarget: 'ai-image', apiTestRole: 'primary' }),
    'image-monitor': h.addButton('fixture-monitor', { apiTestTarget: 'image-monitor', apiTestRole: 'primary' }),
    'search': h.addButton('fixture-search', { apiTestTarget: 'search', apiTestRole: 'primary' }),
  };
  await h.context.detectApiSettingsReadOnly();
  const cases = [
    ['post', '/api/api-settings/test-meme', 'meme-test'],
    ['post', '/api/api-settings/meme-pull', 'meme-pull'],
    ['post', '/api/api-settings/meme-local-scan', 'meme-scan'],
    ['post', '/api/api-settings/test-image-runtime', 'image-runtime-test'],
    ['fetch', '/api/api-settings/test-image', 'ai-image'],
    ['fetch', '/api/api-settings/test-image-monitor', 'image-monitor'],
    ['fetch', '/api/api-settings/test-search', 'search'],
  ];
  for (const [method, url, key] of cases) {
    let complete;
    const responder = () => new Promise(resolve => { complete = resolve; });
    if (method === 'post') h.setPost(responder);
    else h.setFetch(responder);
    const pending = method === 'post'
      ? h.context.postJson(url, {})
      : h.context.fetchJson(url);
    assert.equal(buttons[key].disabled, true, `${url} 开始后必须禁用对应按钮`);
    complete({ success: true });
    await pending;
    assert.equal(buttons[key].disabled, false, `${url} 结束后必须恢复对应按钮`);
    assert.equal(h.state.busyOperations.size, 0);
  }
});

scenario('单项 API 测试 finally 不解除只读禁用', async () => {
  const h = createApiSettingsHarness();
  const primary = h.addButton('fixture-primary', { apiTestTarget: 'ai-main', apiTestRole: 'primary' });
  await h.context.detectApiSettingsReadOnly();
  const file = path.join(root, 'lib/webConsole/public/api-settings-tests.js');
  const source = fs.readFileSync(file, 'utf8');
  let completeRequest;
  h.context.updateDraftFromInputs = () => {};
  h.context.requestApiTargetTest = () => new Promise(resolve => { completeRequest = resolve; });
  h.context.renderApiTargetTestResult = () => {};
  h.context.getApiTargetName = () => 'AI 主对话';
  h.context.getApiRoleName = () => '主接口';
  h.context.updateStatusBadge = () => {};
  h.context.showSuccess = () => {};
  h.context.showRisk = () => {};
  runBlock(h.context, extract(source, file, 'async function runApiTargetTest(', 'const API_BATCH_TEST_DEFINITIONS = ['));
  const pending = h.context.runApiTargetTest('ai-main', 'primary');
  assert.equal(primary.disabled, true);
  h.state.readOnly = true;
  h.context.applyApiSettingsReadOnlyState();
  completeRequest({ success: true, label: 'AI 主对话 主接口' });
  await pending;
  assert.equal(primary.disabled, true, '测试结束不得移除权限层禁用');
  assert.equal(h.state.busyOperations.size, 0);
});

scenario('批量 API 测试异常 finally 保留权限禁用', async () => {
  const h = createApiSettingsHarness();
  const batch = h.addButton('api-settings-batch-test-btn');
  await h.context.detectApiSettingsReadOnly();
  const file = path.join(root, 'lib/webConsole/public/api-settings-tests.js');
  const source = fs.readFileSync(file, 'utf8');
  const start = source.indexOf('const API_BATCH_TEST_DEFINITIONS = [');
  assert(start >= 0, 'Missing batch test definitions');
  const block = {
    filename: file,
    lineOffset: source.slice(0, start).split('\n').length - 1,
    code: source.slice(start),
  };
  runBlock(h.context, block);
  h.context.updateDraftFromInputs = () => {};
  h.context.hideMessages = () => {};
  h.context.renderBatchTestResults = () => {};
  h.context.showSuccess = () => {};
  h.context.runBatchTestItem = async () => { throw new Error('fixture batch failure'); };
  h.state.readOnly = true;
  h.context.applyApiSettingsReadOnlyState();
  await assert.rejects(h.context.batchTestAllApis(), /fixture batch failure/);
  assert.equal(h.state.batchTest.running, false);
  assert.equal(batch.disabled, true);
  assert.equal(batch.textContent, '批量测试全部');
  h.state.readOnly = false;
  h.context.applyApiSettingsReadOnlyState();
  assert.equal(batch.disabled, false);
});

scenario('API 设置保存历史落盘失败提示在真实 loadApiSettings/hideMessages 后仍可见', async () => {
  const apiPath = path.join(root, 'lib/webConsole/public/api-settings.js');
  const utilsPath = path.join(root, 'lib/webConsole/public/api-settings-utils.js');
  const apiSource = fs.readFileSync(apiPath, 'utf8');
  const utilsSource = fs.readFileSync(utilsPath, 'utf8');
  const loadBlock = extract(apiSource, apiPath, 'async function loadApiSettings(', 'function buildConfigPrecheckMessage(');
  const patchBlock = extract(apiSource, apiPath, 'function buildApiSettingsPatch(', 'function setApiSettingsSaving(');
  const saveBlock = extract(apiSource, apiPath, 'async function saveApiSettings(', 'function enhancePasswordFields(');
  const utilsStart = utilsSource.indexOf('function showRisk(');
  assert(utilsStart >= 0, 'Missing api-settings message helpers');
  const utilsBlock = {
    filename: utilsPath,
    lineOffset: utilsSource.slice(0, utilsStart).split('\n').length - 1,
    code: utilsSource.slice(utilsStart).trimEnd(),
  };
  const nodes = new Map();
  const makeNode = id => {
    const classes = new Set(['hidden']);
    return {
      id, textContent: '',
      classList: {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name),
      },
    };
  };
  for (const id of ['api-settings-risk', 'api-settings-success', 'api-settings-meta']) nodes.set(id, makeNode(id));
  const $ = id => nodes.get(id) || null;
  const context = vm.createContext({
    $,
    // api-settings-utils 顶层注册只读点击拦截；本场景只验证保存文案，给个空 DOM 即可
    document: { addEventListener() {}, getElementById: () => null },
    window: {},
    apiSettingsState: { savedDraftFingerprint: JSON.stringify({ ai: { modelType: 'old', preserveApiKey: true } }) },
    fetchJson: async () => ({ fixture: true }),
    postJson: async (_url, payload) => {
      assert.equal(JSON.stringify(payload), JSON.stringify({ ai: { modelType: 'fixture-model' } }));
      return { data: { historyPersisted: false, historyWarning: '磁盘只读' } };
    },
    setApiSettingsSaving() {},
    updateDraftFromInputs() {},
    buildApiSettingsPayloadFromDraft: () => ({ ai: { modelType: 'fixture-model', preserveApiKey: true } }),
    confirmApiSettingsPrecheck: async () => true,
    loadDraftFromConfig() {},
    syncInputsFromDraft() {},
    applyMemeTestDefaults() {},
    resetApiSettingsDirtyBaseline() {},
    renderPreview() {}, renderApiOverview() {}, renderConfigSourceSummary() {},
    renderLocalMemeScan() {}, renderMemeTestResult() {}, renderMemePullResult() {},
    checkInitialStatus() {},
  });
  runBlock(context, loadBlock);
  runBlock(context, patchBlock);
  runBlock(context, saveBlock);
  runBlock(context, utilsBlock);
  await context.saveApiSettings();
  const risk = nodes.get('api-settings-risk');
  const success = nodes.get('api-settings-success');
  // loadApiSettings 内部 hideMessages 已真实执行，但保存结果在其后展示，必须仍然可见
  assert.equal(risk.classList.contains('hidden'), false);
  assert.match(risk.textContent, /API 配置已生效，但配置历史记录写入失败：磁盘只读/);
  assert.equal(success.classList.contains('hidden'), true);
  assert.match(nodes.get('api-settings-meta').textContent, /最后更新/);
});

scenario('API 设置凭据草稿只提交显式清空或替换，不提交掩码', () => {
  const file = path.join(root, 'lib/webConsole/public/api-settings-utils.js');
  const source = fs.readFileSync(file, 'utf8');
  const context = vm.createContext({ SECRET_SENTINEL: '******' });
  runBlock(context, extract(source, file, 'function buildApiSettingsCredentialPatch(', 'function getApiSettingsPreviewDraft('));
  const patch = (draft, property = 'apiKey') => JSON.stringify(context.buildApiSettingsCredentialPatch(draft, 'credential', property));
  assert.equal(patch({ credential: '******' }), '{}');
  assert.equal(patch({ credential: '' }), '{}');
  assert.equal(patch({ credential: 'synthetic-replacement' }), '{"apiKey":"synthetic-replacement"}');
  assert.equal(patch({ credentialClear: true, credential: '******' }), '{"clearApiKey":true}');
  assert.equal(patch({ credentialClear: true }, 'password'), '{"clearPassword":true}');
});

scenario('真实生图测试携带 requestId，取消与确认后只读均不提交', async () => {
  const file = path.join(root, 'lib/webConsole/public/api-settings-image-runtime-test.js');
  const source = fs.readFileSync(file, 'utf8');
  const button = { disabled: false };
  const status = { textContent: '尚未执行' };
  const values = new Map([
    ['image-runtime-test-run-btn', button],
    ['image-runtime-test-prompt', { value: 'synthetic prompt' }],
    ['image-runtime-test-status', status],
  ]);
  const risks = [];
  let confirmCount = 0;
  let postCount = 0;
  let confirmRequest;
  let completePost;
  let blocked = false;
  let requestId = '';
  let draft = { ai: { modelType: 'confirmed-model' } };
  const context = vm.createContext({
    apiSettingsState: {},
    $: id => values.get(id),
    isApiSettingsWriteBlocked: () => blocked,
    apiSettingsWriteBlockedMessage: () => 'fixture readonly message',
    crypto: { randomUUID: () => 'fixture-image-runtime-request-id' },
    window: { CrystelfDialog: { confirm: () => {
      confirmCount++;
      return new Promise(resolve => { confirmRequest = resolve; });
    } } },
    updateDraftFromInputs() {},
    buildApiSettingsPatch: () => draft,
    postJson: (_url, request) => {
      postCount++;
      assert.equal(request.payload.ai.modelType, 'confirmed-model');
      assert.equal(typeof request.requestId, 'string');
      assert(request.requestId.length > 0, '真实生图请求必须携带 requestId');
      requestId = request.requestId;
      return new Promise(resolve => { completePost = resolve; });
    },
    clearImageRuntimeTestResult() {},
    renderImageRuntimeTestResult() {},
    showRisk: message => risks.push(message),
    showSuccess() {},
  });
  runBlock(context, extract(source, file, 'const IMAGE_RUNTIME_TEST_MAX_SOURCE_BYTES', "$('image-runtime-test-operation')?.addEventListener"));
  const running = context.runImageRuntimeTest();
  await context.runImageRuntimeTest();
  assert.equal(button.disabled, true);
  assert.equal(confirmCount, 1);
  draft = { ai: { modelType: 'edited-during-confirm' } };
  confirmRequest(true);
  await Promise.resolve();
  await context.runImageRuntimeTest();
  assert.equal(postCount, 1);
  assert.equal(button.disabled, true);
  completePost({ success: true });
  await running;
  assert.equal(button.disabled, false);
  assert(requestId.length > 0);

  const cancelled = context.runImageRuntimeTest();
  confirmRequest(false);
  await cancelled;
  assert.equal(postCount, 1);
  assert.equal(status.textContent, '已取消');
  assert.equal(button.disabled, false);

  const readonlyRun = context.runImageRuntimeTest();
  blocked = true;
  confirmRequest(true);
  await readonlyRun;
  assert.equal(postCount, 1, '确认后权限变只读不得提交生图请求');
  assert.equal(button.disabled, true);
  assert(risks.includes('fixture readonly message'), '确认后只读必须给出明确提示');
});

scenario('真实生图超时重试复用 requestId，收到明确响应后才换新 id', async () => {
  const file = path.join(root, 'lib/webConsole/public/api-settings-image-runtime-test.js');
  const source = fs.readFileSync(file, 'utf8');
  const values = new Map([
    ['image-runtime-test-run-btn', { disabled: false }],
    ['image-runtime-test-prompt', { value: 'synthetic prompt' }],
    ['image-runtime-test-status', { textContent: '' }],
  ]);
  const posts = [];
  let nextId = 0;
  const context = vm.createContext({
    apiSettingsState: {},
    $: id => values.get(id),
    isApiSettingsWriteBlocked: () => false,
    apiSettingsWriteBlockedMessage: () => '',
    crypto: { randomUUID: () => `fixture-request-${++nextId}` },
    window: { CrystelfDialog: { confirm: async () => true } },
    updateDraftFromInputs() {},
    buildApiSettingsPatch: () => ({ ai: { modelType: 'fixture' } }),
    postJson: (_url, request) => new Promise((resolve, reject) => posts.push({ request, resolve, reject })),
    clearImageRuntimeTestResult() {},
    renderImageRuntimeTestResult() {},
    showRisk() {},
    showSuccess() {},
  });
  runBlock(context, extract(source, file, 'const IMAGE_RUNTIME_TEST_MAX_SOURCE_BYTES', "$('image-runtime-test-operation')?.addEventListener"));

  const first = context.runImageRuntimeTest();
  await flush();
  await flush();
  assert.equal(posts.length, 1);
  const firstRequestId = posts[0].request.requestId;
  posts[0].reject(Object.assign(new Error('fixture timeout'), { code: 'REQUEST_TIMEOUT', status: 0 }));
  await first;

  const retry = context.runImageRuntimeTest();
  await flush();
  await flush();
  assert.equal(posts.length, 2, '超时重试应再次发送，但复用同一个 requestId');
  assert.equal(posts[1].request.requestId, firstRequestId);
  posts[1].resolve({ success: true });
  await retry;
  assert.equal(context.apiSettingsState.imageRuntimeTestPendingRequest, undefined);

  const next = context.runImageRuntimeTest();
  await flush();
  await flush();
  assert.equal(posts.length, 3);
  assert.notEqual(posts[2].request.requestId, firstRequestId, '明确响应后下一次测试必须使用新 requestId');
  posts[2].resolve({ success: true });
  await next;
});

scenario('配置恢复预览展示 omitted/conflict 凭据状态，不把无法恢复项静默隐藏', () => {
  const backupPath = path.join(root, 'lib/webConsole/public/config-backup-shared.js');
  const source = fs.readFileSync(backupPath, 'utf8');
  const block = extract(source, backupPath, '(function () {', '})();');
  const window = { CrystelfUi: { escapeHtml: value => String(value ?? '') } };
  const context = vm.createContext({ window });
  runBlock(context, block, '})();');
  const html = window.renderRestorePreviewHtml({
    changedCount: 2,
    restoredKeys: ['config.json'],
    credentialOmittedCount: 1,
    credentialConflictCount: 1,
    groups: [{
      file: 'config.json',
      count: 2,
      items: [
        { type: 'modified', key: 'ai.apiKey', current: '***', next: '***', credentialStatus: 'omitted' },
        { type: 'deleted', key: 'search.baseUrl', current: 'a', sensitive: true, retained: false, credentialStatus: 'conflict' },
      ],
    }],
  });
  assert.match(html, /凭据：无法恢复（[^）]*原因见下/);
  assert.match(html, /凭据：无法恢复（凭据冲突/);
  assert.match(html, /未恢复 \/ search\.baseUrl/);
  assert.match(html, /恢复后：存在冲突，无法恢复/);
  assert.doesNotMatch(html, /保留当前凭据/);
  assert.match(html, /未恢复 1 项/);
  assert.match(html, /凭据冲突 1 项/);
});

scenario('配置恢复预览展示全部文件组、未参与/未展开提示，并修正“保留不删除”语义', () => {
  const backupPath = path.join(root, 'lib/webConsole/public/config-backup-shared.js');
  const source = fs.readFileSync(backupPath, 'utf8');
  const block = extract(source, backupPath, '(function () {', '})();');
  const window = { CrystelfUi: { escapeHtml: value => String(value ?? '') } };
  const context = vm.createContext({ window });
  runBlock(context, block, '})();');
  const groups = Array.from({ length: 14 }, (_, index) => ({
    file: `config-${index + 1}.json`,
    count: index === 13 ? 45 : 1,
    items: Array.from({ length: index === 13 ? 40 : 1 }, (__, itemIndex) => ({
      type: itemIndex === 0 ? 'deleted' : 'modified',
      key: `config-${index + 1}.key${itemIndex}`,
      current: 'current',
      next: itemIndex === 0 ? undefined : 'next',
      sensitive: false,
    })),
  }));
  const html = window.renderRestorePreviewHtml({
    changedCount: 85,
    restoredKeys: [...groups.map(group => group.file), 'unchanged.json'],
    previewScope: {
      mode: 'selected',
      fileKeys: groups.map(group => group.file),
      skippedFileKeys: ['unselected.json', 'other.json'],
    },
    groups,
  });
  // 第 13/14 个文件组不能被 12 组上限吞掉
  assert.match(html, /config-13\.json/);
  assert.match(html, /config-14\.json/);
  assert.match(html, /未参与本次预览\/恢复的文件 2 个：unselected\.json、other\.json/);
  assert.match(html, /另有 1 个文件与当前配置一致，未逐项展示：unchanged\.json/);
  assert.match(html, /该文件共 45 项变更，后端预览仅返回前 40 项；另有 5 项未逐项展示/);
  // 选中文件内“备份中没有”的非敏感项会随整文件覆盖删除；只有敏感键沿用当前凭据。
  assert.match(html, /将删除 \/ config-14\.key0/);
  assert.match(html, /恢复后：删除（备份中没有此项）/);
  assert.doesNotMatch(html, /保留（不会删除）/);
  const sensitiveDeletedHtml = window.renderRestorePreviewHtml({
    groups: [{
      file: 'config.json',
      count: 1,
      items: [{ type: 'deleted', key: 'config.smtpPass', current: '******', sensitive: true, retained: true, credentialStatus: 'reuse' }],
    }],
  });
  assert.match(sensitiveDeletedHtml, /保留凭据 \/ config\.smtpPass/);
  assert.match(sensitiveDeletedHtml, /恢复后：保留当前凭据（备份中已脱敏）/);
  assert.match(sensitiveDeletedHtml, /凭据：保留（沿用当前凭据）/);
  // 后端保留当前空值/凭据子树时，预览文案必须与实际写入一致。
  const emptySensitiveDeletedHtml = window.renderRestorePreviewHtml({
    groups: [{
      file: 'config.json',
      count: 1,
      items: [{ type: 'deleted', key: 'config.apiKey', current: '', sensitive: true, retained: true, credentialStatus: 'empty' }],
    }],
  });
  assert.match(emptySensitiveDeletedHtml, /保留凭据 \/ config\.apiKey/);
  assert.match(emptySensitiveDeletedHtml, /恢复后：保留当前值（当前为空）/);
  assert.match(emptySensitiveDeletedHtml, /凭据：保留（当前值为空）/);
  const retainedNonSensitiveHtml = window.renderRestorePreviewHtml({
    groups: [{
      file: 'config.json',
      count: 1,
      items: [{ type: 'deleted', key: 'config.enabled', current: true, sensitive: false, retained: true }],
    }],
  });
  assert.match(retainedNonSensitiveHtml, /保留 \/ config\.enabled/);
  assert.match(retainedNonSensitiveHtml, /恢复后：保留当前值（所在结构包含凭据）/);
  assert.match(retainedNonSensitiveHtml, /凭据：保留（所在结构包含凭据）/);
  // 回滚结果复用统一文案：omitted 与历史写入失败都必须展示
  const rollbackText = window.buildConfigRollbackResultMessage({
    count: 1,
    restoredKeys: ['config.json'],
    credentialOmitted: [{ path: 'search.apiKey', message: '当前无值，请手动填写。' }],
    historyPersisted: false,
    historyWarning: '磁盘只读',
  });
  assert.match(rollbackText, /search\.apiKey：当前无值，请手动填写。/);
  assert.match(rollbackText, /配置历史记录写入失败：磁盘只读/);
});

scenario('配置恢复结果文案包含 omitted 凭据路径与历史写入失败原因', () => {
  const settingsPath = path.join(root, 'lib/webConsole/public/system-settings.js');
  const source = fs.readFileSync(settingsPath, 'utf8');
  const block = extract(source, settingsPath, 'function normalizeRestoreMessageLine(', 'function openModal(');
  const context = vm.createContext({});
  runBlock(context, block);
  const text = context.buildConfigRestoreResultMessage({
    count: 2,
    restoredKeys: ['config.json', 'mcp.json'],
    omittedSecrets: [
      { path: 'ai.apiKey', message: '当前配置没有可沿用的值，请手动填写。' },
      { path: 'search.fallbackApi.apiKey', message: '关联地址已变化，需手动填写。' },
    ],
    warnings: [
      '配置已生效，但配置历史记录写入失败：磁盘只读',
      '配置历史记录写入失败：磁盘只读',
      '配置文件权限异常',
      '配置文件权限异常。',
    ],
    historyPersisted: false,
    historyWarning: '磁盘只读',
  });
  assert.match(text, /已恢复 2 个配置文件：config\.json、mcp\.json/);
  assert.match(text, /2 个凭据\/字段未恢复，请按下列原因手动处理/);
  assert.match(text, /- ai\.apiKey：当前配置没有可沿用的值，请手动填写。/);
  assert.match(text, /- search\.fallbackApi\.apiKey：关联地址已变化，需手动填写。/);
  assert.equal((text.match(/配置历史记录写入失败/g) || []).length, 1, '同义历史警告只保留一条');
  assert.equal((text.match(/配置文件权限异常/g) || []).length, 1, '重复的普通 warnings 只保留一条');
  // 回滚与恢复共用 appendOmittedSecretDetails：回滚的 credentialOmitted 也走同一 omitted 渲染
  const rollbackLines = ['已恢复 1 个配置文件：config.json'];
  context.appendOmittedSecretDetails(rollbackLines, [{ path: 'search.apiKey', message: '当前无值，请手动填写。' }]);
  assert.match(rollbackLines.join('\n'), /search\.apiKey：当前无值，请手动填写。/);
});

async function exerciseIsolatedStartFailure(file, startBoundary, endBoundary, stage, options = {}) {
  const source = fs.readFileSync(file, 'utf8');
  const block = extract(source, file, startBoundary, endBoundary);
  const calls = { writes: [], removals: [], stops: 0, watchers: 0 };
  const context = vm.createContext({
    URL,
    console,
    fs: {
      mkdtemp: async () => '/tmp/crystelf-fixture-data',
      writeFile: async (...args) => { calls.writes.push(args); },
      rm: async (...args) => { calls.removals.push(args); },
    },
    os: { tmpdir: () => '/tmp' },
    path: { join: (...parts) => parts.join('/') },
    process: { env: { CRYSTELF_DATA_DIR: 'previous-data-dir' } },
    getIsolatedToken: () => 'fixture-token',
    getIsolatedSmokeToken: () => 'fixture-token',
    token: 'fixture-token',
    createIsolatedRemoteTransports: () => ({}),
    normalizeBaseUrl: value => value,
  });
  runBlock(context, block);
  if (options.cleanupStartBoundary && options.cleanupEndBoundary) {
    runBlock(context, extract(source, file, options.cleanupStartBoundary, options.cleanupEndBoundary));
  }
  const modules = {
    ConfigControl: {
      init: async () => {
        if (stage === 'init') throw new Error('fixture init failure');
      },
      closeWatchers: () => { calls.watchers += 1; },
    },
    startWebConsole: async () => {
      if (stage === 'start') throw new Error('fixture start failure');
      return { url: 'http://127.0.0.1:27999/' };
    },
    stopWebConsole: async () => { calls.stops += 1; },
  };
  await assert.rejects(
    context[options.startFunctionName || 'startIsolatedWebConsole'](async () => modules),
    new RegExp(`fixture ${stage} failure`),
  );
  assert.equal(context.process.env.CRYSTELF_DATA_DIR, 'previous-data-dir', `${stage} 失败必须恢复环境变量`);
  assert.equal(calls.removals.length, 1, `${stage} 失败必须删除临时目录`);
  assert.equal(calls.removals[0][0], '/tmp/crystelf-fixture-data');
  assert.equal(calls.stops, 1, `${stage} 失败必须尽力停止已导入的控制台`);
  assert.equal(calls.watchers, 1, `${stage} 失败必须关闭已初始化的 watcher`);
}

scenario('E2E 与 smoke 清理聚合所有失败并恢复环境变量', async () => {
  for (const [filename, endBoundary] of [
    ['check-webconsole-e2e.mjs', 'async function ensureLoggedIn('],
    ['check-webconsole-smoke.mjs', 'async function checkProtectedPages('],
  ]) {
    const file = path.join(root, 'scripts', filename);
    const source = fs.readFileSync(file, 'utf8');
    const block = extract(source, file, 'async function cleanupIsolatedWebConsole(', endBoundary);
    const removals = [];
    const context = vm.createContext({
      process: { env: { CRYSTELF_DATA_DIR: 'isolated-data' } },
      fs: { rm: async (...args) => { removals.push(args); throw new Error('fixture rm failure'); } },
      logSkip: () => {},
    });
    runBlock(context, block);
    await assert.rejects(context.cleanupIsolatedWebConsole({
      dataDir: 'isolated-data',
      previousDataDir: 'previous-data',
      stopWebConsole: async () => { throw new Error('fixture stop failure'); },
      ConfigControl: { closeWatchers: () => { throw new Error('fixture watcher failure'); } },
    }), error => {
      assert.match(error.message, /fixture stop failure/);
      assert.match(error.message, /fixture watcher failure/);
      assert.match(error.message, /fixture rm failure/);
      return true;
    });
    assert.equal(context.process.env.CRYSTELF_DATA_DIR, 'previous-data');
    assert.equal(removals.length, 1);
  }
});

scenario('E2E 与 smoke init/start 失败均回滚环境变量并删除临时目录', async () => {
  for (const stage of ['init', 'start']) {
    await exerciseIsolatedStartFailure(
      path.join(root, 'scripts/check-webconsole-e2e.mjs'),
      'async function loadIsolatedWebConsoleModules(',
      'async function cleanupIsolatedWebConsole(',
      stage,
      {
        cleanupStartBoundary: 'async function cleanupIsolatedWebConsole(',
        cleanupEndBoundary: 'async function ensureLoggedIn(',
      },
    );
    await exerciseIsolatedStartFailure(
      path.join(root, 'scripts/check-webconsole-smoke.mjs'),
      'async function loadIsolatedWebConsoleModules(',
      'async function cleanupIsolatedWebConsole(',
      stage,
      {
        cleanupStartBoundary: 'async function cleanupIsolatedWebConsole(',
        cleanupEndBoundary: 'async function checkProtectedPages(',
      },
    );
  }
});

scenario('E2E 浏览器与控制台清理失败聚合后交给非零退出', async () => {
  const file = path.join(root, 'scripts/check-webconsole-e2e.mjs');
  const source = fs.readFileSync(file, 'utf8');
  const block = extract(source, file, 'async function withCleanupTimeout(', 'async function main(');
  const context = vm.createContext({
    closeSharedPuppeteerBrowser: async () => { throw new Error('fixture browser cleanup failure'); },
    cleanupIsolatedWebConsole: async () => { throw new Error('fixture console cleanup failure'); },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  runBlock(context, block);
  await assert.rejects(context.cleanupE2eResources({}), error => {
    assert.match(error.message, /fixture browser cleanup failure/);
    assert.match(error.message, /fixture console cleanup failure/);
    return true;
  });
  assert.doesNotMatch(source, /closeSharedPuppeteerBrowser\(\)\.catch\(\(\) => \{\}\)/, '浏览器清理失败不得吞掉');
  assert.doesNotMatch(source, /cleanupIsolatedWebConsole\(isolated\)\.catch\(\(\) => \{\}\)/, '控制台清理失败不得吞掉');
});

scenario('E2E 预期 404 只移除精确错误，保留同期真实错误', async () => {
  const file = path.join(root, 'scripts/check-webconsole-e2e.mjs');
  const source = fs.readFileSync(file, 'utf8');
  const block = extract(source, file, 'function isExpectedProviderModelsNotFoundError(', 'async function runProviderModelsInteraction(');
  const context = vm.createContext({ URL });
  runBlock(context, block);
  const expected = 'HTTP 404: https://fixture.invalid/api/agent-workbench/provider-models';
  const real = 'HTTP 500: https://fixture.invalid/api/agent-workbench/provider-models';
  const other404 = 'HTTP 404: https://fixture.invalid/api/agent-workbench/provider-models/extra';
  const errors = [expected, real, other404];
  context.removeExpectedProviderModelsNotFoundErrors(errors, 0);
  assert.deepEqual(errors, [real, other404]);
  assert.equal(context.isExpectedProviderModelsNotFoundError({
    kind: 'request', status: 404, url: '/api/agent-workbench/provider-models',
  }), true);
  assert.equal(context.isExpectedProviderModelsNotFoundError({
    kind: 'request', status: 500, url: '/api/agent-workbench/provider-models',
  }), false);
  assert.doesNotMatch(source, /runtimeErrors\.splice\(injectedErrorIndex\)/, '不得按索引截掉同期真实错误');
});

scenario('E2E 远程响应立即绑定拒绝处理，并断言版本与插件目录隔离载荷', async () => {
  const file = path.join(root, 'scripts/check-webconsole-e2e.mjs');
  const source = fs.readFileSync(file, 'utf8');
  const block = extract(source, file, 'function observeRemoteResponse(', 'async function inspectPage(');
  const context = vm.createContext({ URL, fail: message => { throw new Error(message); } });
  runBlock(context, block);
  const failure = new Error('fixture navigation failed');
  const observed = context.observeRemoteResponse(Promise.reject(failure));
  await flush();
  assert.equal((await observed).error, failure, '远程响应拒绝必须立即被观察，导航失败不能漏出 unhandled rejection');

  context.assertRemotePayload('/api/version/check', {
    success: true,
    status: 'up_to_date',
    localCommit: 'fixture-commit',
    remoteCommit: 'fixture-commit',
  });
  assert.throws(() => context.assertRemotePayload('/api/version/check', {
    success: true,
    status: 'update_available',
    localCommit: 'fixture-commit',
    remoteCommit: 'other-commit',
  }), /up_to_date|commit/);
  context.assertRemotePayload('/api/plugin-catalog', {
    success: true,
    sourceState: { remoteLoaded: true },
    items: [
      { id: 'group-insight', repo: 'https://gitee.com/huifeidemangguo/group-insight.git' },
      { id: 'e2e-plugin', repo: 'https://gitee.com/crystelf-e2e/example-plugin.git' },
    ],
  });
  assert.throws(() => context.assertRemotePayload('/api/plugin-catalog', {
    success: true,
    sourceState: { remoteLoaded: true },
    items: [
      { id: 'group-insight', repo: 'https://gitee.com/huifeidemangguo/group-insight.git' },
    ],
  }), /e2e-plugin/);
  assert.throws(() => context.assertRemotePayload('/api/plugin-catalog', {
    success: true,
    sourceState: { remoteLoaded: true },
    items: [
      { id: 'group-insight', repo: 'https://gitee.com/huifeidemangguo/group-insight.git' },
      { id: 'duplicate', repo: 'https://gitee.com/huifeidemangguo/group-insight' },
    ],
  }), /去重|重复/);
});

scenario('隔离 smoke 要求版本成功且 up_to_date，外部模式允许结构化失败', () => {
  const file = path.join(root, 'scripts/check-webconsole-smoke.mjs');
  const source = fs.readFileSync(file, 'utf8');
  const block = extract(source, file, 'function isStructuredVersionCheckPayload(', 'const apiChecks = [');
  const context = vm.createContext({});
  runBlock(context, block);
  const structuredFailure = {
    success: false,
    status: 'check_failed',
    updateAvailable: false,
    localVersion: '1.0.0',
    localCommit: '',
    branch: 'main',
    remoteUrl: '',
    checkedAt: '2026-11-29T00:00:00.000Z',
    dirty: false,
    cached: false,
    error: 'fixture remote unavailable',
  };
  assert.equal(context.validateVersionCheckPayload(structuredFailure), true);
  assert.equal(context.validateVersionCheckPayload(structuredFailure, { isolated: true }), false);
  const upToDate = {
    ...structuredFailure,
    success: true,
    status: 'up_to_date',
    localCommit: 'fixture-commit',
    remoteCommit: 'fixture-commit',
    error: undefined,
  };
  assert.equal(context.validateVersionCheckPayload(upToDate, { isolated: true }), true);
  assert.equal(context.validateVersionCheckPayload({ ...upToDate, remoteCommit: 'other' }, { isolated: true }), false);
});

scenario('smoke 草稿测试必须明确失败且错误文本非空', () => {
  const file = path.join(root, 'scripts/check-webconsole-smoke.mjs');
  const source = fs.readFileSync(file, 'utf8');
  const block = extract(source, file, 'const apiChecks = [', 'function logPass(');
  const context = vm.createContext({});
  runBlock(context, block, 'globalThis.__apiChecks = apiChecks;');
  const draftCheck = context.__apiChecks.find(check => check.path === '/api/api-settings/test-target');
  assert.ok(draftCheck, '缺少 API 单项草稿测试');
  assert.equal(draftCheck.validate({
    target: 'ai-main', role: 'fallback', configSource: 'draft', success: false, error: 'fixture draft failure',
  }), true);
  assert.equal(draftCheck.validate({
    target: 'ai-main', role: 'fallback', configSource: 'draft', success: false, error: '   ',
  }), false, '空白错误文本不得通过');
  assert.equal(draftCheck.validate({
    target: 'ai-main', role: 'fallback', configSource: 'draft', success: true, error: 'fixture draft failure',
  }), false, '草稿探针成功返回不得被当作预期失败');
});

scenario('图片视觉检查 init/start 失败同样回滚环境变量并删除临时目录', async () => {
  for (const stage of ['init', 'start']) {
    await exerciseIsolatedStartFailure(
      path.join(root, 'scripts/check-api-image-runtime-visual.mjs'),
      'async function loadIsolatedConsoleModules(',
      'async function stopIsolatedConsole(',
      stage,
      {
        startFunctionName: 'startIsolatedConsole',
        cleanupStartBoundary: 'async function stopIsolatedConsole(',
        cleanupEndBoundary: 'async function withCleanupTimeout(',
      },
    );
  }
});

scenario('图片视觉检查清理超时会 clear timer，超时与清理失败均返回非零', async () => {
  const file = path.join(root, 'scripts/check-api-image-runtime-visual.mjs');
  const source = fs.readFileSync(file, 'utf8');
  const block = extract(source, file, 'async function withCleanupTimeout(', 'async function login(');
  const timers = [];
  const cleared = [];
  let timerId = 0;
  const context = vm.createContext({
    setTimeout: (fn, ms) => {
      const id = ++timerId;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: id => {
      const timer = timers.find(item => item.id === id);
      if (timer) timer.cleared = true;
      cleared.push(id);
    },
  });
  runBlock(context, block);
  assert.equal(await context.withCleanupTimeout(() => Promise.resolve('ok'), 8000, 'fixture'), 'ok');
  assert.equal(timers[0].cleared, true);
  const failure = new Error('fixture cleanup failed');
  await assert.rejects(context.withCleanupTimeout(() => Promise.reject(failure), 8000, 'fixture'), error => error === failure);
  assert.equal(timers[1].cleared, true);
  const timeout = context.withCleanupTimeout(() => new Promise(() => {}), 8000, 'fixture');
  timers[2].fn();
  await assert.rejects(timeout, /超时/);
  assert.equal(timers[2].cleared, true);
  assert.equal(cleared.length, 3);
  assert.doesNotMatch(source, /closeSharedPuppeteerBrowser\(\)\.catch\(\(\) => \{\}\)/, '浏览器清理失败不得吞掉');
  assert.doesNotMatch(source, /stopIsolatedConsole\(runtime\)\.catch\(\(\) => \{\}\)/, '控制台清理失败不得吞掉');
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
