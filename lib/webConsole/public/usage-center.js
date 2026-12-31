const state = {
  page: 1,
  pageSize: 20,
  auditPage: 1,
  errorOnly: false,
  refreshRequestId: 0,
  refreshPromise: null,
  refreshController: null,
};

const USAGE_CARD_VIEW_QUERY = '(max-width: 900px)';
let lastUsageLogsData = null;
const expandedUsageLogIds = new Set();

function isUsageCardView() {
  return typeof window.matchMedia === 'function' && window.matchMedia(USAGE_CARD_VIEW_QUERY).matches;
}

function getUsagePageSize() {
  const select = document.getElementById('usage-log-page-size');
  const value = Number(select?.value || state.pageSize || 20);
  return [20, 50, 100].includes(value) ? value : 20;
}

const { fetchJson, downloadExport } = window.CrystelfRequest;
const consoleUi = window.CrystelfUi || {};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
  return new Intl.NumberFormat('zh-CN', {
    maximumFractionDigits: Number.isInteger(number) ? 0 : 2,
  }).format(number);
}

function formatSceneLabel(scene) {
  const key = String(scene || '').trim().toLowerCase();
  const sceneMap = {
    chat: '普通对话',
    chat_text: '文本对话',
    chat_multimodal: '多模态对话',
    chat_engine: '对话引擎',
    chat_engine_fallback: '对话引擎兜底',
    chat_engine_final: '对话引擎最终回复',
    humanize_generate: '拟人化生成',
    poke_follow_reply: '戳一戳接话回复',
    poke_ai_reply: '戳一戳 AI 回复',
    poke_image_summary: '戳一戳图片摘要',
    daily_group_summary: '每日群聊总结',
    image_monitor_review: '图片监控审核',
    agent_task: 'Agent 任务',
    'agent_task:opencode': 'Agent 任务 · OpenCode',
    'agent_task:zcode': 'Agent 任务 · ZCode',
    // 逐条按请求记账（OpenCode）：一次模型请求一条日志
    agent_request: 'Agent 请求',
    'agent_request:opencode': 'Agent 请求 · OpenCode',
    'agent_request:zcode': 'Agent 请求 · ZCode',
  };
  return sceneMap[key] || (key === 'unknown' ? '未知场景' : String(scene || '').trim() || '未知场景');
}

function renderEmptyState(title, detail = '') {
  return consoleUi.renderEmptyState
    ? consoleUi.renderEmptyState(title, detail)
    : `<div class="list-item">${escapeHtml(title)}</div>`;
}

