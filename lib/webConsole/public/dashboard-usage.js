// 总览页「AI 请求数据预览」趋势图：双轴柱线 SVG 图（柱状=请求/失败，折线=Token），替代旧的 '#' 字符画。
const aidataTrendCache = { trend: null, imageMonitor: null, pokeImage: null };

function escapeAidataText(value) {
  if (typeof escapeHtml === 'function') return escapeHtml(value);
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatAidataAxisNumber(value) {
  const n = Number(value) || 0;
  if (n >= 100000000) return `${(n / 100000000).toFixed(1)}亿`;
  if (n >= 10000) return `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)}万`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatAidataFullNumber(value) {
  const n = Number(value) || 0;
  return n.toLocaleString('zh-CN');
}

function renderAidataHourlyChart(data, { width = 880, emptyText = '最近 24 小时暂无用量趋势数据', ariaLabel = '最近 24 小时用量趋势' } = {}) {
  const items = Array.isArray(data?.items) ? data.items : [];
  if (!items.length) {
    return `<div class="aidata-chart-empty">${escapeAidataText(emptyText)}</div>`;
  }

  const W = Math.max(300, Math.round(Number(width) || 880));
  const H = W < 520 ? 218 : 248;
  const padL = W < 520 ? 40 : 46;
  const padR = W < 520 ? 42 : 52;
  const padT = 18;
  const padB = 28;
  const innerW = Math.max(60, W - padL - padR);
  const innerH = H - padT - padB;
  const n = items.length;
  const baseY = padT + innerH;
  const step = innerW / n;
  const xAt = i => padL + step * (i + 0.5);
  const barW = Math.max(2.5, Math.min(24, step * 0.56));

  const reqMaxRaw = Math.max(1, ...items.map(item => Number(item.requests) || 0));
  const errMaxRaw = Math.max(0, ...items.map(item => Number(item.errors) || 0));
  const tokMaxRaw = Math.max(1, ...items.map(item => Number(item.tokens) || 0));
  const reqMax = Math.max(reqMaxRaw, Math.ceil(reqMaxRaw * 1.08));
  const tokMax = Math.ceil(tokMaxRaw * 1.12);

  const yReq = v => baseY - (Math.min(reqMax, Math.max(0, v)) / reqMax) * innerH;
  const yTok = v => baseY - (Math.min(tokMax, Math.max(0, v)) / tokMax) * innerH;

  const hasAnyError = errMaxRaw > 0;
  const gridLines = [0, 0.25, 0.5, 0.75, 1].map(ratio => {
    const y = (padT + innerH * (1 - ratio)).toFixed(1);
    const leftVal = Math.round(reqMax * ratio);
    const rightVal = Math.round(tokMax * ratio);
    return `
      <line x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" stroke="currentColor" stroke-opacity="0.12" stroke-dasharray="3 4"/>
      <text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" font-size="10.5" fill="currentColor" opacity="0.62">${formatAidataAxisNumber(leftVal)}</text>
      <text x="${W - padR + 6}" y="${Number(y) + 3.5}" text-anchor="start" font-size="10.5" fill="currentColor" opacity="0.62">${formatAidataAxisNumber(rightVal)}</text>`;
  }).join('');

  const maxLabels = Math.max(3, Math.floor(innerW / 56));
  const labelEvery = Math.max(1, Math.ceil(n / maxLabels));
  const hourLabels = items.map((item, i) => {
    if (i % labelEvery !== 0 && !(i === n - 1 && (n - 1) % labelEvery >= Math.floor(labelEvery / 2))) return '';
    const rawHour = String(item.hour || '');
    const shortHour = rawHour.length > 5 ? rawHour.slice(-5) : rawHour;
    return `<text x="${xAt(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="10.5" fill="currentColor" opacity="0.65">${escapeAidataText(shortHour)}</text>`;
  }).join('');

  const bars = items.map((item, i) => {
    const req = Math.max(0, Number(item.requests) || 0);
    const err = Math.max(0, Number(item.errors) || 0);
    const tok = Math.max(0, Number(item.tokens) || 0);
    const reqH = req > 0 ? Math.max(2, baseY - yReq(req)) : 0;
    const errH = err > 0 ? Math.min(reqH, Math.max(2, (err / reqMax) * innerH)) : 0;
    const x = (xAt(i) - barW / 2).toFixed(1);
    const tip = `${item.hour || ''}\n请求 ${formatAidataFullNumber(req)} · 失败 ${formatAidataFullNumber(err)} · Token ${formatAidataFullNumber(tok)}`;
    return `<g class="aidata-bar-group">
      <title>${escapeAidataText(tip)}</title>
      ${reqH ? `<rect x="${x}" y="${(baseY - reqH).toFixed(1)}" width="${barW.toFixed(1)}" height="${reqH.toFixed(1)}" rx="${Math.min(2.5, barW / 3).toFixed(1)}" fill="rgba(59, 130, 246, 0.78)"/>` : ''}
      ${errH ? `<rect x="${x}" y="${(baseY - errH).toFixed(1)}" width="${barW.toFixed(1)}" height="${errH.toFixed(1)}" rx="1" fill="rgba(239, 68, 68, 0.95)"/>` : ''}
      <rect x="${(padL + step * i).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${innerH}" fill="transparent"/>
    </g>`;
  }).join('');

  const points = items.map((item, i) => `${xAt(i).toFixed(1)},${yTok(Number(item.tokens) || 0).toFixed(1)}`).join(' ');
  const showDots = n <= 36;
  const dots = showDots ? items.map((item, i) => {
    const tok = Math.max(0, Number(item.tokens) || 0);
    const tip = `${item.hour || ''} · Token ${formatAidataFullNumber(tok)}`;
    return `<circle cx="${xAt(i).toFixed(1)}" cy="${yTok(tok).toFixed(1)}" r="2.6" fill="#14b8a6" stroke="#fff" stroke-width="1.2"><title>${escapeAidataText(tip)}</title></circle>`;
  }).join('') : '';

  const totalReq = items.reduce((sum, item) => sum + (Number(item.requests) || 0), 0);
  const totalTok = items.reduce((sum, item) => sum + (Number(item.tokens) || 0), 0);
  const peak = items.reduce((best, item) => (Number(item.requests || 0) > Number(best?.requests || 0) ? item : best), items[0]);

  return `
    <div class="usage-trend aidata-trend">
      <div class="usage-trend-legend">
        <span class="usage-trend-legend-item"><span class="usage-trend-legend-dot" style="background:rgba(59,130,246,0.85)"></span>请求（左轴）</span>
        <span class="usage-trend-legend-item"><span class="usage-trend-legend-dot" style="background:#14b8a6"></span>Token（右轴）</span>
        ${hasAnyError ? '<span class="usage-trend-legend-item"><span class="usage-trend-legend-dot" style="background:rgba(239,68,68,0.88)"></span>失败（底部红段）</span>' : ''}
        <span class="aidata-trend-summary">合计 ${formatAidataFullNumber(totalReq)} 次 · ${formatAidataFullNumber(totalTok)} Token${peak && Number(peak.requests) > 0 ? ` · 峰值 ${escapeAidataText(String(peak.hour || '').slice(0, 5))}` : ''}</span>
      </div>
      <svg class="usage-trend-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${escapeAidataText(ariaLabel)}">
        ${gridLines}
        ${bars}
        <polyline points="${points}" fill="none" stroke="#14b8a6" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        ${dots}
        ${hourLabels}
      </svg>
    </div>`;
}

function getAidataContentWidth(el) {
  if (!el) return 0;
  const cs = getComputedStyle(el);
  const extra = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) +
    (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
  return Math.floor(el.clientWidth - extra);
}

function renderAidataTrendElement(id, cacheKey, data, { emptyText, ariaLabel } = {}) {
  aidataTrendCache[cacheKey] = { data, emptyText, ariaLabel };
  const target = document.getElementById(id);
  if (!target) return;
  const width = getAidataContentWidth(target) || 880;
  target.dataset.aidataRenderedW = String(width);
  target.innerHTML = renderAidataHourlyChart(data, { width, emptyText, ariaLabel });
}

function rerenderAidataVisibleTrends() {
  Object.entries({ trend: 'trend-chart', imageMonitor: 'image-monitor-usage-trend', pokeImage: 'poke-image-summary-trend' }).forEach(([key, id]) => {
    const entry = aidataTrendCache[key];
    const el = document.getElementById(id);
    if (!entry || !el) return;
    const contentW = getAidataContentWidth(el);
    if (!contentW) return;
    const currentW = Number(el.dataset.aidataRenderedW || 0);
    if (Math.abs(currentW - contentW) < 2) return;
    el.dataset.aidataRenderedW = String(contentW);
    el.innerHTML = renderAidataHourlyChart(entry.data, {
      width: contentW,
      emptyText: entry.emptyText,
      ariaLabel: entry.ariaLabel,
    });
  });
}

function renderTrendChart(data) {
  renderAidataTrendElement('trend-chart', 'trend', data, {
    emptyText: '最近 24 小时暂无 AI 用量趋势数据',
    ariaLabel: '最近 24 小时 AI 用量趋势',
  });
  rerenderAidataVisibleTrends();
}

function renderImageMonitorUsageTrend(data) {
  renderAidataTrendElement('image-monitor-usage-trend', 'imageMonitor', data, {
    emptyText: '最近 24 小时暂无图片监控用量数据',
    ariaLabel: '图片监控近 24 小时用量趋势',
  });
  rerenderAidataVisibleTrends();
}

function renderPokeImageSummaryTrend(data) {
  renderAidataTrendElement('poke-image-summary-trend', 'pokeImage', data, {
    emptyText: '最近 24 小时暂无戳一戳图片摘要用量数据',
    ariaLabel: '戳一戳图片摘要近 24 小时用量趋势',
  });
  rerenderAidataVisibleTrends();
}

(function initAidataTrendResize() {
  if (typeof document === 'undefined') return;
  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(rerenderAidataVisibleTrends, 80);
  };
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(schedule);
    ['trend-chart', 'image-monitor-usage-trend', 'poke-image-summary-trend'].forEach(id => {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    });
  }
  window.addEventListener('resize', schedule);
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('.aidata-tab-header .tab-btn, [data-module-id="aidata"] .section-head')) schedule();
  });
})();
