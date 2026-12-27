function buildHeaders(extra = {}) {
  return { ...extra };
}

// 控制台设置（富面板 + 本地控制台设置分组）已迁至「系统设置」页：
// 本页保留空实现，历史调用点无需逐一清理；系统设置页加载真实版本。
function renderConsoleSection() { }

// 「本地控制台设置」「插件维护」分组已迁至系统设置页：这里从渲染数据中剔除
const MIGRATED_SETTING_GROUPS = new Set(['本地控制台设置', '插件维护']);

function stripLocalConsoleGroup(payload) {
  if (payload && Array.isArray(payload.items)) {
    const bootstrap = pluginSettingsState.authStatus?.bootstrapMode === true;
    // 首次初始化（bootstrap）必须保留控制台口令字段，否则本页无法设置登录口令
    payload.items = payload.items.filter(item =>
      !MIGRATED_SETTING_GROUPS.has(item.group) || (bootstrap && item.field === 'config.webConsoleToken')
    );
  }
  return payload;
}

function setPluginSettingsRisk(message = '', hidden = false) {
  const box = document.getElementById('plugin-settings-risk');
  if (!box) return;
  box.textContent = String(message || '');
  box.classList.toggle('hidden', hidden || !message);
}

async function fetchPluginSettingsAuthStatus() {
  const auth = window.CrystelfAuth;
  if (!auth?.fetchAuthStatus) {
    return pluginSettingsState.authStatus;
  }
  try {
    return await auth.fetchAuthStatus();
  } catch {
    return auth.status || pluginSettingsState.authStatus;
  }
}

function buildFallbackSkillsEditorResponse(reason = '') {
  return {
    data: {
      supported: false,
      reason: String(reason || '').trim(),
      effectiveConfig: {},
      runtimeConfig: {},
      defaultConfig: {},
      stats: {},
    },
  };
}

async function fetchSkillsEditorConfigForAuth(authStatus) {
  if (authStatus?.bootstrapMode === true) {
    return buildFallbackSkillsEditorResponse('初始化模式下暂不提供原始工具配置编辑。');
  }
  try {
    return await fetchJson('/api/plugin-settings/skills-config');
  } catch (error) {
    if (String(error?.message || '').includes('/api/plugin-settings/skills-config -> 404')) {
      return buildFallbackSkillsEditorResponse('当前控制台后端版本不支持原始工具配置编辑，请更新控制台后端后再使用。');
    }
    throw error;
  }
}

async function fetchPrivateAiSafetyForAuth(authStatus) {
  if (authStatus?.bootstrapMode === true) {
    return { data: null };
  }
  try {
    return await fetchJson('/api/plugin-settings/private-ai-safety');
  } catch (error) {
    if (String(error?.message || '').includes('/api/plugin-settings/private-ai-safety -> 404')) {
      return { data: null };
    }
    throw error;
  }
}

function applyBootstrapModeUi() {
  const bootstrapMode = pluginSettingsState.authStatus?.bootstrapMode === true;
  document.body.classList.toggle('ps-bootstrap-mode', bootstrapMode);
  const saveButton = document.getElementById('plugin-settings-save-btn');
  const meta = document.getElementById('plugin-settings-meta');
  const summary = document.getElementById('plugin-settings-summary');
  const consoleBox = document.getElementById('plugin-settings-console-box');
  const skillsBox = document.getElementById('plugin-settings-skills-box');
  const privateSafetyBox = document.getElementById('plugin-settings-private-safety-box');

  document.querySelectorAll('[data-plugin-top-tab]').forEach(button => {
    button.disabled = bootstrapMode && button.dataset.pluginTopTab !== 'plugin-settings-config-panel';
  });

  consoleBox?.querySelectorAll('[data-field], [data-switch-field]').forEach(control => {
    const field = control.dataset.field || control.dataset.switchField || '';
    const tokenOnly = field === 'config.webConsoleToken';
    if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) {
      control.readOnly = bootstrapMode && !tokenOnly;
      control.disabled = false;
      return;
    }
    if (control instanceof HTMLSelectElement || control instanceof HTMLButtonElement) {
      control.disabled = bootstrapMode && !tokenOnly;
    }
  });

  skillsBox?.querySelectorAll('[data-skills-field], [data-skills-global-toggle], [data-skills-all-toggle], [data-skills-expand-all], [data-skills-preset], [data-skills-filter], [data-skills-search], [data-skills-search-clear], [data-skills-view-reset], [data-skill-toggle], [data-skill-expand], [data-skill-tool-toggle], [data-skills-editor-load], [data-skills-editor-format], [data-skills-editor-validate], [data-skills-editor-save], [data-skills-editor-reset], [data-skills-editor]').forEach(control => {
    if (control instanceof HTMLInputElement || control instanceof HTMLButtonElement) {
      control.disabled = bootstrapMode;
    }
    if (control instanceof HTMLTextAreaElement) {
      control.readOnly = bootstrapMode;
    }
  });
  privateSafetyBox?.querySelectorAll('button, input').forEach(control => {
    control.disabled = bootstrapMode;
  });

  if (saveButton) {
    saveButton.textContent = bootstrapMode ? '保存并完成初始化' : '保存插件设置';
  }

  if (meta && bootstrapMode) {
    meta.textContent = '当前未检测到登录口令。正常启动会自动生成随机口令并输出在日志；这里也可手动设置登录口令。';
  }

  if (bootstrapMode) {
    const tokenItem = (pluginSettingsState.payload?.items || []).find(item => item.field === 'config.webConsoleToken');
    if (tokenItem) {
      pluginSettingsState.activeCategory = tokenItem.category;
      pluginSettingsState.activeGroup = tokenItem.group;
      pluginSettingsState.searchKeyword = '';
    }
    renderCategoryTabs();
    renderGroupTabs();
    renderForm();
    pluginSettingsState.activeTopTab = 'plugin-settings-config-panel';
    switchPluginTopTab('plugin-settings-config-panel');
    if (summary) {
      summary.textContent = '控制台口令：填写后点「保存并完成初始化」';
    }
    setPluginSettingsRisk('首次初始化：请先设置控制台登录口令，保存后会自动跳转到登录页（也可直接查看启动日志里自动生成的口令）。');
    window.requestAnimationFrame(() => {
      document.querySelector('[data-field="config.webConsoleToken"]')?.focus();
    });
    return;
  }

  if (summary && summary.textContent === '控制台口令：可手动设置或查看启动日志') {
    summary.textContent = '正在加载设置项...';
  }
}