function setContainerState(containerId, kind, title, detail = '') {
  if (consoleUi.setState) {
    consoleUi.setState(containerId, { kind, title, detail });
    return;
  }
  const target = document.getElementById(containerId);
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

function isImageMonitorReviewUsage(item = {}) {
  return String(item.scene || '').trim().toLowerCase() === 'image_monitor_review';
}


function getFilters() {
  return {
    query: document.getElementById('usage-log-search')?.value?.trim() || '',
    scene: document.getElementById('usage-log-scene')?.value?.trim() || '',
    error: state.errorOnly ? '1' : '',
  };
}

function getAuditFilters() {
  return {
    query: document.getElementById('audit-log-search')?.value?.trim() || '',
    action: document.getElementById('audit-log-action')?.value?.trim() || '',
    method: document.getElementById('audit-log-method')?.value?.trim() || '',
    result: document.getElementById('audit-log-result')?.value?.trim() || '',
    startAt: document.getElementById('audit-log-start')?.value?.trim() || '',
    endAt: document.getElementById('audit-log-end')?.value?.trim() || '',
  };
}

function setPageMeta(text) {
  const el = document.getElementById('page-meta');
  if (el) {
    el.textContent = text;
  }
}

function setRefreshStatus(text, tone = 'neutral') {
  const el = document.getElementById('refresh-status');
  if (!el) return;
  el.textContent = text;
  el.className = tone === 'error' ? 'setting-error' : 'setting-help';
}

function setRefreshButtonState(isRefreshing) {
  const button = document.getElementById('refresh-btn');
  if (!button) return;
  button.disabled = isRefreshing;
  button.textContent = isRefreshing ? '刷新中...' : '刷新数据';
}

function hasActiveUsageFilters() {
  const filters = getFilters();
  return Boolean(filters.query || filters.scene || filters.error);
}

function syncClearFilterButton() {
  const button = document.getElementById('clear-filters-btn');
  if (!button) return;
  button.hidden = !hasActiveUsageFilters();
}

function syncSceneButtons() {
  const activeScene = String(document.getElementById('usage-log-scene')?.value?.trim() || '');
  document.querySelectorAll('[data-usage-scene]').forEach(button => {
    if (!(button instanceof HTMLElement)) return;
    const selected = String(button.dataset.usageScene || '') === activeScene;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', selected ? 'true' : 'false');
  });
  const errorButton = document.getElementById('usage-log-error-btn');
  const errorActive = state.errorOnly === true;
  errorButton?.classList.toggle('active', errorActive);
  errorButton?.classList.toggle('tone-error', errorActive);
  errorButton?.setAttribute('aria-pressed', errorActive ? 'true' : 'false');
  syncClearFilterButton();
}

function toggleErrorOnly() {
  state.errorOnly = state.errorOnly !== true;
  state.page = 1;
  syncSceneButtons();
  scheduleRefresh();
}

function resetFilters() {
  ['usage-log-search', 'usage-log-scene'].forEach(id => {
    const input = document.getElementById(id);
    if (input) input.value = '';
  });
  ['audit-log-search', 'audit-log-action'].forEach(id => {
    const input = document.getElementById(id);
    if (input) input.value = '';
  });
  ['audit-log-method', 'audit-log-start', 'audit-log-end'].forEach(id => {
    const input = document.getElementById(id);
    if (input) input.value = '';
  });
  const auditResult = document.getElementById('audit-log-result');
  if (auditResult) auditResult.value = '';
  state.page = 1;
  state.auditPage = 1;
  state.errorOnly = false;
  syncSceneButtons();
}

const scheduleRefresh = createDebouncedTask(() => {
  refreshUsageCenter().catch(error => webConsoleAlert(error.message));
}, 260);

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

function buildSummaryCard(title, rows) {
  return `
    <div class="config-summary-card">
      <h3>${title}</h3>
      <div class="config-summary-list">
        ${rows.map(row => `
          <div class="config-summary-row">
            <span class="config-summary-label">${row.label}</span>
            <span class="config-summary-value">${row.value}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

function renderSummary(overview) {
  const usage = overview?.usage || {};
  const imageMonitor = usage.imageMonitor || {};
  const pokeImageSummary = usage.pokeImageSummary || {};
  const currency = escapeHtml(usage.currencySymbol || '$');

  const html = [
    '<div class="config-summary-grid">',
    buildSummaryCard('总体请求', [
      { label: '今日总请求', value: formatNumber(usage.requestCount || 0) },
      { label: '成功请求', value: formatNumber(usage.successCount || 0) },
      { label: '错误请求', value: formatNumber(usage.errorCount || 0) },
    ]),
    buildSummaryCard('用量与成本', [
      { label: '总用量', value: formatNumber(usage.totalTokens || 0) },
      { label: '输入 / 输出', value: `${formatNumber(usage.promptTokens || 0)} / ${formatNumber(usage.completionTokens || 0)}` },
      { label: '估算成本', value: `${currency}${Number(usage.totalCost || 0).toFixed(6)}` },
      { label: '错误率', value: `${usage.requestCount > 0 ? ((Number(usage.errorCount || 0) / Number(usage.requestCount || 1)) * 100).toFixed(2) : '0.00'}%` },
    ]),
    buildSummaryCard('图片监控审核', [
      { label: '请求数', value: formatNumber(imageMonitor.requestCount || 0) },
      { label: '总用量', value: formatNumber(imageMonitor.totalTokens || 0) },
      { label: '平均用量', value: formatNumber(imageMonitor.averageTokens || 0) },
    ]),
    buildSummaryCard('戳一戳图片摘要', [
      { label: '请求数', value: formatNumber(pokeImageSummary.requestCount || 0) },
      { label: '总用量', value: formatNumber(pokeImageSummary.totalTokens || 0) },
      { label: '平均用量', value: formatNumber(pokeImageSummary.averageTokens || 0) },
    ]),
    '</div>',
  ].join('');

  document.getElementById('usage-summary').innerHTML = html;
}

function renderFreeChatUsage(data = {}) {
  const target = document.getElementById('free-chat-usage');
  if (!target) return;
  if (data.success !== true) {
    target.innerHTML = renderEmptyState('FREE CHAT 用量读取失败', data.error || '接口暂时不可用');
    return;
  }

  const tokens = data.tokens || {};
  const requests = data.requests || {};
  const percentText = value => `${Number(value || 0).toFixed(2)}%`;
  target.innerHTML = [
    '<div class="freechat-meters">',
    buildFreeChatMeter('Token 配额', {
      used: tokens.used,
      limit: tokens.limit,
      percent: tokens.percent,
      exceeded: tokens.exceeded,
      tipRows: [
        ['今日已用', `${formatNumber(tokens.used || 0)} / ${formatNumber(tokens.limit || 0)}`],
        ['剩余 Token', formatNumber(tokens.remaining || 0)],
        ['使用率', percentText(tokens.percent)],
      ],
    }),
    buildFreeChatMeter('请求配额', {
      used: requests.count,
      limit: requests.limit,
      percent: requests.percent,
      exceeded: requests.exceeded,
      tipRows: [
        ['今日请求', `${formatNumber(requests.count || 0)} / ${formatNumber(requests.limit || 0)}`],
        ['成功 / 失败', `${formatNumber(requests.success || 0)} / ${formatNumber(requests.failed || 0)}`],
        ['剩余请求', formatNumber(requests.remaining || 0)],
        ['使用率', percentText(requests.percent)],
      ],
    }),
    '</div>',
  ].join('');
}

// FREE CHAT 配额进度条：条上即时显示占用，悬停浮层展示完整明细
function buildFreeChatMeter(title, meter) {
  const used = Number(meter.used || 0);
  const limit = Number(meter.limit || 0);
  const ratio = limit > 0 ? Math.min(used / limit, 1) : 0;
  const stateCls = meter.exceeded || (limit > 0 && used >= limit)
    ? ' is-over'
    : (limit > 0 && ratio >= 0.8 ? ' is-warn' : '');
  const rows = meter.tipRows.map(([label, value]) => `
      <div class="freechat-tip-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(String(value))}</strong></div>`).join('');
  return `
    <div class="freechat-meter${stateCls}">
      <div class="freechat-meter-head">
        <span>${escapeHtml(title)}</span>
        <span class="freechat-meter-percent">${Number(meter.percent || 0).toFixed(2)}%</span>
      </div>
      <div class="freechat-meter-bar"><div class="freechat-meter-fill" style="width: ${(ratio * 100).toFixed(2)}%"></div></div>
      <div class="freechat-meter-value">
        <span>${formatNumber(used)} / ${formatNumber(limit)}</span>
        <span class="freechat-meter-hint">悬停查看详情</span>
      </div>
      <div class="freechat-meter-tip">${rows}</div>
    </div>`;
}

function renderDailyOverview(overview) {
  const usage = overview?.usage || {};

  const sceneLines = Object.entries(usage.byScene || {})
    .sort((a, b) => Number(b[1]?.requests || 0) - Number(a[1]?.requests || 0))
    .map(([scene, item]) => `${formatSceneLabel(scene)}: ${formatNumber(item?.requests || 0)} 次 / 用量 ${formatNumber(item?.total_tokens || 0)}`);

  const sceneBox = document.getElementById('scene-summary-box');
  if (!sceneBox) return;
  sceneBox.textContent = sceneLines.length > 0
    ? sceneLines.join('\n')
    : '今日暂无按场景统计的 AI 用量数据';
}

function renderTrend(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  const target = document.getElementById('trend-chart');
  if (items.length === 0) {
    target.textContent = '最近 24 小时暂无 AI 用量趋势数据';
    return;
  }
  target.innerHTML = renderUsageTrendChart(items);
}

const usageDaysState = { days: 7, loading: false };

async function loadUsageDaysTrend(days = usageDaysState.days) {
  const target = document.getElementById('usage-days-chart');
  if (!target || usageDaysState.loading) return;
  usageDaysState.loading = true;
  document.querySelectorAll('.usage-days-toggle').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.days) === Number(days));
    btn.disabled = true;
  });
  try {
    target.textContent = '正在加载按天趋势数据...';
    const data = await fetchJson(`/api/trend/usage-days?days=${Number(days) || 7}`);
    const items = Array.isArray(data?.items) ? data.items : [];
    if (items.length === 0 || items.every(it => !it.requests && !it.total_tokens)) {
      target.textContent = '近 ' + days + ' 天暂无 AI 用量数据';
      return;
    }
    target.innerHTML = renderUsageDaysChart(items);
  } catch (error) {
    target.textContent = '按天趋势加载失败：' + (error.message || '未知错误');
  } finally {
    usageDaysState.loading = false;
    document.querySelectorAll('.usage-days-toggle').forEach(btn => {
      btn.disabled = false;
    });
  }
}

// 把最大值向上取到“好看”的刻度上限（1/2/5 × 10^n），保证 5 等分刻度都是整数
function niceAxisMax(value) {
  const max = Math.max(Number(value) || 0, 1);
  const rough = max / 4;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  const normalized = rough / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
  return Math.ceil(max / step) * step;
}

