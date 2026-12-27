const sessionDebugViewState = {
  currentData: null,
};

async function fetchJson(url) {
  const response = await fetch(url, {
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`${url} -> ${response.status}`);
  }
  return await response.json();
}

function formatTime(value) {
  if (!value) return '未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatSceneLabel(scene) {
  const key = String(scene || '').trim();
  const sceneMap = {
    chat: '通用对话',
    chat_text: '文本对话',
    chat_multimodal: '多模态对话',
    chat_engine: '对话引擎',
    chat_engine_fallback: '对话降级处理',
    chat_engine_final: '对话最终生成',
    poke_follow_reply: '戳一戳跟随回复',
    poke_ai_reply: '戳一戳 AI 回复',
    poke_image_summary: '戳一戳图片摘要',
    daily_group_summary: '每日群聊总结',
    image_monitor_review: '图片监控审核',
  };
  return sceneMap[key] || key || '未知';
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizeUrl(value, options = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';

  const allowRelative = options.allowRelative !== false;

  try {
    if (allowRelative && /^\/(?!\/)/.test(raw)) {
      const parsed = new URL(raw, window.location.origin);
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }

    if (!/^https?:\/\//i.test(raw)) {
      return '';
    }

    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function normalizeToneClass(value = '') {
  const tone = String(value || '').trim().toLowerCase();
  return ['success', 'error', 'neutral', 'warning'].includes(tone) ? ` tone-${tone}` : '';
}

function normalizeListText(value, separator = '、') {
  if (Array.isArray(value)) {
    return value.map(item => typeof item === 'object' ? JSON.stringify(item) : String(item)).filter(Boolean).join(separator);
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([key, item]) => `${key}:${typeof item === 'object' ? JSON.stringify(item) : String(item)}`).join(separator);
  }
  return String(value || '');
}

function setRawJson(data) {
  document.getElementById('session-debug-raw').textContent = JSON.stringify(data, null, 2);
}

function openConfirm(message) {
  if (typeof webConsoleConfirm === 'function') return webConsoleConfirm(message);
  return Promise.resolve(window.confirm(message));
}

const SESSION_DEBUG_ACTION_BUTTON_IDS = [
  'copy-session-debug-json-btn',
  'toggle-session-debug-raw-btn',
  'reset-session-messages-debug-btn',
  'reset-session-debug-btn',
];

function setSessionActionButtonsEnabled(enabled) {
  SESSION_DEBUG_ACTION_BUTTON_IDS.forEach(id => {
    const button = document.getElementById(id);
    if (!button) return;
    button.disabled = !enabled;
    button.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  });
}

// 当前是否存在已加载完成的会话：同时要求 URL 带非空 sessionId 且接口数据已就绪。
// 未就绪或未选中时所有会话级按钮 click 入口都据此直接 return，不弹确认框、不发请求。
function getActiveDebugSessionId() {
  const params = new URLSearchParams(window.location.search);
  const paramSessionId = String(params.get('sessionId') || '').trim();
  if (!paramSessionId || !sessionDebugViewState.currentData) return '';
  const loadedSessionId = String(sessionDebugViewState.currentData?.session?.sessionId || '').trim();
  if (!loadedSessionId) return '';
  return loadedSessionId || paramSessionId;
}

function renderSessionDebugGuide(options = {}) {
  sessionDebugViewState.currentData = null;
  const metaEl = document.getElementById('session-debug-meta');
  const guide = document.getElementById('session-debug-empty-guide');
  const workspace = document.getElementById('session-debug-workspace');
  const titleEl = document.getElementById('session-debug-empty-title');
  const descEl = document.getElementById('session-debug-empty-desc');
  const linkEl = document.getElementById('session-debug-empty-link');
  const rawEl = document.getElementById('session-debug-raw');

  const isError = Boolean(options.errorText);
  const metaText = options.metaText || (isError ? '对话排查加载失败' : '等待选择会话');
  if (metaEl) metaEl.textContent = metaText;
  if (titleEl) titleEl.textContent = options.title || (isError ? '会话排查数据加载失败' : '请选择要排查的会话');
  if (descEl) {
    descEl.textContent = options.desc || (isError
      ? String(options.errorText)
      : '从最近会话列表选择一个会话后，即可查看消息时间线、参与用户、关联画像、工具调用与 AI 请求详情。');
  }
  if (linkEl) {
    linkEl.href = '/session-center.html';
    linkEl.textContent = isError ? '返回最近会话列表' : '前往最近会话列表';
  }
  if (rawEl) {
    rawEl.textContent = '{}';
    rawEl.classList.add('hidden');
  }

  setSessionActionButtonsEnabled(false);
  if (workspace) {
    workspace.hidden = true;
    workspace.style.display = 'none';
    workspace.setAttribute('aria-hidden', 'true');
  }
  if (guide) {
    guide.hidden = false;
    guide.style.display = '';
    guide.removeAttribute('aria-hidden');
  }
}

function revealSessionDebugWorkspace() {
  const guide = document.getElementById('session-debug-empty-guide');
  const workspace = document.getElementById('session-debug-workspace');
  if (guide) {
    guide.hidden = true;
    guide.style.display = 'none';
    guide.setAttribute('aria-hidden', 'true');
  }
  if (workspace) {
    workspace.hidden = false;
    workspace.style.display = '';
    workspace.removeAttribute('aria-hidden');
  }
}
