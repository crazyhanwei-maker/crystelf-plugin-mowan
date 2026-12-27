// 插件设置页面渲染层。由 plugin-settings.html 在 plugin-settings.js 前加载。

function renderCategoryTabs() {
  const categories = pluginSettingsState.payload?.categories || [];
  const items = pluginSettingsState.payload?.items || [];
  const visibleCategories = categories.filter(category => items.some(item => item.category === category.key && (!pluginSettingsState.searchKeyword || isMatchedBySearch(item))));
  if (!pluginSettingsState.searchKeyword && !visibleCategories.some(item => item.key === pluginSettingsState.activeCategory)) {
    pluginSettingsState.activeCategory = visibleCategories[0]?.key || categories[0]?.key || 'main';
  }
  const container = document.getElementById('plugin-settings-category-tabs');
  container.innerHTML = visibleCategories.map(item => {
    const count = items.filter(entry => entry.category === item.key && isMatchedBySearch(entry)).length;
    return `
    <button class="settings-tab-btn ${pluginSettingsState.activeCategory === item.key ? 'active' : ''}" data-settings-category="${item.key}">${escapeHtml(item.label)} (${count})</button>
  `;
  }).join('');
}

let currentFormOpenDetails = new Set();

function isFormDetailsOpen(key) {
  return currentFormOpenDetails.has(key);
}

function renderGroupTabs() {
  const items = pluginSettingsState.payload?.items || [];
  const searching = Boolean(pluginSettingsState.searchKeyword);
  const groups = [...new Set(items.filter(item => item.category === pluginSettingsState.activeCategory && (!searching || isMatchedBySearch(item))).map(item => item.group))];
  if (!searching && (!pluginSettingsState.activeGroup || !groups.includes(pluginSettingsState.activeGroup))) {
    pluginSettingsState.activeGroup = groups[0] || '';
  }
  const container = document.getElementById('plugin-settings-group-tabs');
  container.innerHTML = groups.map(group => {
    const count = items.filter(item => item.category === pluginSettingsState.activeCategory && item.group === group && isMatchedBySearch(item)).length;
    return `
    <button class="plugin-settings-group-btn ${pluginSettingsState.activeGroup === group ? 'active' : ''}" data-settings-group="${escapeHtml(group)}">
      <span>${escapeHtml(group)}</span>
      <span class="plugin-settings-group-count">${count}</span>
    </button>
  `;
  }).join('');
  // 手机端分组下拉：和左侧抽屉里的分组按钮共用 activeGroup 状态
  const mobileSelect = document.getElementById('plugin-settings-mobile-group');
  const mobileWrap = document.getElementById('plugin-settings-mobile-group-wrap');
  if (mobileSelect) {
    mobileSelect.innerHTML = groups.map(group => {
      const count = items.filter(item => item.category === pluginSettingsState.activeCategory && item.group === group && isMatchedBySearch(item)).length;
      return `<option value="${escapeHtml(group)}">${escapeHtml(group)}（${count}）</option>`;
    }).join('');
    if (groups.includes(pluginSettingsState.activeGroup)) mobileSelect.value = pluginSettingsState.activeGroup;
    else if (groups[0]) mobileSelect.value = groups[0];
  }
  mobileWrap?.classList.toggle('hidden', groups.length === 0);
}

