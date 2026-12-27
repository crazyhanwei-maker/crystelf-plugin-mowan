(function () {
  const state = {
    kind: 'all',
    search: '',
    payload: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    if (window.CrystelfUi?.escapeHtml) {
      return window.CrystelfUi.escapeHtml(value);
    }
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    return new Intl.NumberFormat('zh-CN').format(number);
  }

  function formatTime(value) {
    if (!value) return '暂无';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return String(value);
    return date.toLocaleString('zh-CN', { hour12: false });
  }

  function formatDuration(value) {
    const ms = Math.max(0, Number(value || 0));
    if (!Number.isFinite(ms) || ms <= 0) return '0ms';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)}s`;
  }

  function getFrontendSummary() {
    return window.CrystelfFrontendErrors?.getSummary?.() || {
      status: 'success',
      totalCount: 0,
      storedCount: 0,
      recentCount: 0,
      runtimeCount: 0,
      promiseCount: 0,
      requestCount: 0,
      resourceCount: 0,
      items: [],
      recentItems: [],
    };
  }

  function getRequestMetrics() {
    return window.CrystelfRequest?.getMetrics?.() || {
      thresholdMs: 1500,
      totalCount: 0,
      successCount: 0,
      errorCount: 0,
      canceledCount: 0,
      slowCount: 0,
      averageMs: 0,
      activeCount: 0,
      items: [],
      slowItems: [],
      recentSlowItems: [],
    };
  }

  function getPageLoadDiagnostics() {
    return window.CrystelfPageLoadDiagnostics?.getSummary?.() || {
      status: 'success',
      summary: {},
      recommendations: ['当前浏览器不支持页面资源诊断接口。'],
      resources: [],
      failedResourceItems: [],
      versionMismatchItems: [],
      unversionedSameOriginItems: [],
      localCache: {},
    };
  }

  function buildPayload() {
    return {
      generatedAt: new Date().toISOString(),
      frontend: getFrontendSummary(),
      requests: getRequestMetrics(),
      pageLoad: getPageLoadDiagnostics(),
    };
  }

  // 资源健康以实际加载失败与版本不一致为准：
  // auth.js 会把「每个文件独立 hash 版本参数导致 distinctVersionCount > 1」直接标成 warn，
  // 但此时 failedResourceCount 与 versionMismatchCount 均为 0，属于正常缓存策略而非异常。
  function getResourceHealth(pageLoad = {}) {
    const summary = pageLoad.summary || {};
    const failedItems = Array.isArray(pageLoad.failedResourceItems) ? pageLoad.failedResourceItems : [];
    const mismatchItems = Array.isArray(pageLoad.versionMismatchItems) ? pageLoad.versionMismatchItems : [];
    const unversionedItems = Array.isArray(pageLoad.unversionedSameOriginItems) ? pageLoad.unversionedSameOriginItems : [];
    const failedCount = Math.max(Number(summary.failedResourceCount || 0), failedItems.length);
    const mismatchCount = Math.max(Number(summary.versionMismatchCount || 0), mismatchItems.length);
    const unversionedCount = Math.max(Number(summary.unversionedSameOriginCount || 0), unversionedItems.length);
    const totalCount = Number(summary.totalResourceCount || 0);
    const level = failedCount > 0 ? 'error' : mismatchCount > 0 ? 'warning' : 'ok';
    return {
      failedCount,
      mismatchCount,
      unversionedCount,
      totalCount,
      level,
      label: level === 'error' ? '异常' : level === 'warning' ? '需检查' : '正常',
      tone: level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'success',
    };
  }

  function getErrorTone(item = {}) {
    if (item.kind === 'request' && Number(item.status || 0) >= 500) return 'error';
    if (item.kind === 'request' && Number(item.status || 0) >= 400) return 'warning';
    if (item.kind === 'resource') return 'error';
    return 'error';
  }

  function getRequestTone(item = {}) {
    if (item.success === true) return item.slow ? 'warning' : 'success';
    if (item.canceled === true) return 'warning';
    return 'error';
  }

  function renderKpi(label, value, meta = '', tone = 'neutral') {
    return `
      <article class="frontend-diagnostics-kpi ${tone ? `tone-${escapeHtml(tone)}` : ''}">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
        <em>${escapeHtml(meta)}</em>
      </article>
    `;
  }

  function renderSummary(payload = {}) {
    const target = $('frontend-diagnostics-summary');
    if (!target) return;
    const frontend = payload.frontend || {};
    const requests = payload.requests || {};
    const health = getResourceHealth(payload.pageLoad || {});
    const resourceMeta = health.level === 'ok'
      ? (health.unversionedCount > 0 ? `资源 ${health.totalCount} · ${health.unversionedCount} 个未标版本` : `资源 ${health.totalCount} · 加载正常`)
      : health.level === 'error'
        ? `失败 ${health.failedCount} 个 · 不一致 ${health.mismatchCount} 个`
        : `版本不一致 ${health.mismatchCount} 个`;
    target.innerHTML = [
      renderKpi('最近异常', formatNumber(frontend.recentCount || 0), '最近 10 分钟记录', Number(frontend.recentCount || 0) > 0 ? 'error' : 'success'),
      renderKpi('累计记录', formatNumber(frontend.storedCount || 0), `总触发 ${formatNumber(frontend.totalCount || 0)} 次`, Number(frontend.storedCount || 0) > 0 ? 'warning' : 'success'),
      renderKpi('接口失败', formatNumber(frontend.requestCount || 0), `当前页失败 ${formatNumber(requests.errorCount || 0)} 次`, Number(frontend.requestCount || 0) > 0 || Number(requests.errorCount || 0) > 0 ? 'error' : 'success'),
      renderKpi('脚本异常', formatNumber((frontend.runtimeCount || 0) + (frontend.promiseCount || 0)), '页面脚本和异步任务', Number((frontend.runtimeCount || 0) + (frontend.promiseCount || 0)) > 0 ? 'error' : 'success'),
      renderKpi('慢请求', formatNumber(requests.slowCount || 0), `阈值 ${formatDuration(requests.thresholdMs || 0)} · 均 ${formatDuration(requests.averageMs || 0)}`, Number(requests.slowCount || 0) > 0 ? 'warning' : 'success'),
      renderKpi('资源状态', health.label, resourceMeta, health.tone),
    ].join('');
  }

  function buildRecommendations(payload = {}) {
    const frontend = payload.frontend || {};
    const requests = payload.requests || {};
    const health = getResourceHealth(payload.pageLoad || {});
    const items = [];
    if (Number(frontend.recentCount || 0) > 0) {
      items.push(`最近 10 分钟记录到 ${frontend.recentCount} 条前端异常，优先查看“异常记录”里最新的页面和接口。`);
    }
    if (Number(frontend.requestCount || 0) > 0 || Number(requests.errorCount || 0) > 0) {
      items.push('存在接口请求失败：状态码 404 多为未注册接口，500 需查看 Bot 控制台后端日志。');
    }
    if (health.failedCount > 0) {
      items.push(`当前页面有 ${health.failedCount} 个静态资源加载失败：先刷新页面，若仍失败请检查静态资源文件是否存在。`);
    } else if (Number(frontend.resourceCount || 0) > 0) {
      items.push('本机历史记录中存在资源加载异常，但当前页面资源加载正常，可在上方异常记录核对来源。');
    }
    if (health.mismatchCount > 0) {
      items.push(`检测到 ${health.mismatchCount} 个脚本或样式版本不一致，建议强制刷新（Ctrl + F5）后重试。`);
    }
    if (health.level === 'ok' && health.unversionedCount > 0) {
      items.push(`${health.unversionedCount} 个本地脚本或样式未带版本参数（当前加载与版本一致性均正常）。`);
    }
    if (Number(requests.slowCount || 0) > 0) {
      items.push(`当前页面有 ${requests.slowCount} 个慢请求超过 ${formatDuration(requests.thresholdMs || 0)}，可结合接口名定位网络或后端耗时。`);
    }
    if (items.length <= 0) {
      items.push('当前浏览器没有记录到明显前端异常，资源与接口请求状态正常。');
    }
    return Array.from(new Set(items)).slice(0, 8);
  }

  function renderRecommendations(payload = {}) {
    const target = $('frontend-diagnostics-recommendations');
    const bar = $('frontend-diagnostics-advice-bar');
    if (!target) return;
    const frontend = payload.frontend || {};
    const requests = payload.requests || {};
    const health = getResourceHealth(payload.pageLoad || {});
    const healthy = health.level === 'ok'
      && Number(frontend.recentCount || 0) === 0
      && Number(frontend.requestCount || 0) === 0
      && Number(requests.errorCount || 0) === 0;
    if (bar) bar.classList.toggle('is-healthy', healthy);
    target.innerHTML = buildRecommendations(payload)
      .map(item => `<div class="frontend-diagnostics-recommendation">${escapeHtml(item)}</div>`)
      .join('');
  }

  function itemMatchesSearch(item = {}, query = '') {
    if (!query) return true;
    return [
      item.kindLabel,
      item.message,
      item.detail,
      item.url,
      item.pageUrl,
      item.status,
      item.code,
      item.method,
    ].join(' ').toLowerCase().includes(query);
  }

  function getFilteredErrors(payload = {}) {
    const frontend = payload.frontend || {};
    const query = String(state.search || '').trim().toLowerCase();
    const kind = String(state.kind || 'all');
    return (Array.isArray(frontend.items) ? frontend.items : []).filter(item => {
      if (kind !== 'all' && item.kind !== kind) return false;
      return itemMatchesSearch(item, query);
    });
  }

  function renderErrorCard(item = {}) {
    const tone = getErrorTone(item);
    const meta = [
      item.method ? `${item.method}` : '',
      item.status ? `HTTP ${item.status}` : '',
      item.code || '',
      item.elapsedMs ? `耗时 ${formatDuration(item.elapsedMs)}` : '',
      item.count > 1 ? `重复 ${formatNumber(item.count)} 次` : '',
    ].filter(Boolean);
    return `
      <article class="frontend-diagnostics-error-card tone-${escapeHtml(tone)}">
        <div class="frontend-diagnostics-card-head">
          <div>
            <h3>${escapeHtml(item.message || '未知前端异常')}</h3>
            <p class="frontend-diagnostics-card-meta">${escapeHtml(item.pageUrl || '未知页面')}</p>
          </div>
          <span class="frontend-diagnostics-pill tone-${escapeHtml(tone)}">${escapeHtml(item.kindLabel || item.kind || '异常')}</span>
        </div>
        <div class="frontend-diagnostics-meta-row">
          <span>最近：${escapeHtml(formatTime(item.latestAt))}</span>
          <span>首次：${escapeHtml(formatTime(item.firstAt))}</span>
          ${meta.map(value => `<span>${escapeHtml(value)}</span>`).join('')}
        </div>
        <div class="frontend-diagnostics-kv-grid">
          <div class="frontend-diagnostics-field">
            <span class="frontend-diagnostics-field-label">来源</span>
            <code>${escapeHtml(item.url || '-')}</code>
          </div>
          <div class="frontend-diagnostics-field">
            <span class="frontend-diagnostics-field-label">详情</span>
            <code>${escapeHtml(item.detail || '-')}</code>
          </div>
        </div>
        ${item.stack ? `<details class="frontend-diagnostics-stack"><summary>查看堆栈</summary><pre>${escapeHtml(item.stack)}</pre></details>` : ''}
      </article>
    `;
  }

  function renderErrors(payload = {}) {
    const target = $('frontend-diagnostics-errors');
    const meta = $('frontend-diagnostics-error-meta');
    if (!target) return;
    const errors = getFilteredErrors(payload);
    const total = Array.isArray(payload.frontend?.items) ? payload.frontend.items.length : 0;
    const hasFilter = Boolean(String(state.search || '').trim()) || state.kind !== 'all';
    if (meta) {
      meta.textContent = hasFilter
        ? `当前显示 ${formatNumber(errors.length)} / ${formatNumber(total)} 条本机异常记录。`
        : total === 0
          ? '暂无异常记录 · 前端运行正常'
          : `本机共保存 ${formatNumber(total)} 条异常记录，最近 10 分钟 ${formatNumber(payload.frontend?.recentCount || 0)} 条。`;
    }
    if (errors.length > 0) {
      target.innerHTML = errors.map(renderErrorCard).join('');
    } else if (hasFilter) {
      target.innerHTML = '<div class="frontend-diagnostics-empty"><span>筛选条件下无匹配的异常记录</span><button type="button" class="mini-btn" data-clear-error-filter>清空筛选</button></div>';
    } else {
      target.innerHTML = '<div class="frontend-diagnostics-empty">暂无异常记录 / 前端运行正常</div>';
    }
  }

  function renderRequestCard(item = {}) {
    const tone = getRequestTone(item);
    const status = item.canceled ? '已取消' : item.success ? '成功' : '失败';
    return `
      <article class="frontend-diagnostics-request-card tone-${escapeHtml(tone)}">
        <div class="frontend-diagnostics-card-head">
          <div>
            <h3>${escapeHtml(item.url || '-')}</h3>
            <p class="frontend-diagnostics-card-meta">${escapeHtml(formatTime(item.finishedAt || item.startedAt))}</p>
          </div>
          <span class="frontend-diagnostics-pill tone-${escapeHtml(tone)}">${escapeHtml(status)}</span>
        </div>
        <div class="frontend-diagnostics-stat-row">
          <span>${escapeHtml(item.method || 'GET')}</span>
          <span>HTTP ${escapeHtml(item.status || 0)}</span>
          <span>耗时 ${escapeHtml(formatDuration(item.elapsedMs || 0))}</span>
          ${item.slow ? '<span>慢请求</span>' : ''}
          ${item.code ? `<span>${escapeHtml(item.code)}</span>` : ''}
        </div>
        ${item.error ? `<div class="setting-help">${escapeHtml(item.error)}</div>` : ''}
      </article>
    `;
  }

  function renderRequests(payload = {}) {
    const target = $('frontend-diagnostics-requests');
    const meta = $('frontend-diagnostics-request-meta');
    if (!target) return;
    const metrics = payload.requests || {};
    const items = Array.isArray(metrics.items) ? metrics.items.slice(0, 16) : [];
    if (meta) {
      meta.textContent = `当前页会话请求 ${formatNumber(metrics.totalCount || 0)} 次，失败 ${formatNumber(metrics.errorCount || 0)} 次，慢请求 ${formatNumber(metrics.slowCount || 0)} 次。`;
    }
    target.innerHTML = items.length > 0
      ? items.map(renderRequestCard).join('')
      : '<div class="frontend-diagnostics-empty">当前页面还没有接口请求记录。</div>';
  }

  function renderResourceCard(item = {}, tone = 'warning', badgeText = '') {
    return `
      <article class="frontend-diagnostics-resource-card tone-${escapeHtml(tone)}">
        <div class="frontend-diagnostics-card-head">
          <div>
            <h3>${escapeHtml(item.url || item.message || '-')}</h3>
            <p class="frontend-diagnostics-card-meta">${escapeHtml(item.type || item.kindLabel || '资源')}</p>
          </div>
          <span class="frontend-diagnostics-pill tone-${escapeHtml(tone)}">${escapeHtml(badgeText || (tone === 'error' ? '加载失败' : '版本不一致'))}</span>
        </div>
        <div class="frontend-diagnostics-stat-row">
          ${item.version ? `<span>版本 ${escapeHtml(item.version)}</span>` : ''}
          ${item.pageUrl ? `<span>${escapeHtml(item.pageUrl)}</span>` : ''}
          ${item.detail || item.message ? `<span>${escapeHtml(item.detail || item.message)}</span>` : ''}
        </div>
      </article>
    `;
  }

  function renderResources(payload = {}) {
    const target = $('frontend-diagnostics-resources');
    const meta = $('frontend-diagnostics-resource-meta');
    if (!target) return;
    const diagnostic = payload.pageLoad || {};
    const health = getResourceHealth(diagnostic);
    const failed = Array.isArray(diagnostic.failedResourceItems) ? diagnostic.failedResourceItems : [];
    const mismatched = Array.isArray(diagnostic.versionMismatchItems) ? diagnostic.versionMismatchItems : [];
    const cards = [
      ...failed.map(item => renderResourceCard(item, 'error', '加载失败')),
      ...mismatched.map(item => renderResourceCard(item, 'warning', '版本不一致')),
    ];
    if (meta) {
      meta.textContent = `资源 ${formatNumber(health.totalCount)} 个，失败 ${formatNumber(health.failedCount)} 个，版本不一致 ${formatNumber(health.mismatchCount)} 个${health.unversionedCount > 0 ? `，${formatNumber(health.unversionedCount)} 个未标版本` : ''}。`;
    }
    target.innerHTML = cards.length > 0
      ? cards.join('')
      : health.level === 'ok'
        ? '<div class="frontend-diagnostics-empty">当前页面资源加载状态正常。</div>'
        : '<div class="frontend-diagnostics-empty">存在资源状态异常，请结合上方指标刷新后复查。</div>';
  }

  function render(payload = buildPayload()) {
    state.payload = payload;
    const meta = $('frontend-diagnostics-meta');
    if (meta) {
      meta.textContent = `诊断时间：${formatTime(payload.generatedAt)}。记录保存在当前浏览器本机。`;
    }
    renderSummary(payload);
    renderRecommendations(payload);
    renderErrors(payload);
    renderRequests(payload);
    renderResources(payload);
  }

  function copyDiagnosticSummary() {
    const payload = buildPayload();
    const frontend = payload.frontend || {};
    const requests = payload.requests || {};
    const pageLoad = payload.pageLoad || {};
    const health = getResourceHealth(pageLoad);
    const latest = frontend.latest || null;
    const lines = [
      `前端错误诊断：${formatTime(payload.generatedAt)}`,
      `异常记录：最近 ${frontend.recentCount || 0}，本机保存 ${frontend.storedCount || 0}，累计触发 ${frontend.totalCount || 0}`,
      `类型统计：接口 ${frontend.requestCount || 0}，脚本 ${frontend.runtimeCount || 0}，异步 ${frontend.promiseCount || 0}，资源 ${frontend.resourceCount || 0}`,
      `请求统计：总数 ${requests.totalCount || 0}，失败 ${requests.errorCount || 0}，慢请求 ${requests.slowCount || 0}，平均 ${formatDuration(requests.averageMs || 0)}`,
      `资源状态：${health.label}，资源 ${health.totalCount}，失败 ${health.failedCount}，版本不一致 ${health.mismatchCount}`,
      latest ? `最新异常：${latest.kindLabel || latest.kind} / ${latest.pageUrl || '-'} / ${latest.message || '-'}` : '最新异常：无',
    ];
    const text = lines.join('\n');
    navigator.clipboard?.writeText(text).then(() => {
      window.webConsoleAlert?.('诊断摘要已复制。');
    }).catch(() => {
      window.webConsoleAlert?.(text, { title: '诊断摘要' });
    });
  }

  async function clearLocalDiagnostics() {
    const message = '确认清空本机保存的前端诊断记录吗？这不会修改服务器文件，也不会清空 Bot 日志。';
    const confirmed = typeof window.webConsoleConfirm === 'function'
      ? await window.webConsoleConfirm(message, {
        title: '清空诊断记录',
        confirmText: '清空',
        cancelText: '取消',
      })
      : window.confirm(message);
    if (!confirmed) return;
    window.CrystelfFrontendErrors?.reset?.();
    window.CrystelfRequest?.resetMetrics?.();
    render(buildPayload());
  }

  function bindEvents() {
    $('frontend-diagnostics-refresh-btn')?.addEventListener('click', () => render(buildPayload()));
    $('frontend-diagnostics-copy-btn')?.addEventListener('click', copyDiagnosticSummary);
    $('frontend-diagnostics-clear-btn')?.addEventListener('click', () => {
      clearLocalDiagnostics().catch(error => window.webConsoleAlert?.(error.message || String(error)));
    });
    $('frontend-diagnostics-errors')?.addEventListener('click', event => {
      if (!event.target.closest('[data-clear-error-filter]')) return;
      state.search = '';
      state.kind = 'all';
      const searchInput = $('frontend-diagnostics-search');
      const kindSelect = $('frontend-diagnostics-kind');
      if (searchInput) searchInput.value = '';
      if (kindSelect) kindSelect.value = 'all';
      renderErrors(state.payload || buildPayload());
    });
    $('frontend-diagnostics-search')?.addEventListener('input', event => {
      state.search = String(event.target.value || '');
      renderErrors(state.payload || buildPayload());
    });
    $('frontend-diagnostics-kind')?.addEventListener('change', event => {
      state.kind = String(event.target.value || 'all');
      renderErrors(state.payload || buildPayload());
    });
    window.addEventListener('crystelf-frontend-error-change', () => render(buildPayload()));
    window.addEventListener('crystelf-request-timing-change', () => render(buildPayload()));
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    render(buildPayload());
  });
})();
