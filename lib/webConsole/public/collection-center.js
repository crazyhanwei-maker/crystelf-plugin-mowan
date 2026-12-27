const PAGE_CONFIGS = {
  sessions: {
    title: '最近会话',
    endpoint: '/api/sessions',
    loadingText: '正在刷新最近会话...',
    filterParams: ['query', 'sessionId', 'userId'],
    buildMeta: data => `最近会话 ${formatNumber(data.total || 0)} 条，当前第 ${formatNumber(data.page || 1)} / ${formatNumber(data.totalPages || 1)} 页`,
    renderList(data) {
      const items = data.items || [];
      const hasFilters = getFilters().some(Boolean);
      document.getElementById('collection-list').innerHTML = items.length > 0
        ? items.map(item => `
          <div class="list-item session-list-item ${item.hasFallback ? 'tone-error' : ''}">
            <div class="session-list-head">
              <div class="session-list-title">
                <h3><a class="session-item-link" href="/session-debug.html?sessionId=${encodeURIComponent(item.sessionId || '')}">${escapeHtml(item.sessionId || '未知会话')}</a></h3>
                <div class="setting-help" title="活跃时间 ${escapeHtml(formatTime(item.lastMessageTime))}">${escapeHtml(item.type || 'unknown')} / ${escapeHtml(item.targetId || '无目标')} · 活跃 ${escapeHtml(formatCompactTime(item.lastMessageTime))}</div>
              </div>
              <div class="detail-tags session-list-tags">
                ${item.hasFallback ? '<span class="detail-tag tone-error">触发兜底</span>' : '<span class="detail-tag tone-success">正常</span>'}
              </div>
            </div>
            <div class="session-list-stats">
              <div class="session-stat-card">
                <span class="session-stat-label">消息数</span>
                <strong>${formatNumber(item.messageCount)}</strong>
                <div class="setting-help">用户 ${formatNumber(item.userMessageCount)} / 助手 ${formatNumber(item.assistantMessageCount)}</div>
              </div>
              <div class="session-stat-card">
                <span class="session-stat-label">参与用户</span>
                <strong>${formatNumber(item.participantCount)}</strong>
                <div class="setting-help">画像 ${formatNumber(item.profileCount)}</div>
              </div>
              <div class="session-stat-card">
                <span class="session-stat-label">最近角色</span>
                <strong>${escapeHtml(item.lastMessageRole === 'assistant' ? '助手' : item.lastMessageRole === 'user' ? '用户' : '未知')}</strong>
                <div class="setting-help">最后一条消息的角色</div>
              </div>
            </div>
            <div class="session-preview-block">
              <div class="session-preview-label">最近消息</div>
              <div class="session-preview-text">${escapeHtml(item.lastMessagePreview || '暂无消息')}</div>
            </div>
            <div class="session-preview-block">
              <div class="session-preview-label">参与者</div>
              <div class="session-member-list">
                ${(item.participants || []).length > 0
                  ? (item.participants || []).map(participant => `<span class="session-member-chip">${escapeHtml(participant.userName || participant.userId || '未知')}</span>`).join('')
                  : '<span class="active-filter-empty">暂无</span>'}
              </div>
            </div>
            ${item.hasFallback ? `<div class="session-fallback-note">兜底原因：${escapeHtml(item.fallbackReason || '未知')}</div>` : ''}
            <div class="actions">
              <a class="link-btn" href="/session-debug.html?sessionId=${encodeURIComponent(item.sessionId)}">会话排查</a>
              <button data-action="reset-session-messages" data-session-id="${escapeHtml(item.sessionId)}">清空消息</button>
              <button class="danger" data-action="reset-session" data-session-id="${escapeHtml(item.sessionId)}">重置会话</button>
            </div>
          </div>
        `).join('')
        : renderSessionEmptyState(hasFilters);
    },
  },
  affinity: {
    title: '好感度 Top',
    endpoint: '/api/affinity',
    loadingText: '正在刷新好感度记录...',
    filterParams: ['query', 'groupId'],
    buildMeta: data => `好感记录 ${formatNumber(data.total || 0)} 条，当前第 ${formatNumber(data.page || 1)} / ${formatNumber(data.totalPages || 1)} 页`,
    renderList(data) {
      const items = data.items || [];
      document.getElementById('collection-list').innerHTML = items.length > 0
        ? items.map(item => `
          <div class="list-item affinity-list-item">
            <div class="session-list-head">
              <div class="session-list-title">
                <h3>${escapeHtml(item.display_name || item.user_id || '未知用户')}</h3>
                <div class="setting-help">群 ${escapeHtml(item.group_id || '暂无')} / 用户 ${escapeHtml(item.user_id || '暂无')}</div>
              </div>
              <div class="detail-tags session-list-tags">
                <span class="detail-tag tone-success">${escapeHtml(item.level || '未知')}</span>
                <span class="detail-tag">更新于 ${escapeHtml(formatTime(item.updated_at))}</span>
              </div>
            </div>
            <div class="session-list-stats">
              <div class="session-stat-card">
                <span class="session-stat-label">好感分数</span>
                <strong>${formatNumber(item.score)}</strong>
                <div class="setting-help">当前好感累计值</div>
              </div>
              <div class="session-stat-card">
                <span class="session-stat-label">互动次数</span>
                <strong>${formatNumber(item.interaction_count)}</strong>
                <div class="setting-help">历史互动总次数</div>
              </div>
              <div class="session-stat-card">
                <span class="session-stat-label">最近原因</span>
                <strong>${escapeHtml(item.last_reason ? '已记录' : '暂无')}</strong>
                <div class="setting-help">最近一次分数变化原因</div>
              </div>
            </div>
            <div class="session-preview-block">
              <div class="session-preview-label">最近原因</div>
              <div class="session-preview-text">${escapeHtml(item.last_reason || '暂无')}</div>
            </div>
            <div class="actions">
              <a class="link-btn" href="/affinity-detail.html?groupId=${encodeURIComponent(item.group_id)}&userId=${encodeURIComponent(item.user_id)}">详情</a>
              <button data-action="show-affinity-history" data-group-id="${escapeHtml(item.group_id)}" data-user-id="${escapeHtml(item.user_id)}">历史</button>
              <button class="danger" data-action="reset-affinity" data-group-id="${escapeHtml(item.group_id)}" data-user-id="${escapeHtml(item.user_id)}">重置好感</button>
            </div>
          </div>
        `).join('')
        : renderEmptyState('暂无好感记录', '当前筛选条件下没有好感数据；有互动记录后这里会自动出现。');
    },
  },
  profiles: {
    title: '用户画像',
    endpoint: '/api/profiles',
    loadingText: '正在刷新用户画像...',
    filterParams: ['query', 'sessionId'],
    buildMeta: data => `用户画像 ${formatNumber(data.total || 0)} 条，当前第 ${formatNumber(data.page || 1)} / ${formatNumber(data.totalPages || 1)} 页`,
    renderList(data) {
      const items = data.items || [];
      document.getElementById('collection-list').innerHTML = items.length > 0
        ? items.map(item => `
          <div class="list-item profile-list-item">
            <div class="session-list-head">
              <div class="session-list-title">
                <h3>${escapeHtml(item.userName || item.userId || '未知用户')}</h3>
                <div class="setting-help">${escapeHtml(item.sessionId || '未知会话')} / 用户 ${escapeHtml(item.userId || '暂无')}</div>
              </div>
              <div class="detail-tags session-list-tags">
                <span class="detail-tag tone-success">置信度 ${escapeHtml(String(item.confidence ?? 0))}</span>
                <span class="detail-tag">消息 ${escapeHtml(String(item.sourceMessageCount ?? 0))}</span>
              </div>
            </div>
            <div class="session-preview-block">
              <div class="session-preview-label">摘要</div>
              <div class="session-preview-text">${escapeHtml(item.summary || '暂无')}</div>
            </div>
            <div class="profile-tag-group">
              ${renderTagBlock('特征', item.traits)}
              ${renderTagBlock('风格', item.speakingStyle)}
              ${renderTagBlock('话题', item.notableTopics)}
            </div>
            <div class="actions">
              <a class="link-btn" href="/session-debug.html?sessionId=${encodeURIComponent(item.sessionId)}&userId=${encodeURIComponent(item.userId)}">会话排查</a>
              <a class="link-btn" href="/profile-detail.html?sessionId=${encodeURIComponent(item.sessionId)}&userId=${encodeURIComponent(item.userId)}">详情</a>
              <button data-action="show-profile-detail" data-session-id="${escapeHtml(item.sessionId)}" data-user-id="${escapeHtml(item.userId)}">快速预览</button>
              <button class="danger" data-action="delete-profile" data-session-id="${escapeHtml(item.sessionId)}" data-user-id="${escapeHtml(item.userId)}">删除画像</button>
            </div>
          </div>
        `).join('')
        : renderEmptyState('暂无用户画像', '当前筛选条件下没有画像记录；画像生成后这里会自动汇总。');
    },
  },
};