async function fetchJson(url) {
  if (window.CrystelfRequest?.fetchJson) {
    return await window.CrystelfRequest.fetchJson(url);
  }
  const response = await fetch(url, { cache: 'no-store', headers: buildHeaders() });
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return await response.json();
}

async function postJson(url, payload) {
  if (window.CrystelfRequest?.postJson) {
    return await window.CrystelfRequest.postJson(url, payload);
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok || data.success === false) throw new Error(data.error || `${url} -> ${response.status}`);
  return data;
}


function loadFeatureManageHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(FEATURE_MANAGE_HISTORY_STORAGE_KEY) || '[]');
    pluginSettingsState.featureManageHistory = Array.isArray(parsed) ? parsed : [];
  } catch {
    pluginSettingsState.featureManageHistory = [];
  }
}

function persistFeatureManageHistory() {
  localStorage.setItem(FEATURE_MANAGE_HISTORY_STORAGE_KEY, JSON.stringify(pluginSettingsState.featureManageHistory.slice(0, 10)));
}

function pushFeatureManageHistory(action, message, success = true) {
  pluginSettingsState.featureManageHistory.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    action,
    message,
    success,
    createdAt: new Date().toLocaleString('zh-CN', { hour12: false }),
  });
  pluginSettingsState.featureManageHistory = pluginSettingsState.featureManageHistory.slice(0, 10);
  persistFeatureManageHistory();
}


function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}


function getVisibleItems() {
  const items = pluginSettingsState.payload?.items || [];
  // 有关键词时跨全部分类与分组搜索，不再局限于当前分组
  if (pluginSettingsState.searchKeyword) {
    return items.filter(item => isMatchedBySearch(item));
  }
  return items.filter(item => item.category === pluginSettingsState.activeCategory && item.group === pluginSettingsState.activeGroup);
}

// ===== 脏修改跟踪与精确保存 =====
function isSameSettingValue(a, b, component = '') {
  if (a === b) return true;
  if (component === 'Switch') {
    const boolA = a === true || a === 'true';
    const boolB = b === true || b === 'true';
    return boolA === boolB;
  }
  if (a == null || b == null) return a == null && b == null;
  if (component === 'InputNumber') {
    const strA = String(a).trim();
    const strB = String(b).trim();
    if (strA !== '' && strB !== '' && Number.isFinite(Number(strA)) && Number.isFinite(Number(strB))) {
      return Number(strA) === Number(strB);
    }
  }
  if (typeof a !== 'object' && typeof b !== 'object') return String(a) === String(b);
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return String(a) === String(b);
  }
}

function getPluginDirtyFieldsMap() {
  const items = pluginSettingsState.payload?.items || [];
  const dirty = {};
  for (const item of items) {
    if (item.readonly) continue;
    if (!Object.prototype.hasOwnProperty.call(pluginSettingsState.draft, item.field)) continue;
    if (!isSameSettingValue(pluginSettingsState.draft[item.field], item.value, item.component)) {
      dirty[item.field] = pluginSettingsState.draft[item.field];
    }
  }
  return dirty;
}

