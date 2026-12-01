// Agent 工作台：供应商与模型管理模块。
// 独立加载在 agent-workbench.js 之前；函数只会在页面初始化后的用户交互中执行，
// 因此可以安全引用主脚本定义的 agentWorkbenchState / DOM / 请求辅助函数。

// 与后端 normalizeProviderBaseApi 保持一致：协议/主机大小写不敏感，路径大小写敏感。
function normalizeProviderBaseKey(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase();
  }
}

function buildProviderLookup(providers = []) {
  const byName = new Map();
  const byBase = new Map();
  const push = (map, key, item) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  };
  for (const item of Array.isArray(providers) ? providers : []) {
    push(byName, String(item?.name || '').trim(), item);
    push(byBase, normalizeProviderBaseKey(item?.baseApi || ''), item);
  }
  return { byName, byBase };
}

function pickUniqueProvider(index, key = '') {
  const items = key ? index.get(key) : null;
  return items && items.length === 1 ? items[0] : null;
}

function getProviderModelsIdentity(provider = {}) {
  return JSON.stringify([
    String(provider?.name || ''),
    String(provider?.baseApi || ''),
    String(provider?.apiProtocol || ''),
  ]);
}

function advanceProviderModelsGeneration() {
  const generation = (Number(agentWorkbenchState.providerModelsGeneration) || 0) + 1;
  agentWorkbenchState.providerModelsGeneration = generation;
  return generation;
}

function isProviderModelsRequestCurrent(target) {
  return Boolean(target)
    && agentWorkbenchState.providerModelsTarget === target
    && agentWorkbenchState.providerModelsGeneration === target.generation
    && agentWorkbenchState.modelManagerActiveIndex === target.index
    && getActiveModelProviderDraft() === target.provider
    && getProviderModelsIdentity(getActiveModelProviderDraft()) === target.identity;
}

// 切换供应商会触发 renderModelManager；即使 A→B→A，也要让离开 A 的旧请求失效。
function syncProviderModelsContext() {
  const provider = getActiveModelProviderDraft();
  const index = Number(agentWorkbenchState.modelManagerActiveIndex) || 0;
  if (
    agentWorkbenchState.providerModelsObservedProvider === provider
    && agentWorkbenchState.providerModelsObservedIndex === index
  ) {
    return;
  }
  advanceProviderModelsGeneration();
  agentWorkbenchState.providerModelsObservedProvider = provider;
  agentWorkbenchState.providerModelsObservedIndex = index;
  agentWorkbenchState.providerModelsTarget = null;
  agentWorkbenchState.providerModelsRemote = [];
  agentWorkbenchState.providerModelsSelected = new Set();
  agentWorkbenchState.providerModelsLoading = false;
  const mask = getElement('agent-provider-models-mask');
  if (mask && !mask.classList.contains('hidden')) {
    mask.classList.add('hidden');
    getElement('agent-provider-models-toolbar')?.classList.add('hidden');
    clearProviderModelsError();
  }
}

function setModelManagerSaving(saving) {
  agentWorkbenchState.modelManagerSaving = saving === true;
  const mask = getElement('agent-model-manager-mask');
  if (mask) {
    // inert 同时锁定鼠标与键盘，避免保存确认框返回后编辑区仍可修改。
    mask.inert = saving === true;
    mask.setAttribute('aria-busy', saving === true ? 'true' : 'false');
  }
}

// 与后端同一套匹配：唯一名称 -> 唯一 Base URL。改名但地址未变仍算同一个供应商；
// 地址兜底只用于旧名称已从草稿中消失的改名场景，防止新增同地址供应商认领旧密钥。
function findOriginalProvider(provider = {}, lookup = {}, draftNames = new Set()) {
  const name = String(provider?.name || '').trim();
  const byName = pickUniqueProvider(lookup.byName, name);
  if (byName) return byName;
  if (!name) return null;
  const byBase = pickUniqueProvider(lookup.byBase, normalizeProviderBaseKey(provider?.baseApi || ''));
  if (!byBase) return null;
  if (provider?.apiKeyConfigured === true) return byBase;
  const previousName = String(byBase?.name || '').trim();
  if (!previousName || draftNames.has(previousName)) return null;
  return byBase;
}

function collectProviderKeyConflicts(providers = [], originals = []) {
  const lookup = buildProviderLookup(originals);
  const list = Array.isArray(providers) ? providers : [];
  const draftNames = new Set(list.map(item => String(item?.name || '').trim()).filter(Boolean));
  const conflicts = [];
  list.forEach((provider, index) => {
    if (!provider || String(provider?.apiKey || '').trim()) return;
    const previous = findOriginalProvider(provider, lookup, draftNames);
    if (!previous) {
      if (provider?.apiKeyConfigured === true) {
        conflicts.push({ index, kind: 'unmatched', name: provider.name || `供应商 ${index + 1}` });
      }
      return;
    }
    if (previous.apiKeyConfigured !== true) return;
    const previousBase = normalizeProviderBaseKey(previous.baseApi || '');
    const nextBase = normalizeProviderBaseKey(provider.baseApi || '');
    if (previousBase === nextBase) return;
    conflicts.push({
      index,
      kind: 'base-changed',
      name: provider.name || previous.name || `供应商 ${index + 1}`,
      previousBase: String(previous.baseApi || ''),
      baseApi: String(provider.baseApi || ''),
    });
  });
  return conflicts;
}

function focusModelProviderApiKey(index) {
  if (!Number.isInteger(index) || index < 0) return;
  agentWorkbenchState.modelManagerActiveIndex = index;
  renderModelManager();
  setTimeout(() => {
    getElement('agent-model-manager-editor')?.querySelector('[data-manager-field="apiKey"]')?.focus();
  }, 0);
}