function renderUsageDaysChart(items) {
  const W = 1000;
  const H = 300;
  const padL = 56;
  const padR = 64;
  const padT = 26;
  const padB = 40;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const n = items.length;
  const step = n > 0 ? innerW / n : innerW;
  // 两根柱并排不重叠：各占 step 的 28%，中间留缝
  const barW = Math.max(4, Math.min(22, step * 0.28));
  const gap = Math.max(1, Math.min(3, step * 0.03));
  // 左轴按“请求 + 失败”取整（失败堆叠在请求柱顶端），右轴按 Tokens 取整
  const reqMax = niceAxisMax(Math.max(...items.map(it => Number(it.requests || 0) + Number(it.errors || 0)), 1));
  const tokenMax = niceAxisMax(Math.max(...items.map(it => Number(it.total_tokens || 0)), 1));
  const fmt = v => v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'k' : String(v);
  const xAt = i => padL + step * i + step / 2;
  const yReq = v => padT + innerH - (v / reqMax) * innerH;
  const yTok = v => padT + innerH - (v / tokenMax) * innerH;
  const baseY = padT + innerH;

  const bars = items.map((it, i) => {
    const requests = Number(it.requests || 0);
    const tokens = Number(it.total_tokens || 0);
    const errors = Number(it.errors || 0);
    const tipDate = it.date || '';
    const titleText = `${tipDate}  请求 ${requests}  Tokens ${tokens}${errors ? `  失败 ${errors}` : ''}`;
    const label = n <= 14 || i % Math.ceil(n / 14) === 0
      ? `<text x="${xAt(i).toFixed(1)}" y="${H - 14}" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.66">${escapeHtml(String(tipDate).slice(5))}</text>`
      : '';
    // 全 0 的日子画一个浅灰占位，避免看起来像“数据丢了”
    if (!requests && !tokens) {
      return `
      <g class="usage-days-group">
        <title>${titleText}（当日无用量）</title>
        <rect x="${(xAt(i) - barW / 2).toFixed(1)}" y="${(baseY - 3).toFixed(1)}" width="${barW.toFixed(1)}" height="3" rx="1.5" fill="currentColor" opacity="0.16"/>
        ${label}
      </g>`;
    }
    const reqH = requests > 0 ? Math.max(2, baseY - yReq(requests)) : 0;
    const errH = errors > 0 ? Math.max(2, (errors / reqMax) * innerH) : 0;
    const tokH = tokens > 0 ? Math.max(2, baseY - yTok(tokens)) : 0;
    const reqX = xAt(i) - barW - gap / 2;
    const tokX = xAt(i) + gap / 2;
    return `
      <g class="usage-days-group">
        <title>${titleText}</title>
        ${reqH ? `<rect x="${reqX.toFixed(1)}" y="${(baseY - reqH).toFixed(1)}" width="${barW.toFixed(1)}" height="${reqH.toFixed(1)}" rx="3" fill="rgba(82, 121, 216, 0.78)"/>` : ''}
        ${errH ? `<rect x="${reqX.toFixed(1)}" y="${(baseY - reqH - errH).toFixed(1)}" width="${barW.toFixed(1)}" height="${errH.toFixed(1)}" rx="3" fill="rgba(239, 68, 68, 0.85)"/>` : ''}
        ${tokH ? `<rect x="${tokX.toFixed(1)}" y="${(baseY - tokH).toFixed(1)}" width="${barW.toFixed(1)}" height="${tokH.toFixed(1)}" rx="3" fill="rgba(36, 157, 178, 0.78)"/>` : ''}
        ${label}
      </g>`;
  }).join('');

  return `
    <div class="usage-trend">
      <div class="usage-trend-legend">
        <span class="usage-trend-legend-item"><span class="usage-trend-legend-dot" style="background:rgba(82,121,216,0.9)"></span>请求数（左轴）</span>
        <span class="usage-trend-legend-item"><span class="usage-trend-legend-dot" style="background:rgba(36,157,178,0.85)"></span>Tokens（右轴）</span>
        <span class="usage-trend-legend-item"><span class="usage-trend-legend-dot" style="background:rgba(239,68,68,0.9)"></span>其中失败（左轴）</span>
      </div>
      <svg class="usage-trend-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="近 ${n} 天 AI 用量趋势">
        ${[0, 0.25, 0.5, 0.75, 1].map(r => `
          <line x1="${padL}" x2="${W - padR}" y1="${(padT + innerH * r).toFixed(1)}" y2="${(padT + innerH * r).toFixed(1)}" stroke="currentColor" stroke-opacity="0.14" stroke-dasharray="3 4"/>
          <text x="${padL - 8}" y="${(padT + innerH * r + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="currentColor" opacity="0.6">${fmt(Math.round(reqMax * (1 - r)))}</text>
          <text x="${W - padR + 8}" y="${(padT + innerH * r + 4).toFixed(1)}" text-anchor="start" font-size="10" fill="currentColor" opacity="0.6">${fmt(Math.round(tokenMax * (1 - r)))}</text>
        `).join('')}
        ${bars}
      </svg>
      <div class="usage-trend-hint">⚠ 左右轴量纲不同：柱高只在同色柱之间可比，不要跨轴比较（Tokens 与请求数量级相差很大）。悬停柱体查看当日请求、Token 与失败数。</div>
    </div>`;
}

function renderUsageTrendChart(items) {
  const W = 820;
  const H = 260;
  const padL = 52;
  const padR = 56;
  const padT = 28;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const n = items.length;
  const stepX = n > 1 ? innerW / (n - 1) : 0;

  const leftMax = Math.max(
    ...items.map(it => Number(it.requests || 0)),
    ...items.map(it => Number(it.errors || 0)),
    1,
  );
  const rightMax = Math.max(...items.map(it => Number(it.tokens || 0)), 1);

  const series = [
    { key: 'requests', label: '请求数', color: '#3b82f6', max: leftMax, axis: 'left' },
    { key: 'tokens', label: '用量', color: '#10b981', max: rightMax, axis: 'right' },
    { key: 'errors', label: '错误数', color: '#ef4444', max: leftMax, axis: 'left' },
  ];

  const xOf = i => (n > 1 ? padL + i * stepX : padL + innerW / 2);
  const yOf = (val, max) => padT + (1 - (Number(val) || 0) / max) * innerH;

  const formatAxisValue = v => {
    const num = Number(v) || 0;
    if (num >= 100000) return `${Math.round(num / 1000)}k`;
    if (num >= 10000) return `${(num / 1000).toFixed(1)}k`;
    return formatNumber(num);
  };

  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const gridLines = ticks.map(p => {
    const y = padT + (1 - p) * innerH;
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.22)" stroke-width="1" />`;
  }).join('');

  const axisLeft = `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${H - padB}" stroke="rgba(148,163,184,0.55)" stroke-width="1" />`;
  const axisRight = `<line x1="${W - padR}" y1="${padT}" x2="${W - padR}" y2="${H - padB}" stroke="rgba(148,163,184,0.55)" stroke-width="1" />`;
  const axisBottom = `<line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="rgba(148,163,184,0.55)" stroke-width="1" />`;

  const leftTickLabels = ticks.map(p => {
    const y = padT + (1 - p) * innerH;
    return `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" font-size="11" fill="currentColor" opacity="0.75" text-anchor="end">${escapeHtml(formatAxisValue(leftMax * p))}</text>`;
  }).join('');

  const rightTickLabels = ticks.map(p => {
    const y = padT + (1 - p) * innerH;
    return `<text x="${W - padR + 8}" y="${(y + 4).toFixed(1)}" font-size="11" fill="currentColor" opacity="0.75" text-anchor="start">${escapeHtml(formatAxisValue(rightMax * p))}</text>`;
  }).join('');

  const leftAxisTitle = `<text x="${padL}" y="${padT - 10}" font-size="11" fill="currentColor" opacity="0.65" text-anchor="middle">请求 / 错误</text>`;
  const rightAxisTitle = `<text x="${W - padR}" y="${padT - 10}" font-size="11" fill="currentColor" opacity="0.65" text-anchor="middle">用量</text>`;

  const polylines = series.map(s => {
    const pts = items.map((it, i) => `${xOf(i).toFixed(1)},${yOf(it[s.key], s.max).toFixed(1)}`).join(' ');
    return `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" opacity="0.9" />`;
  }).join('');

  const dots = items.map((it, i) => {
    const tip = `${it.hour}\n请求 ${formatNumber(it.requests || 0)} · 用量 ${formatNumber(it.tokens || 0)} · 错误 ${formatNumber(it.errors || 0)}`;
    return series.map(s => {
      const x = xOf(i).toFixed(1);
      const y = yOf(it[s.key], s.max).toFixed(1);
      return `<circle cx="${x}" cy="${y}" r="2.8" fill="${s.color}" stroke="#fff" stroke-width="1"><title>${escapeHtml(tip)}</title></circle>`;
    }).join('');
  }).join('');

  const tickStep = Math.max(1, Math.ceil(n / 8));
  const hourLabels = items.map((it, i) => {
    if (i % tickStep !== 0 && i !== n - 1) return '';
    const x = xOf(i).toFixed(1);
    return `<text x="${x}" y="${H - 12}" font-size="11" fill="currentColor" opacity="0.85" text-anchor="middle">${escapeHtml(it.hour)}</text>`;
  }).join('');

  const xAxisTitle = `<text x="${padL + innerW / 2}" y="${H - 1}" font-size="10" fill="currentColor" opacity="0.55" text-anchor="middle">时间（小时）</text>`;

  const legendHtml = series.map(s =>
    `<span class="usage-trend-legend-item"><span class="usage-trend-legend-dot" style="background:${s.color}"></span>${escapeHtml(s.label)}<span class="usage-trend-legend-axis">${s.axis === 'left' ? '左轴' : '右轴'}</span></span>`
  ).join('');

  return `
    <div class="usage-trend">
      <div class="usage-trend-legend">${legendHtml}</div>
      <svg class="usage-trend-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="最近 24 小时 AI 用量趋势">
        ${gridLines}
        ${axisLeft}
        ${axisRight}
        ${axisBottom}
        ${leftTickLabels}
        ${rightTickLabels}
        ${leftAxisTitle}
        ${rightAxisTitle}
        ${polylines}
        ${dots}
        ${hourLabels}
        ${xAxisTitle}
      </svg>
      <div class="usage-trend-hint">左轴对应请求数 / 错误数，右轴对应用量；将鼠标悬停在数据点上可查看每小时实际数值。</div>
    </div>
  `;
}