function getBaselineValuesMap() {
  const map = {};
  for (const item of pluginSettingsState.payload?.items || []) map[item.field] = item.value;
  return map;
}

// 用服务端新基线替换 draft，但保留用户在请求/预检期间新修改的字段（避免异步回调抹掉输入）
function rebaseDraftPreservingNewEdits(oldBaselineMap, submittedMap = {}) {
  const prevDraft = pluginSettingsState.draft || {};
  const nextDraft = {};
  for (const item of pluginSettingsState.payload?.items || []) {
    const currentVal = prevDraft[item.field];
    const referenceVal = Object.prototype.hasOwnProperty.call(submittedMap, item.field)
      ? submittedMap[item.field]
      : oldBaselineMap[item.field];
    nextDraft[item.field] = isSameSettingValue(currentVal, referenceVal, item.component) ? item.value : currentVal;
  }
  pluginSettingsState.draft = nextDraft;
}

function hasPluginUnsavedChanges() {
  return Object.keys(getPluginDirtyFieldsMap()).length > 0
    || pluginSettingsState.skillsDirty === true
    || pluginSettingsState.skillsEditorDirty === true;
}

function updatePluginDirtyUi() {
  const dirtyMap = getPluginDirtyFieldsMap();
  const dirtyFields = Object.keys(dirtyMap);
  const count = dirtyFields.length + (pluginSettingsState.skillsDirty ? 1 : 0);
  const editorDirty = pluginSettingsState.skillsEditorDirty === true;
  const bootstrap = pluginSettingsState.authStatus?.bootstrapMode === true;
  const onFeaturesTab = pluginSettingsState.activeTopTab === 'plugin-settings-features-panel';
  const saving = pluginSettingsState.saving === true;

  const mainBtn = document.getElementById('plugin-settings-save-btn');
  const mobileBtn = document.getElementById('plugin-settings-mobile-save-btn');
  const mobileDiscardBtn = document.getElementById('plugin-settings-mobile-discard-btn');
  const label = count > 0
    ? (pluginSettingsState.skillsDirty && dirtyFields.length === 0 ? '保存插件设置（含 Skills 修改）' : `保存插件设置（${count} 项未保存）`)
    : '保存插件设置';
  if (mainBtn) {
    mainBtn.textContent = bootstrap ? '保存并完成初始化' : (saving ? '保存中...' : label);
    mainBtn.disabled = saving;
  }
  if (mobileBtn) {
    mobileBtn.textContent = bootstrap ? '保存口令' : (saving ? '保存中...' : (count > 0 ? `保存（${count} 项）` : '保存设置'));
    mobileBtn.disabled = saving;
  }
  if (mobileDiscardBtn) {
    mobileDiscardBtn.classList.toggle('hidden', count === 0 || bootstrap || onFeaturesTab);
  }

  const bar = document.getElementById('ps-dirty-bar');
  if (bar) {
    bar.classList.toggle('hidden', (count === 0 && !editorDirty) || bootstrap || onFeaturesTab);
    const textEl = document.getElementById('ps-dirty-text');
    if (textEl) {
      const parts = [];
      if (dirtyFields.length) parts.push(`${dirtyFields.length} 项字段`);
      if (pluginSettingsState.skillsDirty) parts.push('Skills 开关');
      const mainText = parts.length ? `${parts.join(' + ')}未保存（切换分组/标签页会保留）` : '';
      const editorNote = editorDirty ? `${mainText ? '；' : ''}下方原始 JSON 编辑器另有未保存内容（需用编辑器内「保存原始配置」提交）` : '';
      textEl.textContent = `${mainText}${editorNote}`;
      textEl.title = textEl.textContent;
    }
  }

  const editorHint = document.querySelector('[data-skills-editor-dirty-hint]');
  if (editorHint) editorHint.hidden = !editorDirty;

  // 给未保存字段所在卡片加角标描边（不依赖各分支手动标记，推荐应用/撤销也能自动识别）
  document.querySelectorAll('#plugin-settings-form .plugin-settings-field-card').forEach(card => {
    const control = card.querySelector('[data-field], [data-switch-field]');
    const field = control?.dataset?.field || control?.dataset?.switchField || '';
    card.classList.toggle('ps-field-dirty', Boolean(field && dirtyFields.includes(field)));
  });
}

function discardUnsavedPluginChanges() {
  if (!pluginSettingsState.payload) return;
  syncDraftFromPayload();
  syncSkillsDraftFromPayload();
  pluginSettingsState.skillsDirty = false;
  pluginSettingsState.skillsEditorDirty = false;
  pluginSettingsState.skillsActionNotice = '';
  syncSkillsEditorFromSource(pluginSettingsState.skillsEditorSource || 'effective');
  renderForm();
  renderSkillsSection();
  updatePluginDirtyUi();
}