const pageType = document.body.dataset.collectionPage || '';
const pageConfig = PAGE_CONFIGS[pageType];
const state = { page: 1, refreshRequestId: 0, refreshPromise: null, refreshController: null };
const { fetchJson, postJson } = window.CrystelfRequest;
const consoleUi = window.CrystelfUi || {};

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatTime(value) {
  if (!value) return '暂无';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatNumber(value, fallback = '0') {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: Number.isInteger(number) ? 0 : 2 }).format(number);
}

function formatCompactTime(value) {
  if (!value) return '暂无';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = number => String(number).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function renderTagBlock(title, items) {
  return `
    <div class="profile-tag-block">
      <div class="session-preview-label">${title}</div>
      <div class="session-member-list">
        ${(items || []).length > 0
          ? (items || []).map(tag => `<span class="session-member-chip">${escapeHtml(tag)}</span>`).join('')
          : '<span class="active-filter-empty">暂无</span>'}
      </div>
    </div>
  `;
}

function renderEmptyState(title, detail = '') {
  return consoleUi.renderEmptyState
    ? consoleUi.renderEmptyState(title, detail)
    : `<div class="list-item">${escapeHtml(title)}</div>`;
}

function renderSessionEmptyState(hasFilters) {
  if (!hasFilters) {
    return renderEmptyState('暂无会话记录', '还没有记录到会话消息；有新的群聊或私聊互动后会显示在这里。');
  }
  const title = '没有匹配的会话';
  const detail = '当前筛选条件下没有会话，可调整条件或一键清空。';
  const actionHtml = '<button type="button" class="secondary-btn session-empty-clear-btn" data-session-clear-filters>清空筛选</button>';
  if (typeof consoleUi.renderState === 'function') {
    return consoleUi.renderState({ kind: 'empty', title, detail, actionHtml });
  }
  return `<div class="web-console-state web-console-state-empty" role="status"><div class="web-console-state-content"><div class="web-console-state-title">${escapeHtml(title)}</div><div class="web-console-state-detail">${escapeHtml(detail)}</div><div class="actions web-console-state-actions">${actionHtml}</div></div></div>`;
}

function updateSessionFilterCount(filters = getFilters()) {
  if (pageType !== 'sessions') return;
  const count = filters.filter(Boolean).length;
  const countEl = document.getElementById('session-filter-count');
  if (countEl) countEl.textContent = count > 0 ? `（${count}）` : '';
}

function initSessionFilterDisclosure() {
  if (pageType !== 'sessions') return;
  const details = document.getElementById('session-filter-details');
  if (details) details.open = !window.matchMedia('(max-width: 760px)').matches;
  updateSessionFilterCount();
}

function setListState(kind, title, detail = '') {
  if (consoleUi.setState) {
    consoleUi.setState('collection-list', { kind, title, detail });
    return;
  }
  const target = document.getElementById('collection-list');
  if (target) {
    target.innerHTML = `<div class="list-item">${escapeHtml(title)}</div>`;
  }
}

function createDebouncedTask(fn, delay = 260) {
  if (typeof consoleUi.debounce === 'function') {
    return consoleUi.debounce(fn, delay);
  }
  let timer = null;
  const task = () => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      fn();
    }, delay);
  };
  task.cancel = () => {
    if (timer) window.clearTimeout(timer);
    timer = null;
  };
  return task;
}