async function saveModelProviders(providers) {
  if (agentWorkbenchState.modelManagerSaving === true) return;
  const saveVersion = (Number(agentWorkbenchState.modelManagerSaveVersion) || 0) + 1;
  const draftSnapshot = JSON.stringify(providers || []);
  agentWorkbenchState.modelManagerSaveVersion = saveVersion;
  setModelManagerSaving(true);
  setButtonBusy('agent-model-manager-save', true, '保存', '保存中...');
  renderModelManager();
  const isCurrentSave = () => agentWorkbenchState.modelManagerSaving === true
    && agentWorkbenchState.modelManagerSaveVersion === saveVersion
    && JSON.stringify(agentWorkbenchState.modelProviderDraft || []) === draftSnapshot;
  try {
    let providersToSave = providers;
    const conflicts = collectProviderKeyConflicts(providers, getModelProviders());
    const baseConflicts = conflicts.filter(item => item.kind === 'base-changed');
    const unmatchedKey = conflicts.filter(item => item.kind === 'unmatched');
    if (baseConflicts.length > 0) {
      const detail = baseConflicts
        .map(item => `「${item.name}」 ${item.previousBase || '(空)'} → ${item.baseApi || '(空)'}`)
        .join('\n');
      const reuse = await webConsoleConfirm(
        `以下供应商的 Base URL 已变更：\n${detail}\n\n原密钥绑定旧地址，不会自动用于新地址。\n「沿用原密钥」会把原密钥用于新地址；「重新填写」返回编辑器，不会丢失原密钥。`,
        { title: 'Base URL 已变更', confirmText: '沿用原密钥', cancelText: '重新填写' },
      );
      if (!reuse) {
        focusModelProviderApiKey(baseConflicts[0].index);
        return;
      }
      const reuseIndexes = new Set(baseConflicts.map(item => item.index));
      providersToSave = providers.map((provider, index) => (
        reuseIndexes.has(index) ? { ...provider, reuseApiKey: true } : provider
      ));
    }
    if (unmatchedKey.length > 0) {
      const names = unmatchedKey.map(item => `「${item.name}」`).join('、');
      const keepSaving = await webConsoleConfirm(
        `供应商 ${names} 的名称或 Base URL 变更后无法自动匹配原密钥（也可能存在重复 Base URL）。\n继续保存会清除这些供应商的密钥。`,
        { title: '无法匹配原密钥', confirmText: '继续保存', cancelText: '返回填写' },
      );
      if (!keepSaving) {
        focusModelProviderApiKey(unmatchedKey[0].index);
        return;
      }
    }
    if (!isCurrentSave()) {
      setStatus('模型供应商草稿已变化，本次保存未发送。', 'warn');
      return;
    }
    const draft = readSettingsDraft();
    draft.modelProviders = providersToSave;
    const result = await agentPostJson('/api/agent-workbench/settings', draft);
    const draftUnchanged = isCurrentSave();
    // 不能整体 renderPayload（会覆盖当前会话详情），但必须吸收保存响应里的权威配置，
    // 否则后续刷新失败时输入区仍拿着旧的供应商列表，下一次保存会把它写回去。
    if (result?.data?.config) {
      if (!agentWorkbenchState.payload) agentWorkbenchState.payload = {};
      agentWorkbenchState.payload.config = result.data.config;
      if (draftUnchanged) applySettings(result.data.config);
    }
    if (!draftUnchanged) {
      setStatus('模型供应商已保存；检测到保存期间的新编辑，草稿已保留。', 'warn');
      return;
    }
    agentWorkbenchState.modelProviderDraft = [];
    agentWorkbenchState.modelManagerDirty = false;
    closeModelManager(true);
    // 设置接口返回的是默认页载荷，不能直接 renderPayload：否则当前打开的会话
    // 会丢失消息/Diff/事件与超过 30 条的分页。关闭弹层后按当前上下文重新拉取。
    try {
      await refreshAgentWorkbench({ quiet: true, force: true });
      setStatus('模型供应商已保存。');
    } catch (error) {
      setStatus(`模型供应商已保存，但刷新工作台失败：${error.message}`, 'warn');
    }
  } catch (error) {
    if (!isCurrentSave()) return;
    if (error?.code === 'AGENT_PROVIDER_KEY_BASE_MISMATCH') {
      await webConsoleAlert(`${error.message}\n\n请重新填写 API Key，或再次保存并选择「沿用原密钥」。`);
      const firstName = String(error?.raw?.providers?.[0]?.name || '');
      const index = (Array.isArray(providers) ? providers : [])
        .findIndex(item => String(item?.name || '') === firstName);
      focusModelProviderApiKey(index >= 0 ? index : 0);
      return;
    }
    await webConsoleAlert(error.message);
  } finally {
    if (agentWorkbenchState.modelManagerSaveVersion === saveVersion) {
      setModelManagerSaving(false);
    }
    setButtonBusy('agent-model-manager-save', false, '保存', '保存中...');
    renderModelManager();
  }
}

// 左栏：供应商列表（状态点 = 名称/地址/模型齐备）；字段编辑时单独重渲染，不动编辑区 DOM
function renderModelManagerRail() {
  const list = getElement('agent-model-manager-list');
  if (!list) return;
  const draft = Array.isArray(agentWorkbenchState.modelProviderDraft) ? agentWorkbenchState.modelProviderDraft : [];
  if (agentWorkbenchState.modelManagerActiveIndex >= draft.length) {
    agentWorkbenchState.modelManagerActiveIndex = Math.max(0, draft.length - 1);
  }
  list.innerHTML = draft.map((provider, index) => {
    const configured = Boolean(provider.name && provider.baseApi && (provider.models || []).length);
    const health = getProviderHealth(provider);
    const dotClass = health
      ? (health.ok ? ' is-ok' : ' is-error')
      : (configured ? ' is-ok' : '');
    const dotTitle = health
      ? `${health.ok ? '最近测试成功' : '最近测试失败'}${health.latencyMs ? ` · ${health.latencyMs}ms` : ''}${health.error ? ` · ${health.error}` : ''}`
      : (configured ? '配置完整' : '配置不完整');
    return `<button type="button" class="agent-model-manager-provider${index === agentWorkbenchState.modelManagerActiveIndex ? ' is-active' : ''}" data-manager-provider-index="${index}">
      <span>${escapeHtml(provider.name || '未命名供应商')}</span>
      <small>${escapeHtml((provider.baseApi || '').replace(/^https?:\/\//, '').slice(0, 24))}</small>
      <i class="agent-model-dot${dotClass}" title="${escapeHtml(dotTitle)}"></i>
    </button>`;
  }).join('');
}

function renderModelManager() {
  syncProviderModelsContext();
  renderModelManagerRail();
  renderModelManagerEditor();
  // 供应商标签/编辑器按钮是动态 innerHTML 重建的：重绘后立刻重新套用全局只读禁用，
  // 不能等下一次权限轮询，否则只读下会出现可点的保存/获取模型/测试连接。
  if (typeof syncAgentWriteControls === 'function') syncAgentWriteControls();
}