// NEWAPI 风格：时间列 2026-09-29 09:06:32
function formatUsageTime(value) {
  if (!value) return '暂无';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatElapsedTime(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return '—';
  return `${(num / 1000).toFixed(num < 1000 ? 1 : 0)}s`;
}

// 慢请求给提醒色：≥15s 琥珀、≥60s 红色；普通耗时保持静默，避免满屏绿色胶囊抢夺注意力
function usageElapsedClass(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return '';
  if (num >= 60000) return ' is-danger';
  if (num >= 15000) return ' is-warn';
  return '';
}

function renderUsageStatusBadge(item) {
  const isError = Boolean(item.error);
  return `<span class="usage-status ${isError ? 'is-error' : 'is-success'}"><span class="usage-status-dot" aria-hidden="true"></span>${isError ? '错误' : '成功'}</span>`;
}

function renderUsageModelCell(item) {
  const fallback = String(item.api_role || '').toLowerCase() === 'fallback';
  const model = String(item.model || '未知模型');
  const scene = String(item.scene_label || formatSceneLabel(item.scene));
  return `<div class="usage-model-name" title="${escapeHtml(model)}">${escapeHtml(model)}</div>
    <div class="usage-model-meta"><span class="usage-role ${fallback ? 'is-fallback' : ''}">${escapeHtml(usageRoleLabel(item))}</span><span class="usage-meta-sep" aria-hidden="true">·</span><span class="usage-scene-text">${escapeHtml(scene)}</span></div>`;
}

// 推理强度展示：兼容旧记录无字段（显示 —）、默认 auto、各档位、Anthropic/自定义思考预算数字
function formatUsageReasoning(item = {}) {
  const raw = String(item?.reasoning_effort ?? '').trim().toLowerCase();
  if (!raw) return { label: '', title: '旧记录未记录推理强度', missing: true, muted: true };
  const labels = {
    auto: '默认',
    minimal: '极简',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最高',
    off: '关闭',
  };
  if (labels[raw]) {
    const label = labels[raw];
    return {
      label,
      title: raw === 'auto' ? '推理强度：默认（不注入思考参数）' : `推理强度：${label}（${raw}）`,
      missing: false,
      muted: raw === 'auto',
    };
  }
  if (/^\d{1,9}$/.test(raw)) {
    return { label: raw, title: `推理强度：思考预算 ${raw} tokens`, missing: false, muted: false };
  }
  return { label: raw.slice(0, 8), title: `推理强度：${item.reasoning_effort}`, missing: false, muted: false };
}

function renderUsageReasoningBadge(item) {
  const info = formatUsageReasoning(item);
  if (info.missing) return '<span class="usage-effort-none" title="旧记录未记录推理强度">—</span>';
  if (info.muted) return `<span class="usage-effort-muted" title="${escapeHtml(info.title)}">${escapeHtml(info.label)}</span>`;
  return `<span class="usage-effort-tag" title="${escapeHtml(info.title)}">${escapeHtml(info.label)}</span>`;
}

function clipUsageText(text, max = 200) {
  const value = String(text || '').trim();
  return value.length > max ? `${Array.from(value).slice(0, max).join('')}…` : value;
}

function usageRoleLabel(item) {
  return String(item.api_role || '').toLowerCase() === 'fallback' ? '备用' : '主渠道';
}

// 输入列保持「总输入（含缓存命中）」，缓存命中单独放在旁边「缓存输入」列展示，
// 避免缓存出现后输入列数字口径变化（变成未命中）引起误解。
function renderUsageInputCell(item) {
  if (item.prompt_tokens == null) return '—';
  return formatNumber(Number(item.prompt_tokens || 0));
}

// 缓存输入列：有命中时显示命中 token 数（悬停看未命中与命中率），无命中用「—」避免满屏 0
function renderUsageCachedCell(item) {
  if (item.prompt_tokens == null) return '—';
  const cached = Number(item.cached_tokens || 0);
  if (!(cached > 0)) return '<span class="usage-cached-none">—</span>';
  const promptTokens = Number(item.prompt_tokens || 0);
  const uncached = Number.isFinite(Number(item.uncached_tokens))
    ? Number(item.uncached_tokens)
    : Math.max(0, promptTokens - cached);
  const rate = promptTokens > 0 ? Math.round((cached / promptTokens) * 1000) / 10 : 0;
  return `<span class="usage-cached-value" title="缓存命中 ${formatNumber(cached)} / 未命中 ${formatNumber(uncached)}（总输入 ${formatNumber(promptTokens)}，命中率 ${rate}%）">${formatNumber(cached)}</span>`;
}

// 展开详情：顶部 Token/耗时指标卡 + 紧凑元信息网格 + 提示词/回复/报错块，避免右侧大片留白
function buildUsageDetailPanel(item, previews = {}) {
  const isError = Boolean(item.error);
  const promptText = String(previews.promptText || '');
  const responseText = String(previews.responseText || '');
  const statBoxes = [];

  if (item.prompt_tokens != null) {
    const promptTokens = Number(item.prompt_tokens || 0);
    const cached = Number(item.cached_tokens || 0);
    const uncached = Number.isFinite(Number(item.uncached_tokens))
      ? Number(item.uncached_tokens)
      : Math.max(0, promptTokens - cached);
    statBoxes.push({
      label: '输入 tokens',
      value: formatNumber(promptTokens),
      sub: cached > 0 ? `未命中 ${formatNumber(uncached)}` : '',
    });
    if (cached > 0) {
      const rate = promptTokens > 0 ? Math.round((cached / promptTokens) * 1000) / 10 : 0;
      statBoxes.push({ label: '缓存命中', value: formatNumber(cached), sub: `命中率 ${rate}%`, tone: 'cache' });
    }
  }
  if (item.completion_tokens != null) statBoxes.push({ label: '输出 tokens', value: formatNumber(item.completion_tokens || 0) });
  if (item.total_tokens != null) statBoxes.push({ label: '总 tokens', value: formatNumber(item.total_tokens || 0) });
  if (Number(item.reasoning_tokens) > 0) {
    statBoxes.push({ label: '思考 tokens', value: formatNumber(item.reasoning_tokens), tone: 'think' });
  }
  if (item.elapsed_ms != null && Number.isFinite(Number(item.elapsed_ms)) && Number(item.elapsed_ms) >= 0) {
    const ms = Number(item.elapsed_ms);
    statBoxes.push({
      label: '耗时',
      value: `${formatNumber(ms)} ms`,
      sub: ms >= 1000 ? `${(ms / 1000).toFixed(2)} 秒` : '',
    });
  }

  const reasoningInfo = formatUsageReasoning(item);
  const metaItems = [
    { label: '状态', value: isError ? '错误' : '成功', cls: isError ? 'is-error' : 'is-success' },
    { label: '模型', value: item.model || '未知模型', mono: true },
    { label: '渠道', value: usageRoleLabel(item) },
    { label: '场景', value: item.scene_label || formatSceneLabel(item.scene) },
    { label: '推理强度', value: reasoningInfo.missing ? '—' : reasoningInfo.label },
  ];
  if (item.api_type) metaItems.push({ label: 'API 类型', value: item.api_type });
  if (item.error_category_label) metaItems.push({ label: '错误分类', value: item.error_category_label, cls: 'is-error' });
  if (item.session_id) metaItems.push({ label: '会话', value: item.session_id, wide: true });
  if (item.group_id) metaItems.push({ label: '群', value: item.group_id });
  if (item.user_id) metaItems.push({ label: '用户', value: item.user_id });

  const blocks = [];
  if (isError) {
    blocks.push(`
      <div class="usage-detail-block is-error">
        <div class="usage-detail-block-head"><span>错误信息</span><button type="button" class="usage-copy-btn">复制</button></div>
        <pre>${escapeHtml(String(item.error || ''))}</pre>
      </div>`);
  }
  if (promptText) {
    blocks.push(`
      <div class="usage-detail-block">
        <div class="usage-detail-block-head"><span>输入提示词</span><button type="button" class="usage-copy-btn">复制</button></div>
        <pre>${escapeHtml(clipUsageText(promptText, 400))}</pre>
      </div>`);
  }
  if (responseText) {
    blocks.push(`
      <div class="usage-detail-block">
        <div class="usage-detail-block-head"><span>AI 回复</span><button type="button" class="usage-copy-btn">复制</button></div>
        <pre>${escapeHtml(clipUsageText(responseText, 400))}</pre>
      </div>`);
  }

  return `
    <div class="usage-detail-panel">
      <div class="usage-detail-top">
        ${statBoxes.length ? `<div class="usage-detail-stats">${statBoxes.map(box => `
          <div class="usage-stat ${box.tone ? `is-${box.tone}` : ''}">
            <span class="usage-stat-label">${escapeHtml(box.label)}</span>
            <strong class="usage-stat-value">${escapeHtml(box.value)}</strong>
            ${box.sub ? `<span class="usage-stat-sub">${escapeHtml(box.sub)}</span>` : ''}
          </div>`).join('')}</div>` : '<div></div>'}
        <a class="usage-detail-link" href="/usage-log-detail.html?id=${encodeURIComponent(item.id || '')}">打开完整详情页 →</a>
      </div>
      <div class="usage-detail-meta">
        ${metaItems.map(row => `
          <div class="usage-meta-item ${row.wide ? 'is-wide' : ''}">
            <span class="usage-meta-label">${escapeHtml(row.label)}</span>
            <span class="usage-meta-value ${row.mono ? 'is-mono' : ''} ${row.cls || ''}">${escapeHtml(String(row.value ?? ''))}</span>
          </div>`).join('')}
      </div>
      ${blocks.join('')}
    </div>
  `;
}

function getUsageLogViewModel(raw) {
  const item = raw || {};
  const promptText = String(item.display_prompt_preview || item.prompt_preview || '').trim();
  const responseText = String(item.display_response_preview || item.response_preview || '').trim();
  const errorText = String(item.error || '').trim();
  const detailText = errorText || promptText || '（无提示词记录）';
  const itemId = String(item.id || '');
  return {
    item,
    itemId,
    promptText,
    responseText,
    detailText,
    isOpen: Boolean(itemId && expandedUsageLogIds.has(itemId)),
  };
}

function renderUsageTable(items) {
  return `
    <div class="usage-table-wrap">
      <table class="usage-table">
        <colgroup>
          <col class="usage-col-toggle" />
          <col class="usage-col-time" />
          <col class="usage-col-status" />
          <col class="usage-col-model" />
          <col class="usage-col-elapsed" />
          <col class="usage-col-effort" />
          <col class="usage-col-num" />
          <col class="usage-col-num-wide" />
          <col class="usage-col-num" />
          <col class="usage-col-detail" />
        </colgroup>
        <thead>
          <tr>
            <th class="usage-cell-toggle" aria-label="展开详情"></th>
            <th>时间</th>
            <th>状态</th>
            <th>模型 / 渠道 · 场景</th>
            <th class="usage-cell-elapsed">用时</th>
            <th class="usage-cell-effort" title="推理强度（思考档位）">思考</th>
            <th class="usage-cell-num" title="输入 tokens 合计（已含缓存命中部分）">输入</th>
            <th class="usage-cell-num" title="总输入中命中缓存的 tokens（缓存命中部分）">缓存输入</th>
            <th class="usage-cell-num">输出</th>
            <th>详情</th>
          </tr>
        </thead>
        <tbody>
          ${items.map(raw => {
            const { item, itemId, promptText, responseText, detailText, isOpen } = getUsageLogViewModel(raw);
            const elapsedNum = Number(item.elapsed_ms);
            const elapsedTitle = Number.isFinite(elapsedNum) && elapsedNum >= 0 ? `耗时 ${formatNumber(elapsedNum)} ms` : '';
            return `
          <tr class="usage-row ${item.error ? 'is-error' : ''}${isOpen ? ' is-open' : ''}" data-log-id="${escapeHtml(itemId)}" title="点击展开详情">
            <td class="usage-cell-toggle"><span class="usage-row-arrow" aria-hidden="true">▶</span></td>
            <td class="usage-cell-time">${escapeHtml(formatUsageTime(item.time))}</td>
            <td class="usage-cell-status">${renderUsageStatusBadge(item)}</td>
            <td class="usage-cell-model">${renderUsageModelCell(item)}</td>
            <td class="usage-cell-elapsed${usageElapsedClass(item.elapsed_ms)}"${elapsedTitle ? ` title="${escapeHtml(elapsedTitle)}"` : ''}>${escapeHtml(formatElapsedTime(item.elapsed_ms))}</td>
            <td class="usage-cell-effort">${renderUsageReasoningBadge(item)}</td>
            <td class="usage-cell-num">${renderUsageInputCell(item)}</td>
            <td class="usage-cell-num">${renderUsageCachedCell(item)}</td>
            <td class="usage-cell-num">${item.completion_tokens != null ? formatNumber(item.completion_tokens || 0) : '—'}</td>
            <td class="usage-cell-detail ${item.error ? 'is-error' : ''}"><span class="usage-detail-text" title="${escapeHtml(detailText)}">${escapeHtml(clipUsageText(detailText, 120))}</span></td>
          </tr>
          <tr class="usage-detail-row" data-detail-for="${escapeHtml(itemId)}"${isOpen ? '' : ' hidden'}>
            <td colspan="10">${buildUsageDetailPanel(item, { promptText, responseText })}</td>
          </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
}

function renderUsageCards(items) {
  return `
    <div class="usage-card-list">
      ${items.map(raw => {
        const { item, itemId, promptText, responseText, detailText, isOpen } = getUsageLogViewModel(raw);
        const cached = Number(item.cached_tokens || 0);
        const scene = String(item.scene_label || formatSceneLabel(item.scene));
        const elapsedNum = Number(item.elapsed_ms);
        const hasElapsed = item.elapsed_ms != null && Number.isFinite(elapsedNum) && elapsedNum >= 0;
        const reasoning = formatUsageReasoning(item);
        const reasoningMeta = reasoning.missing
          ? ''
          : `<span class="usage-meta-sep" aria-hidden="true">·</span><span class="usage-card-effort" title="${escapeHtml(reasoning.title)}">思考 ${escapeHtml(reasoning.label)}</span>`;
        const tokensHtml = item.prompt_tokens == null && item.completion_tokens == null
          ? ''
          : `<span class="usage-card-tokens">
              <span class="usage-card-token"><em>输入</em><b>${renderUsageInputCell(item)}</b></span>
              <span class="usage-card-token"><em>缓存</em><b class="${cached > 0 ? 'is-cached' : 'is-muted'}">${cached > 0 ? formatNumber(cached) : '—'}</b></span>
              <span class="usage-card-token"><em>输出</em><b>${item.completion_tokens != null ? formatNumber(item.completion_tokens || 0) : '—'}</b></span>
            </span>`;
        return `
        <article class="usage-card ${item.error ? 'is-error' : ''}${isOpen ? ' is-open' : ''}" data-log-id="${escapeHtml(itemId)}">
          <button type="button" class="usage-card-main" aria-expanded="${isOpen ? 'true' : 'false'}">
            <span class="usage-card-head">
              <span class="usage-model-name">${escapeHtml(item.model || '未知模型')}</span>
              ${renderUsageStatusBadge(item)}
              <span class="usage-row-arrow usage-card-arrow" aria-hidden="true">▶</span>
            </span>
            <span class="usage-card-summary">${escapeHtml(clipUsageText(detailText, 140))}</span>
            ${tokensHtml}
            <span class="usage-card-meta">
              <span class="usage-card-time">${escapeHtml(formatUsageTime(item.time))}</span>
              <span class="usage-meta-sep" aria-hidden="true">·</span>
              <span>${escapeHtml(scene)}</span>
              <span class="usage-meta-sep" aria-hidden="true">·</span>
              <span class="${String(item.api_role || '').toLowerCase() === 'fallback' ? 'usage-role is-fallback' : ''}">${escapeHtml(usageRoleLabel(item))}</span>
              ${hasElapsed ? `<span class="usage-meta-sep" aria-hidden="true">·</span><span class="usage-card-elapsed${usageElapsedClass(item.elapsed_ms)}">${escapeHtml(formatElapsedTime(item.elapsed_ms))}</span>` : ''}
              ${reasoningMeta}
            </span>
          </button>
          <div class="usage-card-detail"${isOpen ? '' : ' hidden'}>${buildUsageDetailPanel(item, { promptText, responseText })}</div>
        </article>`;
      }).join('')}
    </div>`;
}

async function copyUsageDetailText(text, button) {
  const value = String(text || '');
  if (!value) return;
  let copied = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      copied = true;
    } catch {
      copied = false;
    }
  }
  if (!copied) {
    // 内嵌浏览器/未聚焦窗口下 clipboard API 可能拒绝，降级为隐藏 textarea 复制
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    copied = Boolean(document.execCommand && document.execCommand('copy'));
    area.remove();
  }
  if (!copied) throw new Error('当前浏览器环境不允许写入剪贴板');
  if (button) {
    button.textContent = '已复制';
    button.classList.add('is-copied');
    setTimeout(() => {
      button.textContent = '复制';
      button.classList.remove('is-copied');
    }, 1500);
  }
}

