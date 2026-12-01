const SECRET_SENTINEL = '******';

const apiSettingsState = {
  config: null,
  draft: {},
  activeSection: 'ai-main',
  testResults: {},
  batchTest: {
    running: false,
    startedAt: '',
    finishedAt: '',
    durationMs: 0,
    results: [],
  },
  localMemeScan: null,
  memeTestResult: null,
  memePullResult: null,
  savedDraftFingerprint: '',
  hasUnsavedChanges: false,
  saving: false,
  imageRuntimeTestRunning: false,
  busyOperations: new Set(),
  authorized: null,
  readOnly: false,
  // 是否已经成功拿到过一次权威权限快照。首次失败时保持 false：
  // 此时不能把页面当可写，而要进入“无法确认”的禁用态。
  readOnlyKnown: false,
  // 首次请求返回前只禁用写入口、不显示告警，避免正常加载时闪出一条“无法确认”；
  // 真正失败后才把不可确认横幅展示出来。
  readOnlyFailed: false,
};

const { buildHeaders, fetchJson: fetchJsonRequest, postJson: postJsonRequest } = window.CrystelfRequest;
const apiSettingsBusyOperationCounts = new Map();
const AUTH_STATUS_ENDPOINT = '/api/auth/status';

function getApiSettingsRequestOperation(url, payload = {}) {
  const pathname = String(url || '').split('?')[0];
  const data = payload && typeof payload === 'object' ? payload : {};
  if (pathname === '/api/api-settings/save') return 'save';
  if (pathname === '/api/api-settings/test-target') {
    const target = String(data.target || '').trim();
    if (!target) return null;
    const role = String(data.role || 'primary').trim().toLowerCase() === 'fallback' ? 'fallback' : 'primary';
    return `test:${target}:${role}`;
  }
  if (pathname === '/api/api-settings/test-image') return 'test:ai-image:primary';
  if (pathname === '/api/api-settings/test-image-monitor') return 'test:image-monitor:primary';
  if (pathname === '/api/api-settings/test-search') return 'test:search:primary';
  if (pathname === '/api/api-settings/test-meme') return 'meme-test';
  if (pathname === '/api/api-settings/meme-pull') return 'meme-pull';
  if (pathname === '/api/api-settings/meme-local-scan') return 'meme-scan';
  if (pathname === '/api/api-settings/test-image-runtime') return 'image-runtime-test';
  return null;
}

// API 设置页的所有脚本共用这两个请求入口；busy 在这里集中开始/结束，
// 表情/生图等独立模块无需各自维护一套容易漏掉的 disabled 清理逻辑。
async function fetchJson(url, init = {}) {
  const operation = getApiSettingsRequestOperation(url);
  const release = operation ? beginApiSettingsOperation(operation) : null;
  const isAuthStatus = String(url || '').split('?')[0] === AUTH_STATUS_ENDPOINT;
  if (isAuthStatus) applyApiSettingsReadOnlyState();
  try {
    return await fetchJsonRequest(url, init);
  } finally {
    release?.();
    if (isAuthStatus) applyApiSettingsReadOnlyState();
  }
}

async function postJson(url, payload = {}, init = {}) {
  const operation = getApiSettingsRequestOperation(url, payload);
  const release = operation ? beginApiSettingsOperation(operation) : null;
  try {
    return await postJsonRequest(url, payload, init);
  } finally {
    release?.();
  }
}

function $(id) {
  return document.getElementById(id);
}

function maskApiKey(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text === SECRET_SENTINEL) return SECRET_SENTINEL;
  if (text.length <= 10) return `${text.slice(0, 2)}***${text.slice(-2)}`;
  return `${text.slice(0, 6)}***${text.slice(-4)}`;
}

function hasSecretValue(value, configured = false) {
  const text = String(value || '').trim();
  return Boolean(text && text !== SECRET_SENTINEL) || configured === true || text === SECRET_SENTINEL;
}

