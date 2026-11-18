// Agent 工作台供应商预设选择器与连接健康状态。
// 独立加载在 agent-workbench.js 之前；函数只会在页面初始化后的用户交互中执行，
// 因此可以安全引用主脚本定义的 agentWorkbenchState / DOM 辅助函数。

// ===== 添加供应商预设：对齐 ZCode 的分组卡片入口 =====
const providerPresetBrandLabels = {
  bigmodel: '◆',
  zai: 'Z',
  'moonshot-kimi': 'K',
  minimax: 'M',
  deepseek: 'D',
  'alibaba-model-studio': 'A',
  'xiaomi-mimo': 'mi',
  'tencent-cloud': 'T',
  volcengine: 'V',
  stepfun: 'S',
  openai: 'O',
  anthropic: 'A',
  xai: 'x',
  siliconflow: 'S',
  openrouter: 'R',
  opencode: 'O',
};

// 品牌标记：用内联 SVG 画出各家最有辨识度的轮廓，避免依赖外部图标 CDN。
const providerPresetBrandIcons = {
  bigmodel: '<path d="M12 2.5 21.5 12 12 21.5 2.5 12Z" fill="currentColor"/><path d="M12 7 17 12 12 17 7 12Z" fill="#1d4ed8"/>',
  zai: '<path d="M5 5h14v3.4L9.4 16H19v3H5v-3.4L14.6 8H5Z" fill="currentColor"/>',
  'moonshot-kimi': '<path d="M6 4h3v7.2L15.8 4H20l-7.3 8L20 20h-4.4L9 13.5V20H6Z" fill="currentColor"/>',
  minimax: '<path d="M4 19V7h3l2.5 4L12 7h3l2.5 4L20 7v12h-3v-5l-1.6 2.6h-2.8L11 14v5Z" fill="currentColor"/>',
  deepseek: '<path d="M4 14c3-5 7-7 12-6 2 .4 3.4 1.6 4 3.4-2 .3-3.2 1.3-3.7 3-1.4-1.5-3.2-2-5.4-1.5C9 13.3 7.2 14.6 6 17c-1.3-1-1.9-2-2-3Z" fill="currentColor"/><circle cx="16.5" cy="10.5" r=".9" fill="#1e3a8a"/>',
  'alibaba-model-studio': '<path d="M5 19c-1.7 0-3-1.3-3-3 0-1.5 1.1-2.7 2.6-3 .5-3.4 3.4-6 6.9-6 3.1 0 5.8 2 6.7 4.9 1.6.2 2.8 1.5 2.8 3.1 0 1.7-1.4 3-3.1 3H5Z" fill="currentColor"/><path d="M8 15h8" stroke="#c2410c" stroke-width="1.8" stroke-linecap="round"/>',
  'xiaomi-mimo': '<path d="M5 18V8h2.5v10M10 18V8h2.5l2 4 2-4H19v10h-2.5v-5l-2 3.5-2-3.5v5Z" fill="currentColor"/>',
  'tencent-cloud': '<path d="M7 18a4 4 0 0 1-.6-7.9A6 6 0 0 1 18 8.5 4.5 4.5 0 0 1 18 18Z" fill="currentColor"/>',
  volcengine: '<path d="M4 20 9 8l3 6 2-3 6 9Z" fill="currentColor"/><path d="M9 8l1.8 3.6L9 14Z" fill="#1e40af"/>',
  stepfun: '<path d="M4 18h5v-4h5V9h6V5h-3v4h-6v5H6v4H4Z" fill="currentColor"/>',
  openai: '<path d="M12 3.2 19.6 7.6v8.8L12 20.8 4.4 16.4V7.6Z" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.2v9.6M7.8 9.6l8.4 4.8M16.2 9.6l-8.4 4.8" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  anthropic: '<path d="M5 19 11 5h2l6 14h-2.7l-1.3-3H9l-1.3 3Zm4.8-5.2h4.4L12 8Z" fill="currentColor"/>',
  xai: '<path d="M5 5h3.2l3.8 5.2L15.8 5H19l-5.7 7.6L19 19h-3.2l-4.1-5.5L7.2 19H4l6.1-8.1Z" fill="currentColor"/>',
  siliconflow: '<path d="M17 6.5c-1.2-1-2.8-1.5-4.7-1.5-3.2 0-5.3 1.5-5.3 3.7 0 2 1.5 3.1 4.7 3.7 2.2.4 3 .9 3 1.9 0 1-1.1 1.6-2.8 1.6-1.7 0-3.3-.6-4.6-1.7L5 17.1c1.5 1.3 3.5 2 6 2 3.3 0 5.5-1.6 5.5-4 0-2.1-1.4-3.3-4.7-3.9-2.2-.4-3-.8-3-1.7 0-.9 1-1.4 2.5-1.4 1.5 0 2.9.5 4 1.4Z" fill="currentColor"/>',
  openrouter: '<path d="M4 8h5l3 4h8M4 16h5l3-4M16 5l4 3-4 3M16 13l4 3-4 3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  opencode: '<path d="M8 5h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3Z" fill="none" stroke="currentColor" stroke-width="2"/><path d="m10 9 3 3-3 3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
};