function renderLogs(data) {
  lastUsageLogsData = data;
  const items = Array.isArray(data?.items) ? data.items : [];
  const html = items.length > 0
    ? (isUsageCardView() ? renderUsageCards(items) : renderUsageTable(items))
    : (() => {
      const f = getFilters();
      const hasFilter = Boolean(f.query || f.scene || f.error);
      return hasFilter
        ? `<div class="list-item usage-empty-state-card"><div class="kv-label">没有匹配的 AI 用量日志</div><div class="setting-help">当前筛选条件下没有记录，可清空筛选后查看全部日志。</div><div class="actions usage-empty-actions"><button type="button" class="mini-btn" data-clear-usage-filters="1">清空筛选</button></div></div>`
        : renderEmptyState('暂无 AI 用量日志', '产生 AI 对话或工具调用后会自动记录在这里。');
    })();
  document.getElementById('usage-log-box').innerHTML = html;
  renderPagination('usage-log-pagination', data?.page, data?.totalPages, page => {
    state.page = page;
    refreshUsageCenter().catch(error => webConsoleAlert(error.message));
  }, { total: data?.total });
}

function formatAuditActionLabel(action = '') {
  const labels = {
    auth_login: '控制台登录',
    auth_logout: '退出登录',
    file_write: '写入文件',
    file_delete: '删除文件',
    file_rename: '重命名文件',
    file_mkdir: '创建目录',
    file_create: '创建文件',
    plugin_install: '安装插件',
    plugin_install_task_created: '插件安装任务创建',
    plugin_install_task_finished: '插件安装任务完成',
    plugin_install_task_cancel_requested: '插件安装任务取消',
    plugin_delete: '删除插件',
    plugin_delete_to_trash: '插件移入回收站',
    dependency_install: '依赖安装',
    dependency_install_task_created: '依赖安装任务创建',
    dependency_install_task_finished: '依赖安装任务完成',
    dependency_install_task_reused: '复用依赖安装任务',
    config_restore: '恢复配置',
    api_settings_save: '保存接口设置',
    plugin_settings_change: '插件设置变更',
    group_management_change: '群管理变更',
    help_diy_change: '帮助页变更',
    qq_simulator_change: '模拟调试变更',
    image_monitor_cleanup: '图片监控清理',
    sandbox_chat: '沙盒对话',
  };
  return labels[action] || action || '未知操作';
}