// 新增供应商草稿：左栏按钮和编辑区空状态共用同一入口
function addModelProviderDraft() {
  if (agentWorkbenchState.modelManagerSaving === true) return;
  if (!Array.isArray(agentWorkbenchState.modelProviderDraft)) agentWorkbenchState.modelProviderDraft = [];
  agentWorkbenchState.modelProviderDraft.push({ name: '', baseApi: '', apiKey: '', apiKeyConfigured: false, models: [] });
  agentWorkbenchState.modelManagerActiveIndex = agentWorkbenchState.modelProviderDraft.length - 1;
  agentWorkbenchState.modelManagerDirty = true;
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  renderModelManager();
  getElement('agent-model-manager-editor')?.querySelector('[data-manager-field="name"]')?.focus();
}

// 供应商预设选择器见 agent-provider-picker.js（在 agent-workbench.js 之前加载）。

// 右栏：当前供应商编辑器（字段编辑不重渲染此区域，避免打断输入）
function renderModelManagerEditor() {
  const editor = getElement('agent-model-manager-editor');
  if (!editor) return;
  editor.setAttribute('aria-busy', agentWorkbenchState.modelManagerSaving === true ? 'true' : 'false');
  const draft = Array.isArray(agentWorkbenchState.modelProviderDraft) ? agentWorkbenchState.modelProviderDraft : [];
  // 空列表时隐藏左栏，避免和空状态卡片里的“添加供应商”重复
  editor.closest('.agent-model-manager-layout')?.classList.toggle('is-empty', !draft.length);
  if (!draft.length) {
    editor.innerHTML = `
      <div class="agent-manager-empty">
        <span class="agent-manager-empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="M2.5 9.5h19"/><path d="M8 15h4"/></svg>
        </span>
        <strong>还没有自定义供应商</strong>
        <p>添加一个渠道后，就能在这里填写接口地址、密钥并维护模型列表。</p>
        <button type="button" class="agent-quiet-btn is-primary" data-manager-empty-add>＋ 添加供应商</button>
      </div>`;
    return;
  }
  const provider = draft[agentWorkbenchState.modelManagerActiveIndex] || draft[0];
  const preset = findProviderPreset(provider);
  const health = getProviderHealth(provider);
  const modelNames = (provider.models || []).map(modelEntryName).filter(Boolean);
  const selectedModelCount = [...(agentWorkbenchState.modelManagerSelectedModels || [])]
    .filter(index => index >= 0 && index < (provider.models || []).length).length;
  const testModelOptions = modelNames.length
    ? modelNames.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')
    : '<option value="">无模型</option>';
  const modelRows = (provider.models || []).map((model, modelIndex) => {
    const modelName = typeof model === 'string' ? model : (model?.name || '');
    const badges = [];
    if (typeof model === 'object') {
      const context = Math.round(Number(model?.context) || 0);
      if (context > 0) badges.push(formatContextBadge(context));
      if (model?.vision === true) badges.push('视觉');
      if (model?.vision === false) badges.push('纯文本');
      if (Number(model?.output) > 0) badges.push(`输出 ${formatContextBadge(Number(model.output))}`);
    }
    const checked = agentWorkbenchState.modelManagerSelectedModels?.has(modelIndex) === true;
    return `
    <div class="agent-manager-model-row${checked ? ' is-checked' : ''}" data-manager-model-index="${modelIndex}">
      <span class="agent-manager-model-drag" draggable="true" data-manager-model-drag="${modelIndex}" title="拖拽排序" aria-hidden="true">⠿</span>
      <input type="checkbox" class="agent-manager-model-check" data-manager-model-check="${modelIndex}" ${checked ? 'checked' : ''} aria-label="选择模型 ${escapeHtml(modelName)}" />
      <button type="button" class="agent-manager-model-edit agent-manager-model-name" data-manager-model-edit="${modelIndex}" title="编辑模型参数"><strong>${escapeHtml(modelName)}</strong></button>
      <span class="agent-manager-model-badges" data-manager-badges="${escapeHtml(modelName)}">${badges.map(chip => `<small class="agent-manager-badge">${escapeHtml(chip)}</small>`).join('')}</span>
      <button type="button" class="agent-manager-model-move" data-manager-model-up="${modelIndex}" ${modelIndex === 0 ? 'disabled' : ''} aria-label="上移模型" title="上移"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg></button>
      <button type="button" class="agent-manager-model-move" data-manager-model-down="${modelIndex}" ${modelIndex === (provider.models || []).length - 1 ? 'disabled' : ''} aria-label="下移模型" title="下移"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
      <button type="button" class="agent-manager-model-edit" data-manager-model-edit="${modelIndex}" aria-label="编辑模型"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
      <button type="button" class="agent-manager-model-remove" data-manager-model-remove="${modelIndex}" aria-label="删除模型"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button>
    </div>`;
  }).join('');
  editor.innerHTML = `
    <div class="agent-manager-editor-head">
      <strong>${escapeHtml(provider.name || '未命名供应商')}</strong>
      <span class="agent-manager-editor-actions">
        ${preset?.keyUrl ? `<a class="agent-manager-key-link" href="${escapeHtml(preset.keyUrl)}" target="_blank" rel="noopener noreferrer">获取 API Key</a>` : ''}
        ${preset ? '<button type="button" class="agent-quiet-btn" data-manager-preset-reset title="用预设模型列表替换当前模型">恢复预设模型</button>' : ''}
        ${preset ? '<button type="button" class="agent-quiet-btn" data-manager-preset-sync title="从内置 ZCode 运行时读取预设模型并补齐缺失项">同步运行时预设</button>' : ''}
        <button type="button" class="agent-quiet-btn" data-manager-provider-duplicate title="复制地址、协议和模型列表，API Key 需重新填写">复制供应商</button>
        <button type="button" class="agent-quiet-btn" data-manager-provider-remove="${agentWorkbenchState.modelManagerActiveIndex}">删除供应商</button>
      </span>
    </div>
    <div class="agent-manager-field-grid">
      <label>名称<input type="text" data-manager-field="name" value="${escapeHtml(provider.name || '')}" maxlength="40" placeholder="如：硅基流动" /></label>
      <label>Base URL<input type="text" data-manager-field="baseApi" value="${escapeHtml(provider.baseApi || '')}" maxlength="300" placeholder="https://api.example.com/v1" /></label>
      <label>API 格式<select data-manager-field="apiProtocol">
        <option value=""${!provider.apiProtocol ? ' selected' : ''}>跟随主接口</option>
        <option value="openai"${provider.apiProtocol === 'openai' ? ' selected' : ''}>OpenAI 兼容（chat/completions）</option>
        <option value="openai-responses"${provider.apiProtocol === 'openai-responses' ? ' selected' : ''}>OpenAI Responses（/v1/responses）</option>
        <option value="anthropic"${provider.apiProtocol === 'anthropic' ? ' selected' : ''}>Anthropic（Claude Messages API）</option>
        <option value="grok"${provider.apiProtocol === 'grok' ? ' selected' : ''}>Grok（xAI，OpenAI 兼容）</option>
      </select></label>
      <label>API Key<span class="agent-manager-key-wrap"><input type="password" data-manager-field="apiKey" value="" placeholder="${provider.apiKeyConfigured ? '已配置（留空保持）' : '未配置'}" autocomplete="new-password" /><button type="button" class="agent-manager-key-eye" data-manager-key-eye aria-label="显示或隐藏密钥"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 12S5.6 5.8 12 5.8 21.8 12 21.8 12 18.4 18.2 12 18.2 2.2 12 2.2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button></span></label>
    </div>
    <p class="agent-manager-test-result${health ? ' is-visible' : ' hidden'}${health?.ok ? ' is-ok' : ' is-error'}" data-manager-test-result>${escapeHtml(formatProviderHealthText(health))}</p>
    <div class="agent-manager-bulk-bar${selectedModelCount ? '' : ' hidden'}" data-manager-bulk-bar>
      <span class="agent-manager-bulk-count" data-manager-bulk-count>已选 ${selectedModelCount} 个</span>
      <input type="text" inputmode="numeric" data-manager-bulk-context placeholder="上下文 Token" maxlength="12" aria-label="批量上下文窗口" />
      <input type="text" inputmode="numeric" data-manager-bulk-output placeholder="最大输出" maxlength="12" aria-label="批量最大输出" />
      <select data-manager-bulk-vision aria-label="批量视觉能力"><option value="">视觉不修改</option><option value="true">支持视觉</option><option value="false">纯文本</option></select>
      <select data-manager-bulk-clear aria-label="批量清空参数">
        <option value="">清空参数：不清理</option>
        <option value="context">清空上下文</option>
        <option value="output">清空最大输出</option>
        <option value="vision">清除视觉设置</option>
        <option value="all">清空全部参数</option>
      </select>
      <button type="button" class="agent-quiet-btn" data-manager-bulk-apply>应用到所选</button>
      <button type="button" class="agent-quiet-btn agent-manager-bulk-remove" data-manager-bulk-remove>删除所选</button>
    </div>
    <div class="agent-manager-models-head"><span>模型列表</span><span class="agent-manager-models-actions"><select class="agent-manager-test-model" data-manager-test-model aria-label="测试连接使用的模型" ${modelNames.length ? '' : 'disabled'}>${testModelOptions}</select><select class="agent-manager-test-mode" data-manager-test-mode aria-label="连接测试模式"><option value="chat">普通对话</option><option value="stream">流式响应</option><option value="tools">工具调用</option></select><button type="button" class="agent-quiet-btn" data-manager-provider-test title="发送一次最小请求，验证 Base URL、密钥、协议和所选模型（会消耗少量 Token）">测试连接</button><button type="button" class="agent-quiet-btn" data-manager-model-fetch-btn title="向供应商请求 /v1/models 并批量添加">⟳ 获取模型</button><button type="button" class="agent-quiet-btn" data-manager-model-add-btn>＋ 添加模型</button></span></div>
    <div class="agent-manager-model-list">${modelRows || '<p class="agent-model-manager-hint">还没有模型。</p>'}</div>`;
  renderModelManagerBadges();
}