function getSecretDisplayText(value, configured = false, emptyText = '(未配置)') {
  const text = String(value || '').trim();
  if (text && text !== SECRET_SENTINEL) {
    return maskApiKey(text);
  }
  if (configured || text === SECRET_SENTINEL) {
    return `${SECRET_SENTINEL} (已配置，前端脱敏)`;
  }
  return emptyText;
}

function syncSecretInput(id, value, configured, placeholder) {
  const input = $(id);
  if (!(input instanceof HTMLInputElement)) return;
  const normalizedValue = String(value || '').trim();
  input.value = configured && normalizedValue === SECRET_SENTINEL ? '' : normalizedValue;
  input.placeholder = configured
    ? `${placeholder}，留空表示保持当前密钥`
    : placeholder;
  const clear = $(id + '-clear');
  if (clear) clear.checked = false;
}

function readApiSettingsCredential(draft, key, id) {
  const input = $(id);
  const clear = $(id + '-clear');
  const value = String(input?.value || '').trim();
  draft[key + 'Clear'] = clear?.checked === true;
  draft[key] = draft[key + 'Clear'] ? '' : value || (draft[key + 'Configured'] ? SECRET_SENTINEL : '');
}

function buildApiSettingsCredentialPatch(draft, key, property) {
  if (draft[key + 'Clear'] === true) {
    return property === 'password' ? { clearPassword: true } : { clearApiKey: true };
  }
  const input = draft[key];
  return input && input !== SECRET_SENTINEL ? { [property]: input } : {};
}

function getApiSettingsPreviewDraft() {
  const draft = { ...apiSettingsState.draft };
  for (const key of Object.keys(draft)) {
    if (key.endsWith('Clear') && draft[key] === true) {
      draft[key.slice(0, -5) + 'Configured'] = false;
    }
  }
  return draft;
}

function normalizePositiveNumber(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  return Math.round(num);
}

function readNumberInput(id, fallback) {
  const input = $(id);
  if (!(input instanceof HTMLInputElement)) return fallback;
  return normalizePositiveNumber(input.value, fallback);
}

function normalizeStringList(value = []) {
  if (Array.isArray(value)) {
    return Array.from(new Set(value.map(item => String(item || '').trim()).filter(Boolean)));
  }
  return Array.from(new Set(String(value || '')
    .split(/[\n,，;；]+/)
    .map(item => item.trim())
    .filter(Boolean)));
}

function formatListInput(value = []) {
  return normalizeStringList(value).join('\n');
}

function readListInput(id) {
  const input = $(id);
  if (!(input instanceof HTMLTextAreaElement) && !(input instanceof HTMLInputElement)) return [];
  return normalizeStringList(input.value);
}

function normalizeNonNegativeNumber(value, fallback) {
  // 空字符串/false/null 不能 Number() 成 0；显式数字 0 仍然有效。
  if (value === undefined || value === null || typeof value === 'boolean' || String(value).trim() === '') {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    return fallback;
  }
  return Math.round(num);
}

function normalizeTemperature(value, fallback) {
  if (value === undefined || value === null || typeof value === 'boolean' || String(value).trim() === '') {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    return fallback;
  }
  return Math.round(num * 100) / 100;
}

const IMAGE_MONITOR_RISK_LEVELS = new Set(['low', 'medium', 'high']);
const IMAGE_MONITOR_VIOLATION_ACTIONS = new Set(['record', 'alert', 'recall', 'warn', 'ignore']);

function normalizeRiskThreshold(value, fallback) {
  if (typeof value === 'string') {
    const raw = value.trim().toLowerCase();
    if (IMAGE_MONITOR_RISK_LEVELS.has(raw)) return raw;
    // 空字符串不能被 Number() 成 0 再映射为 low。
    if (!raw) return normalizeRiskThreshold(fallback, 'high');
  } else if (typeof value === 'boolean' || value === null || value === undefined) {
    return normalizeRiskThreshold(fallback, 'high');
  }
  const num = Number(value);
  if (Number.isFinite(num) && num >= 0 && num <= 1) {
    // 旧版 0-1 数字映射到 low/medium/high，保存时继续使用风险等级。
    return num >= 2 / 3 ? 'high' : (num >= 1 / 3 ? 'medium' : 'low');
  }
  if (typeof fallback === 'string' && IMAGE_MONITOR_RISK_LEVELS.has(fallback.trim().toLowerCase())) {
    return fallback.trim().toLowerCase();
  }
  const fallbackNum = Number(fallback);
  if (Number.isFinite(fallbackNum) && fallbackNum >= 0 && fallbackNum <= 1) {
    return fallbackNum >= 2 / 3 ? 'high' : (fallbackNum >= 1 / 3 ? 'medium' : 'low');
  }
  return 'high';
}