function formatAuditDetailLabel(key = '') {
  const labels = {
    taskId: '任务',
    catalogId: '目录项',
    pluginName: '插件',
    directoryName: '目录',
    repo: '仓库',
    targetDir: '目标',
    trashPath: '回收站',
    stage: '阶段',
    status: '状态',
    packageManager: '包管理器',
    dependencyType: '依赖类型',
    name: '依赖',
    dependencySpec: '依赖规格',
    command: '命令',
    error: '错误',
    currentStage: '当前阶段',
    failedStage: '失败阶段',
    timedOut: '超时',
    canceled: '已取消',
    reused: '复用任务',
    installDependencies: '安装依赖',
  };
  return labels[key] || key;
}

function formatAuditDetailValue(value) {
  if (value === true) return '是';
  if (value === false) return '否';
  if (Array.isArray(value)) return value.join(' ');
  if (value && typeof value === 'object') return JSON.stringify(value);
  return String(value ?? '');
}

function renderAuditDetails(details = {}) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return '';
  const priority = [
    'taskId',
    'pluginName',
    'directoryName',
    'name',
    'dependencySpec',
    'packageManager',
    'targetDir',
    'trashPath',
    'stage',
    'currentStage',
    'status',
    'error',
  ];
  const keys = Array.from(new Set([
    ...priority,
    ...Object.keys(details),
  ])).filter(key => {
    const value = details[key];
    return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length <= 0);
  }).slice(0, 12);
  if (keys.length <= 0) return '';
  return `
    <div class="audit-detail-grid">
      ${keys.map(key => `
        <div class="audit-detail-item">
          <span>${escapeHtml(formatAuditDetailLabel(key))}</span>
          <strong>${escapeHtml(formatAuditDetailValue(details[key]))}</strong>
        </div>
      `).join('')}
    </div>
  `;
}