// 上下文徽章文本：1M / 200K 形式
function formatContextBadge(limit) {
  return limit >= 1000000 ? `${Math.round(limit / 100000) / 10}M` : `${Math.round(limit / 1000)}K`;
}

// 模型徽章：自定义值（draft 对象条目）优先，无自定义才查 models.dev 表
function renderModelManagerBadges() {
  const editor = getElement('agent-model-manager-editor');
  if (!editor) return;
  const nodes = [...editor.querySelectorAll('[data-manager-badges]')];
  if (!nodes.length) return;
  const provider = agentWorkbenchState.modelProviderDraft[agentWorkbenchState.modelManagerActiveIndex];
  const draftByName = new Map((provider?.models || [])
    .filter(item => typeof item === 'object')
    .map(item => [item.name, item]));
  const autoNames = nodes
    .map(node => node.dataset.managerBadges)
    .filter(name => {
      const custom = draftByName.get(name);
      return !(custom && (Number(custom.context) > 0 || custom.vision !== undefined));
    });
  for (const node of nodes) {
    const custom = draftByName.get(node.dataset.managerBadges);
    if (!custom || (Number(custom.context) <= 0 && custom.vision === undefined)) continue;
    node.innerHTML = [
      ...(Number(custom.context) > 0 ? [formatContextBadge(Number(custom.context))] : []),
      ...(custom.vision === true ? ['视觉'] : custom.vision === false ? ['纯文本'] : []),
    ].map(chip => `<small class="agent-manager-badge">${escapeHtml(chip)}</small>`).join('');
  }
  if (!autoNames.length) return;
  fetchJson(`/api/agent-workbench/model-badges?models=${encodeURIComponent(autoNames.join(','))}`).then(result => {
    const badges = result?.badges || {};
    for (const node of nodes) {
      const badge = badges[node.dataset.managerBadges];
      if (!badge) continue;
      const chips = [];
      if (badge.contextLimit >= 1000) chips.push(formatContextBadge(badge.contextLimit));
      if (badge.vision === true) chips.push('视觉');
      if (chips.length) node.innerHTML = chips.map(chip => `<small class="agent-manager-badge">${escapeHtml(chip)}</small>`).join('');
    }
  }).catch(() => { });
}

// 表单内联错误：不弹全局 alert（其全屏遮罩 z-9999 会盖住 z-90 的表单弹窗，造成整个弹窗假死）
function showModelFormError(text) {
  const errorEl = getElement('agent-model-form-error');
  if (!errorEl) return;
  errorEl.textContent = String(text || '');
  errorEl.classList.remove('hidden');
}

function clearModelFormError() {
  const errorEl = getElement('agent-model-form-error');
  errorEl?.classList.add('hidden');
}