function normalizeViolationAction(value, legacyAutoRecall) {
  const raw = String(value || '').trim().toLowerCase();
  if (IMAGE_MONITOR_VIOLATION_ACTIONS.has(raw)) return raw;
  // 兼容旧字段 autoRecallViolation（true → recall，false → record）
  if (legacyAutoRecall === true) return 'recall';
  if (legacyAutoRecall === false) return 'record';
  return 'record';
}

function readNumberInputBounded(id, fallback, min, max) {
  const input = $(id);
  if (!(input instanceof HTMLInputElement)) return fallback;
  // 空输入保持当前值，避免清空后被动写成 0（尤其是 duplicateWindowMs=0 表示不去重）。
  if (!String(input.value || '').trim()) return fallback;
  const num = Number(input.value);
  if (!Number.isFinite(num)) return fallback;
  if (typeof min === 'number' && num < min) return min;
  if (typeof max === 'number' && num > max) return max;
  return num;
}

function normalizeFallbackFailureThreshold(value, fallback = 2) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(10, Math.max(1, Math.round(num)));
}

function normalizeFallbackCooldownMs(value, fallback = 300000) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1800000, Math.max(30000, Math.round(num)));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showRisk(message) {
  const el = $('api-settings-risk');
  const success = $('api-settings-success');
  if (!el || !success) return;
  el.textContent = message;
  el.classList.remove('hidden');
  success.classList.add('hidden');
}

function showSuccess(message) {
  const el = $('api-settings-success');
  const risk = $('api-settings-risk');
  if (!el || !risk) return;
  el.textContent = message;
  el.classList.remove('hidden');
  risk.classList.add('hidden');
}

function hideMessages() {
  $('api-settings-risk')?.classList.add('hidden');
  $('api-settings-success')?.classList.add('hidden');
}

const API_SETTINGS_WRITE_CONTROL_IDS = new Set([
  'api-settings-save-btn',
  'api-settings-test-btn',
  'api-settings-batch-test-btn',
  'meme-test-btn',
  'meme-pull-btn',
  'meme-local-scan-btn',
  'image-runtime-test-run-btn',
]);

function isApiSettingsWriteControl(target) {
  if (!(target instanceof HTMLElement)) return false;
  const button = target.closest?.('button');
  if (!button) return false;
  return API_SETTINGS_WRITE_CONTROL_IDS.has(button.id) || Boolean(button.dataset.apiTestTarget);
}

function beginApiSettingsOperation(operation) {
  const key = String(operation || '').trim();
  if (!key) return () => {};
  const count = Number(apiSettingsBusyOperationCounts.get(key) || 0) + 1;
  apiSettingsBusyOperationCounts.set(key, count);
  apiSettingsState.busyOperations.add(key);
  applyApiSettingsReadOnlyState();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = Number(apiSettingsBusyOperationCounts.get(key) || 0);
    if (current <= 1) {
      apiSettingsBusyOperationCounts.delete(key);
      apiSettingsState.busyOperations.delete(key);
    } else {
      apiSettingsBusyOperationCounts.set(key, current - 1);
    }
    applyApiSettingsReadOnlyState();
  };
}

function endApiSettingsOperation(operation) {
  const key = String(operation || '').trim();
  const current = Number(apiSettingsBusyOperationCounts.get(key) || 0);
  if (current <= 1) {
    apiSettingsBusyOperationCounts.delete(key);
    apiSettingsState.busyOperations.delete(key);
  } else {
    apiSettingsBusyOperationCounts.set(key, current - 1);
  }
  applyApiSettingsReadOnlyState();
}