function syncPluginQuickUrl(mode = 'replace') {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('category', pluginSettingsState.activeCategory || 'main');
    if (pluginSettingsState.activeGroup && !pluginSettingsState.searchKeyword) url.searchParams.set('group', pluginSettingsState.activeGroup);
    else url.searchParams.delete('group');
    if (pluginSettingsState.searchKeyword) url.searchParams.set('search', pluginSettingsState.searchKeyword);
    else url.searchParams.delete('search');
    const next = `${url.pathname}${url.search}`;
    if (mode === 'push' && `${window.location.pathname}${window.location.search}` !== next) {
      history.pushState(null, '', next);
    } else {
      history.replaceState(null, '', next);
    }
  } catch {}
}

// 同步左侧三级导航高亮与展开分类（console-shell 闭包里的 currentCategory/currentGroup 是初始常量）
function syncShellSidebarHighlight() {
  if (pluginSettingsState.authStatus?.bootstrapMode === true) return;
  const cat = pluginSettingsState.activeCategory || '';
  const group = pluginSettingsState.activeGroup || '';
  document.querySelectorAll('a.console-nav-link[href*="/plugin-settings.html?"]').forEach(link => {
    try {
      const url = new URL(link.href, window.location.origin);
      const active = (url.searchParams.get('category') || '') === cat && (url.searchParams.get('group') || '') === group;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
      if (active) {
        const subLinks = link.closest('.console-nav-subgroup-links');
        if (subLinks) {
          subLinks.classList.remove('is-collapsed');
          const subToggle = subLinks.parentElement?.querySelector('.console-nav-subsection-toggle');
          subToggle?.classList.remove('is-collapsed');
          subToggle?.setAttribute('aria-expanded', 'true');
        }
        const groupLinks = link.closest('.console-nav-group-links');
        if (groupLinks) {
          groupLinks.classList.remove('is-collapsed');
          groupLinks.previousElementSibling?.classList.add('has-active');
          groupLinks.previousElementSibling?.setAttribute('aria-expanded', 'true');
        }
      }
    } catch {}
  });
}

function selectPluginQuickGroup(categoryKey, groupKey, { pushHistory = true } = {}) {
  const items = pluginSettingsState.payload?.items || [];
  const catItems = items.filter(item => item.category === categoryKey);
  const groups = [...new Set(catItems.map(item => item.group))];
  const nextGroup = groupKey && groups.includes(groupKey) ? groupKey : (groups[0] || '');
  pluginSettingsState.activeCategory = categoryKey;
  pluginSettingsState.activeGroup = nextGroup;
  // 手动切分类/分组时退出全局搜索态
  pluginSettingsState.searchKeyword = '';
  const legacySearch = document.getElementById('plugin-settings-search');
  if (legacySearch) legacySearch.value = '';
  const quickSearch = document.getElementById('ps-quick-search');
  if (quickSearch) quickSearch.value = '';
  pluginSettingsState.recommendationStatus = '';
  pluginSettingsState.recommendationUndo = null;
  switchPluginTopTab('plugin-settings-config-panel');
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  syncPluginQuickUrl(pushHistory ? 'push' : 'replace');
  syncShellSidebarHighlight();
}

function renderPluginQuickNav() {
  const catSelect = document.getElementById('ps-quick-category');
  const groupSelect = document.getElementById('ps-quick-group');
  const searchInput = document.getElementById('ps-quick-search');
  if (!catSelect || !groupSelect || !pluginSettingsState.payload) return;
  const categories = (pluginSettingsState.payload.categories || []).filter(cat =>
    pluginSettingsState.payload.items.some(item => item.category === cat.key)
  );
  catSelect.innerHTML = categories.map(cat => {
    const count = pluginSettingsState.payload.items.filter(item => item.category === cat.key).length;
    return `<option value="${escapeHtml(cat.key)}">${escapeHtml(cat.label)}（${count}）</option>`;
  }).join('');
  catSelect.value = pluginSettingsState.activeCategory;
  catSelect.disabled = Boolean(pluginSettingsState.searchKeyword);

  const groupItems = pluginSettingsState.payload.items.filter(item => item.category === pluginSettingsState.activeCategory);
  const groups = [...new Set(groupItems.map(item => item.group))];
  if (pluginSettingsState.searchKeyword) {
    groupSelect.innerHTML = '<option value="">跨全部分类（搜索中）</option>';
    groupSelect.value = '';
  } else {
    groupSelect.innerHTML = groups.map(group => {
      const count = groupItems.filter(item => item.group === group).length;
      return `<option value="${escapeHtml(group)}">${escapeHtml(group)}（${count}）</option>`;
    }).join('');
    groupSelect.value = pluginSettingsState.activeGroup;
  }
  groupSelect.disabled = Boolean(pluginSettingsState.searchKeyword);

  if (document.activeElement !== searchInput) searchInput.value = pluginSettingsState.searchKeyword || '';
}