// 添加/编辑模型弹窗：editIndex = -1 时新增，否则编辑 draft.models 里的该条
function openModelForm(editIndex = -1) {
  const provider = agentWorkbenchState.modelProviderDraft[agentWorkbenchState.modelManagerActiveIndex];
  if (!provider) return;
  const existing = editIndex >= 0 ? (provider.models || [])[editIndex] : null;
  const name = typeof existing === 'object' ? existing?.name : existing;
  const context = typeof existing === 'object' ? Math.round(Number(existing?.context) || 0) : 0;
  const output = typeof existing === 'object' ? Math.round(Number(existing?.output) || 0) : 0;
  const vision = typeof existing === 'object' && existing?.vision === true ? 'true' : typeof existing === 'object' && existing?.vision === false ? 'false' : '';
  getElement('agent-model-form-title').textContent = editIndex >= 0 ? '编辑模型' : '添加模型';
  getElement('agent-model-form-name').value = String(name || '');
  getElement('agent-model-form-context').value = context > 0 ? String(context) : '';
  getElement('agent-model-form-output').value = output > 0 ? String(output) : '';
  getElement('agent-model-form-vision').value = vision;
  agentWorkbenchState.modelFormEditIndex = editIndex;
  getElement('agent-model-form-mask').classList.remove('hidden');
  getElement('agent-model-form-name').focus();
}

function closeModelForm() {
  getElement('agent-model-form-mask')?.classList.add('hidden');
}

function submitModelForm() {
  const provider = agentWorkbenchState.modelProviderDraft[agentWorkbenchState.modelManagerActiveIndex];
  if (!provider) return;
  const name = String(getElement('agent-model-form-name').value || '').trim();
  if (!name) {
    showModelFormError('模型 ID 不能为空。');
    return;
  }
  const context = Math.max(0, Math.round(Number(getElement('agent-model-form-context').value) || 0));
  const vision = getElement('agent-model-form-vision').value;
  const output = Math.max(0, Math.round(Number(getElement('agent-model-form-output').value) || 0));
  const entry = { name };
  if (context > 0) entry.context = context;
  if (vision === 'true') entry.vision = true;
  else if (vision === 'false') entry.vision = false;
  if (output > 0) entry.output = output;
  const models = provider.models || [];
  const editIndex = agentWorkbenchState.modelFormEditIndex;
  const duplicateIndex = models.findIndex((item, index) => index !== editIndex && (typeof item === 'string' ? item : item?.name) === name);
  if (duplicateIndex >= 0) {
    showModelFormError(`模型 ${name} 已在列表中（同一供应商不允许重名）。点列表中的模型名可编辑它的参数。`);
    return;
  }
  if (editIndex >= 0 && models[editIndex] !== undefined) models[editIndex] = entry;
  else models.push(entry);
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  closeModelForm();
  renderModelManager();
}

// ===== 获取模型：请求供应商 /v1/models，勾选后批量并入当前供应商草稿 =====

// 模型条目的名字：draft 里可能是字符串名或 {name,...} 对象
function modelEntryName(model) {
  return typeof model === 'string' ? model : String(model?.name || '');
}

function getActiveModelProviderDraft() {
  return agentWorkbenchState.modelProviderDraft[agentWorkbenchState.modelManagerActiveIndex] || null;
}

// 供应商连接健康状态见 agent-provider-picker.js。

function showProviderModelsError(text) {
  const errorEl = getElement('agent-provider-models-error');
  if (!errorEl) return;
  errorEl.textContent = String(text || '');
  errorEl.classList.remove('hidden');
}

function clearProviderModelsError() {
  getElement('agent-provider-models-error')?.classList.add('hidden');
}

function setProviderModelsBusy(busy, text = '') {
  agentWorkbenchState.providerModelsLoading = busy === true;
  const subtitle = getElement('agent-provider-models-subtitle');
  if (subtitle) subtitle.textContent = text || (busy ? '正在请求供应商的模型列表…' : '勾选要添加的模型');
  const retry = getElement('agent-provider-models-retry');
  if (retry) retry.disabled = busy;
  const save = getElement('agent-provider-models-save');
  if (save) save.disabled = busy;
}

function renderProviderModelsList() {
  const list = getElement('agent-provider-models-list');
  if (!list) return;
  const provider = getActiveModelProviderDraft();
  const existing = new Set((provider?.models || []).map(modelEntryName).filter(Boolean));
  const keyword = String(getElement('agent-provider-models-filter')?.value || '').trim().toLowerCase();
  const source = agentWorkbenchState.providerModelsRemote || [];
  const visible = keyword ? source.filter(name => name.toLowerCase().includes(keyword)) : source;
  if (agentWorkbenchState.providerModelsLoading) {
    list.innerHTML = '<p class="agent-model-manager-hint">正在获取模型列表…</p>';
    updateProviderModelsCount();
    return;
  }
  if (!visible.length) {
    list.innerHTML = `<p class="agent-model-manager-hint">${source.length ? '没有匹配的模型。' : '还没有拿到模型列表，检查 Base URL 后点「重新获取」。'}</p>`;
    updateProviderModelsCount();
    return;
  }
  list.innerHTML = visible.map(name => {
    const added = existing.has(name);
    const checked = agentWorkbenchState.providerModelsSelected.has(name);
    return `<label class="agent-provider-models-item${added ? ' is-added' : ''}" title="${escapeHtml(name)}">
      <input type="checkbox" data-provider-model="${escapeHtml(name)}"${checked ? ' checked' : ''}${added ? ' disabled' : ''} />
      <span>${escapeHtml(name)}</span>
      ${added ? '<small>已在列表</small>' : ''}
    </label>`;
  }).join('');
  updateProviderModelsCount();
}

function updateProviderModelsCount() {
  const provider = getActiveModelProviderDraft();
  const existing = new Set((provider?.models || []).map(modelEntryName).filter(Boolean));
  const source = agentWorkbenchState.providerModelsRemote || [];
  const pending = source.filter(name => !existing.has(name));
  const selected = pending.filter(name => agentWorkbenchState.providerModelsSelected.has(name)).length;
  const countEl = getElement('agent-provider-models-count');
  if (countEl) countEl.textContent = source.length ? `共 ${source.length} 个模型，可添加 ${pending.length} 个，已选 ${selected} 个` : '';
  const selectAll = getElement('agent-provider-models-selectall');
  if (selectAll) {
    selectAll.checked = pending.length > 0 && selected === pending.length;
    selectAll.disabled = pending.length === 0;
  }
  const save = getElement('agent-provider-models-save');
  if (save) save.disabled = agentWorkbenchState.providerModelsLoading || selected === 0;
}