async function runApiSettingsOperation(operation, task) {
  const release = beginApiSettingsOperation(operation);
  try {
    return await task();
  } finally {
    release();
  }
}

function isApiSettingsControlBusy(control) {
  const id = String(control?.id || '');
  const dataset = control?.dataset || {};
  if (apiSettingsState.batchTest?.running === true || apiSettingsState.busyOperations.has('batch')) return true;
  if (id === 'api-settings-save-btn') {
    return apiSettingsState.saving === true || apiSettingsState.busyOperations.has('save');
  }
  if (id === 'image-runtime-test-run-btn') {
    return apiSettingsState.imageRuntimeTestRunning === true || apiSettingsState.busyOperations.has('image-runtime-test');
  }
  if (id === 'api-settings-batch-test-btn') return false;
  if (id === 'api-settings-test-btn') return apiSettingsState.busyOperations.has('test:ai-main:primary');
  if (id === 'meme-test-btn') return apiSettingsState.busyOperations.has('meme-test');
  if (id === 'meme-pull-btn') return apiSettingsState.busyOperations.has('meme-pull');
  if (id === 'meme-local-scan-btn') return apiSettingsState.busyOperations.has('meme-scan');
  const target = String(dataset.apiTestTarget || '').trim();
  if (!target) return false;
  const role = String(dataset.apiTestRole || 'primary').trim().toLowerCase() === 'fallback' ? 'fallback' : 'primary';
  return apiSettingsState.busyOperations.has(`test:${target}:${role}`);
}

// 只读是明确策略；readOnlyKnown === false 是“权限尚未确认/首次失败”。
// 夹具/旧调用方没有提供 readOnlyKnown 字段时保持原有只读判定。
function isApiSettingsReadOnlyUnconfirmed() {
  return apiSettingsState.readOnlyKnown === false;
}

function isApiSettingsWriteBlocked() {
  return apiSettingsState.authorized === false
    || apiSettingsState.readOnly === true
    || isApiSettingsReadOnlyUnconfirmed();
}

function apiSettingsWriteBlockedMessage() {
  if (apiSettingsState.authorized === false) {
    return '登录状态已失效或尚未登录，无法保存配置或执行接口测试，请重新登录。';
  }
  return apiSettingsState.readOnly === true
    ? '控制台已开启只读模式，无法保存配置或执行接口测试。'
    : '暂时无法确认控制台写入权限，写操作已临时禁用，正在自动重试。';
}

function applyApiSettingsReadOnlyState() {
  const readOnly = apiSettingsState.readOnly === true;
  const unauthorized = apiSettingsState.authorized === false;
  const unconfirmed = isApiSettingsReadOnlyUnconfirmed();
  const blocked = unauthorized || readOnly || unconfirmed;
  const showUnconfirmedBanner = unconfirmed && apiSettingsState.readOnlyFailed === true;
  const banner = $('api-settings-readonly');
  if (banner) {
    banner.classList.toggle('hidden', !readOnly && !unauthorized && !showUnconfirmedBanner);
    if (readOnly) {
      banner.textContent = '控制台已开启只读模式：可以查看配置和页面草稿，但保存、预检提交和接口测试已被禁用。请解除只读或到服务器本机操作。';
    } else if (unauthorized) {
      banner.textContent = '登录状态已失效或尚未登录：保存、预检提交和接口测试已禁用，请重新登录控制台。';
    } else if (showUnconfirmedBanner) {
      banner.textContent = '暂时无法确认控制台写入权限：保存、预检提交和接口测试已临时禁用，正在自动重试。恢复确认前不会提交任何写操作。';
    }
  }
  document.body?.classList?.toggle('api-settings-readonly', blocked);
  const controls = typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll('button[data-api-test-target], ' + [...API_SETTINGS_WRITE_CONTROL_IDS].map(id => `#${id}`).join(', '))
    : [];
  controls.forEach(control => {
    if (typeof HTMLButtonElement === 'function' && !(control instanceof HTMLButtonElement)) return;
    const busy = isApiSettingsControlBusy(control);
    control.disabled = blocked || busy;
    if (blocked) {
      control.title = readOnly
        ? '控制台只读模式下已禁用写操作'
        : (unauthorized ? '登录状态已失效，请重新登录' : '暂时无法确认写入权限，已临时禁用写操作');
    } else if (busy) {
      control.title = '操作正在进行，请稍候。';
    } else {
      control.removeAttribute('title');
    }
  });
}