function getProviderPresetGroups() {
  const groups = globalThis.AGENT_PROVIDER_PRESETS?.groups;
  return Array.isArray(groups) ? groups : [];
}

function getProviderPresets() {
  return getProviderPresetGroups().flatMap(group => (Array.isArray(group.items) ? group.items : []));
}

function findProviderPreset(provider = {}) {
  return getProviderPresets().find(item => !item.custom && (
    item.name === provider.name
    || (item.baseApi && item.baseApi === provider.baseApi && item.protocol === (provider.apiProtocol || ''))
  )) || null;
}

function providerPresetIcon(item = {}) {
  if (item.custom) return '<span class="agent-provider-preset-logo is-custom" aria-hidden="true">＋</span>';
  const icon = providerPresetBrandIcons[item.brand];
  if (icon) {
    return `<span class="agent-provider-preset-logo is-${escapeHtml(item.brand || '')}" aria-hidden="true"><svg viewBox="0 0 24 24">${icon}</svg></span>`;
  }
  const label = providerPresetBrandLabels[item.brand] || String(item.name || '?').slice(0, 1).toUpperCase();
  return `<span class="agent-provider-preset-logo is-${escapeHtml(item.brand || '')}" aria-hidden="true">${escapeHtml(label)}</span>`;
}

function renderProviderPresetPicker() {
  const container = getElement('agent-provider-preset-groups');
  if (!container) return;
  const groups = getProviderPresetGroups();
  if (!groups.length) {
    container.innerHTML = '<p class="agent-model-manager-hint">供应商预设未加载，请刷新页面后重试。</p>';
    return;
  }
  const existingNames = new Set((agentWorkbenchState.modelProviderDraft || []).map(provider => provider.name).filter(Boolean));
  const keyword = String(getElement('agent-provider-preset-search')?.value || '').trim().toLowerCase();
  const visibleGroups = groups.map(group => ({
    ...group,
    items: (Array.isArray(group.items) ? group.items : []).filter(item => (
      !keyword
      || String(item.name || '').toLowerCase().includes(keyword)
      || String(item.baseApi || '').toLowerCase().includes(keyword)
      || String(item.id || '').toLowerCase().includes(keyword)
    )),
  })).filter(group => group.items.length > 0);
  if (!visibleGroups.length) {
    container.innerHTML = '<p class="agent-model-manager-hint">没有匹配的供应商预设。</p>';
    return;
  }
  container.innerHTML = visibleGroups.map(group => {
    const items = group.items;
    return `<section class="agent-provider-preset-group">
      <h3>${escapeHtml(group.label || '')}</h3>
      <div class="agent-provider-preset-grid">
        ${items.map(item => {
          const added = !item.custom && existingNames.has(item.name);
          return `<button type="button" class="agent-provider-preset-card${item.custom ? ' is-custom' : ''}${added ? ' is-added' : ''}" data-provider-preset-id="${escapeHtml(item.id)}"${added ? ' title="已在列表中，点击切换到该供应商"' : ''}>
            ${providerPresetIcon(item)}
            <span class="agent-provider-preset-name">${escapeHtml(item.name)}</span>
            ${added
              ? '<span class="agent-provider-preset-state">已添加</span>'
              : '<span class="agent-provider-preset-chevron" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg></span>'}
          </button>`;
        }).join('')}
      </div>
    </section>`;
  }).join('');
}

function openProviderPresetPicker() {
  const search = getElement('agent-provider-preset-search');
  if (search) search.value = '';
  renderProviderPresetPicker();
  const mask = getElement('agent-provider-preset-mask');
  mask?.classList.remove('hidden');
  const body = mask?.querySelector('.agent-provider-preset-body');
  if (body) body.scrollTop = 0;
}

function closeProviderPresetPicker() {
  getElement('agent-provider-preset-mask')?.classList.add('hidden');
}