async function requestProviderModels() {
  syncProviderModelsContext();
  const provider = getActiveModelProviderDraft();
  if (!provider) return;
  const baseApi = String(provider.baseApi || '').trim();
  if (!baseApi) {
    showProviderModelsError('请先填写 Base URL，再获取模型列表。');
    return;
  }
  const target = {
    provider,
    index: Number(agentWorkbenchState.modelManagerActiveIndex) || 0,
    generation: advanceProviderModelsGeneration(),
    identity: getProviderModelsIdentity(provider),
  };
  agentWorkbenchState.providerModelsTarget = target;
  clearProviderModelsError();
  agentWorkbenchState.providerModelsRemote = [];
  agentWorkbenchState.providerModelsSelected = new Set();
  setProviderModelsBusy(true);
  getElement('agent-provider-models-toolbar')?.classList.add('hidden');
  renderProviderModelsList();
  try {
    const result = await agentPostJson('/api/agent-workbench/provider-models', {
      name: provider.name || '',
      baseApi,
      apiKey: provider.apiKey || '',
      apiProtocol: provider.apiProtocol || '',
    });
    if (!isProviderModelsRequestCurrent(target)) return;
    agentWorkbenchState.providerModelsRemote = Array.isArray(result?.models) ? result.models : [];
    const label = provider.name || baseApi;
    getElement('agent-provider-models-title').textContent = `获取模型 · ${label}`;
    setProviderModelsBusy(false);
    getElement('agent-provider-models-toolbar')?.classList.remove('hidden');
    // 默认勾选全部未添加的模型：常见用法就是「全部加进来」
    const existing = new Set((provider.models || []).map(modelEntryName).filter(Boolean));
    agentWorkbenchState.providerModelsSelected = new Set(
      agentWorkbenchState.providerModelsRemote.filter(name => !existing.has(name))
    );
    renderProviderModelsList();
  } catch (error) {
    if (!isProviderModelsRequestCurrent(target)) return;
    agentWorkbenchState.providerModelsRemote = [];
    agentWorkbenchState.providerModelsSelected = new Set();
    setProviderModelsBusy(false, '获取失败');
    renderProviderModelsList();
    // 404 说明当前运行的控制台进程还没注册该路由（前端文件即时生效、路由需重启 Bot 进程），
    // 通用兜底文案「没有找到对应的数据或接口」会让人误以为供应商地址错了
    const message = Number(error?.status) === 404
      ? '当前控制台进程还没有「获取模型」接口，请重启 Bot（Yunzai）后刷新本页再试。'
      : (error?.message || '获取模型列表失败。');
    showProviderModelsError(message);
  } finally {
    if (isProviderModelsRequestCurrent(target)) {
      if (typeof syncAgentWriteControls === 'function') syncAgentWriteControls();
    } else if (agentWorkbenchState.providerModelsTarget === target) {
      // 身份被原地修改且没有后继请求时，清理本次 loading；有后继请求时 target 已不同，不能碰它。
      advanceProviderModelsGeneration();
      agentWorkbenchState.providerModelsTarget = null;
      agentWorkbenchState.providerModelsLoading = false;
      renderProviderModelsList();
      if (typeof syncAgentWriteControls === 'function') syncAgentWriteControls();
    }
  }
}

function setProviderTestStatus(text = '', tone = '') {
  const status = getElement('agent-model-manager-editor')?.querySelector('[data-manager-test-result]');
  if (!status) return;
  status.textContent = String(text || '');
  status.classList.toggle('hidden', !text);
  status.classList.toggle('is-visible', Boolean(text));
  status.classList.toggle('is-ok', tone === 'ok');
  status.classList.toggle('is-error', tone === 'error');
}

async function testModelProvider() {
  const provider = getActiveModelProviderDraft();
  if (!provider) return;
  const baseApi = String(provider.baseApi || '').trim();
  if (!baseApi) {
    setProviderTestStatus('请先填写 Base URL 再测试连接。', 'error');
    return;
  }
  if (!(provider.models || []).length) {
    setProviderTestStatus('请先添加至少一个模型再测试连接。', 'error');
    return;
  }
  const button = getElement('agent-model-manager-editor')?.querySelector('[data-manager-provider-test]');
  if (button) {
    button.disabled = true;
    button.textContent = '测试中...';
  }
  const testMode = String(getElement('agent-model-manager-editor')?.querySelector('[data-manager-test-mode]')?.value || 'chat');
  const modeLabel = testMode === 'stream' ? '流式响应' : testMode === 'tools' ? '工具调用' : '对话';
  setProviderTestStatus(`正在执行${modeLabel}测试…`, '');
  try {
    const testModel = getElement('agent-model-manager-editor')?.querySelector('[data-manager-test-model]')?.value
      || modelEntryName(provider.models?.[0])
      || '';
    const result = await agentPostJson('/api/agent-workbench/provider-test', {
      name: provider.name || '',
      baseApi,
      apiKey: provider.apiKey || '',
      apiProtocol: provider.apiProtocol || '',
      models: provider.models,
      model: testModel,
      mode: testMode,
    });
    const entry = { ...result, checkedAt: new Date().toISOString() };
    setProviderHealth(provider, entry);
    setProviderTestStatus(formatProviderHealthText(entry), result.ok === true ? 'ok' : 'error');
  } catch (error) {
    const entry = { ok: false, error: error?.message || '测试失败', checkedAt: new Date().toISOString() };
    setProviderHealth(provider, entry);
    setProviderTestStatus(`测试失败：${entry.error}`, 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = '测试连接';
    }
    if (typeof syncAgentWriteControls === 'function') syncAgentWriteControls();
  }
}

function openProviderModels() {
  syncProviderModelsContext();
  const provider = getActiveModelProviderDraft();
  if (!provider) return;
  const modal = getElement('agent-provider-models-mask');
  if (!modal) return;
  advanceProviderModelsGeneration();
  agentWorkbenchState.providerModelsTarget = null;
  agentWorkbenchState.providerModelsRemote = [];
  agentWorkbenchState.providerModelsSelected = new Set();
  agentWorkbenchState.providerModelsLoading = false;
  clearProviderModelsError();
  const filter = getElement('agent-provider-models-filter');
  if (filter) filter.value = '';
  getElement('agent-provider-models-title').textContent = `获取模型 · ${provider.name || provider.baseApi || '未命名供应商'}`;
  getElement('agent-provider-models-toolbar')?.classList.add('hidden');
  modal.classList.remove('hidden');
  requestProviderModels();
}