function isAiKnowledgeField(field = '') {
  return ['ai.knowledgeBaseEnabled', 'ai.knowledgeTopK', 'ai.knowledgeBase'].includes(field);
}

function switchPluginTopTab(tabId) {
  if (pluginSettingsState.authStatus?.bootstrapMode === true && tabId !== 'plugin-settings-config-panel') {
    tabId = 'plugin-settings-config-panel';
  }
  pluginSettingsState.activeTopTab = tabId;
  document.querySelectorAll('[data-plugin-top-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.pluginTopTab === tabId);
  });
  document.querySelectorAll('#plugin-settings-config-panel, #plugin-settings-features-panel, #plugin-settings-console-panel, #plugin-settings-skills-panel, #plugin-settings-nav-panel').forEach(panel => {
    panel.classList.toggle('hidden', panel.id !== tabId);
  });
  document.getElementById('plugin-settings-config-nav')?.classList.toggle('hidden', tabId !== 'plugin-settings-config-panel');
  document.body.classList.toggle('ps-on-features-tab', tabId === 'plugin-settings-features-panel');
  // 功能状态 Tab 走立即生效的独立接口，隐藏主保存按钮避免误解
  const saveBar = document.getElementById('plugin-settings-mobile-save-bar');
  const mainSave = document.getElementById('plugin-settings-save-btn');
  if (saveBar) saveBar.style.display = tabId === 'plugin-settings-features-panel' ? 'none' : '';
  if (mainSave) mainSave.style.display = tabId === 'plugin-settings-features-panel' ? 'none' : '';
  const summary = document.getElementById('plugin-settings-summary');
  if (summary && pluginSettingsState.authStatus?.bootstrapMode !== true) {
    const summaryMap = {
      'plugin-settings-config-panel': `当前分组：${pluginSettingsState.activeCategory || '-'} / ${pluginSettingsState.activeGroup || '-'}`,
      'plugin-settings-features-panel': '正在查看：功能状态',
      'plugin-settings-console-panel': '正在查看：控制台设置',
      'plugin-settings-skills-panel': '正在查看：工具设置',
      'plugin-settings-nav-panel': '正在查看：导航设置',
    };
    summary.textContent = summaryMap[tabId] || '正在加载设置项...';
  }
  updatePluginDirtyUi();
  updateRecommendationBar?.();
}

function syncNavCollapsedState() {
  document.getElementById('plugin-settings-shell')?.classList.toggle('nav-collapsed', pluginSettingsState.navCollapsed);
  const button = document.getElementById('plugin-settings-nav-toggle-btn');
  if (button) {
    button.textContent = pluginSettingsState.navCollapsed ? '展开导航' : '收起导航';
  }
}

function clonePayload(value) {
  return value == null ? null : JSON.parse(JSON.stringify(value));
}

function formatPrettyJson(value) {
  return JSON.stringify(value ?? {}, null, 2);
}

function syncDraftFromPayload() {
  const next = {};
  for (const item of pluginSettingsState.payload?.items || []) {
    next[item.field] = item.value;
  }
  pluginSettingsState.draft = next;
}

async function refreshPluginSettings() {
  const authStatus = await fetchPluginSettingsAuthStatus();
  const [payload, overview, editableConfig, skillsEditorResponse, privateAiSafetyResponse, personaPresetsResponse] = await Promise.all([
    fetchJson('/api/plugin-settings'),
    fetchJson('/api/overview'),
    fetchJson('/api/config/editable'),
    fetchSkillsEditorConfigForAuth(authStatus),
    fetchPrivateAiSafetyForAuth(authStatus),
    fetchJson('/api/persona-presets').catch(() => null),
  ]);
  pluginSettingsState.authStatus = authStatus || pluginSettingsState.authStatus;
  pluginSettingsState.payload = stripLocalConsoleGroup(payload);
  pluginSettingsState.overview = overview;
  pluginSettingsState.editableConfig = editableConfig;
  pluginSettingsState.skillsEditorPayload = skillsEditorResponse?.data || {};
  pluginSettingsState.privateAiSafety = privateAiSafetyResponse?.data || null;
  pluginSettingsState.personaPresets = Array.isArray(personaPresetsResponse?.data?.presets)
    ? personaPresetsResponse.data.presets
    : [];
  if (!pluginSettingsState.activeCategory && payload.categories?.[0]) {
    pluginSettingsState.activeCategory = payload.categories[0].key;
  }
  syncDraftFromPayload();
  syncSkillsDraftFromPayload();
  pluginSettingsState.skillsDirty = false;
  pluginSettingsState.skillsActionNotice = '';
  syncSkillsEditorFromSource(pluginSettingsState.skillsEditorSource || 'effective');
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  renderFeatureSection();
  renderConsoleSection();
  renderSkillsSection();
  renderPrivateAiSafetySection();
  switchPluginTopTab(pluginSettingsState.activeTopTab);
  updatePluginDirtyUi();
  syncNavCollapsedState();
  applyBootstrapModeUi();
  if (pluginSettingsState.authStatus?.bootstrapMode !== true) {
    renderCategoryTabs();
    renderGroupTabs();
    renderForm();
    syncPluginQuickUrl('replace');
    syncShellSidebarHighlight();
    window.setTimeout(() => syncShellSidebarHighlight(), 1200);
  }
}