function renderAuditLogs(data) {
  const box = document.getElementById('audit-log-box');
  if (!box) return;
  const items = Array.isArray(data?.items) ? data.items : [];
  const html = items.length > 0
    ? items.map(item => {
      const isError = item.result === 'error';
      return `
        <div class="list-item log-entry-card ${isError ? 'tone-error' : ''}">
          <div class="log-entry-head">
            <div>
              <h3>${escapeHtml(formatAuditActionLabel(item.action))}</h3>
              <div class="setting-help">${escapeHtml(formatTime(item.time))}</div>
            </div>
            <div class="detail-tags">
              <span class="detail-tag ${isError ? 'tone-error' : 'tone-success'}">${isError ? '失败' : '成功'}</span>
              <span class="detail-tag">${escapeHtml(item.method || '-')}</span>
              <span class="detail-tag">HTTP ${escapeHtml(item.statusCode || '-')}</span>
              <span class="detail-tag">${formatNumber(item.durationMs || 0)}ms</span>
            </div>
          </div>
          <div class="log-entry-meta">
            <span>路径 ${escapeHtml(item.path || '-')}</span>
            <span>IP ${escapeHtml(item.clientIp || '-')}</span>
          </div>
          ${renderAuditDetails(item.details)}
          <div class="log-entry-preview">
            <div class="log-entry-label">User-Agent</div>
            <div class="log-entry-text">${escapeHtml(item.userAgent || '暂无')}</div>
          </div>
        </div>
      `;
    }).join('')
    : renderEmptyState('暂无控制台审计日志', '当前筛选条件下没有审计记录；重要操作发生后会显示在这里。');

  box.innerHTML = html;
  renderPagination('audit-log-pagination', data?.page, data?.totalPages, page => {
    state.auditPage = page;
    refreshUsageCenter().catch(error => webConsoleAlert(error.message));
  });
}