function closeProviderModels() {
  advanceProviderModelsGeneration();
  agentWorkbenchState.providerModelsTarget = null;
  agentWorkbenchState.providerModelsRemote = [];
  agentWorkbenchState.providerModelsSelected = new Set();
  agentWorkbenchState.providerModelsLoading = false;
  getElement('agent-provider-models-mask')?.classList.add('hidden');
}

// 把勾选的模型并入当前供应商草稿（跳过重名，保持原有条目与自定义参数）
function applyProviderModels() {
  const provider = getActiveModelProviderDraft();
  if (!provider) return;
  const target = agentWorkbenchState.providerModelsTarget;
  if (!isProviderModelsRequestCurrent(target)) {
    showProviderModelsError('供应商已切换或模型列表已失效，请重新获取后再添加。');
    return;
  }
  const existing = new Set((provider.models || []).map(modelEntryName).filter(Boolean));
  const selected = agentWorkbenchState.providerModelsRemote
    .filter(name => agentWorkbenchState.providerModelsSelected.has(name) && !existing.has(name));
  if (!selected.length) {
    showProviderModelsError('请至少勾选一个要添加的模型。');
    return;
  }
  provider.models = [
    ...(provider.models || []),
    ...selected.map(name => ({ name })),
  ];
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  const addedCount = selected.length;
  closeProviderModels();
  renderModelManager();
  setStatus(`已添加 ${addedCount} 个模型，记得点「保存」写入配置。`);
}

function syncModelManagerBulkBar() {
  const provider = getActiveModelProviderDraft();
  const total = Array.isArray(provider?.models) ? provider.models.length : 0;
  const selected = [...(agentWorkbenchState.modelManagerSelectedModels || [])]
    .filter(index => index >= 0 && index < total);
  agentWorkbenchState.modelManagerSelectedModels = new Set(selected);
  const bar = getElement('agent-model-manager-editor')?.querySelector('[data-manager-bulk-bar]');
  if (!bar) return;
  bar.classList.toggle('hidden', selected.length === 0);
  const count = bar.querySelector('[data-manager-bulk-count]');
  if (count) count.textContent = `已选 ${selected.length} 个`;
}

function selectedModelIndexesForActiveProvider() {
  const provider = getActiveModelProviderDraft();
  const total = Array.isArray(provider?.models) ? provider.models.length : 0;
  return [...(agentWorkbenchState.modelManagerSelectedModels || [])]
    .filter(index => index >= 0 && index < total)
    .sort((left, right) => left - right);
}

function moveActiveProviderModel(index = 0, delta = 0) {
  const provider = getActiveModelProviderDraft();
  const models = Array.isArray(provider?.models) ? provider.models : [];
  const from = Number(index);
  const to = from + Number(delta);
  if (!Number.isInteger(from) || from < 0 || from >= models.length || to < 0 || to >= models.length) return;
  const [item] = models.splice(from, 1);
  models.splice(to, 0, item);
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  renderModelManager();
}

function moveActiveProviderModelTo(fromIndex = 0, toIndex = 0) {
  const provider = getActiveModelProviderDraft();
  const models = Array.isArray(provider?.models) ? provider.models : [];
  const from = Number(fromIndex);
  const to = Number(toIndex);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= models.length || to < 0 || to >= models.length || from === to) return;
  const [item] = models.splice(from, 1);
  models.splice(to, 0, item);
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  renderModelManager();
}

function applyModelBulkEdit() {
  const provider = getActiveModelProviderDraft();
  const indexes = selectedModelIndexesForActiveProvider();
  if (!provider || !indexes.length) return;
  const editor = getElement('agent-model-manager-editor');
  const context = Math.max(0, Math.round(Number(editor?.querySelector('[data-manager-bulk-context]')?.value) || 0));
  const output = Math.max(0, Math.round(Number(editor?.querySelector('[data-manager-bulk-output]')?.value) || 0));
  const visionValue = String(editor?.querySelector('[data-manager-bulk-vision]')?.value || '');
  const clearValue = String(editor?.querySelector('[data-manager-bulk-clear]')?.value || '');
  if (context <= 0 && output <= 0 && !visionValue && !clearValue) {
    webConsoleAlert('至少填写上下文、最大输出、视觉能力或清空选项中的一项。');
    return;
  }
  for (const index of indexes) {
    const current = provider.models[index];
    const entry = typeof current === 'object' ? { ...current } : { name: modelEntryName(current) };
    if (context > 0) entry.context = context;
    if (output > 0) entry.output = output;
    if (visionValue === 'true') entry.vision = true;
    else if (visionValue === 'false') entry.vision = false;
    if (clearValue === 'context' || clearValue === 'all') delete entry.context;
    if (clearValue === 'output' || clearValue === 'all') delete entry.output;
    if (clearValue === 'vision' || clearValue === 'all') delete entry.vision;
    provider.models[index] = entry;
  }
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  renderModelManager();
  setStatus(`已批量更新 ${indexes.length} 个模型，记得点「保存」写入配置。`);
}

async function removeSelectedModels() {
  const provider = getActiveModelProviderDraft();
  const indexes = selectedModelIndexesForActiveProvider();
  if (!provider || !indexes.length) return;
  const confirmed = await webConsoleConfirm(`确定删除所选的 ${indexes.length} 个模型吗？`, {
    title: '删除所选模型',
    confirmText: '删除',
  });
  if (!confirmed) return;
  for (const index of indexes.sort((left, right) => right - left)) provider.models.splice(index, 1);
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  renderModelManager();
  setStatus(`已删除 ${indexes.length} 个模型，记得点「保存」写入配置。`);
}

