(() => {
// plugin-catalog.html 是纯跳转页：没有 #plugin-catalog-list 就直接跳到插件管理页的目录 Tab。
// 跳转放在这个外链脚本里而不是 HTML 内联 <script>：控制台 CSP 的 script-src 'self' 会拦掉内联脚本。
if (!document.getElementById('plugin-catalog-list')) {
  window.location.replace('/bot-plugins.html?tab=catalog');
  return;
}

const pluginCatalogState = {
  payload: null,
  selectedId: '',
  loading: false,
  installingIds: new Set(),
  taskPollers: new Map(),
  selectedInstallCatalogId: '',
  initialCatalogQuery: getInitialCatalogQuery(),
  tasks: [],
  lastAutoOpenedTaskKey: '',
};
const consoleUi = window.CrystelfUi || {};

function $(id) {
  return document.getElementById(id);
}

function getInitialCatalogQuery() {
  try {
    const params = new URLSearchParams(window.location.search);
    return String(params.get('catalog') || '').trim();
  } catch {
    return '';
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNumber(value, fallback = '0') {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return new Intl.NumberFormat('zh-CN', {
    maximumFractionDigits: Number.isInteger(number) ? 0 : 2,
  }).format(number);
}

function formatDurationMs(value = 0) {
  const ms = Math.max(0, Number(value || 0));
  if (!Number.isFinite(ms) || ms <= 0) return '0 秒';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const minuteRest = minutes % 60;
  return minuteRest ? `${hours} 小时 ${minuteRest} 分` : `${hours} 小时`;
}

function normalizeProgressPercent(value = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function formatTime(value) {
  if (!value) return '暂无';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function trimText(value = '', maxLength = 160) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

function clipText(value = '', maxLength = 160) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

function renderEmptyState(title, detail = '') {
  return consoleUi.renderEmptyState
    ? consoleUi.renderEmptyState(title, detail)
    : `<div class="list-item">${escapeHtml(title)}</div>`;
}

function createDebouncedTask(fn, delay = 140) {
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

function setContainerState(containerId, kind, title, detail = '') {
  if (consoleUi.setState) {
    consoleUi.setState(containerId, { kind, title, detail });
    return;
  }
  const target = $(containerId);
  if (target) {
    target.innerHTML = `<div class="list-item">${escapeHtml(title)}</div>`;
  }
}

function getRepoName(repo = '', fallback = '') {
  const raw = String(repo || '').trim();
  let text = raw;
  try {
    if (/^https?:\/\//i.test(raw)) {
      text = new URL(raw).pathname;
    }
  } catch {
    text = raw;
  }
  text = String(text || '').replace(/[?#].*$/g, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const last = text.split(/[/:]/).filter(Boolean).pop();
  return String(last || fallback || '').trim();
}

function normalizePluginDirectoryName(value = '', fallback = '') {
  for (const candidate of [value, fallback]) {
    const normalized = String(candidate || '')
      .trim()
      .replace(/\.git$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[._-]+|[._-]+$/g, '')
      .slice(0, 80);
    if (normalized && /[A-Za-z0-9]/.test(normalized)) {
      return normalized;
    }
  }
  return '';
}

function getCatalogDefaultDirectoryName(item = {}) {
  return normalizePluginDirectoryName(
    item.defaultDirectoryName || item.installState?.defaultDirectoryName || getRepoName(item.repo || ''),
    item.localState?.directoryName || item.id || item.name || '',
  );
}

function setStatus(text, tone = 'neutral') {
  const el = $('plugin-catalog-status');
  if (!el) return;
  el.textContent = text;
  el.className = tone === 'error' ? 'setting-error' : 'setting-help';
}

function isCatalogTabActive() {
  const panel = $('catalog-tab');
  if (!panel) return true;
  return !panel.classList.contains('hidden') && panel.style.display !== 'none';
}

function setMeta(text) {
  const value = String(text || '');
  const dedicated = $('plugin-catalog-meta');
  if (dedicated) {
    dedicated.textContent = value;
    dedicated.title = value;
  }
  if (isCatalogTabActive()) {
    const heroMeta = $('bot-plugins-meta');
    if (heroMeta) {
      heroMeta.textContent = value;
      heroMeta.title = value;
    }
  }
}

function syncCatalogHeroMeta() {
  const allItems = Array.isArray(pluginCatalogState.payload?.items) ? pluginCatalogState.payload.items : [];
  const total = allItems.length;
  const visible = pluginCatalogState.payload ? getFilteredItems().length : 0;
  setMeta(pluginCatalogState.payload
    ? `市场共 ${formatNumber(total)} 项 · 当前显示 ${formatNumber(visible)} 项`
    : '正在加载插件市场...');
}

function setInstallPanelVisible(visible) {
  $('plugin-catalog-install-panel')?.classList.toggle('hidden', !visible);
}

function setInstallHint(text) {
  const el = $('plugin-catalog-install-hint');
  if (el) el.textContent = text;
}

function getInstallDirectoryName() {
  const item = getSelectedCatalogItem();
  return normalizePluginDirectoryName(
    $('plugin-catalog-install-directory')?.value || '',
    getCatalogDefaultDirectoryName(item || {}),
  );
}

function getInstallDependencies() {
  return String($('plugin-catalog-install-deps')?.value || 'false').trim() === 'true';
}

function getSelectedCatalogItem() {
  const items = Array.isArray(pluginCatalogState.payload?.items) ? pluginCatalogState.payload.items : [];
  return items.find(entry => entry.id === pluginCatalogState.selectedId) || null;
}

function buildPluginInstallConfirmMessage(item = {}, options = {}) {
  const directoryName = options.directoryName || getCatalogDefaultDirectoryName(item) || '-';
  const targetDir = `plugins/${directoryName}`;
  const installDependencies = options.installDependencies === true;
  const precheck = options.precheck || {};
  const checks = Array.isArray(precheck.checks) ? precheck.checks : [];
  const lines = [
    '插件安装预检已完成。',
    `插件：${item.name || item.id || '-'}`,
    `仓库：${item.repo || '-'}`,
    `目标目录：${precheck.targetDir || targetDir}`,
    `克隆命令：git clone --depth=1 ${item.repo || '-'} ${targetDir}`,
  ];

  if (checks.length > 0) {
    lines.push('', '预检结果：');
    checks.forEach(check => {
      lines.push(`- ${check.ok ? '通过' : '失败'} ${check.label}${check.detail ? `：${check.detail}` : ''}`);
    });
  }

  lines.push(
    '',
    '安全确认：',
    '- 控制台不会删除 node_modules，不会清理已有插件目录。',
    '- 目标目录必须是 plugins 下的直接新目录，已存在会被后端拒绝。',
    '- 默认只克隆仓库；只有你开启“安装依赖”才会执行包管理器命令。',
    '- 依赖安装会在克隆完成后按 packageManager 和锁文件自动选择 pnpm/npm/yarn。',
  );

  if (installDependencies) {
    lines.push(
      '',
      '依赖安装已开启：',
      `- 将在 ${targetDir} 自动检测包管理器后执行 install --ignore-scripts`,
      '- 该命令可能修改新插件目录内的锁文件和 node_modules。',
    );
  } else {
    lines.push('', '依赖安装：关闭，本次不会执行 npm install。');
  }

  lines.push('', '确认创建插件安装任务？');
  return lines.join('\n');
}

function syncInstallSelection(item = null) {
  if (!item || !item.id) {
    pluginCatalogState.selectedInstallCatalogId = '';
    setInstallDefaults(null);
    setInstallPanelState(null);
    return;
  }
  if (pluginCatalogState.selectedInstallCatalogId !== item.id) {
    pluginCatalogState.selectedInstallCatalogId = item.id || '';
    setInstallDefaults(item);
  }
  setInstallPanelState(item);
}

function setInstallDefaults(item = null) {
  const directoryInput = $('plugin-catalog-install-directory');
  const depsSelect = $('plugin-catalog-install-deps');
  if (directoryInput) {
    directoryInput.value = item ? getCatalogDefaultDirectoryName(item) : '';
  }
  if (depsSelect) {
    depsSelect.value = 'false';
  }
}

function setInstallDefaultsFromTask(task = {}, item = null) {
  const directoryInput = $('plugin-catalog-install-directory');
  const depsSelect = $('plugin-catalog-install-deps');
  if (directoryInput) {
    directoryInput.value = normalizePluginDirectoryName(task.directoryName, getCatalogDefaultDirectoryName(item || {}));
  }
  if (depsSelect) {
    depsSelect.value = task.installDependencies === false ? 'false' : 'true';
  }
}

function setInstallPanelState(item = null) {
  const panel = $('plugin-catalog-install-panel');
  const installButton = $('plugin-catalog-install-btn');
  const resetButton = $('plugin-catalog-install-reset-btn');
  if (!panel || !installButton || !resetButton) return;

  const visible = Boolean(item && item.id);
  panel.classList.toggle('hidden', !visible);
  if (!visible) {
    installButton.disabled = true;
    installButton.textContent = '安装当前插件';
    resetButton.disabled = true;
    setInstallHint('先从市场选择要安装的插件，再确认目标目录。');
    updateCatalogFloatingBar();
    return;
  }

  const local = item.localState || {};
  const supported = item.installState?.supported === true;
  const running = pluginCatalogState.installingIds.has(item.id);
  const canInstall = supported && !local.installed && !running;
  installButton.disabled = !canInstall;
  installButton.textContent = local.installed
    ? '已安装'
    : running
      ? '安装中...'
      : supported
        ? '安装当前插件'
        : '无法自动安装';
  resetButton.disabled = running;
  if (local.installed) {
    setInstallHint('该插件已安装。若要重新安装，请先删除本地目录。');
  } else if (running) {
    setInstallHint('该插件安装任务正在执行中。');
  } else if (supported) {
    const directoryName = getInstallDirectoryName() || getCatalogDefaultDirectoryName(item) || '-';
    setInstallHint(`将安装到 plugins/${directoryName}。`);
  } else {
    setInstallHint('该市场条目缺少仓库地址，无法自动安装。');
  }
  updateCatalogFloatingBar();
}

function setRefreshState(loading) {
  pluginCatalogState.loading = loading;
  const button = $('plugin-catalog-refresh-btn');
  if (!button) return;
  button.disabled = loading;
  button.textContent = loading ? '刷新中' : '刷新';
}

async function fetchJson(url, options = {}) {
  if (window.CrystelfRequest?.fetchJson) {
    return await window.CrystelfRequest.fetchJson(url, options);
  }
  const response = await fetch(url, { cache: 'no-store', ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    throw new Error(data.error || `${url} -> ${response.status}`);
  }
  return data;
}

async function postJson(url, body = {}) {
  if (window.CrystelfRequest?.postJson) {
    return await window.CrystelfRequest.postJson(url, body);
  }
  const headers = { 'Content-Type': 'application/json' };
  if (window.CrystelfAuth?.getCsrfToken) {
    headers['X-Crystelf-CSRF'] = window.CrystelfAuth.getCsrfToken();
  }
  return fetchJson(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function getSearchQuery() {
  return String($('plugin-catalog-search')?.value || $('plugin-catalog-list-search')?.value || '').trim().toLowerCase();
}

function syncSearchInputs(sourceId = '') {
  const source = sourceId ? $(sourceId) : null;
  const value = source ? String(source.value || '') : String($('plugin-catalog-search')?.value || $('plugin-catalog-list-search')?.value || '');
  ['plugin-catalog-search', 'plugin-catalog-list-search'].forEach(id => {
    const input = $(id);
    if (input && input !== source) input.value = value;
  });
}

function applyInitialCatalogSearch() {
  const query = pluginCatalogState.initialCatalogQuery;
  if (!query) return;
  const searchInput = $('plugin-catalog-search');
  const listSearchInput = $('plugin-catalog-list-search');
  if (searchInput && !searchInput.value) searchInput.value = query;
  if (listSearchInput && !listSearchInput.value) listSearchInput.value = query;
}

function getCategoryFilter() {
  return String($('plugin-catalog-category-filter')?.value || 'all').trim();
}

function getStateFilter() {
  return String($('plugin-catalog-state-filter')?.value || 'all').trim();
}

function getTaskStatusLabel(status = '') {
  if (status === 'pending') return '排队中';
  if (status === 'running') return '安装中';
  if (status === 'success') return '成功';
  if (status === 'error') return '失败';
  if (status === 'cancelled') return '已取消';
  return status || '未知';
}

function getTaskTone(status = '') {
  if (status === 'success') return 'success';
  if (status === 'error') return 'error';
  if (status === 'cancelled') return 'error';
  if (status === 'running' || status === 'pending') return 'neutral';
  return 'neutral';
}

function isTaskActive(task = {}) {
  return task.status === 'pending' || task.status === 'running';
}

function getTaskStepStatusLabel(status = '') {
  if (status === 'pending') return '等待执行';
  if (status === 'running') return '执行中';
  if (status === 'success') return '成功';
  if (status === 'error') return '失败';
  if (status === 'skipped') return '已跳过';
  return status || '未知';
}

function getTaskStepTone(status = '') {
  if (status === 'success') return 'success';
  if (status === 'error') return 'error';
  return 'neutral';
}

function renderTaskStep(step = {}) {
  const status = String(step.status || '').trim();
  const tone = getTaskStepTone(status);
  const meta = [
    step.startedAt ? `开始 ${formatTime(step.startedAt)}` : '',
    step.finishedAt ? `结束 ${formatTime(step.finishedAt)}` : '',
    step.exitCode !== null && step.exitCode !== undefined ? `退出码 ${step.exitCode}` : '',
  ].filter(Boolean);
  return `
    <div class="plugin-catalog-task-step tone-${tone}">
      <div class="plugin-catalog-task-step-head">
        <strong>${escapeHtml(step.label || step.key || '任务步骤')}</strong>
        <span class="detail-tag tone-${tone}">${escapeHtml(getTaskStepStatusLabel(status))}</span>
      </div>
      ${step.message ? `<div class="plugin-catalog-task-step-message">${escapeHtml(trimText(step.message, 220))}</div>` : ''}
      ${step.command?.length ? `<div class="plugin-catalog-task-step-command">${escapeHtml(step.command.join(' '))}</div>` : ''}
      ${meta.length > 0 ? `<div class="plugin-catalog-task-step-meta">${escapeHtml(meta.join(' · '))}</div>` : ''}
    </div>
  `;
}

function renderTaskSteps(task = {}) {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  if (steps.length <= 0) return '';
  return `<div class="plugin-catalog-task-steps">${steps.map(step => renderTaskStep(step)).join('')}</div>`;
}

function renderTaskProgress(task = {}) {
  const percent = normalizeProgressPercent(task.progressPercent);
  const label = task.progressLabel || task.stage || getTaskStatusLabel(task.status);
  const elapsed = Number(task.elapsedMs || 0) > 0 ? ` · 耗时 ${formatDurationMs(task.elapsedMs)}` : '';
  const latest = task.latestOutputAt ? ` · 最近输出 ${formatTime(task.latestOutputAt)}` : '';
  return `
    <div class="plugin-catalog-task-progress" aria-label="插件安装进度 ${escapeHtml(percent)}%">
      <div class="plugin-catalog-task-progress-head">
        <span>${escapeHtml(label || '等待执行')}</span>
        <strong>${escapeHtml(percent)}%</strong>
      </div>
      <div class="plugin-catalog-task-progress-track"><span style="width: ${escapeHtml(percent)}%"></span></div>
      <div class="plugin-catalog-task-progress-meta">${escapeHtml(`${getTaskStatusLabel(task.status)}${elapsed}${latest}`)}</div>
    </div>
  `;
}

function renderTaskEvents(task = {}) {
  const events = Array.isArray(task.events) ? task.events.slice(-12) : [];
  if (events.length <= 0) return '';
  return `
    <details class="plugin-catalog-task-events"${isTaskActive(task) || task.status === 'error' ? ' open' : ''}>
      <summary>任务时间线</summary>
      <div class="plugin-catalog-task-event-list">
        ${events.map(event => `
          <div class="plugin-catalog-task-event tone-${event.level === 'error' ? 'error' : 'neutral'}">
            <span>${escapeHtml(formatTime(event.time))}</span>
            <strong>${escapeHtml(event.stage || '-')}</strong>
            <div>${escapeHtml(event.message || '-')}</div>
          </div>
        `).join('')}
      </div>
    </details>
  `;
}

function renderTaskOutputEvents(task = {}) {
  const outputEvents = Array.isArray(task.outputEvents) ? task.outputEvents.slice(-24) : [];
  if (outputEvents.length <= 0) return '';
  return `
    <details class="plugin-catalog-task-output"${isTaskActive(task) || task.status === 'error' ? ' open' : ''}>
      <summary>实时输出</summary>
      <div class="plugin-catalog-task-output-list">
        ${outputEvents.map(event => `
          <div class="plugin-catalog-task-output-item tone-${event.stream === 'stderr' ? 'error' : 'neutral'}">
            <span>${escapeHtml(formatTime(event.time))}</span>
            <strong>${escapeHtml(event.stream || 'stdout')}</strong>
            <em>${escapeHtml(event.process || event.stage || '-')}</em>
            <pre>${escapeHtml(event.text || '')}</pre>
          </div>
        `).join('')}
      </div>
    </details>
  `;
}

function renderTaskResidue(task = {}) {
  const residue = task.residue || {};
  if (residue.exists !== true) return '';
  const pathText = residue.path || task.targetDir || '';
  return `
    <div class="plugin-catalog-task-residue">
      <strong>发现可能残留的插件目录</strong>
      <span>${escapeHtml(residue.reason || '任务未成功完成，请手动检查该目录。')}</span>
      <div class="plugin-catalog-task-residue-actions">
        <code>${escapeHtml(pathText || '-')}</code>
        ${pathText ? `<a class="mini-btn" href="/file-browser.html?path=${encodeURIComponent(pathText)}">打开目录</a>` : ''}
      </div>
    </div>
  `;
}

function getItemTone(item = {}) {
  if (item.localState?.installed) return 'success';
  if (!item.installState?.supported) return 'neutral';
  return 'neutral';
}

function getItemStateLabel(item = {}) {
  if (item.localState?.installed) return '已安装';
  if (item.installState?.supported) return '未安装';
  return '仅查看';
}

function getFilteredItems() {
  const items = Array.isArray(pluginCatalogState.payload?.items)
    ? pluginCatalogState.payload.items
    : [];
  const query = getSearchQuery();
  const category = getCategoryFilter();
  const state = getStateFilter();
  return items.filter(item => {
    if (category !== 'all' && item.category !== category) return false;
    if (state === 'installed' && item.localState?.installed !== true) return false;
    if (state === 'not-installed' && item.localState?.installed === true) return false;
    if (state === 'installable' && item.installState?.supported !== true) return false;
    if (!query) return true;
    return [
      item.id,
      item.name,
      item.category,
      item.description,
      item.repo,
      item.sourceUrl,
      item.readmeUrl,
      item.defaultDirectoryName,
      item.installState?.defaultDirectoryName,
      item.localState?.directoryName,
      item.localState?.relativePath,
      ...(Array.isArray(item.tags) ? item.tags : []),
    ].some(value => String(value || '').toLowerCase().includes(query));
  });
}

function isInitialCatalogMatch(item = {}, query = '') {
  const normalized = String(query || '').trim().toLowerCase();
  if (!normalized) return false;
  return [
    item.id,
    item.name,
    item.defaultDirectoryName,
    item.installState?.defaultDirectoryName,
    item.localState?.directoryName,
    item.localState?.relativePath,
  ].some(value => String(value || '').trim().toLowerCase() === normalized);
}

function renderSummary(payload) {
  const summary = payload?.summary || {};
  const source = payload?.sourceState || {};
  const total = Number(summary.total || 0);
  const remoteCount = Number(source.remoteCount || 0);
  const totalNote = source.remoteLoaded && total > remoteCount
    ? `远程索引 ${remoteCount} 项 + 内置/自定义补充，去重后共 ${total} 项市场条目（非文件夹数）`
    : `当前合并去重后的市场条目数量（远程索引 ${remoteCount} 项，非本地文件夹数）`;
  const cards = [
    ['市场条目', total, totalNote],
    ['已安装匹配', summary.installed, '市场条目中已匹配本地 plugins 目录的数量（非本地目录总数）'],
    ['可自动安装', summary.installable, '带有效仓库地址、支持一键创建安装任务的市场条目'],
    ['分类数量', summary.categories, '当前市场条目覆盖的分类总数'],
  ];
  const target = $('plugin-catalog-summary');
  if (!target) return;
  target.innerHTML = cards.map(([label, value, note]) => `
    <div class="card bot-plugin-summary-card plugin-catalog-kpi-item" title="${escapeHtml(note)}" aria-label="${escapeHtml(`${label} ${value || 0}，${note}`)}">
      <h3>${escapeHtml(label)}</h3>
      <div class="value">${escapeHtml(formatNumber(value || 0))}</div>
      <div class="setting-help">${escapeHtml(note)}</div>
    </div>
  `).join('');
}

function renderCategoryFilter(payload) {
  const select = $('plugin-catalog-category-filter');
  if (!select) return;
  const current = select.value || 'all';
  const categories = Array.isArray(payload?.categories) ? payload.categories : [];
  select.innerHTML = [
    '<option value="all">全部分类</option>',
    ...categories.map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`),
  ].join('');
  select.value = categories.includes(current) ? current : 'all';
}

function renderItemCard(item) {
  const selected = Boolean(pluginCatalogState.selectedId) && String(item.id || '') === String(pluginCatalogState.selectedId);
  const tone = getItemTone(item);
  const taskRunning = pluginCatalogState.installingIds.has(item.id);
  const localInstalled = item.localState?.installed === true;
  const supported = item.installState?.supported === true;
  const defaultDir = getCatalogDefaultDirectoryName(item) || item.id || '';
  const installButton = localInstalled
    ? '<button type="button" class="mini-btn plugin-catalog-card-install-btn" disabled>已安装</button>'
    : supported
      ? `<button type="button" class="mini-btn plugin-catalog-card-install-btn" data-catalog-install-id="${escapeHtml(item.id || '')}" data-action="install-catalog-item" title="选择安装 ${escapeHtml(item.name || item.id || '')}"${taskRunning ? ' disabled' : ''}>${taskRunning ? '任务中' : '安装'}</button>`
      : '<button type="button" class="mini-btn plugin-catalog-card-install-btn" disabled title="缺少仓库地址，无法自动安装">仅查看</button>';
  return `
    <article
      class="list-item bot-plugin-card plugin-catalog-card tone-${tone}${selected ? ' is-selected' : ''}"
      data-catalog-id="${escapeHtml(item.id || '')}"
      tabindex="0"
      aria-label="${escapeHtml(item.name || item.id || '市场插件')}"
    >
      <div class="bot-plugin-card-head">
        <div class="plugin-catalog-card-title">
          <h3>${escapeHtml(item.name || '-')}</h3>
          <div class="bot-plugin-card-path" title="${escapeHtml(item.repo || item.sourceUrl || '')}">${escapeHtml(item.repo || item.sourceUrl || '-')}</div>
        </div>
        <div class="detail-tags">
          <span class="detail-tag">${escapeHtml(item.category || '未分类')}</span>
          <span class="detail-tag tone-${localInstalled ? 'success' : 'neutral'}">${escapeHtml(getItemStateLabel(item))}</span>
          ${taskRunning ? '<span class="detail-tag">任务中</span>' : ''}
        </div>
      </div>
      <div class="bot-plugin-card-desc">${escapeHtml(trimText(item.description || '暂无简介', 120))}</div>
      <div class="plugin-catalog-card-footer">
        <span class="plugin-catalog-card-dir" title="默认目标目录：plugins/${escapeHtml(defaultDir)}">目录：${escapeHtml(defaultDir || '-')}</span>
        ${installButton}
      </div>
    </article>
  `;
}

function selectCatalogItem(catalogId = '', options = {}) {
  const id = String(catalogId || '').trim();
  const items = Array.isArray(pluginCatalogState.payload?.items) ? pluginCatalogState.payload.items : [];
  const item = items.find(entry => entry.id === id) || null;
  if (!item) return;
  pluginCatalogState.selectedId = item.id;
  scheduleCatalogListRender.cancel?.();
  renderList();
  updateCatalogFloatingBar();
}

function clearCatalogSelection() {
  pluginCatalogState.selectedId = '';
  pluginCatalogState.selectedInstallCatalogId = '';
  setInstallDefaults(null);
  scheduleCatalogListRender.cancel?.();
  if (pluginCatalogState.payload) {
    renderList();
  } else {
    syncInstallSelection(null);
  }
  updateCatalogFloatingBar();
}

function renderList() {
  const target = $('plugin-catalog-list');
  const meta = $('plugin-catalog-list-meta');
  if (!target || !meta) return;
  const items = getFilteredItems();
  const allItems = Array.isArray(pluginCatalogState.payload?.items) ? pluginCatalogState.payload.items : [];
  const total = allItems.length;
  if (pluginCatalogState.initialCatalogQuery) {
    const matched = items.find(item => isInitialCatalogMatch(item, pluginCatalogState.initialCatalogQuery));
    if (matched?.id) pluginCatalogState.selectedId = matched.id;
    pluginCatalogState.initialCatalogQuery = '';
  }
  // 不默认选中第一项：只有用户明确点击卡片/「安装」或带 ?catalog= 精确参数时才产生选中项。
  if (pluginCatalogState.selectedId && !allItems.some(item => item.id === pluginCatalogState.selectedId)) {
    pluginCatalogState.selectedId = '';
  }
  meta.textContent = `当前显示 ${formatNumber(items.length)} 项 · 市场共 ${formatNumber(total)} 项`;
  target.innerHTML = items.length > 0
    ? items.map(item => renderItemCard(item)).join('')
    : renderEmptyState('没有匹配的市场插件', '可以重置筛选，或调整插件名、分类、安装状态等条件。');
  renderDetail();
  syncCatalogHeroMeta();
}

const scheduleCatalogListRender = createDebouncedTask(() => {
  renderList();
}, 140);

function renderKv(label, value) {
  return `
    <div class="kv-item">
      <div class="kv-label">${escapeHtml(label)}</div>
      <div class="kv-value">${escapeHtml(value || '-')}</div>
    </div>
  `;
}

function renderDetail() {
  const target = $('plugin-catalog-detail');
  if (!target) return;
  const item = getSelectedCatalogItem();
  if (!item) {
    target.innerHTML = renderEmptyState('选择市场插件查看详情', '点击左侧市场卡片查看仓库、依赖与安装信息；点击「安装」按钮可将插件加入安装准备。');
    syncInstallSelection(null);
    return;
  }

  syncInstallSelection(item);

  const local = item.localState || {};
  const install = item.installState || {};
  const deps = item.dependencySummary || {};
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const installTarget = getInstallDirectoryName() || getCatalogDefaultDirectoryName(item);

  target.innerHTML = `
    <div class="bot-plugin-detail plugin-catalog-detail">
      <div class="bot-plugin-detail-head">
        <div>
          <h3>${escapeHtml(item.name || '-')}</h3>
          <div class="setting-help">${escapeHtml(item.description || '暂无简介')}</div>
        </div>
        <div class="detail-tags">
          <span class="detail-tag">${escapeHtml(item.category || '未分类')}</span>
          <span class="detail-tag tone-${local.installed ? 'success' : 'neutral'}">${escapeHtml(getItemStateLabel(item))}</span>
        </div>
      </div>

      ${install.reason ? `<div class="setting-help">${escapeHtml(install.reason)}</div>` : ''}
      <div class="setting-help">目标目录：${escapeHtml(installTarget || '-')}，依赖安装：${escapeHtml(getInstallDependencies() ? '开启' : '关闭')}</div>
      <div class="actions bot-plugin-detail-actions">
        ${item.repo ? `<a class="link-btn" href="${escapeHtml(item.repo)}" target="_blank" rel="noopener">打开仓库</a>` : ''}
        ${item.readmeUrl ? `<a class="link-btn" href="${escapeHtml(item.readmeUrl)}" target="_blank" rel="noopener">README</a>` : ''}
        ${local.relativePath ? `<a class="link-btn" href="/file-browser.html?path=${encodeURIComponent(local.relativePath)}">打开本地位置</a>` : ''}
      </div>

      <div class="kv-grid bot-plugin-detail-grid">
        ${renderKv('市场条目 ID', item.id)}
        ${renderKv('仓库', item.repo)}
        ${renderKv('来源', item.sourceUrl)}
        ${renderKv('安装方式', item.installType)}
        ${renderKv('标签', tags.length > 0 ? tags.join(' / ') : '-')}
        ${renderKv('本地目录', local.relativePath || '未安装')}
        ${renderKv('本地版本', local.version || '未声明')}
        ${renderKv('Git 状态', local.gitStatus || '-')}
        ${renderKv('依赖问题', deps ? `${formatNumber(deps.problemCount || 0)} / ${formatNumber(deps.total || 0)}` : '-')}
        ${renderKv('可修复依赖', deps ? formatNumber(deps.installableCount || 0) : '-')}
      </div>
    </div>
  `;
}

function renderTasks(tasks = []) {
  const meta = $('plugin-catalog-task-meta');
  const list = $('plugin-catalog-task-list');
  if (!meta || !list) return;
  pluginCatalogState.tasks = Array.isArray(tasks) ? tasks : [];
  const activeTasks = pluginCatalogState.tasks.filter(isTaskActive);
  meta.textContent = activeTasks.length > 0
    ? `当前 ${formatNumber(activeTasks.length)} 个插件安装任务进行中`
    : '当前无进行中的插件安装任务。';

  const badge = $('plugin-catalog-active-task-badge');
  if (badge) {
    badge.textContent = formatNumber(activeTasks.length);
    badge.classList.toggle('hidden', activeTasks.length === 0);
    badge.hidden = activeTasks.length === 0;
  }
  const details = $('plugin-catalog-task-details');
  if (details) {
    const activeKey = activeTasks.map(task => task.id || task.catalogId || '').join('|');
    if (activeTasks.length > 0 && activeKey !== pluginCatalogState.lastAutoOpenedTaskKey) {
      details.open = true;
      pluginCatalogState.lastAutoOpenedTaskKey = activeKey;
    } else if (activeTasks.length === 0) {
      pluginCatalogState.lastAutoOpenedTaskKey = '';
    }
  }

  list.innerHTML = pluginCatalogState.tasks.length > 0
    ? pluginCatalogState.tasks.map(task => `
      <div class="list-item tone-${getTaskTone(task.status)} plugin-catalog-task-card">
        <div class="bot-plugin-card-head">
          <div>
            <h3>${escapeHtml(task.pluginName || task.catalogId || '-')}</h3>
            <div class="bot-plugin-card-path">${escapeHtml(task.targetDir || '-')}</div>
          </div>
          <div class="detail-tags">
            <span class="detail-tag tone-${getTaskTone(task.status)}">${escapeHtml(getTaskStatusLabel(task.status))}</span>
            ${task.timedOut ? '<span class="detail-tag">超时</span>' : ''}
          </div>
        </div>
        <div class="plugin-catalog-task-meta-line">
          阶段：${escapeHtml(task.stage || '-')} · 依赖：${escapeHtml(task.installDependencies ? '开启' : '关闭')}
          ${task.packageManager ? ` · 包管理器：${escapeHtml(task.packageManager)}` : ''}
          ${Array.isArray(task.packageManagerCandidates) && task.packageManagerCandidates.length > 0 ? ` · 候选：${escapeHtml(task.packageManagerCandidates.join(' / '))}` : ''}
        </div>
        ${renderTaskProgress(task)}
        ${renderTaskSteps(task)}
        ${renderTaskEvents(task)}
        ${renderTaskOutputEvents(task)}
        ${renderTaskResidue(task)}
        ${task.command?.length ? `<div class="plugin-catalog-task-command">${escapeHtml(task.command.join(' '))}</div>` : ''}
        ${task.error ? `<div class="setting-error">${escapeHtml(trimText(task.error, 220))}</div>` : ''}
        <div class="plugin-catalog-task-log">
        ${task.stdoutTail ? `<div class="plugin-catalog-task-log-block"><span>stdout</span><pre>${escapeHtml(clipText(task.stdoutTail, 800))}</pre></div>` : ''}
        ${task.stderrTail ? `<div class="plugin-catalog-task-log-block"><span>stderr</span><pre>${escapeHtml(clipText(task.stderrTail, 800))}</pre></div>` : ''}
        </div>
        <div class="plugin-catalog-task-actions actions">
          <small>创建：${escapeHtml(formatTime(task.createdAt))}${task.finishedAt ? ` · 完成：${escapeHtml(formatTime(task.finishedAt))}` : ''}</small>
          ${isTaskActive(task) ? `<button type="button" class="mini-btn danger" data-plugin-catalog-cancel="${escapeHtml(task.id)}">取消</button>` : ''}
          ${task.status === 'error' && task.catalogId ? `<button type="button" class="mini-btn" data-plugin-catalog-retry="${escapeHtml(task.catalogId)}">重试</button>` : ''}
        </div>
      </div>
    `).join('')
    : renderEmptyState('暂无插件安装任务', '从插件市场选择插件并确认安装后，执行进度和最近日志会显示在这里。');
}

function renderPayload(payload) {
  pluginCatalogState.payload = payload;
  renderSummary(payload);
  renderCategoryFilter(payload);
  renderList();
  syncCatalogHeroMeta();
}

async function refreshTasks() {
  try {
    const payload = await fetchJson('/api/plugin-catalog/install-tasks?limit=12');
    const tasks = Array.isArray(payload?.tasks) ? payload.tasks : [];
    pluginCatalogState.tasks = tasks;
    pluginCatalogState.installingIds = new Set(
      tasks
        .filter(isTaskActive)
        .map(task => task.catalogId)
        .filter(Boolean)
    );
    renderTasks(tasks);
    renderList();
  } catch {
    pluginCatalogState.installingIds = new Set();
    renderTasks([]);
  }
}

function pollTask(taskId = '') {
  if (!taskId || pluginCatalogState.taskPollers.has(taskId)) return;
  const poller = setInterval(async () => {
    try {
      const payload = await fetchJson(`/api/plugin-catalog/install-status?taskId=${encodeURIComponent(taskId)}`);
      const task = payload?.task || {};
      if (task.status === 'success' || task.status === 'error') {
        clearInterval(poller);
        pluginCatalogState.taskPollers.delete(taskId);
        await refreshTasks();
        await refreshCatalog();
      } else {
        await refreshTasks();
      }
    } catch {
      clearInterval(poller);
      pluginCatalogState.taskPollers.delete(taskId);
      await refreshTasks();
    }
  }, 1000);
  pluginCatalogState.taskPollers.set(taskId, poller);
}

async function installCatalogItem(catalogId = '') {
  if (!catalogId) return;
  const item = (pluginCatalogState.payload?.items || []).find(entry => entry.id === catalogId);
  if (!item || item.localState?.installed || !item.installState?.supported) return;
  setStatus(`正在创建安装任务：${item.name || catalogId}`, 'neutral');
  try {
    const directoryName = getInstallDirectoryName() || getCatalogDefaultDirectoryName(item);
    const installDependencies = getInstallDependencies();
    const precheck = await postJson('/api/plugin-catalog/install-precheck', {
      catalogId,
      directoryName,
      installDependencies,
    });
    if (precheck?.ok === false) {
      const failedChecks = Array.isArray(precheck.checks) ? precheck.checks.filter(check => check.ok !== true) : [];
      setStatus(`插件安装预检未通过：${failedChecks.map(check => check.label).join('、') || '存在风险项'}`, 'error');
      return;
    }
    const confirmed = await webConsoleConfirm(buildPluginInstallConfirmMessage(item, {
      directoryName,
      installDependencies,
      precheck,
    }), {
      title: '确认安装插件',
      confirmText: '确认安装',
      cancelText: '取消',
    });
    if (!confirmed) {
      setStatus('已取消插件安装，未创建任务。', 'neutral');
      return;
    }

    const payload = await postJson('/api/plugin-catalog/install', {
      catalogId,
      directoryName,
      installDependencies,
      confirmed: true,
    });
    const task = payload?.task || {};
    if (task.catalogId) pluginCatalogState.installingIds.add(task.catalogId);
    setStatus(`插件安装任务已创建：${item.name || catalogId}`, 'neutral');
    syncInstallSelection(item);
    renderList();
    await refreshTasks();
    pollTask(task.id);
  } catch (error) {
    setStatus(`插件安装任务创建失败：${error.message}`, 'error');
  }
}

async function cancelInstallTask(taskId = '') {
  if (!taskId) return;
  const confirmed = await webConsoleConfirm('确认取消该插件安装任务？\n\n控制台只会终止当前安装进程，不会删除已经创建的目录或依赖文件。', {
    title: '取消插件安装',
    confirmText: '确认取消',
    cancelText: '返回',
  });
  if (!confirmed) return;
  try {
    await postJson('/api/plugin-catalog/install-cancel', { taskId });
    setStatus('已请求取消插件安装任务。', 'neutral');
    await refreshTasks();
  } catch (error) {
    setStatus(`取消插件安装失败：${error.message}`, 'error');
  }
}

async function refreshCatalog() {
  if (pluginCatalogState.loading) return;
  setRefreshState(true);
  setStatus('正在加载插件市场...', 'neutral');
  setContainerState('plugin-catalog-list', 'loading', '正在读取插件市场...', '市场数据返回后会自动更新列表。');
  setContainerState('plugin-catalog-detail', 'loading', '正在等待市场数据...', '选择市场插件后会显示安装详情。');
  try {
    const payload = await fetchJson('/api/plugin-catalog');
    renderPayload(payload);
    const source = payload?.sourceState || {};
    const sourceDetail = source.remoteLoaded
      ? `远程索引已加载 ${formatNumber(source.remoteCount || 0)} 项`
      : source.remoteError
        ? `远程索引不可用，当前使用内置与本地补充条目：${source.remoteError}`
        : '当前使用内置与本地补充条目';
    const summaryText = `远程索引 ${formatNumber(source.remoteCount || 0)} 项已加载`;
    setStatus(source.remoteLoaded ? summaryText : sourceDetail, source.remoteError && !source.remoteLoaded ? 'error' : 'neutral');
    const statusEl = $('plugin-catalog-status');
    if (statusEl) {
      statusEl.title = `最近更新：${formatTime(payload.generatedAt)} · ${sourceDetail}`;
    }
  } catch (error) {
    setMeta('插件市场加载失败');
    setStatus(`插件市场加载失败：${error.message}`, 'error');
    setContainerState('plugin-catalog-list', 'error', '插件市场加载失败', error.message);
    setContainerState('plugin-catalog-detail', 'error', '插件市场详情暂时不可用', error.message);
  } finally {
    setRefreshState(false);
  }
}

function bindEvents() {
  $('plugin-catalog-refresh-btn')?.addEventListener('click', () => {
    refreshCatalog();
    refreshTasks();
  });
  $('plugin-catalog-search')?.addEventListener('input', () => {
    syncSearchInputs('plugin-catalog-search');
    scheduleCatalogListRender();
  });
  $('plugin-catalog-list-search')?.addEventListener('input', () => {
    syncSearchInputs('plugin-catalog-list-search');
    scheduleCatalogListRender();
  });
  $('plugin-catalog-category-filter')?.addEventListener('change', () => {
    scheduleCatalogListRender.cancel?.();
    renderList();
  });
  $('plugin-catalog-state-filter')?.addEventListener('change', () => {
    scheduleCatalogListRender.cancel?.();
    renderList();
  });
  $('plugin-catalog-clear-filter-btn')?.addEventListener('click', () => {
    if ($('plugin-catalog-search')) $('plugin-catalog-search').value = '';
    if ($('plugin-catalog-list-search')) $('plugin-catalog-list-search').value = '';
    if ($('plugin-catalog-category-filter')) $('plugin-catalog-category-filter').value = 'all';
    if ($('plugin-catalog-state-filter')) $('plugin-catalog-state-filter').value = 'all';
    scheduleCatalogListRender.cancel?.();
    renderList();
  });
  $('plugin-catalog-list-clear-btn')?.addEventListener('click', () => {
    if ($('plugin-catalog-search')) $('plugin-catalog-search').value = '';
    if ($('plugin-catalog-list-search')) $('plugin-catalog-list-search').value = '';
    scheduleCatalogListRender.cancel?.();
    renderList();
  });
  $('plugin-catalog-install-directory')?.addEventListener('input', () => {
    const item = getSelectedCatalogItem();
    if (item) setInstallPanelState(item);
  });
  $('plugin-catalog-install-deps')?.addEventListener('change', () => {
    const item = getSelectedCatalogItem();
    if (item) setInstallPanelState(item);
  });
  $('plugin-catalog-install-btn')?.addEventListener('click', () => {
    const item = getSelectedCatalogItem();
    if (item) installCatalogItem(item.id);
  });
  $('plugin-catalog-install-reset-btn')?.addEventListener('click', () => {
    const item = getSelectedCatalogItem();
    if (!item) return;
    setInstallDefaults(item);
    setInstallPanelState(item);
  });
  $('plugin-catalog-list')?.addEventListener('click', event => {
    const installButton = event.target.closest('[data-catalog-install-id]');
    if (installButton) {
      event.preventDefault();
      if (installButton.disabled) return;
      selectCatalogItem(installButton.dataset.catalogInstallId || '', { forInstall: true });
      return;
    }
    const card = event.target.closest('[data-catalog-id]');
    if (!card) return;
    selectCatalogItem(card.dataset.catalogId || '', { forInstall: false });
  });
  $('plugin-catalog-list')?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest('.plugin-catalog-card[data-catalog-id]');
    if (!card || event.target !== card) return;
    event.preventDefault();
    selectCatalogItem(card.dataset.catalogId || '', { forInstall: false });
  });
  $('plugin-catalog-task-list')?.addEventListener('click', event => {
    const cancelButton = event.target.closest('[data-plugin-catalog-cancel]');
    if (cancelButton) {
      cancelInstallTask(cancelButton.dataset.pluginCatalogCancel || '');
      return;
    }
    const button = event.target.closest('[data-plugin-catalog-retry]');
    if (!button) return;
    const catalogId = button.dataset.pluginCatalogRetry || '';
    const task = (pluginCatalogState.tasks || []).find(entry => entry.catalogId === catalogId && entry.status === 'error') || null;
    const item = (pluginCatalogState.payload?.items || []).find(entry => entry.id === catalogId) || null;
    if (task) setInstallDefaultsFromTask(task, item);
    if (item) {
      pluginCatalogState.selectedInstallCatalogId = item.id || '';
    }
    installCatalogItem(catalogId);
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  applyInitialCatalogSearch();
  refreshCatalog();
  refreshTasks();
});

window.CrystelfPluginCatalog = {
  refreshCatalog,
  refreshTasks,
  installCatalogItem,
  cancelInstallTask,
  syncFloatingBar: updateCatalogFloatingBar,
  syncMeta: syncCatalogHeroMeta,
};

// ── 悬浮安装条：仅在用户明确选中可安装插件后出现；关闭即清空选中并恢复底部间距 ──
let catalogFloatingBar = null;

function ensureCatalogFloatingBar() {
  if (catalogFloatingBar) return catalogFloatingBar;
  const bar = document.createElement('div');
  bar.className = 'plugin-catalog-floating-bar hidden';
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', '当前准备安装的插件');
  bar.innerHTML = `
    <div class="plugin-catalog-floating-info">
      <span class="plugin-catalog-floating-eyebrow">准备安装：</span>
      <strong class="plugin-catalog-floating-name">-</strong>
    </div>
    <div class="plugin-catalog-floating-sub">
      <label class="plugin-catalog-floating-dir-label">目录</label>
      <input type="text" class="plugin-catalog-floating-dir" placeholder="目标目录名" aria-label="安装目标目录名" />
    </div>
    <button type="button" class="plugin-catalog-floating-install">安装</button>
    <button type="button" class="plugin-catalog-floating-close" title="取消选择并关闭" aria-label="关闭安装浮条">×</button>
  `;
  document.body.appendChild(bar);
  catalogFloatingBar = bar;

  const dirInput = bar.querySelector('.plugin-catalog-floating-dir');
  dirInput?.addEventListener('input', () => {
    const item = getSelectedCatalogItem();
    const topInput = $('plugin-catalog-install-directory');
    if (topInput && topInput.value !== dirInput.value) {
      topInput.value = dirInput.value;
    }
    if (item) setInstallPanelState(item);
  });
  bar.querySelector('.plugin-catalog-floating-install')?.addEventListener('click', () => {
    const item = getSelectedCatalogItem();
    if (item) installCatalogItem(item.id);
  });
  bar.querySelector('.plugin-catalog-floating-close')?.addEventListener('click', () => {
    clearCatalogSelection();
  });

  window.addEventListener('bot-plugins:tab-changed', () => {
    updateCatalogFloatingBar();
    syncCatalogHeroMeta();
  });
  return bar;
}

function updateCatalogFloatingBar() {
  const bar = ensureCatalogFloatingBar();
  const item = getSelectedCatalogItem();
  const local = item?.localState || {};
  const running = item ? pluginCatalogState.installingIds.has(item.id) : false;
  const canInstall = Boolean(item && item.id) && item.installState?.supported === true && !local.installed && !running;
  const show = isCatalogTabActive() && Boolean(pluginCatalogState.selectedId) && canInstall;

  bar.classList.toggle('hidden', !show);
  document.querySelector('.bot-plugins-page')?.classList.toggle('has-catalog-floating-bar', show);
  document.body.classList.toggle('has-catalog-floating-bar', show);
  if (!show || !item) return;

  bar.querySelector('.plugin-catalog-floating-name').textContent = item.name || item.id;
  const dirInput = bar.querySelector('.plugin-catalog-floating-dir');
  if (document.activeElement !== dirInput) {
    const topInputValue = String($('plugin-catalog-install-directory')?.value || '').trim();
    dirInput.value = topInputValue || getCatalogDefaultDirectoryName(item) || '';
  }
  const installButton = bar.querySelector('.plugin-catalog-floating-install');
  installButton.disabled = running;
  installButton.textContent = running ? '安装中...' : '安装';
}

})();