async function refreshUsageCenter() {
  const requestId = ++state.refreshRequestId;
  const controller = replaceRefreshController();
  const requestOptions = getCancelableRequestOptions(controller);
  const filters = getFilters();
  const auditFilters = getAuditFilters();
  syncSceneButtons();
  setRefreshStatus('正在刷新 AI 用量页面...', 'neutral');
  setRefreshButtonState(true);

  const params = new URLSearchParams({
    query: filters.query,
    scene: filters.scene,
    error: filters.error,
    page: String(state.page || 1),
    pageSize: String(getUsagePageSize()),
  });
  const auditParams = new URLSearchParams({
    query: auditFilters.query,
    action: auditFilters.action,
    method: auditFilters.method,
    result: auditFilters.result,
    startAt: auditFilters.startAt,
    endAt: auditFilters.endAt,
    page: String(state.auditPage || 1),
    pageSize: '10',
  });

  const startedAt = Date.now();
  setContainerState('usage-log-box', 'loading', '正在刷新 AI 用量日志...', '日志返回后会自动更新列表。');
  setContainerState('audit-log-box', 'loading', '正在刷新控制台审计日志...', '审计记录返回后会自动更新列表。');
  state.refreshPromise = (async () => {
    try {
      const [overview, freeChatUsage, trend, logs, auditLogs] = await Promise.all([
        fetchJson('/api/overview', requestOptions),
        fetchJson('/api/usage/free-chat', requestOptions)
          .catch(error => ({ success: false, error: error.message })),
        fetchJson('/api/trend/usage', requestOptions),
        fetchJson(`/api/logs/usage?${params.toString()}`, requestOptions),
        document.getElementById('audit-log-box')
          ? fetchJson(`/api/logs/audit?${auditParams.toString()}`, requestOptions)
          : Promise.resolve(null),
      ]);

      if (requestId !== state.refreshRequestId) {
        return null;
      }

      renderSummary(overview);
      renderFreeChatUsage(freeChatUsage);
      renderDailyOverview(overview);
      renderTrend(trend);
      renderLogs(logs);
      renderAuditLogs(auditLogs);

      const total = Number(logs.total || logs.items?.length || 0);
      const auditTotal = Number(auditLogs?.total || auditLogs?.items?.length || 0);
      const elapsedMs = Date.now() - startedAt;
      setPageMeta(auditLogs
        ? `AI 日志 ${formatNumber(total)} 条，审计日志 ${formatNumber(auditTotal)} 条`
        : `AI 日志 ${formatNumber(total)} 条`);
      setRefreshStatus(auditLogs
        ? `最近刷新：${formatTime(Date.now())} / ${elapsedMs} ms / AI 日志 ${formatNumber(total)} 条 / 审计 ${formatNumber(auditTotal)} 条`
        : `最近刷新：${formatTime(Date.now())} / ${elapsedMs} ms / AI 日志 ${formatNumber(total)} 条`, 'neutral');
      return { overview, freeChatUsage, trend, logs, auditLogs };
    } catch (error) {
      if (requestId !== state.refreshRequestId || isRequestCanceled(error)) {
        return null;
      }
      setPageMeta('AI 用量日志中心加载失败');
      setRefreshStatus(`加载失败：${error.message}`, 'error');
      setContainerState('usage-log-box', 'error', 'AI 用量日志加载失败', error.message);
      setContainerState('audit-log-box', 'error', '控制台审计日志加载失败', error.message);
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

document.addEventListener('click', event => {
  const target = event.target;
  // 按钮内带 SVG 图标时，event.target 是 SVGElement 而非 HTMLElement，用 Element 才能正常点击触发
  if (!(target instanceof Element)) return;

  const panelHead = target.closest('.collapsible-panel > .section-head');
  if (panelHead && !target.closest('a, button, input, select')) {
    const panel = panelHead.closest('.collapsible-panel');
    if (panel) {
      panel.classList.toggle('collapsed');
    }
    return;
  }

  const sceneButton = target.closest?.('[data-usage-scene]');
  if (sceneButton) {
    const input = document.getElementById('usage-log-scene');
    if (!input) return;
    input.value = String(sceneButton.dataset.usageScene || '');
    state.page = 1;
    syncSceneButtons();
    scheduleRefresh.cancel?.();
    refreshUsageCenter().catch(error => webConsoleAlert(error.message));
    return;
  }

  if (target.closest?.('#usage-log-error-btn')) {
    // click 监听只做一次绑定：此前放在 syncSceneButtons() 里导致每次同步都叠加一次监听，
    // 点 1 次触发 2 次 toggle（状态原地不动），点 2 次触发 3 次又关掉了。
    toggleErrorOnly();
  }
});

document.addEventListener('DOMContentLoaded', () => {
  // 双视图标签：趋势与指标 / 用量日志（URL ?view= 可深链，默认用量日志）
  const usageViewTabs = [...document.querySelectorAll('.usage-view-tab')];
  const applyUsageView = view => {
    usageViewTabs.forEach(t => t.classList.toggle('is-active', t.dataset.usageView === view));
    document.querySelectorAll('section[data-usage-view]').forEach(section => {
      section.hidden = section.dataset.usageView !== view;
    });
  };
  const viewFromUrl = new URLSearchParams(location.search).get('view');
  applyUsageView(['metrics', 'logs'].includes(viewFromUrl) ? viewFromUrl : 'logs');
  usageViewTabs.forEach(tabEl => {
    tabEl.addEventListener('click', () => {
      applyUsageView(tabEl.dataset.usageView);
      const url = new URL(location.href);
      url.searchParams.set('view', tabEl.dataset.usageView);
      history.replaceState(null, '', url);
    });
  });

  syncSceneButtons();
  // 用量表（桌面表格 / 窄屏卡片）：点击行/卡片头展开详情，展开详情内支持一键复制
  document.getElementById('usage-log-box')?.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('[data-clear-usage-filters]')) {
      event.preventDefault();
      resetFilters();
      scheduleRefresh.cancel?.();
      refreshUsageCenter().catch(error => webConsoleAlert(error.message));
      return;
    }
    if (event.target.closest('a')) return;

    const copyButton = event.target.closest('.usage-copy-btn');
    if (copyButton) {
      event.preventDefault();
      const pre = copyButton.closest('.usage-detail-block')?.querySelector('pre');
      copyUsageDetailText(pre?.textContent || '', copyButton).catch(error => webConsoleAlert(error.message));
      return;
    }

    const row = event.target.closest('.usage-row');
    if (row) {
      const detailRow = row.nextElementSibling;
      if (!detailRow || !detailRow.classList.contains('usage-detail-row')) return;
      const willOpen = detailRow.hidden;
      detailRow.hidden = !willOpen;
      row.classList.toggle('is-open', willOpen);
      const logId = row.dataset.logId || '';
      if (logId) {
        if (willOpen) expandedUsageLogIds.add(logId);
        else expandedUsageLogIds.delete(logId);
      }
      return;
    }

    const cardMain = event.target.closest('.usage-card-main');
    if (cardMain) {
      const card = cardMain.closest('.usage-card');
      const detail = card?.querySelector('.usage-card-detail');
      if (!detail) return;
      const willOpen = detail.hidden;
      detail.hidden = !willOpen;
      card.classList.toggle('is-open', willOpen);
      cardMain.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      const logId = card.dataset.logId || '';
      if (logId) {
        if (willOpen) expandedUsageLogIds.add(logId);
        else expandedUsageLogIds.delete(logId);
      }
    }
  });

  if (typeof window.matchMedia === 'function') {
    const cardMedia = window.matchMedia(USAGE_CARD_VIEW_QUERY);
    const handleCardBreakpointChange = () => {
      if (lastUsageLogsData) renderLogs(lastUsageLogsData);
    };
    if (typeof cardMedia.addEventListener === 'function') cardMedia.addEventListener('change', handleCardBreakpointChange);
    else if (typeof cardMedia.addListener === 'function') cardMedia.addListener(handleCardBreakpointChange);
  }

  document.getElementById('refresh-btn')?.addEventListener('click', () => {
    scheduleRefresh.cancel?.();
    refreshUsageCenter().catch(error => webConsoleAlert(error.message));
  });

  document.getElementById('clear-filters-btn')?.addEventListener('click', () => {
    resetFilters();
    scheduleRefresh.cancel?.();
    refreshUsageCenter().catch(error => webConsoleAlert(error.message));
  });

  document.getElementById('export-usage-logs-btn')?.addEventListener('click', () => {
    const filters = getFilters();
    downloadExport('usage-logs', filters).catch(error => webConsoleAlert(error.message));
  });

  document.getElementById('export-audit-logs-btn')?.addEventListener('click', () => {
    const filters = getAuditFilters();
    downloadExport('audit-logs', filters).catch(error => webConsoleAlert(error.message));
  });

  document.getElementById('usage-log-search')?.addEventListener('input', () => {
    state.page = 1;
    syncSceneButtons();
    scheduleRefresh();
  });

  document.getElementById('usage-log-scene')?.addEventListener('change', () => {
    state.page = 1;
    syncSceneButtons();
    scheduleRefresh.cancel?.();
    refreshUsageCenter().catch(error => webConsoleAlert(error.message));
  });

  document.getElementById('usage-log-page-size')?.addEventListener('change', () => {
    state.page = 1;
    scheduleRefresh.cancel?.();
    refreshUsageCenter().catch(error => webConsoleAlert(error.message));
  });

  ['audit-log-search', 'audit-log-action'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', () => {
      state.auditPage = 1;
      scheduleRefresh();
    });
  });

  ['audit-log-method', 'audit-log-result', 'audit-log-start', 'audit-log-end'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', () => {
      state.auditPage = 1;
      scheduleRefresh.cancel?.();
      refreshUsageCenter().catch(error => webConsoleAlert(error.message));
    });
  });

  refreshUsageCenter().catch(error => {
    document.body.innerHTML = `<pre>AI 用量日志中心初始化失败：${escapeHtml(error.message)}</pre>`;
  });
});

function bindUsageDaysToggles() {
  document.querySelectorAll('.usage-days-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const days = Number(btn.dataset.days) || 7;
      if (usageDaysState.days === days) return;
      usageDaysState.days = days;
      loadUsageDaysTrend(days);
    });
  });
  loadUsageDaysTrend(usageDaysState.days);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bindUsageDaysToggles);
} else {
  bindUsageDaysToggles();
}
