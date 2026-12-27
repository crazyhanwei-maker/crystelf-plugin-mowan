const commandCenterState = {
  payload: null,
  requestId: 0,
  controller: null,
  bridgeSaving: false,
  activeTab: 'commands',
  page: 1,
  pageSize: typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 900px)').matches ? 10 : 30,
  bridgeOnlyAuthorized: false,
};

function getInitialCommandQuery() {
  try {
    return String(new URLSearchParams(window.location.search).get('q') || '').trim();
  } catch {
    return '';
  }
}

function getInitialTab() {
  const params = (() => {
    try { return new URLSearchParams(window.location.search); } catch { return null; }
  })();
  const fromUrl = params?.get('tab') || (() => {
    const hash = String(window.location.hash || '').replace(/^#/, '');
    const pair = hash.split('&').find(part => part.startsWith('tab='));
    return pair ? pair.slice(4) : '';
  })();
  if (['commands', 'risks', 'bridge'].includes(fromUrl)) return fromUrl;
  return 'commands';
}

const { fetchJson, postJson } = window.CrystelfRequest || {};
const ui = window.CrystelfUi || {};

function escapeHtml(value) {
  if (typeof ui.escapeHtml === 'function') {
    return ui.escapeHtml(value);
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
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function getElement(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const element = getElement(id);
  if (element) element.textContent = text;
}

function setStatus(text, tone = 'neutral') {
  const element = getElement('command-center-status');
  if (!element) return;
  element.textContent = text;
  element.className = tone === 'error' ? 'cc-scan-status tone-error' : 'cc-scan-status';
  element.title = text;
}

function setBridgeStatus(text, tone = 'neutral') {
  const element = getElement('command-bridge-status');
  if (!element) return;
  element.textContent = text;
  element.className = tone === 'error' ? 'setting-error' : 'setting-help';
}

function setBridgeSaveState(saving) {
  commandCenterState.bridgeSaving = saving;
  const button = getElement('command-bridge-save-btn');
  if (!button) return;
  button.disabled = saving;
  button.textContent = saving ? '保存中...' : '保存桥接设置';
}

function setRefreshButtonState(refreshing) {
  const button = getElement('command-center-refresh-btn');
  if (!button) return;
  button.disabled = refreshing;
  button.textContent = refreshing ? '扫描中...' : '刷新命令';
}

function createAbortController() {
  return typeof AbortController === 'function' ? new AbortController() : null;
}

function replaceController() {
  try {
    commandCenterState.controller?.abort?.();
  } catch {}
  const controller = createAbortController();
  commandCenterState.controller = controller;
  return controller;
}

function getCancelableOptions(controller) {
  return controller?.signal ? { signal: controller.signal, cancelOnAbort: true } : {};
}

function isCanceled(error) {
  return window.CrystelfRequest?.isCanceled?.(error) === true || error?.code === 'REQUEST_ABORTED';
}

// ===== KPI 卡片（点击直接联动命令筛选并切到命令列表） =====
function isKpiFilterActive(filterValue) {
  if (!filterValue) return false;
  return String(getElement('command-center-status-filter')?.value || 'all') === filterValue;
}

function renderKpiCard(title, value, detail, tone = 'neutral', filterValue = '', tip = '') {
  const active = isKpiFilterActive(filterValue);
  return `
    <div class="command-center-kpi-card tone-${escapeHtml(tone)} ${active ? 'is-filter-active' : ''}" role="button" tabindex="0"
      data-kpi-filter="${escapeHtml(filterValue)}" title="${escapeHtml(tip || `点击筛选：${title}`)}" aria-pressed="${active}">
      <span>${escapeHtml(title)}</span>
      <strong>${escapeHtml(value)}</strong>
      <span class="kpi-arrow" aria-hidden="true">›</span>
      <small title="${escapeHtml(detail)}">${escapeHtml(detail)}</small>
    </div>
  `;
}

function renderKpis(summary = {}) {
  const target = getElement('command-center-kpis');
  if (!target) return;
  const total = Number(summary.total || 0);
  const enabled = Number(summary.enabledCount || 0);
  // 4 张核心指标：可用命令恒为绿色（可用数本身就代表正常），主开关关闭合并进副文本不再重复占一张卡
  target.innerHTML = [
    renderKpiCard('命令总数', formatNumber(total), `${formatNumber(summary.moduleCount || 0)} 模块 · ${formatNumber(summary.fileCount || 0)} 文件`, 'neutral', '', '点击显示全部命令'),
    renderKpiCard('可用命令', formatNumber(enabled), `主开关关闭 ${formatNumber(summary.disabledCount || 0)}`, enabled > 0 ? 'success' : 'neutral', 'enabled', '点击只看可用命令'),
    renderKpiCard('宽泛监听', formatNumber(summary.broadCount || 0), '可能影响命令抢占', summary.broadCount > 0 ? 'warn' : 'success', 'broad', '点击筛选宽泛监听命令'),
    renderKpiCard('风险项', formatNumber(summary.riskCount || 0), '重复或宽泛规则', summary.riskCount > 0 ? 'warn' : 'success', 'risks', '点击打开风险提示'),
  ].join('');
}

// ===== LLM 命令桥接 =====
function getBridgePayload() {
  return commandCenterState.payload?.bridge || {};
}

function getBridgeSearchText() {
  return String(getElement('command-bridge-search')?.value || '').trim().toLowerCase();
}

function applyBridgeConfigInputs(config = {}) {
  const enabledInput = getElement('command-bridge-enabled');
  const timeoutInput = getElement('command-bridge-confirm-timeout');
  const lengthInput = getElement('command-bridge-max-length');
  if (enabledInput) enabledInput.checked = config.enabled === true;
  if (timeoutInput) timeoutInput.value = Number(config.confirmationTimeoutMs || 60000);
  if (lengthInput) lengthInput.value = Number(config.maxCommandLength || 200);
}

function bridgeCommandMatches(item = {}, query = '') {
  if (commandCenterState.bridgeOnlyAuthorized && !item.authorized) return false;
  if (!query) return true;
  return [item.pluginId, item.pluginName, item.pattern, item.fnc, item.description, item.permission]
    .map(value => String(value || '').toLowerCase())
    .join('\n')
    .includes(query);
}

function renderBridgeSummary(bridge = {}) {
  const target = getElement('command-bridge-summary');
  if (!target) return;
  const summary = bridge.summary || {};
  target.innerHTML = [
    renderToneBadge(`运行时 ${bridge.available ? '可用' : '不可用'}`, bridge.available ? 'success' : 'warn'),
    renderToneBadge(`发现 ${formatNumber(summary.discovered || 0)} 条`, 'neutral'),
    renderToneBadge(`可授权 ${formatNumber(summary.eligible || 0)} 条`, 'neutral'),
    renderToneBadge(`已授权 ${formatNumber(summary.authorized || 0)} 条`, summary.authorized > 0 ? 'success' : 'neutral'),
    renderToneBadge(`需确认 ${formatNumber(summary.confirmationRequired || 0)} 条`, summary.confirmationRequired > 0 ? 'warn' : 'neutral'),
    summary.stale > 0 ? renderToneBadge(`失效授权 ${formatNumber(summary.stale)} 条`, 'warn') : '',
  ].join('');

  const dot = getElement('cc-tab-bridge-state');
  if (dot) {
    const on = bridge.available && bridge.config?.enabled === true;
    dot.classList.toggle('is-on', on);
    dot.title = bridge.available ? (on ? '桥接已开启' : '桥接已关闭') : '运行时不可用';
  }
}

function renderBridgeCommand(item = {}) {
  const disabled = item.eligible !== true;
  return `
    <label class="command-bridge-row ${disabled ? 'is-disabled' : ''}" data-bridge-id="${escapeHtml(item.id || '')}">
      <input class="command-bridge-command-toggle" type="checkbox" ${item.authorized ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
      <span class="command-bridge-command">
        <strong>${escapeHtml(item.pluginName || item.pluginId || '未知插件')}</strong>
        <span>${escapeHtml(item.pluginId || '-')} · ${escapeHtml(item.fnc || '-')} · 权限 ${escapeHtml(item.permission || '所有人')}</span>
        <code title="${escapeHtml(item.pattern || '')}">/${escapeHtml(item.pattern || '')}/</code>
        ${disabled ? `<span>${escapeHtml(item.disabledReason || '该规则不能授权')}</span>` : ''}
      </span>
      <select class="command-bridge-mode" ${disabled || !item.authorized || item.modeLocked ? 'disabled' : ''} aria-label="执行模式">
        <option value="direct" ${item.mode === 'direct' ? 'selected' : ''} ${item.modeLocked ? 'disabled' : ''}>直接执行</option>
        <option value="confirm" ${item.mode !== 'direct' ? 'selected' : ''}>二次确认</option>
      </select>
    </label>
  `;
}

function renderCommandBridge() {
  const bridge = getBridgePayload();
  const config = bridge.config || {};
  const enabledInput = getElement('command-bridge-enabled');
  renderBridgeSummary(bridge);

  const target = getElement('command-bridge-list');
  if (!target) return;
  if (!bridge.available) {
    target.innerHTML = `<div class="command-center-empty"><strong>未连接 Yunzai 插件运行时</strong><span>${escapeHtml(bridge.error || '请在实际 Bot 环境中打开控制台后再授权命令。')}</span></div>`;
    if (enabledInput) enabledInput.disabled = true;
    getElement('command-bridge-save-btn').disabled = true;
    setBridgeStatus('当前控制台未检测到 Yunzai 插件加载器，桥接保持停用。', 'warn');
    return;
  }
  if (enabledInput) enabledInput.disabled = false;
  if (!commandCenterState.bridgeSaving) getElement('command-bridge-save-btn').disabled = false;
  const query = getBridgeSearchText();
  const commands = (Array.isArray(bridge.commands) ? bridge.commands : []).filter(item => bridgeCommandMatches(item, query));
  target.innerHTML = commands.length > 0
    ? commands.map(renderBridgeCommand).join('')
    : `<div class="command-center-empty"><strong>${commandCenterState.bridgeOnlyAuthorized ? '尚未授权任何命令' : '没有匹配的运行时命令'}</strong><span>可以调整搜索条件或取消「仅看已授权」后重试。</span></div>`;
  setBridgeStatus(`桥接${config.enabled ? '已开启' : '已关闭'}，当前授权 ${formatNumber(bridge.summary?.authorized || 0)} 条命令。新发现命令不会自动授权。`);
}

function readBridgeDraft() {
  const bridge = getBridgePayload();
  const policies = (Array.isArray(bridge.commands) ? bridge.commands : [])
    .filter(item => item.authorized && item.eligible)
    .map(item => ({ id: item.id, enabled: true, mode: item.mode === 'direct' ? 'direct' : 'confirm' }));
  return {
    enabled: getElement('command-bridge-enabled')?.checked === true,
    confirmationTimeoutMs: Number(getElement('command-bridge-confirm-timeout')?.value || 60000),
    maxCommandLength: Number(getElement('command-bridge-max-length')?.value || 200),
    policies,
  };
}

async function saveCommandBridge() {
  if (typeof postJson !== 'function') throw new Error('控制台写入模块未加载');
  setBridgeSaveState(true);
  setBridgeStatus('正在保存桥接白名单...');
  try {
    const result = await postJson('/api/command-center/bridge', readBridgeDraft());
    const bridge = result?.data || result;
    commandCenterState.payload.bridge = bridge;
    renderCommandBridge();
    setBridgeStatus('命令桥接设置已保存。');
    return bridge;
  } catch (error) {
    setBridgeStatus(`保存失败：${error.message}`, 'error');
    throw error;
  } finally {
    setBridgeSaveState(false);
  }
}

// ===== 筛选与分区 Tab =====
function rebuildSelectOptions(id, values = [], labelPrefix = '全部') {
  const select = getElement(id);
  if (!select) return;
  const previous = select.value;
  const firstLabel = select.querySelector('option')?.textContent || labelPrefix;
  select.innerHTML = `<option value="">${escapeHtml(firstLabel)}</option>${values.map(value => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join('')}`;
  if (Array.from(select.options).some(option => option.value === previous)) {
    select.value = previous;
  }
}

function renderFilters(filters = {}) {
  rebuildSelectOptions('command-center-category', filters.categories || []);
  rebuildSelectOptions('command-center-module', filters.modules || []);
  rebuildSelectOptions('command-center-event', filters.events || []);
  rebuildSelectOptions('command-center-permission', filters.permissions || []);
}

function getFilterState() {
  return {
    query: String(getElement('command-center-search')?.value || '').trim().toLowerCase(),
    category: String(getElement('command-center-category')?.value || '').trim(),
    module: String(getElement('command-center-module')?.value || '').trim(),
    event: String(getElement('command-center-event')?.value || '').trim(),
    permission: String(getElement('command-center-permission')?.value || '').trim(),
    status: String(getElement('command-center-status-filter')?.value || 'all').trim(),
  };
}

function commandMatchesQuery(item = {}, query = '') {
  if (!query) return true;
  const haystack = [
    item.displayCommand,
    item.pattern,
    item.description,
    item.moduleLabel,
    item.category,
    item.fileName,
    item.filePath,
    item.fnc,
    item.pluginName,
    item.pluginDsc,
    item.permissionLabel,
    item.eventLabel,
    item.feature?.label,
  ].map(value => String(value || '').toLowerCase()).join('\n');
  return haystack.includes(query);
}

function commandMatchesStatus(item = {}, status = 'all') {
  if (status === 'enabled') return item.enabled === true;
  if (status === 'disabled') return item.enabled === false;
  if (status === 'broad') return item.broad === true;
  if (status === 'high') return Number(item.priority || 0) >= 1000;
  return true;
}

function filterCommands(commands = []) {
  const filters = getFilterState();
  return commands.filter(item => {
    if (!commandMatchesQuery(item, filters.query)) return false;
    if (filters.category && item.category !== filters.category) return false;
    if (filters.module && item.moduleLabel !== filters.module) return false;
    if (filters.event && item.eventLabel !== filters.event) return false;
    if (filters.permission && item.permissionLabel !== filters.permission) return false;
    if (!commandMatchesStatus(item, filters.status)) return false;
    return true;
  });
}

function hasActiveFilter() {
  const f = getFilterState();
  return Boolean(f.query || f.category || f.module || f.event || f.permission || f.status !== 'all');
}

function renderToneBadge(text, tone = 'neutral') {
  return `<span class="command-center-badge tone-${escapeHtml(tone)}">${escapeHtml(text)}</span>`;
}

// ===== 风险提示（点击条目跳回命令列表并按模块+关键词定位） =====
function renderRiskItem(item = {}) {
  const query = item.fnc || String(item.command || '').replace(/^[#＃/]+/, '').slice(0, 12);
  return `
    <div class="command-center-risk-item" role="button" tabindex="0" data-risk-module="${escapeHtml(item.moduleLabel || '')}" data-risk-query="${escapeHtml(query)}" title="点击在命令列表中查看该条目">
      <strong>${escapeHtml(item.command || '-')}</strong>
      <span>${escapeHtml(item.moduleLabel || '-')} / ${escapeHtml(item.fileName || '-')}</span>
      <small>优先级 ${escapeHtml(item.priority ?? '-')} · ${escapeHtml(item.fnc || '-')}</small>
    </div>
  `;
}

function renderRisks(risks = []) {
  const target = getElement('command-center-risks');
  const tabCount = getElement('cc-tab-risk-count');
  const list = Array.isArray(risks) ? risks : [];
  if (tabCount) {
    tabCount.classList.toggle('hidden', list.length === 0);
    tabCount.textContent = formatNumber(list.length);
  }
  if (!target) return;
  if (list.length === 0) {
    target.innerHTML = `
      <div class="command-center-empty">
        <strong>暂未发现明显命令风险</strong>
        <span>没有扫描到重复精确命令或需要重点关注的宽泛监听。</span>
      </div>
    `;
    return;
  }
  target.innerHTML = list.map(risk => {
    const items = Array.isArray(risk.items) ? risk.items : [];
    const headItems = items.slice(0, 6);
    const restItems = items.slice(6);
    return `
    <article class="command-center-risk-card tone-${escapeHtml(risk.level || 'warning')}">
      <div class="command-center-risk-head">
        <div class="cc-risk-head-text">
          <h3>${escapeHtml(risk.title || '风险提示')}</h3>
          <p>${escapeHtml(risk.message || '')}</p>
        </div>
        ${renderToneBadge(`${items.length} 项 · ${risk.level === 'info' ? '提示' : '注意'}`, risk.level === 'info' ? 'neutral' : 'warn')}
      </div>
      <div class="command-center-risk-items">
        ${headItems.map(renderRiskItem).join('')}
      </div>
      ${restItems.length ? `
        <details class="cc-risk-more">
          <summary>展开其余 ${formatNumber(restItems.length)} 条</summary>
          <div class="command-center-risk-items cc-risk-more-items">
            ${restItems.map(renderRiskItem).join('')}
          </div>
        </details>
      ` : ''}
      <div class="cc-risk-foot">提示：点击条目会自动切回「命令列表」并定位到对应模块与规则。</div>
    </article>`;
  }).join('');
}

function focusRiskItem(moduleLabel, query) {
  resetFilters();
  const moduleSelect = getElement('command-center-module');
  if (moduleSelect && Array.from(moduleSelect.options).some(option => option.value === moduleLabel)) {
    moduleSelect.value = moduleLabel;
  }
  const searchInput = getElement('command-center-search');
  if (searchInput) searchInput.value = query || '';
  // 若模块+函数仍无结果，退化为仅模块筛选
  const all = commandCenterState.payload?.commands || [];
  if (filterCommands(all).length === 0 && moduleSelect) {
    if (searchInput) searchInput.value = '';
  }
  commandCenterState.page = 1;
  switchTab('commands');
  renderCommandList();
}

async function copyCommandText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    try { document.execCommand('copy'); } catch {}
    helper.remove();
  }
  if (btn) {
    const original = btn.textContent;
    btn.textContent = '✓';
    btn.title = '已复制';
    setTimeout(() => {
      btn.textContent = original;
      btn.title = '复制匹配规则';
    }, 1200);
  }
}

// ===== 命令卡片（移动端/窄屏）：标题+状态同行、说明一行、元信息一行，去掉重复的开关标签行 =====
function renderCommandCard(item = {}) {
  const statusTone = item.statusTone || (item.enabled ? 'success' : 'disabled');
  const pattern = String(item.pattern || item.kind || '-');
  const display = String(item.displayCommand || item.pattern || item.fnc || '-');
  const desc = String(item.description || '').trim();
  const showPattern = pattern.trim() !== '' && pattern.trim() !== display.trim();
  const priority = Number(item.priority || 0);
  return `
    <article class="command-center-command-card ${item.broad ? 'is-broad' : ''}">
      <div class="command-center-command-main">
        <h3 title="${escapeHtml(display)}">${escapeHtml(display)}</h3>
        <div class="command-center-command-badges">
          ${renderToneBadge(item.statusLabel || '可用', statusTone)}
          ${item.broad ? renderToneBadge('宽泛', 'warn') : ''}
          ${priority >= 1000 ? renderToneBadge('高优', 'warn') : ''}
          <button type="button" class="cc-copy-btn cc-card-copy" data-copy-cmd="${escapeHtml(pattern)}" title="复制匹配规则" aria-label="复制匹配规则">⧉</button>
        </div>
      </div>
      ${desc ? `<p class="cc-card-desc" title="${escapeHtml(desc)}">${escapeHtml(desc)}</p>` : ''}
      ${showPattern ? `
      <div class="command-center-command-pattern">
        <code title="${escapeHtml(pattern)}">${escapeHtml(pattern)}</code>
      </div>` : ''}
      <div class="command-center-command-meta">
        <span title="模块">${escapeHtml(item.moduleLabel || '-')}</span>
        <span title="权限">${escapeHtml(item.permissionLabel || '-')}</span>
        <span title="优先级">优先级 ${escapeHtml(item.priority ?? 0)}</span>
        <span class="cc-fn-inline" title="处理函数 ${escapeHtml(item.fnc || '-')} · ${escapeHtml(item.eventLabel || '')}">${escapeHtml(item.fnc || '-')}</span>
      </div>
    </article>
  `;
}

function renderCommandTable(items = []) {
  return `
    <div class="command-center-table-wrap">
      <table class="command-center-table">
        <thead>
          <tr>
            <th>命令 / 匹配规则</th>
            <th>模块</th>
            <th>事件</th>
            <th>权限</th>
            <th>优先级</th>
            <th>状态</th>
            <th>处理函数</th>
          </tr>
        </thead>
        <tbody>
          ${items.map(item => {
            const pattern = String(item.pattern || item.kind || '-');
            const display = String(item.displayCommand || item.pattern || '-');
            const showPattern = pattern.trim() !== '' && pattern.trim() !== display.trim();
            const priority = Number(item.priority || 0);
            const prioClass = priority >= 1000 ? 'is-high' : (priority >= 100 ? 'is-mid' : 'is-zero');
            return `
            <tr class="${item.broad ? 'is-broad' : ''}">
              <td>
                <div class="cc-cmd-title">
                  <strong title="${escapeHtml(display)}">${escapeHtml(display)}</strong>
                  <button type="button" class="cc-copy-btn" data-copy-cmd="${escapeHtml(pattern)}" title="复制匹配规则" aria-label="复制匹配规则">⧉</button>
                </div>
                ${item.description ? `<small title="${escapeHtml(item.description)}">${escapeHtml(item.description)}</small>` : ''}
                ${showPattern ? `<code title="${escapeHtml(pattern)}">${escapeHtml(pattern)}</code>` : ''}
              </td>
              <td>
                <strong title="${escapeHtml(item.category || '')}">${escapeHtml(item.moduleLabel || '-')}</strong>
                <small class="cc-module-file" title="${escapeHtml(item.filePath || item.fileName || '')}">${escapeHtml(item.fileName || '-')}</small>
              </td>
              <td class="cc-cell-nowrap">${escapeHtml(item.eventLabel || '-')}</td>
              <td class="cc-cell-nowrap">${escapeHtml(item.permissionLabel || '-')}</td>
              <td><span class="cc-priority-num ${prioClass}">${escapeHtml(item.priority ?? '0')}</span></td>
              <td>${renderToneBadge(item.statusLabel || '可用', item.statusTone || 'success')}</td>
              <td><code class="cc-fnc" title="${escapeHtml(item.fnc || '')}">${escapeHtml(item.fnc || '')}</code></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function buildPageNumbers(current, totalPages) {
  const pages = [];
  const compact = typeof window !== 'undefined' && window.innerWidth <= 900;
  if (compact) {
    const start = Math.max(1, Math.min(current - 1, totalPages - 2));
    const end = Math.min(totalPages, start + 2);
    for (let i = start; i <= end; i += 1) pages.push(i);
    return pages;
  }
  let start = Math.max(1, current - 2);
  let end = Math.min(totalPages, start + 4);
  start = Math.max(1, end - 4);
  if (start > 1) {
    pages.push(1);
    if (start > 2) pages.push('...');
  }
  for (let i = start; i <= end; i += 1) pages.push(i);
  if (end < totalPages) {
    if (end < totalPages - 1) pages.push('...');
    pages.push(totalPages);
  }
  return pages;
}

function renderCommandPagination(totalFiltered) {
  const container = getElement('command-center-pagination');
  if (!container) return;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / commandCenterState.pageSize));
  const current = Math.min(Math.max(1, commandCenterState.page), totalPages);
  commandCenterState.page = current;
  if (totalPages <= 1) {
    container.className = 'cc-pagination';
    container.innerHTML = '';
    return;
  }
  container.className = 'pagination artd-pagination cc-pagination';
  const parts = [
    `<span class="artd-pagination-total">共 ${formatNumber(totalFiltered)} 条</span>`,
    `<button class="artd-page-btn" data-cc-page="prev" ${current <= 1 ? 'disabled' : ''} aria-label="上一页">‹</button>`,
    ...buildPageNumbers(current, totalPages).map(item => item === '...'
      ? '<span class="artd-page-ellipsis">···</span>'
      : `<button class="artd-page-btn${item === current ? ' is-active' : ''}" data-cc-page="${item}">${item}</button>`),
    `<button class="artd-page-btn" data-cc-page="next" ${current >= totalPages ? 'disabled' : ''} aria-label="下一页">›</button>`,
    `<span class="artd-pagination-jump">前往 <input class="artd-jump-input" id="cc-page-jump" type="number" min="1" max="${totalPages}" value="${current}" aria-label="跳转页码" /> 页</span>`,
  ];
  container.innerHTML = parts.join('');
}

function renderCommandList() {
  const payload = commandCenterState.payload || {};
  const commands = Array.isArray(payload.commands) ? payload.commands : [];
  const filtered = filterCommands(commands);
  const target = getElement('command-center-list');
  if (!target) return;
  syncFilterCountBadge();

  const totalPages = Math.max(1, Math.ceil(filtered.length / commandCenterState.pageSize));
  if (commandCenterState.page > totalPages) commandCenterState.page = totalPages;
  const start = (commandCenterState.page - 1) * commandCenterState.pageSize;
  const visible = filtered.slice(start, start + commandCenterState.pageSize);

  // 刷新 KPI 高亮态（不重建 DOM，避免闪动）
  document.querySelectorAll('#command-center-kpis [data-kpi-filter]').forEach(card => {
    const key = card.dataset.kpiFilter;
    if (key === 'risks' || key === '') return;
    const active = isKpiFilterActive(key);
    card.classList.toggle('is-filter-active', active);
    card.setAttribute('aria-pressed', String(active));
  });

  const filterTip = hasActiveFilter() ? '已筛选，点重置恢复' : '全部命令';
  setText('command-center-list-meta', `第 ${formatNumber(totalPages > 0 && visible.length ? commandCenterState.page : 0)} / ${formatNumber(totalPages)} 页 · 显示 ${formatNumber(visible.length)} 条 · 筛选后 ${formatNumber(filtered.length)} 条 / 总计 ${formatNumber(commands.length)} 条（${filterTip}）`);

  if (filtered.length === 0) {
    target.innerHTML = `
      <div class="command-center-empty">
        <strong>没有匹配的命令</strong>
        <span>可以点上方「重置」清空筛选，或换一个关键词再查。</span>
      </div>
    `;
    renderCommandPagination(0);
    return;
  }
  target.innerHTML = `
    ${renderCommandTable(visible)}
    <div class="command-center-card-list">
      ${visible.map(renderCommandCard).join('')}
    </div>
  `;
  renderCommandPagination(filtered.length);
}

function scrollToListTopIfNeeded() {
  const bar = document.querySelector('.cc-sticky-bar');
  const panel = document.querySelector('.command-center-list-panel');
  if (!bar || !panel) return;
  const barBottom = bar.getBoundingClientRect().bottom;
  const listTop = getElement('command-center-list')?.getBoundingClientRect().top ?? 0;
  if (listTop < barBottom || panel.getBoundingClientRect().top < 0) {
    const y = bar.getBoundingClientRect().top + window.scrollY - 60;
    window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
  }
}

function renderScanErrors(errors = []) {
  const panel = getElement('command-center-scan-error-panel');
  const target = getElement('command-center-scan-errors');
  if (!panel || !target) return;
  const list = Array.isArray(errors) ? errors : [];
  panel.classList.toggle('hidden', list.length === 0);
  target.innerHTML = list.map(item => `
    <div class="command-center-scan-error">
      <strong>${escapeHtml(item.fileName || '未知文件')}</strong>
      <span>${escapeHtml(item.error || '读取失败')}</span>
    </div>
  `).join('');
}

function renderSource(data = {}) {
  const source = data.source || {};
  const target = getElement('command-center-source');
  if (!target) return;
  target.innerHTML = `
    <div class="command-center-source-item">
      <span>扫描目录</span>
      <strong>${escapeHtml(source.appsDir || 'apps')}</strong>
    </div>
    <div class="command-center-source-item">
      <span>扫描方式</span>
      <strong>${escapeHtml(source.scanMode === 'static' ? '静态扫描（只读 apps/*.js 的 rule 声明，不执行插件代码）' : source.scanMode || '未知')}</strong>
    </div>
    <div class="command-center-source-note">${escapeHtml(source.note || '不会执行插件代码。')} 桥接授权仅保存白名单，不会在控制台执行命令。</div>
  `;
}

function renderPayload(data = {}) {
  commandCenterState.payload = data;
  renderKpis(data.summary || {});
  renderFilters(data.filters || {});
  renderRisks(data.risks || []);
  renderSource(data);
  renderScanErrors(data.scanErrors || []);
  renderCommandList();
  applyBridgeConfigInputs(data.bridge?.config || {});
  renderCommandBridge();
  setText('command-center-meta', `共 ${formatNumber(data.summary?.total || 0)} 条命令 · ${formatNumber(data.summary?.moduleCount || 0)} 个模块 · 扫描于 ${formatTime(data.generatedAt)}`);
}

function setLoading() {
  getElement('command-center-kpis').innerHTML = renderKpiCard('扫描中', '...', '正在读取命令声明', 'neutral', 'all');
  getElement('command-center-risks').innerHTML = '<div class="setting-help">正在分析命令风险...</div>';
  getElement('command-center-list').innerHTML = '<div class="command-center-empty"><strong>正在加载命令列表...</strong><span>读取并静态解析 apps 目录中的命令声明</span></div>';
  getElement('command-center-pagination').innerHTML = '';
  setText('command-center-list-meta', '等待扫描完成。');
  setStatus('正在扫描...');
}

async function refreshCommandCenter() {
  if (typeof fetchJson !== 'function') {
    throw new Error('控制台请求模块未加载');
  }
  const requestId = ++commandCenterState.requestId;
  const controller = replaceController();
  setRefreshButtonState(true);
  setLoading();
  const startedAt = Date.now();
  try {
    const result = await fetchJson('/api/command-center', getCancelableOptions(controller));
    if (requestId !== commandCenterState.requestId) return null;
    const data = result?.data || result;
    commandCenterState.page = 1;
    renderPayload(data);
    setStatus(`扫描完成 · 用时 ${Date.now() - startedAt} ms`);
    return data;
  } catch (error) {
    if (requestId !== commandCenterState.requestId || isCanceled(error)) return null;
    setText('command-center-meta', '命令中心加载失败');
    setStatus(`加载失败：${error.message}`, 'error');
    getElement('command-center-list').innerHTML = `<div class="setting-error">${escapeHtml(error.message)}</div>`;
    throw error;
  } finally {
    if (requestId === commandCenterState.requestId) {
      commandCenterState.controller = null;
      setRefreshButtonState(false);
    }
  }
}

function resetFilters() {
  ['command-center-search', 'command-center-category', 'command-center-module', 'command-center-event', 'command-center-permission'].forEach(id => {
    const element = getElement(id);
    if (element) element.value = '';
  });
  const status = getElement('command-center-status-filter');
  if (status) status.value = 'all';
  commandCenterState.page = 1;
  syncFilterCountBadge();
  if (commandCenterState.payload) renderCommandList();
}

function syncFilterCountBadge() {
  const f = getFilterState();
  const count = [f.query, f.category, f.module, f.event, f.permission].filter(Boolean).length + (f.status !== 'all' ? 1 : 0);
  const badge = getElement('cc-filter-count');
  if (badge) {
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
  }
  const toggle = getElement('command-center-filter-toggle');
  if (toggle) toggle.classList.toggle('has-filter', count > 0);
}

function switchTab(tab, options = {}) {
  const valid = ['commands', 'risks', 'bridge'];
  const next = valid.includes(tab) ? tab : 'commands';
  commandCenterState.activeTab = next;

  document.querySelectorAll('.cc-tab[data-cc-tab]').forEach(btn => {
    const active = btn.dataset.ccTab === next;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  const panelMap = {
    commands: 'cc-view-commands',
    risks: 'cc-view-risks',
    bridge: 'cc-view-bridge',
  };
  Object.entries(panelMap).forEach(([key, id]) => {
    const panel = getElement(id);
    if (!panel) return;
    const hidden = key !== next;
    panel.hidden = hidden;
    panel.classList.toggle('hidden', hidden);
  });

  getElement('command-center-toolbar')?.classList.toggle('hidden', next !== 'commands');
  // 非列表 Tab 下在手机端收起 KPI 条，让风险/桥接内容直接进首屏（桌面保留 KPI 可点击跳回列表）
  getElement('command-center-kpis')?.classList.toggle('cc-kpis-secondary-tab', next !== 'commands');

  if (options.updateUrl !== false) {
    try {
      const url = new URL(window.location.href);
      if (next === 'commands') url.searchParams.delete('tab');
      else url.searchParams.set('tab', next);
      history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {}
  }

  if (options.scroll !== false) {
    const bar = document.querySelector('.cc-sticky-bar');
    if (bar) {
      const y = bar.getBoundingClientRect().top + window.scrollY - 60;
      if (window.scrollY > y) window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    }
  }
}

function bindEvents() {
  getElement('command-center-refresh-btn')?.addEventListener('click', () => {
    refreshCommandCenter().catch(error => webConsoleAlert(error.message));
  });
  getElement('command-center-reset-btn')?.addEventListener('click', resetFilters);
  getElement('command-center-filter-toggle')?.addEventListener('click', () => {
    const box = getElement('cc-filters-box');
    const btn = getElement('command-center-filter-toggle');
    if (!box || !btn) return;
    const open = !box.classList.contains('is-open');
    box.classList.toggle('is-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  // 分区 Tab（含键盘左右方向键）
  document.querySelector('.cc-tabs')?.addEventListener('click', event => {
    const btn = event.target.closest?.('[data-cc-tab]');
    if (btn) switchTab(btn.dataset.ccTab);
  });
  document.querySelector('.cc-tabs')?.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const tabs = ['commands', 'risks', 'bridge'];
    const idx = tabs.indexOf(commandCenterState.activeTab);
    const next = tabs[(idx + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    event.preventDefault();
    switchTab(next);
    document.querySelector(`[data-cc-tab="${next}"]`)?.focus();
  });

  // KPI 点击 / 键盘触发联动筛选
  const handleKpiActivate = card => {
    if (!card) return;
    const key = card.dataset.kpiFilter;
    if (key === 'risks') {
      switchTab('risks');
      return;
    }
    const statusSelect = getElement('command-center-status-filter');
    if (key === '' || key === 'all') {
      resetFilters();
    } else if (statusSelect) {
      statusSelect.value = key;
      commandCenterState.page = 1;
      renderCommandList();
    }
    switchTab('commands', { scroll: false });
    renderCommandList();
  };
  getElement('command-center-kpis')?.addEventListener('click', event => {
    handleKpiActivate(event.target.closest?.('[data-kpi-filter]'));
  });
  getElement('command-center-kpis')?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest?.('[data-kpi-filter]');
    if (!card) return;
    event.preventDefault();
    handleKpiActivate(card);
  });

  // 风险提示条目点击定位命令
  const handleRiskActivate = item => {
    if (!item) return;
    focusRiskItem(item.dataset.riskModule || '', item.dataset.riskQuery || '');
  };
  getElement('command-center-risks')?.addEventListener('click', event => {
    handleRiskActivate(event.target.closest?.('.command-center-risk-item'));
  });
  getElement('command-center-risks')?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const item = event.target.closest?.('.command-center-risk-item');
    if (!item) return;
    event.preventDefault();
    handleRiskActivate(item);
  });

  // 筛选条件变化回到第 1 页
  ['command-center-search', 'command-center-category', 'command-center-module', 'command-center-event', 'command-center-permission', 'command-center-status-filter'].forEach(id => {
    const handler = () => {
      commandCenterState.page = 1;
      renderCommandList();
    };
    getElement(id)?.addEventListener('input', handler);
    getElement(id)?.addEventListener('change', handler);
  });

  getElement('command-center-page-size')?.addEventListener('change', event => {
    commandCenterState.pageSize = Number(event.target.value) || 30;
    commandCenterState.page = 1;
    renderCommandList();
  });

  getElement('command-center-pagination')?.addEventListener('click', event => {
    const btn = event.target.closest?.('[data-cc-page]');
    if (!btn || btn.disabled) return;
    const target = btn.dataset.ccPage;
    if (target === 'prev') commandCenterState.page -= 1;
    else if (target === 'next') commandCenterState.page += 1;
    else commandCenterState.page = Number(target) || 1;
    renderCommandList();
    scrollToListTopIfNeeded();
  });

  getElement('command-center-pagination')?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.target.id !== 'cc-page-jump') return;
    const max = Number(event.target.max) || 1;
    commandCenterState.page = Math.min(Math.max(1, Number(event.target.value) || 1), max);
    renderCommandList();
    scrollToListTopIfNeeded();
  });
  getElement('command-center-pagination')?.addEventListener('change', event => {
    if (event.target.id !== 'cc-page-jump') return;
    const max = Number(event.target.max) || 1;
    commandCenterState.page = Math.min(Math.max(1, Number(event.target.value) || 1), max);
    renderCommandList();
    scrollToListTopIfNeeded();
  });

  // 复制匹配规则（事件委托在 document 上，表格与卡片共用）
  document.addEventListener('click', event => {
    const copyBtn = event.target.closest?.('[data-copy-cmd]');
    if (!copyBtn) return;
    event.preventDefault();
    event.stopPropagation();
    copyCommandText(copyBtn.dataset.copyCmd || '', copyBtn);
  });

  getElement('command-bridge-search')?.addEventListener('input', renderCommandBridge);
  getElement('command-bridge-only-authorized')?.addEventListener('change', event => {
    commandCenterState.bridgeOnlyAuthorized = event.target.checked === true;
    renderCommandBridge();
  });
  getElement('command-bridge-save-btn')?.addEventListener('click', () => {
    saveCommandBridge().catch(error => webConsoleAlert(error.message));
  });
  getElement('command-bridge-list')?.addEventListener('change', event => {
    const row = event.target.closest?.('[data-bridge-id]');
    const id = row?.dataset?.bridgeId;
    const command = getBridgePayload().commands?.find(item => item.id === id);
    if (!command) return;
    if (event.target.classList.contains('command-bridge-command-toggle')) {
      command.authorized = event.target.checked === true;
      command.mode = command.mode || command.defaultMode || 'confirm';
      row.querySelector('.command-bridge-mode').disabled = !command.authorized || command.modeLocked === true;
    }
    if (event.target.classList.contains('command-bridge-mode')) {
      command.mode = event.target.value === 'direct' ? 'direct' : 'confirm';
    }
    const summary = getBridgePayload().summary || {};
    summary.authorized = getBridgePayload().commands.filter(item => item.authorized).length;
    summary.confirmationRequired = getBridgePayload().commands.filter(item => item.authorized && item.mode === 'confirm').length;
    renderBridgeSummary(getBridgePayload());
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const sizeSelect = getElement('command-center-page-size');
  if (sizeSelect) sizeSelect.value = String(commandCenterState.pageSize);
  const initialQuery = getInitialCommandQuery();
  const searchInput = getElement('command-center-search');
  if (initialQuery && searchInput) {
    searchInput.value = initialQuery;
  }
  switchTab(getInitialTab(), { updateUrl: false, scroll: false });
  bindEvents();
  refreshCommandCenter().catch(error => {
    document.body.innerHTML = `<pre>命令中心初始化失败：${escapeHtml(error.message)}</pre>`;
  });
});