function createAbortController() {
  return typeof AbortController === 'function' ? new AbortController() : null;
}

function abortController(controller) {
  try {
    controller?.abort?.();
  } catch {
    // Ignore abort failures in older browser runtimes.
  }
}

function replaceRefreshController() {
  const previous = state.refreshController;
  abortController(previous);
  const controller = createAbortController();
  state.refreshController = controller;
  return controller;
}

function getCancelableRequestOptions(controller) {
  return controller?.signal ? { signal: controller.signal, cancelOnAbort: true } : {};
}

function isRequestCanceled(error) {
  return window.CrystelfRequest?.isCanceled?.(error) === true || error?.code === 'REQUEST_ABORTED';
}

function setMeta(text) {
  document.getElementById('page-meta').textContent = text;
}

function setRefreshStatus(text, tone = 'neutral') {
  const el = document.getElementById('refresh-status');
  el.textContent = text;
  el.className = tone === 'error' ? 'setting-error' : 'setting-help';
}

function setRefreshButtonState(isRefreshing) {
  const button = document.getElementById('refresh-btn');
  if (!button) return;
  button.disabled = isRefreshing;
  button.textContent = isRefreshing ? '刷新中...' : '刷新列表';
}

function getFilters() {
  return [
    document.getElementById('collection-search')?.value?.trim() || '',
    document.getElementById('collection-filter-a')?.value?.trim() || '',
    document.getElementById('collection-filter-b')?.value?.trim() || '',
  ];
}