function buildPluginConfigPrecheckMessage(precheck) {
  const warnings = Array.isArray(precheck?.warnings) ? precheck.warnings : [];
  const changes = Array.isArray(precheck?.changes) ? precheck.changes : [];
  const summary = precheck?.summary || {};
  const lines = [
    '插件配置保存预检已完成。',
    `警告 ${Number(summary.warningCount || warnings.length)} 项，变更 ${Number(summary.changeCount || changes.length)} 项。`,
  ];

  if (warnings.length > 0) {
    lines.push('', '警告：');
    warnings.slice(0, 8).forEach(item => lines.push(`- ${item}`));
    if (warnings.length > 8) lines.push(`- 还有 ${warnings.length - 8} 项警告未展示`);
  }

  if (changes.length > 0) {
    lines.push('', '将保存的变更：');
    changes.slice(0, 10).forEach(item => {
      lines.push(`- ${item.label}: ${item.before} -> ${item.after}`);
    });
    if (precheck?.truncatedChanges || changes.length > 10) {
      lines.push('- 还有更多变更未展示');
    }
  }

  lines.push('', '确认继续保存？');
  return lines.join('\n');
}

async function confirmPluginSettingsPrecheck(payload) {
  const precheck = await postJson('/api/plugin-settings/precheck', payload);
  const errors = Array.isArray(precheck?.errors) ? precheck.errors : [];
  if (precheck?.ok === false) {
    setPluginSettingsRisk(`保存预检未通过：${errors.join('；') || '存在配置错误'}`);
    return false;
  }

  const warningCount = Number(precheck?.summary?.warningCount || 0);
  const changeCount = Number(precheck?.summary?.changeCount || 0);
  if (warningCount > 0 || changeCount > 0) {
    const confirmed = await webConsoleConfirm(buildPluginConfigPrecheckMessage(precheck), {
      title: '保存插件配置预检',
      confirmText: '继续保存',
      cancelText: '取消',
    });
    if (!confirmed) {
      setPluginSettingsRisk('已取消保存，配置未写入。');
      return false;
    }
  }
  return true;
}

// 单飞保存入口：连点保存或顶部/底部两个保存按钮同时点，都只执行同一个保存 Promise
function savePluginSettings() {
  if (pluginSettingsState.savingPromise) return pluginSettingsState.savingPromise;
  pluginSettingsState.savingPromise = runSavePluginSettings().finally(() => {
    pluginSettingsState.savingPromise = null;
    pluginSettingsState.saving = false;
    updatePluginDirtyUi();
  });
  return pluginSettingsState.savingPromise;
}