function renderField(item, extraBadgeHtml = '') {
  const rawValue = pluginSettingsState.draft[item.field];
  const value = item.readonly && item.field === 'coreConfig.tools.tts.modelSummary' && pluginSettingsState.ttsModelSummaryDisplay
    ? pluginSettingsState.ttsModelSummaryDisplay
    : rawValue;
  const props = item.componentProps || {};
  const readonly = item.readonly ? 'readonly' : '';
  const typeLabel = item.readonly ? '只读' : item.component;
  const matched = isRecommendationMatched(item.field, value);
  const controlId = getFieldInputId(item.field);
  const ariaLabel = escapeHtml(item.label);
  if (item.component === 'Switch') {
    return `
      <div class="${buildFieldCardClasses(item, matched)}">
        <div class="plugin-settings-field-head">
          <div class="kv-label">${escapeHtml(item.label)}</div>
          <span class="tag plugin-settings-field-type-tag">${escapeHtml(typeLabel)}</span>
          ${extraBadgeHtml}
        </div>
        ${renderFieldMeta(item)}
        ${renderFieldNotice(item)}
        <button type="button" class="plugin-settings-switch ${value ? '' : 'off'}" data-switch-field="${escapeHtml(item.field)}" aria-label="${ariaLabel}" aria-pressed="${value ? 'true' : 'false'}">${value ? '已开启' : '已关闭'}</button>
        <div class="setting-help">${escapeHtml(item.bottomHelpMessage || '')}</div>
      </div>
    `;
  }
  if (item.component === 'InputTextArea') {
    if (item.field === 'ai.knowledgeBase') {
      const segments = parseKnowledgePreview(value ?? '');
      const previewSegments = parseKnowledgePreview(pluginSettingsState.knowledgeGeneratePreview || '');
      const historyPreview = pluginSettingsState.knowledgeHistory.find(item => item.id === pluginSettingsState.knowledgeHistoryPreviewId);
      const diffSummary = historyPreview ? buildKnowledgeDiffSummary(pluginSettingsState.draft['ai.knowledgeBase'] || '', historyPreview.content || '') : null;
      return `
        <div class="${buildFieldCardClasses(item, matched, 'plugin-settings-knowledge-card')}">
          ${renderFieldHead(item, typeLabel, extraBadgeHtml)}
          ${renderFieldMeta(item)}
          ${renderFieldNotice(item)}
          <div class="plugin-settings-knowledge-toolbar">
            <input data-knowledge-generator-query aria-label="知识库生成主题" placeholder="输入主题，联网生成知识片段" value="${escapeHtml(pluginSettingsState.knowledgeGenerateQuery || '')}" />
            <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-knowledge-generator-action="generate">${pluginSettingsState.knowledgeGenerateLoading ? '生成中...' : '联网生成'}</button>
            <select data-knowledge-generate-mode aria-label="生成结果应用方式">
              <option value="replace" ${pluginSettingsState.knowledgeGenerateMode === 'replace' ? 'selected' : ''}>覆盖模式</option>
              <option value="append" ${pluginSettingsState.knowledgeGenerateMode === 'append' ? 'selected' : ''}>追加模式</option>
            </select>
            <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-knowledge-generator-action="apply" ${previewSegments.length ? '' : 'disabled'}>应用预览</button>
            <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-knowledge-editor-action="fill-demo">示例</button>
            <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-knowledge-editor-action="clear">清空</button>
          </div>
          <div class="setting-help">${escapeHtml(pluginSettingsState.knowledgeGenerateStatus || `共 ${segments.length} 条知识片段，可在下方直接编辑正文。`)}</div>
          ${pluginSettingsState.knowledgeGenerateSources.length > 0 ? `<div class="plugin-settings-knowledge-preview">${pluginSettingsState.knowledgeGenerateSources.map((item, index) => `<div class="plugin-settings-knowledge-segment"><div class="plugin-settings-knowledge-segment-head"><strong>来源 ${index + 1}. ${escapeHtml(item.title || '未命名来源')}</strong></div><div class="plugin-settings-knowledge-content">${escapeHtml(item.snippet || item.url || '')}</div></div>`).join('')}</div>` : ''}
          ${previewSegments.length > 0 ? `<div class="plugin-settings-knowledge-preview plugin-settings-knowledge-preview-pending"><div class="setting-status">生成结果预览（勾选后点「应用预览」写入草稿）</div>${previewSegments.map((segment, index) => `<label class="plugin-settings-knowledge-segment plugin-settings-knowledge-selectable"><div class="plugin-settings-knowledge-segment-head"><strong>${index + 1}. ${escapeHtml(segment.title || '未命名片段')}</strong><input type="checkbox" data-knowledge-preview-id="${escapeHtml(segment.id)}" ${pluginSettingsState.knowledgeSelectedPreviewIds.includes(segment.id) ? 'checked' : ''} /></div>${segment.tags.length > 0 ? `<div class="plugin-settings-knowledge-tags">${segment.tags.map(tag => `<span class="sandbox-rag-tag">${escapeHtml(tag)}</span>`).join('')}</div>` : ''}<div class="plugin-settings-knowledge-content">${escapeHtml(segment.content || '（无正文）')}</div></label>`).join('')}</div>` : ''}
          <textarea id="${controlId}" aria-label="${ariaLabel}" data-field="${item.field}" rows="${props.rows || 8}" placeholder="${escapeHtml(props.placeholder || '')}" ${readonly}>${escapeHtml(value ?? '')}</textarea>
          <div class="setting-help">${escapeHtml(item.bottomHelpMessage || '')}</div>
          <details class="ps-knowledge-sub-details" data-keep-open="knowledge-segments" ${isFormDetailsOpen('knowledge-segments') ? 'open' : ''}>
            <summary>片段预览（共 ${segments.length} 条）</summary>
            <div class="plugin-settings-knowledge-preview">
              ${segments.length > 0 ? segments.map((segment, index) => `
                <div class="plugin-settings-knowledge-segment">
                  <div class="plugin-settings-knowledge-segment-head">
                    <strong>${index + 1}. ${escapeHtml(segment.title || '未命名片段')}</strong>
                    ${segment.tags.length > 0 ? `<div class="plugin-settings-knowledge-tags">${segment.tags.map(tag => `<span class="sandbox-rag-tag">${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
                  </div>
                  <div class="plugin-settings-knowledge-content">${escapeHtml(segment.content || '（无正文）')}</div>
                </div>
              `).join('') : '<div class="setting-status">当前还没有配置知识片段</div>'}
            </div>
          </details>
          <details class="ps-knowledge-sub-details" data-keep-open="knowledge-history" ${isFormDetailsOpen('knowledge-history') ? 'open' : ''}>
            <summary>知识库版本历史（最近 ${pluginSettingsState.knowledgeHistory.length} 条）</summary>
            <div class="plugin-settings-knowledge-history">
              ${pluginSettingsState.knowledgeHistory.length > 0 ? pluginSettingsState.knowledgeHistory.map(item => `<div class="plugin-settings-knowledge-history-item"><div><strong>${escapeHtml(item.createdAt)}</strong> · ${escapeHtml(item.note || item.action || '历史版本')}</div><div class="setting-help">${escapeHtml(item.query ? `主题：${item.query}` : '手动/应用生成结果形成的版本')}</div><div class="plugin-settings-knowledge-tags">${item.mode ? `<span class="sandbox-rag-tag">${escapeHtml(item.mode === 'append' ? '追加' : '覆盖')}</span>` : ''}${Array.isArray(item.sources) ? item.sources.slice(0, 3).map(source => `<span class="sandbox-rag-token">${escapeHtml(source.title || '来源')}</span>`).join('') : ''}</div><div class="plugin-settings-knowledge-history-actions"><button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-knowledge-history-action="preview" data-knowledge-history-id="${escapeHtml(item.id)}">预览差异</button><button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-knowledge-history-action="restore" data-knowledge-history-id="${escapeHtml(item.id)}">恢复此版本</button></div></div>`).join('') : '<div class="setting-status">当前还没有知识库版本历史</div>'}
              ${historyPreview ? `<div class="plugin-settings-knowledge-preview plugin-settings-knowledge-history-preview"><div class="setting-status">版本预览：${escapeHtml(historyPreview.createdAt)}</div><div class="setting-help">当前草稿 ${diffSummary?.currentCount ?? 0} 条 → 历史版本 ${diffSummary?.targetCount ?? 0} 条；新增 ${diffSummary?.added.length ?? 0} 条，移除 ${diffSummary?.removed.length ?? 0} 条。</div>${diffSummary?.added.length ? `<div class="plugin-settings-knowledge-tags">${diffSummary.added.map(item => `<span class="sandbox-rag-tag">新增：${escapeHtml(item)}</span>`).join('')}</div>` : ''}${diffSummary?.removed.length ? `<div class="plugin-settings-knowledge-tags">${diffSummary.removed.map(item => `<span class="sandbox-rag-token">移除：${escapeHtml(item)}</span>`).join('')}</div>` : ''}<div class="plugin-settings-knowledge-content">${escapeHtml(historyPreview.content || '（无内容）')}</div></div>` : ''}
            </div>
          </details>
        </div>
      `;
    }
    return `
      <div class="${buildFieldCardClasses(item, matched)}">
        ${renderFieldHead(item, typeLabel, extraBadgeHtml)}
        ${renderFieldMeta(item)}
        ${renderFieldNotice(item)}
        <textarea id="${controlId}" aria-label="${ariaLabel}" data-field="${item.field}" rows="${props.rows || 4}" placeholder="${escapeHtml(props.placeholder || '')}" ${readonly}>${escapeHtml(value ?? '')}</textarea>
        <div class="setting-help">${escapeHtml(item.bottomHelpMessage || '')}</div>
      </div>
    `;
  }
  if (item.component === 'Select') {
    const multiple = props.mode === 'multiple';
    const currentValues = multiple ? (Array.isArray(value) ? value : []) : [value];
    return `
      <div class="${buildFieldCardClasses(item, matched)}">
        ${renderFieldHead(item, multiple ? '多选' : typeLabel, extraBadgeHtml)}
        ${renderFieldMeta(item)}
        ${renderFieldNotice(item)}
        <select id="${controlId}" aria-label="${ariaLabel}" data-field="${item.field}" ${multiple ? 'multiple' : ''} ${readonly}>
          ${(props.options || []).map(option => `<option value="${escapeHtml(option.value)}" ${currentValues.includes(option.value) ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
        </select>
        <div class="setting-help">${escapeHtml(item.bottomHelpMessage || '')}</div>
      </div>
    `;
  }
  if (item.component === 'InputArray') {
    const arrayText = (Array.isArray(value) ? value : String(value ?? '').split(/[\r\n,，;；]+/)).map(entry => String(entry).trim()).filter(Boolean).join('\n');
    return `
      <div class="${buildFieldCardClasses(item, matched)}">
      ${renderFieldHead(item, '列表', extraBadgeHtml)}
        ${renderFieldMeta(item)}
        ${renderFieldNotice(item)}
        <textarea id="${controlId}" aria-label="${ariaLabel}" data-field="${item.field}" rows="${props.rows || 4}" placeholder="${escapeHtml(props.placeholder || '每行一项')}" ${readonly}>${escapeHtml(arrayText)}</textarea>
        <div class="setting-help">${escapeHtml(item.bottomHelpMessage || '')}</div>
      </div>
    `;
  }
  const type = item.component === 'InputPassword' ? 'password' : 'text';
  const inputMode = item.component === 'InputNumber' ? ' inputmode="decimal"' : '';
  const inputHtml = `<input type="${type}"${inputMode} id="${controlId}" aria-label="${ariaLabel}" data-field="${item.field}" value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(props.placeholder || '')}" ${type === 'password' ? 'autocomplete="new-password"' : ''} ${readonly} />`;
  // 「模型列表地址」字段旁注入「刷新模型列表」按钮，方便在配置语音接口时直接拉取远端模型。
  const ttsRefreshBar = item.field === 'coreConfig.tools.tts.modelsUrl'
    ? `<div class="plugin-settings-tts-refresh-bar">
         <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-tts-models-refresh="1" ${pluginSettingsState.ttsModelsRefreshing ? 'disabled' : ''}>${pluginSettingsState.ttsModelsRefreshing ? '刷新中...' : '刷新模型列表'}</button>
         <span class="setting-status">${escapeHtml(pluginSettingsState.ttsModelsRefreshStatus || '拉取后保存设置并重开页面，默认模型下拉随之更新。')}</span>
       </div>`
    : '';
  return `
    <div class="${buildFieldCardClasses(item, matched)}">
      ${renderFieldHead(item, typeLabel, extraBadgeHtml)}
      ${renderFieldMeta(item)}
      ${renderFieldNotice(item)}
      ${type === 'password'
        ? `<form class="inline-field-form" onsubmit="return false;">
            <input class="visually-hidden" type="text" autocomplete="username" tabindex="-1" aria-hidden="true" />
            ${inputHtml}
          </form>`
        : inputHtml}
      ${ttsRefreshBar}
      <div class="setting-help">${escapeHtml(item.bottomHelpMessage || '')}</div>
    </div>
  `;
}

function renderPersonaPresetPanel() {
  if (pluginSettingsState.searchKeyword || pluginSettingsState.activeCategory !== 'ai' || pluginSettingsState.activeGroup !== '机器人身份与人设') {
    return '';
  }
  const presets = Array.isArray(pluginSettingsState.personaPresets) ? pluginSettingsState.personaPresets : [];
  const selectedName = String(pluginSettingsState.personaPresetSelected || '');
  const optionsHtml = presets.length > 0
    ? presets.map(preset => {
        const savedAt = preset.savedAt ? `（${new Date(preset.savedAt).toLocaleString('zh-CN', { hour12: false })}）` : '';
        const selected = preset.name === selectedName ? ' selected' : '';
        return `<option value="${escapeHtml(preset.name)}"${selected}>${escapeHtml(preset.name)}${savedAt}</option>`;
      }).join('')
    : '<option value="">暂无预设</option>';
  return `
    <details class="plugin-settings-special-panel plugin-settings-persona-preset-panel" data-keep-open="persona-preset" ${isFormDetailsOpen('persona-preset') ? 'open' : ''}>
      <summary class="plugin-settings-special-summary">
        <span>人设预设（已保存 ${presets.length} 个）</span>
        <span class="setting-status">保存 / 恢复昵称、人设与回复风格</span>
      </summary>
      <div class="plugin-settings-persona-preset-body">
        <div class="plugin-settings-persona-preset-row">
          <select id="persona-preset-select" data-persona-preset-select aria-label="选择人设预设" ${presets.length === 0 ? 'disabled' : ''}>
            ${optionsHtml}
          </select>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-persona-preset-apply="1" ${presets.length === 0 ? 'disabled' : ''}>恢复到表单</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-danger" data-persona-preset-delete="1" ${presets.length === 0 ? 'disabled' : ''}>删除</button>
        </div>
        <div class="plugin-settings-persona-preset-row">
          <input id="persona-preset-name-input" type="text" maxlength="24" placeholder="新预设名称（1-24 字）" data-persona-preset-name value="${escapeHtml(pluginSettingsState.personaPresetNameDraft || '')}" />
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-persona-preset-save="1">保存为预设</button>
        </div>
        <div class="setting-help" data-persona-preset-status>${escapeHtml(pluginSettingsState.personaPresetStatus || '保存的是当前表单中的人设草稿（保存预设本身不改动插件配置）。同名保存会覆盖。')}</div>
      </div>
    </details>
  `;
}

function updateRecommendationBar() {
  const bar = document.getElementById('ps-recommendation-bar');
  if (!bar) return;
  const searching = Boolean(pluginSettingsState.searchKeyword);
  const recommendableCount = !searching
    ? getVisibleItems().filter(item => !item.readonly && Object.prototype.hasOwnProperty.call(FIELD_RECOMMENDATION_VALUES, item.field)).length
    : 0;
  const hasStatus = Boolean(pluginSettingsState.recommendationStatus);
  const hasUndo = Boolean(pluginSettingsState.recommendationUndo);
  const showApplyGroup = !searching && recommendableCount > 0;
  const show = pluginSettingsState.activeTopTab === 'plugin-settings-config-panel'
    && pluginSettingsState.authStatus?.bootstrapMode !== true
    && (hasStatus || hasUndo || showApplyGroup);
  bar.classList.toggle('hidden', !show);
  const textEl = document.getElementById('ps-recommendation-text');
  if (textEl) {
    textEl.textContent = pluginSettingsState.recommendationStatus
      || (showApplyGroup ? `本组有 ${recommendableCount} 项推荐配置，可一键填入` : '');
  }
  const undoBtn = document.getElementById('ps-recommendation-undo');
  if (undoBtn) undoBtn.hidden = !hasUndo;
  const groupBtn = document.getElementById('ps-apply-group-recommendation');
  if (groupBtn) groupBtn.hidden = !showApplyGroup;
}

function captureFormFocusInfo(formEl) {
  const active = document.activeElement;
  if (!active || !formEl.contains(active)) return null;
  const selector = active.dataset?.field
    ? `[data-field="${String(active.dataset.field).replaceAll('"', '\\"')}"]`
    : active.dataset?.switchField
      ? `[data-switch-field="${String(active.dataset.switchField).replaceAll('"', '\\"')}"]`
      : active.id ? `#${active.id}` : '';
  if (!selector) return null;
  return {
    selector,
    start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

function restoreFormFocusInfo(formEl, info) {
  if (!info) return;
  const next = formEl.querySelector(info.selector);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (info.start != null && typeof next.setSelectionRange === 'function') {
    try {
      const len = String(next.value || '').length;
      next.setSelectionRange(Math.min(info.start, len), Math.min(info.end ?? info.start, len));
    } catch {}
  }
}

function renderForm() {
  const formEl = document.getElementById('plugin-settings-form');
  const focusInfo = captureFormFocusInfo(formEl);
  currentFormOpenDetails = new Set(
    Array.from(formEl.querySelectorAll('details[data-keep-open]'))
      .filter(el => el.open)
      .map(el => el.dataset.keepOpen)
  );
  const items = getVisibleItems();
  const category = (pluginSettingsState.payload?.categories || []).find(item => item.key === pluginSettingsState.activeCategory);
  const searching = Boolean(pluginSettingsState.searchKeyword);
  const fieldHtml = items.length > 0
    ? items.map((item) => {
      const badge = searching
        ? `<button type="button" class="ps-result-group-badge" data-ps-jump-cat="${escapeHtml(item.category || '')}" data-ps-jump-group="${escapeHtml(item.group || '')}" title="跳转到「${escapeHtml(item.group || '')}」分组">${escapeHtml(item.group || item.category || '')} ↗</button>`
        : '';
      return renderField(item, badge);
    }).join('')
    : `<div class="setting-item">${searching ? '没有找到匹配关键词的设置项，换个关键词试试' : '当前分组暂无可展示配置项'}</div>`;
  formEl.innerHTML = fieldHtml + renderPersonaPresetPanel();
  const summaryEl = document.getElementById('plugin-settings-summary');
  if (summaryEl) summaryEl.textContent = `${category?.label || pluginSettingsState.activeCategory} / ${pluginSettingsState.activeGroup} / ${items.length} 项`;
  document.getElementById('plugin-settings-group-title').textContent = searching
    ? `全局搜索「${pluginSettingsState.searchKeyword}」`
    : (pluginSettingsState.activeGroup || '配置项');
  const groupDescription = GROUP_DESCRIPTIONS[pluginSettingsState.activeGroup] || '';
  const groupRecommendation = GROUP_RECOMMENDATIONS[pluginSettingsState.activeGroup] || '';
  const descParts = [groupDescription, groupRecommendation ? `新手建议：${groupRecommendation}` : ''].filter(Boolean);
  document.getElementById('plugin-settings-group-desc').textContent = searching
    ? `跨全部设置分类搜索，共匹配 ${items.length} 项；点卡片右上角标签可跳进对应分组。`
    : (descParts.join(' ') || '按使用场景调整当前分组配置，修改后记得点保存。');
  const legacyStatus = document.getElementById('plugin-settings-search-status');
  if (legacyStatus) {
    legacyStatus.textContent = pluginSettingsState.recommendationStatus || (searching
      ? `当前搜索：${pluginSettingsState.searchKeyword}，已按结果过滤分类、分组和字段。`
      : '可搜索分类、分组、字段名和说明。');
  }
  document.getElementById('plugin-settings-config-meta').innerHTML = renderPanelMetaChips([
    { label: `共 ${items.length} 项`, tone: 'info' },
    ...(searching ? [{ label: `搜索：${pluginSettingsState.searchKeyword}`, tone: 'warning' }] : []),
  ]);
  document.getElementById('plugin-settings-private-safety-panel')?.classList.toggle('hidden', pluginSettingsState.activeGroup !== '私聊 AI 安全' || searching || pluginSettingsState.authStatus?.bootstrapMode === true);
  renderPluginQuickNav?.();
  updateRecommendationBar();
  updatePluginDirtyUi?.();
  restoreFormFocusInfo(formEl, focusInfo);
}