function renderSummary(data, filters) {
  const activeFilters = filters.filter(Boolean).length;
  document.getElementById('collection-summary').innerHTML = [
    '<div class="config-summary-grid">',
    `<div class="config-summary-card"><h3>记录概览</h3><div class="config-summary-list"><div class="config-summary-row"><span class="config-summary-label">总数</span><span class="config-summary-value">${formatNumber(data.total || 0)}</span></div><div class="config-summary-row"><span class="config-summary-label">每页</span><span class="config-summary-value">${formatNumber(data.pageSize || 20)}</span></div></div></div>`,
    `<div class="config-summary-card"><h3>分页状态</h3><div class="config-summary-list"><div class="config-summary-row"><span class="config-summary-label">当前页</span><span class="config-summary-value">${formatNumber(data.page || 1)}</span></div><div class="config-summary-row"><span class="config-summary-label">总页数</span><span class="config-summary-value">${formatNumber(data.totalPages || 1)}</span></div></div></div>`,
    `<div class="config-summary-card"><h3>筛选状态</h3><div class="config-summary-list"><div class="config-summary-row"><span class="config-summary-label">生效条件</span><span class="config-summary-value">${formatNumber(activeFilters)}</span></div><div class="config-summary-row"><span class="config-summary-label">检索词</span><span class="config-summary-value">${escapeHtml(filters[0] || '未设置')}</span></div></div></div>`,
    '</div>',
  ].join('');
}