async function runSavePluginSettings() {
  const bootstrapMode = pluginSettingsState.authStatus?.bootstrapMode === true;
  if (bootstrapMode && !String(pluginSettingsState.draft['config.webConsoleToken'] || '').trim()) {
    setPluginSettingsRisk('请先填写控制台登录口令，再点「保存并完成初始化」。');
    return false;
  }
  // 只提交相对服务端原值真正改动的字段，避免把未动的字段或其它分组的草稿一并覆盖
  const dirtyData = getPluginDirtyFieldsMap();
  const submittedFields = { ...dirtyData };
  const payload = { data: dirtyData };
  // Skills 草稿初始拼装与服务端有效配置存在非空差异：只有用户真正改过 Skills 才附带，防止误写 skills 配置
  if (!bootstrapMode && pluginSettingsState.skillsDirty) {
    payload.skills = clonePayload(pluginSettingsState.skillsDraft);
  }
  if (Object.keys(dirtyData).length === 0 && !payload.skills) {
    setPluginSettingsRisk('', true);
    if (!bootstrapMode) {
      window.webConsoleAlert?.('当前没有需要保存的修改。');
    }
    return false;
  }

  pluginSettingsState.saving = true;
  updatePluginDirtyUi();
  if (!await confirmPluginSettingsPrecheck(payload)) {
    return false;
  }
  const oldBaselineMap = getBaselineValuesMap();
  const skillsBeforeSubmitSnapshot = JSON.stringify(getSkillsSemanticSnapshot(pluginSettingsState.skillsDraft || {}));
  const result = await postJson('/api/plugin-settings/save', payload);

  // 保存接口一成功就立即更新基线并选择性合并草稿，不等后续辅助 GET（辅助接口抖动不再误报「保存失败」）
  pluginSettingsState.payload = stripLocalConsoleGroup(result.data);
  rebaseDraftPreservingNewEdits(oldBaselineMap, submittedFields);
  if (payload.skills) {
    const skillsUnchangedDuringSave = JSON.stringify(getSkillsSemanticSnapshot(pluginSettingsState.skillsDraft || {})) === skillsBeforeSubmitSnapshot;
    if (skillsUnchangedDuringSave) {
      syncSkillsDraftFromPayload();
      pluginSettingsState.skillsDirty = false;
      pluginSettingsState.skillsActionNotice = '';
    } else {
      refreshSkillsDirty();
    }
  } else {
    refreshSkillsDirty();
  }
  if (!pluginSettingsState.skillsEditorDirty) {
    syncSkillsEditorFromSource(pluginSettingsState.skillsEditorSource || 'effective');
  }

  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  renderFeatureSection();
  renderConsoleSection();
  renderSkillsSection();
  updatePluginDirtyUi();

  const historyPersisted = result?.historyPersisted ?? result?.data?.historyPersisted;
  const historyWarning = result?.historyWarning || result?.data?.historyWarning || '未知原因';
  if (result.data?.bootstrapCompleted) {
    document.getElementById('plugin-settings-summary').textContent = '控制台登录口令已保存，正在跳转到登录页...';
    setPluginSettingsRisk('控制台登录口令已保存，请使用刚设置的口令重新登录。');
    window.setTimeout(() => {
      window.location.href = `/login.html?redirect=${encodeURIComponent('/plugin-settings.html')}`;
    }, 500);
    return true;
  }

  // 辅助信息独立降级刷新：失败只提示「辅助信息刷新失败」，不影响已保存成功的结论
  let auxFailed = false;
  const authStatus = await fetchPluginSettingsAuthStatus().catch(() => { auxFailed = true; return pluginSettingsState.authStatus; });
  pluginSettingsState.authStatus = authStatus || pluginSettingsState.authStatus;
  const [editableConfig, skillsEditorResponse] = await Promise.all([
    fetchJson('/api/config/editable').catch(() => { auxFailed = true; return null; }),
    fetchSkillsEditorConfigForAuth(pluginSettingsState.authStatus).catch(() => { auxFailed = true; return null; }),
  ]);
  if (editableConfig) pluginSettingsState.editableConfig = editableConfig;
  if (skillsEditorResponse) {
    pluginSettingsState.skillsEditorPayload = skillsEditorResponse.data || pluginSettingsState.skillsEditorPayload;
    if (!pluginSettingsState.skillsEditorDirty) {
      syncSkillsEditorFromSource(pluginSettingsState.skillsEditorSource || 'effective');
    }
  }

  const summaryBox = document.getElementById('plugin-settings-summary');
  if (auxFailed) {
    if (summaryBox) summaryBox.textContent = '配置已保存生效（部分辅助信息刷新失败）';
    setPluginSettingsRisk('配置已保存成功，但部分辅助展示信息刷新失败，稍后手动刷新页面即可同步。');
  } else if (historyPersisted === false) {
    if (summaryBox) summaryBox.textContent = '配置已生效，但配置历史记录写入失败';
    setPluginSettingsRisk(`插件配置已生效，但配置历史记录写入失败：${historyWarning}`);
  } else {
    if (summaryBox) summaryBox.textContent = '保存成功，部分配置可能需要重启后完全生效';
    setPluginSettingsRisk('', true);
  }
  updatePluginDirtyUi();
  applyBootstrapModeUi();
  updatePluginDirtyUi();
  return true;
}