function duplicateActiveProvider() {
  const source = getActiveModelProviderDraft();
  const draft = agentWorkbenchState.modelProviderDraft;
  if (!source || !Array.isArray(draft)) return;
  if (draft.length >= 8) {
    webConsoleAlert('最多只能保存 8 个自定义供应商，请先删除一个再复制。');
    return;
  }
  const baseName = String(source.name || '供应商').slice(0, 36);
  let name = `${baseName} 副本`;
  let suffix = 2;
  while (draft.some(provider => provider.name === name)) {
    name = `${baseName} 副本 ${suffix}`.slice(0, 40);
    suffix += 1;
  }
  draft.push({
    ...source,
    name,
    apiKey: '',
    apiKeyConfigured: false,
    models: (source.models || []).map(item => (typeof item === 'object' ? { ...item } : item)),
  });
  agentWorkbenchState.modelManagerActiveIndex = draft.length - 1;
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  renderModelManager();
  getElement('agent-model-manager-editor')?.querySelector('[data-manager-field="apiKey"]')?.focus();
  setStatus(`已复制为「${name}」，请填写 API Key 后保存。`);
}

async function resetActiveProviderModelsFromPreset() {
  const provider = getActiveModelProviderDraft();
  const preset = findProviderPreset(provider || {});
  if (!provider || !preset) return;
  const confirmed = await webConsoleConfirm(`用「${preset.name}」的预设模型列表替换当前模型列表吗？当前模型参数会被覆盖。`, {
    title: '恢复预设模型',
    confirmText: '替换',
  });
  if (!confirmed) return;
  provider.models = (preset.models || []).slice(0, 30).map(name => ({ name }));
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  renderModelManager();
  setStatus(`已恢复 ${provider.models.length} 个预设模型，记得点「保存」写入配置。`);
}

// 从内置 ZCode 运行时读取预设模型，把静态预设里缺失的模型补进当前供应商；不覆盖已有参数。
async function syncActiveProviderModelsFromRuntime() {
  const provider = getActiveModelProviderDraft();
  const preset = findProviderPreset(provider || {});
  if (!provider || !preset) return;
  let result;
  setStatus('正在从上游同步供应商预设…');
  try {
    result = await fetchJson('/api/agent-workbench/provider-presets?refresh=1');
  } catch (error) {
    setStatus('同步供应商预设失败');
    webConsoleAlert(error?.message || '读取运行时预设失败');
    return;
  }
  const runtimePresets = Array.isArray(result?.presets) ? result.presets : [];
  const runtimePreset = runtimePresets.find(item => item.id === preset.id)
    || runtimePresets.find(item => item.baseApi && item.baseApi === preset.baseApi && (!item.protocol || item.protocol === preset.protocol))
    || runtimePresets.find(item => item.name === preset.name);
  if (!runtimePreset) {
    webConsoleAlert(`运行时预设中没有找到「${preset.name}」的匹配项。`);
    return;
  }
  const existingNames = new Set((provider.models || []).map(modelEntryName).filter(Boolean));
  // 先保留现有模型（包括用户自己加的），再补静态预设与运行时预设，避免同步时误删。
  const merged = [...new Set([
    ...existingNames,
    ...(preset.models || []),
    ...(runtimePreset.models || []),
  ])].slice(0, 30);
  const added = merged.filter(name => !existingNames.has(name));
  const sourceLabel = result.source === 'upstream-github' ? '上游' : '内置运行时';
  if (!added.length) {
    setStatus(`${sourceLabel}预设 revision ${result.revision || 0}：没有新增模型。`);
    return;
  }
  const confirmed = await webConsoleConfirm(
    `${sourceLabel}预设 revision ${result.revision || 0} 可补齐 ${added.length} 个模型：${added.slice(0, 8).join('、')}${added.length > 8 ? '…' : ''}\n\n现有模型与自定义参数会保留。`,
    { title: '同步运行时预设', confirmText: '补齐模型' },
  );
  if (!confirmed) return;
  let badges = {};
  try {
    const badgeResult = await fetchJson(`/api/agent-workbench/model-badges?models=${encodeURIComponent(added.join(','))}`);
    badges = badgeResult?.badges && typeof badgeResult.badges === 'object' ? badgeResult.badges : {};
  } catch {
    badges = {};
  }
  const byName = new Map((provider.models || []).map(item => [modelEntryName(item), item]));
  const buildEntry = name => {
    const badge = badges[name] || {};
    return {
      name,
      ...(Number(badge.contextLimit) > 0 ? { context: Number(badge.contextLimit) } : {}),
      ...(badge.vision === true ? { vision: true } : {}),
    };
  };
  provider.models = merged.map(name => byName.get(name) || buildEntry(name));
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  agentWorkbenchState.modelManagerDirty = true;
  renderModelManager();
  const enriched = added.filter(name => {
    const badge = badges[name] || {};
    return Number(badge.contextLimit) > 0 || badge.vision === true;
  }).length;
  setStatus(`已从运行时预设补齐 ${added.length} 个模型${enriched ? `（${enriched} 个带上下文/视觉元数据）` : ''}，记得点「保存」写入配置。`);
}

function openModelManager() {
  if (agentWorkbenchState.modelManagerSaving === true) return;
  agentWorkbenchState.modelManagerSaveVersion = (Number(agentWorkbenchState.modelManagerSaveVersion) || 0) + 1;
  agentWorkbenchState.modelProviderDraft = getModelProviders().map(provider => ({
    name: provider.name || '',
    baseApi: provider.baseApi || '',
    apiKey: '',
    apiProtocol: provider.apiProtocol || '',
    apiKeyConfigured: provider.apiKeyConfigured === true,
    models: [...(provider.models || [])],
  }));
  agentWorkbenchState.modelManagerDirty = false;
  agentWorkbenchState.modelManagerSelectedModels = new Set();
  renderModelManager();
  getElement('agent-model-manager-mask').classList.remove('hidden');
}

async function closeModelManager(force = false) {
  if (agentWorkbenchState.modelManagerSaving === true && force !== true) return;
  const dialogMask = getElement('web-console-dialog-mask');
  if (force !== true && dialogMask && !dialogMask.classList.contains('hidden')) return;
  if (force !== true && agentWorkbenchState.modelManagerDirty) {
    const discard = await webConsoleConfirm('模型供应商有未保存修改，确定关闭并放弃吗？', {
      title: '放弃未保存修改',
      confirmText: '放弃修改',
      tone: 'warning',
    });
    if (!discard) return;
  }
  if (agentWorkbenchState.modelManagerSaving !== true) {
    agentWorkbenchState.modelManagerSaveVersion = (Number(agentWorkbenchState.modelManagerSaveVersion) || 0) + 1;
  }
  agentWorkbenchState.modelManagerDirty = false;
  getElement('agent-model-manager-mask')?.classList.add('hidden');
}