function addProviderFromPreset(preset) {
  if (!preset) return;
  if (preset.custom) {
    closeProviderPresetPicker();
    addModelProviderDraft();
    return;
  }
  const draft = Array.isArray(agentWorkbenchState.modelProviderDraft) ? agentWorkbenchState.modelProviderDraft : [];
  const existingIndex = draft.findIndex(provider => provider.name === preset.name);
  if (existingIndex >= 0) {
    agentWorkbenchState.modelManagerActiveIndex = existingIndex;
    agentWorkbenchState.modelManagerSelectedModels = new Set();
    closeProviderPresetPicker();
    renderModelManager();
    setStatus(`${preset.name} 已在供应商列表中，已切换到该配置。`);
    return;
  }
  if (draft.length >= 8) {
    webConsoleAlert('最多只能保存 8 个自定义供应商，请先删除一个再添加。');
    return;
  }
  draft.push({
    name: preset.name,
    baseApi: preset.baseApi,
    apiKey: '',
    apiKeyConfigured: false,
    apiProtocol: preset.protocol || '',
    models: (preset.models || []).slice(0, 30).map(name => ({ name })),
  });
  agentWorkbenchState.modelProviderDraft = draft;
  agentWorkbenchState.modelManagerActiveIndex = draft.length - 1;
  agentWorkbenchState.modelManagerDirty = true;
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  closeProviderPresetPicker();
  renderModelManager();
  getElement('agent-model-manager-editor')?.querySelector('[data-manager-field="apiKey"]')?.focus();
  setStatus(`已填入 ${preset.name}，填写 API Key 后点「保存」。`);
}

// 供应商最近一次连接测试结果：只保存状态/耗时/错误摘要，不保存密钥与响应正文
const agentProviderHealthStorageKey = 'crystelf.agent.provider-health-v1';

function providerHealthKey(provider = {}) {
  return [
    String(provider.name || '').trim(),
    String(provider.baseApi || '').trim().replace(/\/+$/, ''),
    String(provider.apiProtocol || '').trim().toLowerCase(),
  ].join('|');
}

function loadProviderHealth() {
  if (agentWorkbenchState.providerHealthLoaded) return;
  agentWorkbenchState.providerHealthLoaded = true;
  try {
    const parsed = JSON.parse(localStorage.getItem(agentProviderHealthStorageKey) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) agentWorkbenchState.providerHealth = parsed;
  } catch { /* 隐私模式忽略 */ }
}

function getProviderHealth(provider = {}) {
  loadProviderHealth();
  return agentWorkbenchState.providerHealth[providerHealthKey(provider)] || null;
}

function formatProviderHealthText(health = null) {
  if (!health) return '';
  const time = health.checkedAt ? formatCompactRelativeTime(health.checkedAt) : '';
  const latency = health.latencyMs ? ` · ${health.latencyMs}ms` : '';
  const mode = health.mode === 'stream' ? '流式测试' : health.mode === 'tools' ? '工具测试' : '';
  const modeText = mode ? ` · ${mode}` : '';
  if (health.ok) return `连接正常${modeText}${health.toolCall ? ` · ${health.toolCall}` : ''}${latency}${time ? ` · ${time}` : ''}${health.model ? ` · ${health.model}` : ''}`;
  return `连接失败${modeText}${latency}${time ? ` · ${time}` : ''}${health.error ? `：${health.error}` : ''}`;
}

function setProviderHealth(provider = {}, result = {}) {
  loadProviderHealth();
  const key = providerHealthKey(provider);
  if (!key.trim()) return;
  const entry = {
    ok: result.ok === true,
    status: Math.max(0, Number(result.status) || 0),
    latencyMs: Math.max(0, Number(result.latencyMs) || 0),
    model: String(result.model || ''),
    mode: String(result.mode || 'chat'),
    toolCall: String(result.toolCall || ''),
    stream: result.stream === true,
    error: String(result.error || '').slice(0, 240),
    checkedAt: new Date().toISOString(),
  };
  agentWorkbenchState.providerHealth[key] = entry;
  const keys = Object.keys(agentWorkbenchState.providerHealth);
  if (keys.length > 40) {
    keys.slice(0, keys.length - 40).forEach(oldKey => delete agentWorkbenchState.providerHealth[oldKey]);
  }
  try {
    localStorage.setItem(agentProviderHealthStorageKey, JSON.stringify(agentWorkbenchState.providerHealth));
  } catch { /* 隐私模式忽略 */ }
  renderModelManagerRail();
}