async function manageFeatureToggles(action) {
  if (pluginSettingsState.featureManageBusy) return null;
  const readonlyActions = new Set(['export_current', 'export_backup', 'backup']);
  const mutatingLabelMap = {
    enable_all: '全部开启',
    disable_all: '全部关闭',
    reset: '重置默认',
    restore: '从备份恢复',
  };
  if (mutatingLabelMap[action]) {
    const dirtyNote = hasPluginUnsavedChanges() ? '\n\n你在表单中尚未保存的修改会继续保留，不会被这次操作清掉。' : '';
    const ok = await webConsoleConfirm(`确认要执行「${mutatingLabelMap[action]}」吗？${dirtyNote}`, { title: '功能开关操作' });
    if (!ok) return null;
  }
  pluginSettingsState.featureManageBusy = true;
  try {
    const result = await postJson('/api/plugin-settings/feature-manage', { action });
  if (readonlyActions.has(action)) {
    // 导出/备份不会改插件字段配置：绝不触碰 payload/draft/skillsDraft，避免清空用户草稿
    if (result.overview) pluginSettingsState.overview = result.overview;
    pluginSettingsState.featureManageStatus = result.data?.message || '功能开关操作已完成';
  } else {
    const oldBaselineMap = getBaselineValuesMap();
    pluginSettingsState.payload = stripLocalConsoleGroup(result.settings || pluginSettingsState.payload);
    pluginSettingsState.overview = result.overview || pluginSettingsState.overview;
    rebaseDraftPreservingNewEdits(oldBaselineMap, {});
    refreshSkillsDirty();
    pluginSettingsState.featureManageStatus = result.data?.message || '功能开关操作已完成';
    renderCategoryTabs();
    renderGroupTabs();
    renderForm();
    renderSkillsSection();
  }
  if (result.data?.exportText) {
    try {
      await navigator.clipboard.writeText(result.data.exportText);
      pluginSettingsState.featureManageStatus += '，已复制到剪贴板';
    } catch {
      pluginSettingsState.featureManageStatus += '，复制到剪贴板失败，可直接使用下载文件';
    }
  }
  pushFeatureManageHistory(action, pluginSettingsState.featureManageStatus, true);
  renderFeatureSection();
  renderConsoleSection();
  updatePluginDirtyUi();
  return result;
  } finally {
    pluginSettingsState.featureManageBusy = false;
  }
}

async function validateSkillsEditorConfig() {
  const config = getParsedSkillsEditorConfig();
  const result = await postJson('/api/plugin-settings/skills-config/validate', {
    config,
    source: pluginSettingsState.skillsEditorSource || 'effective',
  });
  pluginSettingsState.skillsEditorText = formatPrettyJson(result.data?.config || config);
  pluginSettingsState.skillsEditorDirty = true;
  pluginSettingsState.skillsEditorStatus = `格式检查通过并已格式化：${Number(result.data?.summary?.definitionCount || 0)} 个技能组，${Number(result.data?.summary?.toolCount || 0)} 个工具（修改需点「保存原始配置」生效）。`;
  renderSkillsSection();
}

function applySkillsEditorSaveResult(result, statusMessage) {
  const oldBaselineMap = getBaselineValuesMap();
  pluginSettingsState.payload = stripLocalConsoleGroup(result.settings || pluginSettingsState.payload);
  pluginSettingsState.skillsEditorPayload = result.data || pluginSettingsState.skillsEditorPayload;
  // 普通表单未保存草稿保留；Skills 草稿以刚保存/重置的原始配置为准，同步清 skillsDirty
  rebaseDraftPreservingNewEdits(oldBaselineMap, {});
  syncSkillsDraftFromPayload();
  pluginSettingsState.skillsDirty = false;
  pluginSettingsState.skillsEditorDirty = false;
  pluginSettingsState.skillsActionNotice = '';
  syncSkillsEditorFromSource(pluginSettingsState.skillsEditorSource || 'effective');
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  renderFeatureSection();
  renderConsoleSection();
  pluginSettingsState.skillsEditorStatus = statusMessage;
  renderSkillsSection();
  updatePluginDirtyUi();
}

async function saveSkillsEditorConfig() {
  const config = getParsedSkillsEditorConfig();
  pluginSettingsState.skillsEditorStatus = '正在保存原始工具配置...';
  renderSkillsSection();
  const result = await postJson('/api/plugin-settings/skills-config/save', {
    config,
    source: pluginSettingsState.skillsEditorSource || 'effective',
  });
  applySkillsEditorSaveResult(result, '原始工具配置已保存，后续新会话会按最新配置加载。上方普通表单未保存的草稿已为你保留。');
  document.getElementById('plugin-settings-summary').textContent = '工具原始配置保存成功';
}

async function resetSkillsEditorConfig() {
  pluginSettingsState.skillsEditorStatus = '正在清空运行时工具配置覆盖...';
  renderSkillsSection();
  const result = await postJson('/api/plugin-settings/skills-config/reset', {});
  pluginSettingsState.skillsEditorSource = 'effective';
  applySkillsEditorSaveResult(result, '已清空运行时工具配置覆盖，当前已恢复默认配置视图。上方普通表单未保存的草稿已为你保留。');
  document.getElementById('plugin-settings-summary').textContent = '工具配置已恢复默认';
}

async function loadFeatureHelpPreview() {
  pluginSettingsState.helpPreviewStatus = '正在生成帮助图预览...';
  renderFeatureSection();
  const result = await fetchJson('/api/plugin-settings/help-preview');
  pluginSettingsState.helpPreviewDataUrl = result.data?.dataUrl || '';
  pluginSettingsState.helpPreviewStatus = pluginSettingsState.helpPreviewDataUrl ? '帮助图预览已更新。' : '帮助图预览生成失败。';
  renderFeatureSection();
}

function downloadTextFile(filename, content) {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function downloadDataUrl(filename, dataUrl) {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  link.click();
}