function renderPagination(containerId, page, totalPages, onPageChange, options = {}) {
  const container = document.getElementById(containerId);
  if (!container) return;
  if (!totalPages || totalPages <= 1) {
    container.innerHTML = '';
    return;
  }

  const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const pages = [];
  const start = Math.max(1, current - 2);
  const end = Math.min(totalPages, current + 2);
  if (start > 1) {
    pages.push(1);
    if (start > 2) pages.push('...');
  }
  for (let i = start; i <= end; i += 1) {
    pages.push(i);
  }
  if (end < totalPages) {
    if (end < totalPages - 1) pages.push('...');
    pages.push(totalPages);
  }

  // ART DESIGN PRO（Element Plus）风格：共 X 条 + ‹ 页码 › + 前往跳页
  const totalText = options.total != null
    ? `<span class="artd-pagination-total">共 ${Number(options.total).toLocaleString('zh-CN')} 条</span>`
    : '';
  const parts = [
    `<button class="artd-page-btn" data-page="prev" ${current <= 1 ? 'disabled' : ''} aria-label="上一页">‹</button>`,
    ...pages.map(item => item === '...'
      ? '<span class="artd-page-ellipsis">···</span>'
      : `<button class="artd-page-btn${item === current ? ' is-active' : ''}" data-page="${item}">${item}</button>`),
    `<button class="artd-page-btn" data-page="next" ${current >= totalPages ? 'disabled' : ''} aria-label="下一页">›</button>`,
  ];
  const jump = `
    <span class="artd-pagination-jump">前往
      <input class="artd-jump-input" type="number" min="1" max="${totalPages}" value="${current}" aria-label="跳转页码" />
    页</span>`;

  container.classList.add('artd-pagination');
  container.innerHTML = [totalText, ...parts, jump].join('');

  const gotoPage = target => {
    const num = Math.min(Math.max(1, Number(target) || 1), totalPages);
    if (num !== current) onPageChange(num);
  };
  container.querySelectorAll('button[data-page]').forEach(button => {
    button.addEventListener('click', () => {
      const raw = button.dataset.page;
      gotoPage(raw === 'prev' ? current - 1 : raw === 'next' ? current + 1 : raw);
    });
  });
  const jumpInput = container.querySelector('.artd-jump-input');
  if (jumpInput) {
    const commit = () => gotoPage(jumpInput.value);
    jumpInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') commit();
    });
    jumpInput.addEventListener('blur', commit);
  }
}

const scheduleRefresh = createDebouncedTask(() => {
  refreshCollection().catch(error => webConsoleAlert(error.message));
}, 260);

function resetFilters() {
  ['collection-search', 'collection-filter-a', 'collection-filter-b'].forEach(id => {
    const input = document.getElementById(id);
    if (input) input.value = '';
  });
  state.page = 1;
  updateSessionFilterCount();
}

async function refreshCollection() {
  if (!pageConfig) throw new Error('未识别的集合页面类型');
  const requestId = ++state.refreshRequestId;
  const controller = replaceRefreshController();
  const requestOptions = getCancelableRequestOptions(controller);

  const filters = getFilters();
  updateSessionFilterCount(filters);
  const params = new URLSearchParams({ page: String(state.page || 1) });
  pageConfig.filterParams.forEach((param, index) => {
    if (filters[index]) params.set(param, filters[index]);
  });

  setRefreshStatus(pageConfig.loadingText, 'neutral');
  setRefreshButtonState(true);
  setListState('loading', pageConfig.loadingText, '数据返回后会自动更新列表。');
  state.refreshPromise = (async () => {
    try {
      const data = await fetchJson(`${pageConfig.endpoint}?${params.toString()}`, requestOptions);
      if (requestId !== state.refreshRequestId) {
        return null;
      }
      pageConfig.renderList(data);
      renderSummary(data, filters);
      renderPagination('collection-pagination', data.page, data.totalPages, page => {
        state.page = page;
        refreshCollection().catch(error => webConsoleAlert(error.message));
      });
      setMeta(pageConfig.buildMeta(data));
      setRefreshStatus(`最近刷新：${formatTime(Date.now())}`, 'neutral');
      return data;
    } catch (error) {
      if (requestId !== state.refreshRequestId || isRequestCanceled(error)) {
        return null;
      }
      setMeta(`${pageConfig.title}加载失败`);
      setRefreshStatus(`${pageConfig.title}加载失败：${error.message}`, 'error');
      setListState('error', `${pageConfig.title}加载失败`, error.message);
      throw error;
    } finally {
      if (requestId === state.refreshRequestId) {
        state.refreshPromise = null;
        state.refreshController = null;
        setRefreshButtonState(false);
      }
    }
  })();

  return state.refreshPromise;
}