// 启动、窗口回到前台/重新可见、以及 30s 定时刷新权限快照。
// 失败时保留上一次已知状态；首次失败保持 readOnlyKnown=false（不可确认 → 禁用写入口）。
let apiSettingsReadOnlyRequest = null;
let apiSettingsReadOnlyRetryTimer = 0;
const API_SETTINGS_READ_ONLY_RETRY_MS = 15000;

function scheduleApiSettingsReadOnlyRetry() {
  if (apiSettingsReadOnlyRetryTimer) return;
  if (typeof window.setTimeout !== 'function') return;
  apiSettingsReadOnlyRetryTimer = window.setTimeout(() => {
    apiSettingsReadOnlyRetryTimer = 0;
    if (document.hidden === true) return;
    detectApiSettingsReadOnly();
  }, API_SETTINGS_READ_ONLY_RETRY_MS);
}

async function detectApiSettingsReadOnly() {
  // 首次调用立即应用“不可确认”禁用态，避免脚本加载到快照返回之间存在可写窗口
  applyApiSettingsReadOnlyState();
  if (apiSettingsReadOnlyRequest) return apiSettingsReadOnlyRequest;
  const request = (async () => {
    try {
      const status = typeof window.CrystelfAuth?.fetchAuthStatus === 'function'
        ? await window.CrystelfAuth.fetchAuthStatus()
        : await fetchJson('/api/auth/status');
      apiSettingsState.authorized = status?.authorized === true;
      apiSettingsState.readOnly = apiSettingsState.authorized === true && (
        status?.readOnly === true || status?.canWrite === false
      );
      apiSettingsState.readOnlyKnown = true;
      apiSettingsState.readOnlyFailed = false;
      if (apiSettingsReadOnlyRetryTimer) {
        window.clearTimeout?.(apiSettingsReadOnlyRetryTimer);
        apiSettingsReadOnlyRetryTimer = 0;
      }
    } catch {
      // 保留 apiSettingsState.readOnly / readOnlyKnown 的上一次值；
      // 首次失败 readOnlyKnown 仍为 false，apply 会按不可确认禁用写入口。
      apiSettingsState.readOnlyFailed = true;
      scheduleApiSettingsReadOnlyRetry();
    }
    applyApiSettingsReadOnlyState();
  })();
  apiSettingsReadOnlyRequest = request;
  try {
    return await request;
  } finally {
    if (apiSettingsReadOnlyRequest === request) apiSettingsReadOnlyRequest = null;
    // 权限轮询与 busy 开始/结束共用同一入口，避免轮询响应把进行中的操作重新启用。
    applyApiSettingsReadOnlyState();
  }
}

// 捕捉阶段拦截写操作入口，既禁用按钮，也不依赖后端 403 兜底。
document.addEventListener('click', event => {
  if (!isApiSettingsWriteBlocked()) return;
  if (!isApiSettingsWriteControl(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  showRisk(apiSettingsWriteBlockedMessage());
}, true);

// 权限快照会随其他标签页/本机配置变化：定时 + 聚焦/重新可见时重拉。
window.addEventListener?.('focus', () => { detectApiSettingsReadOnly(); });
document.addEventListener?.('visibilitychange', () => {
  if (document.hidden !== true) detectApiSettingsReadOnly();
});
if (typeof window.setInterval === 'function') {
  window.setInterval(() => {
    if (document.hidden === true) return;
    detectApiSettingsReadOnly();
  }, 30000);
}