async function handleAction(target) {
  if (target.dataset.action === 'show-affinity-history') {
    const data = await fetchJson(`/api/affinity-history?groupId=${encodeURIComponent(target.dataset.groupId || '')}&userId=${encodeURIComponent(target.dataset.userId || '')}`);
    const lines = [data?.current ? `当前分数：${data.current.score || 0}` : '暂无当前好感分数', ...(data?.entries || []).slice(0, 6).map(item => `${formatTime(item.updated_at || item.time)} / ${item.delta ?? 0} / ${item.reason || '暂无原因'}`)];
    await webConsoleAlert(lines.join('\n'), { title: '好感度历史' });
    return;
  }
  if (target.dataset.action === 'reset-affinity') {
    if (!await webConsoleConfirm(`确认重置 ${target.dataset.groupId} / ${target.dataset.userId} 的好感数据？`)) return;
    await postJson('/api/affinity/reset', { groupId: target.dataset.groupId, userId: target.dataset.userId });
    await refreshCollection();
    return;
  }
  if (target.dataset.action === 'show-profile-detail') {
    const data = await fetchJson(`/api/profile-detail?sessionId=${encodeURIComponent(target.dataset.sessionId || '')}&userId=${encodeURIComponent(target.dataset.userId || '')}`);
    const profile = data?.profile;
    await webConsoleAlert([
      `用户：${profile?.userName || profile?.userId || '未知'}`,
      `摘要：${profile?.summary || '暂无'}`,
      `特征：${(profile?.traits || []).join('、') || '暂无'}`,
      `风格：${(profile?.speakingStyle || []).join('、') || '暂无'}`,
      `话题：${(profile?.notableTopics || []).join('、') || '暂无'}`,
    ].join('\n'), { title: '用户画像详情' });
    return;
  }
  if (target.dataset.action === 'delete-profile') {
    if (!await webConsoleConfirm(`确认删除画像 ${target.dataset.sessionId} / ${target.dataset.userId}？`)) return;
    await postJson('/api/profiles/delete', { sessionId: target.dataset.sessionId, userId: target.dataset.userId });
    await refreshCollection();
    return;
  }
  if (target.dataset.action === 'reset-session') {
    if (!await webConsoleConfirm(`确认重置会话 ${target.dataset.sessionId}？这会清空消息和相关状态。`)) return;
    await postJson('/api/sessions/reset', { sessionId: target.dataset.sessionId });
    await refreshCollection();
    return;
  }
  if (target.dataset.action === 'reset-session-messages') {
    if (!await webConsoleConfirm(`确认只清空会话 ${target.dataset.sessionId} 的消息记录？`)) return;
    await postJson('/api/sessions/reset', { sessionId: target.dataset.sessionId, mode: 'messages_only' });
    await refreshCollection();
  }
}

initSessionFilterDisclosure();

document.addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.closest('[data-session-clear-filters]')) {
    resetFilters();
    scheduleRefresh.cancel?.();
    refreshCollection().catch(error => webConsoleAlert(error.message));
    return;
  }
  if (!target.dataset.action) return;
  handleAction(target).catch(error => webConsoleAlert(error.message));
});

document.addEventListener('DOMContentLoaded', () => {
  if (!pageConfig) {
    document.body.innerHTML = '<pre>未识别的集合页面类型</pre>';
    return;
  }
setRefreshButtonState(false);
document.getElementById('refresh-btn').addEventListener('click', () => {
    scheduleRefresh.cancel?.();
    refreshCollection().catch(error => webConsoleAlert(error.message));
  });
  document.getElementById('clear-filters-btn').addEventListener('click', () => {
    resetFilters();
    scheduleRefresh.cancel?.();
    refreshCollection().catch(error => webConsoleAlert(error.message));
  });
  document.getElementById('session-filter-apply')?.addEventListener('click', () => {
    if (pageType !== 'sessions') return;
    state.page = 1;
    scheduleRefresh.cancel?.();
    refreshCollection().catch(error => webConsoleAlert(error.message));
  });

  ['collection-search', 'collection-filter-a', 'collection-filter-b'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', () => {
      state.page = 1;
      updateSessionFilterCount();
      scheduleRefresh();
    });
    if (pageType === 'sessions') {
      document.getElementById(id)?.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        state.page = 1;
        scheduleRefresh.cancel?.();
        refreshCollection().catch(error => webConsoleAlert(error.message));
      });
    }
  });

  refreshCollection().catch(error => {
    document.body.innerHTML = `<pre>${pageConfig.title}初始化失败：${escapeHtml(error.message)}</pre>`;
  });
});
