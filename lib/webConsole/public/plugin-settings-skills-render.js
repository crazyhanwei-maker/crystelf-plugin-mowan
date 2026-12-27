function renderSkillsSection() {
  const data = pluginSettingsState.skillsDraft || {
    enabled: false,
    autoLoad: true,
    defaultTimeoutMs: 15000,
    definitions: [],
  };
  const definitions = Array.isArray(data.definitions) ? data.definitions : [];
  const sortedDefinitions = [...definitions].sort(compareSkillCards);
  const activeFilter = normalizeSkillFilterValue(pluginSettingsState.skillsFilter);
  const skillsSearchKeyword = String(pluginSettingsState.skillsSearchKeyword || '');
  const normalizedSkillsSearchKeyword = normalizeSearchText(skillsSearchKeyword);
  const visibleDefinitions = sortedDefinitions.filter(item => (
    matchesSkillFilter(item, activeFilter) && matchesSkillSearch(item, skillsSearchKeyword)
  ));
  const expandedVisibleCount = visibleDefinitions.filter(item => isSkillExpanded(item)).length;
  const enabledCount = definitions.filter(item => item.enabled).length;
  const totalToolCount = definitions.reduce((sum, item) => sum + Number(item.toolCount || 0), 0);
  const enabledToolCount = definitions.reduce((sum, item) => {
    const tools = Array.isArray(item.tools) ? item.tools : [];
    return sum + tools.filter(tool => tool.enabled).length;
  }, 0);
  const defaultTimeoutDisplay = Number.isFinite(Number(data.defaultTimeoutMs)) && Number(data.defaultTimeoutMs) > 0
    ? Number(data.defaultTimeoutMs)
    : 15000;
  const viewFiltered = isSkillsViewFiltered();
  const visibleCount = visibleDefinitions.length;
  const batchDisabledAttr = visibleCount === 0 ? ' disabled' : '';
  const hasExpandedState = Object.values(pluginSettingsState.skillsExpanded || {}).some(Boolean);
  const viewResetDisabledAttr = (!viewFiltered && !hasExpandedState) ? ' disabled' : '';
  const filterButtons = Object.entries(SKILL_FILTER_MAP).map(([key, meta]) => {
    const count = definitions.filter(item => matchesSkillFilter(item, key)).length;
    const activeClass = key === activeFilter ? 'is-active' : '';
    const ariaPressed = key === activeFilter ? 'true' : 'false';
    return `<button type="button" class="feature-manage-btn feature-manage-btn-secondary plugin-settings-skill-filter-btn ${activeClass}" data-skills-filter="${escapeHtml(key)}" aria-pressed="${ariaPressed}">${escapeHtml(`${meta.label} ${count}`)}</button>`;
  }).join('');
  const statusStatsText = `当前显示 ${visibleCount}/${definitions.length} 组 · 已展开 ${expandedVisibleCount} 组${normalizedSkillsSearchKeyword ? ` · 搜索「${skillsSearchKeyword}」` : ''}`;
  const statusNoticeText = String(pluginSettingsState.skillsActionNotice || '').trim();
  const summarySection = `
    <section class="ps-skills-toolbar-panel" aria-label="Skills 控制面板">
      <div class="ps-skills-system-row">
        <div class="ps-skills-switch-item">
          <span class="ps-skills-switch-label">启用技能系统</span>
          <button type="button" class="plugin-settings-switch ${data.enabled ? '' : 'off'}" data-skills-global-toggle="enabled" role="switch" aria-checked="${data.enabled ? 'true' : 'false'}" aria-label="启用技能系统"></button>
        </div>
        <div class="ps-skills-switch-item">
          <span class="ps-skills-switch-label">自动加载到对话</span>
          <button type="button" class="plugin-settings-switch ${data.autoLoad ? '' : 'off'}" data-skills-global-toggle="autoLoad" role="switch" aria-checked="${data.autoLoad ? 'true' : 'false'}" aria-label="自动加载到对话"></button>
        </div>
        <label class="ps-skills-timeout-inline">
          <span>默认超时</span>
          <input type="number" data-skills-field="defaultTimeoutMs" min="1000" max="60000" step="1000" value="${escapeHtml(String(defaultTimeoutDisplay))}" aria-label="默认超时毫秒数" />
          <em>ms</em>
        </label>
        <div class="ps-skills-origin-text">内置 ${Number(data.builtinDefinitionCount || 0)} · 自定义 ${Number(data.customDefinitionCount || 0)}${data.previewOnly ? ' · 兼容预览' : ''}</div>
      </div>
      <div class="ps-skills-filter-row">
        <div class="plugin-settings-skill-search-row">
          <input type="text" data-skills-search="1" placeholder="搜索工具组、工具名称或使用场景" value="${escapeHtml(skillsSearchKeyword)}" aria-label="搜索工具组" />
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-search-clear="1">清空</button>
        </div>
        <div class="actions plugin-settings-skill-filter-actions">
          ${filterButtons}
        </div>
      </div>
      <div class="ps-skills-batch-row">
        <span class="ps-skills-batch-label">批量操作</span>
        <div class="ps-skills-batch-buttons">
          <button type="button" class="feature-manage-btn feature-manage-btn-safe" data-skills-all-toggle="enable"${batchDisabledAttr}>${viewFiltered ? `开启当前 ${visibleCount} 项` : '全部开启'}</button>
          <button type="button" class="feature-manage-btn ps-skills-batch-danger" data-skills-all-toggle="disable"${batchDisabledAttr}>${viewFiltered ? `关闭当前 ${visibleCount} 项` : '全部关闭'}</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-expand-all="expand">展开详情</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-expand-all="collapse">收起详情</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-preset="daily" title="只增开日常查询推荐工具，不会关闭已开启的其他工具">${escapeHtml(SKILL_PRESET_MAP.daily.label)}</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-preset="research" title="只增开开发检索推荐工具，不会关闭已开启的其他工具">${escapeHtml(SKILL_PRESET_MAP.research.label)}</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-view-reset="1"${viewResetDisabledAttr}>重置视图</button>
        </div>
      </div>
      ${data.previewOnly ? `<div class="setting-help ps-skills-preview-help">${escapeHtml(data.previewReason || '当前只显示内置工具目录，部分后端数据暂不可用。')}</div>` : ''}
      <div class="ps-skills-status-line" title="${escapeHtml(statusNoticeText ? `${statusStatsText}；${statusNoticeText}` : statusStatsText)}">
        <span class="ps-skills-status-stats">${escapeHtml(statusStatsText)}</span>
        ${statusNoticeText ? `<span class="ps-skills-status-notice">${escapeHtml(statusNoticeText)}</span>` : ''}
      </div>
    </section>
  `;

  const cards = visibleDefinitions.length > 0
    ? visibleDefinitions.map((item) => {
      const guide = getSkillGuide(item.name);
      const toolPreview = buildSkillToolPreview(item.tools);
      const hostSummary = buildSkillHostSummary(item.allowedHosts);
      const examplesMarkup = renderSkillExamples(guide.examples, skillsSearchKeyword);
      const expanded = isSkillExpanded(item);
      const toolToggleLabel = expanded ? '收起详情' : '展开详情';
      const detailBody = expanded ? `
        <div class="ps-skill-detail-body">
        <div class="plugin-settings-skill-guide">
          <div class="plugin-settings-skill-guide-head">
            <div class="plugin-settings-skill-guide-heading">
              <span class="plugin-settings-skill-guide-kicker">使用建议</span>
              <div class="plugin-settings-skill-guide-title">${highlightSkillSearchText(guide.recommendation, skillsSearchKeyword)}</div>
            </div>
            ${data.previewOnly ? `<div class="plugin-settings-panel-meta">${renderPanelMetaChips([{ label: '兼容预览', tone: 'warning' }])}</div>` : ''}
          </div>
          <div class="setting-help plugin-settings-skill-guide-summary">${highlightSkillSearchText(guide.summary, skillsSearchKeyword)}</div>
          <div class="plugin-settings-skill-guide-facts">
            <div class="plugin-settings-skill-guide-fact">
              <span class="plugin-settings-skill-guide-fact-label">适合</span>
              <span class="plugin-settings-skill-guide-fact-value">${highlightSkillSearchText(guide.when, skillsSearchKeyword)}</span>
            </div>
            ${guide.caution ? `<div class="plugin-settings-skill-guide-fact">
              <span class="plugin-settings-skill-guide-fact-label">注意</span>
              <span class="plugin-settings-skill-guide-fact-value">${highlightSkillSearchText(guide.caution, skillsSearchKeyword)}</span>
            </div>` : ''}
          </div>
            ${toolPreview ? `<div class="plugin-settings-skill-tool-preview">
              <span class="plugin-settings-skill-guide-fact-label">工具摘要</span>
              <span class="plugin-settings-skill-guide-fact-value">${highlightSkillSearchText(toolPreview, skillsSearchKeyword)}</span>
            </div>` : ''}
            ${hostSummary ? `<div class="plugin-settings-skill-tool-preview">
              <span class="plugin-settings-skill-guide-fact-label">允许域名</span>
              <span class="plugin-settings-skill-guide-fact-value">${escapeHtml(hostSummary.replace(/^Host：/, ''))}</span>
            </div>` : ''}
          ${examplesMarkup}
        </div>
        ${data.previewOnly && !(Array.isArray(item.tools) && item.tools.length > 0)
          ? `<div class="plugin-settings-skill-tools-collapsed">${escapeHtml(getSkillCollapsedMessage(item, data.previewOnly))}</div>`
          : `<div class="plugin-settings-skill-tools">
          <div class="ps-skill-tools-summary">工具明细：已开启 ${Array.isArray(item.tools) ? item.tools.filter(tool => tool?.enabled).length : 0} / 共 ${Number(item.toolCount || (Array.isArray(item.tools) ? item.tools.length : 0))} 个</div>
          <div class="plugin-settings-skill-tools-list">
          ${(Array.isArray(item.tools) ? item.tools : []).map((tool) => {
            const reqParams = Array.isArray(tool.requiredParameters) ? tool.requiredParameters.filter(Boolean) : [];
            const paramText = `参数 ${Number(tool.parameterCount || 0)} 个${reqParams.length > 0 ? ` · 必填：${reqParams.join(', ')}` : ''}`;
            return `
            <div class="plugin-settings-skill-tool-item ${tool.enabled ? '' : 'is-tool-off'}">
              <div class="plugin-settings-skill-tool-head">
                <div class="plugin-settings-skill-tool-copy">
                  <div class="ps-skill-tool-title-row">
                    <strong>${highlightSkillSearchText(tool.name || 'tool', skillsSearchKeyword)}</strong>
                    <span class="ps-skill-method-tag">${escapeHtml(String(tool.method || 'GET'))}</span>
                  </div>
                  <div class="plugin-settings-skill-tool-desc">${highlightSkillSearchText(tool.description || '当前没有工具说明。', skillsSearchKeyword)}</div>
                  <div class="ps-skill-tool-param-text">${escapeHtml(paramText)}</div>
                </div>
                <button type="button" class="plugin-settings-switch ${tool.enabled ? '' : 'off'}" data-skill-tool-toggle="${escapeHtml(item.name || '')}" data-tool-name="${escapeHtml(tool.name || '')}" role="switch" aria-checked="${tool.enabled ? 'true' : 'false'}" aria-label="${tool.enabled ? '关闭此工具' : '开启此工具'}：${escapeHtml(tool.name || '')}"></button>
              </div>
            </div>
          `;
          }).join('') || '<div class="plugin-settings-skill-tool-empty">当前没有可展示的工具明细。</div>'}
          </div>
        </div>`}
        </div>
      ` : '';
      const showTimeoutChip = Number(item.timeoutMs) !== defaultTimeoutDisplay;
      const timeoutChipHtml = showTimeoutChip
        ? `<span class="plugin-settings-meta-chip tone-info ps-skill-timeout-chip">超时 ${Number(item.timeoutMs || defaultTimeoutDisplay)} ms</span>`
        : '';
      const skillMetaChips = [
        { label: getSkillToolSummaryLabel(item, data.previewOnly), tone: 'info' },
        ...(item.origin === 'custom' ? [{ label: '自定义组', tone: 'info' }] : []),
        ...(item.origin !== 'custom' && item.customized ? [{ label: '已调整', tone: 'warning' }] : []),
      ];
      return `
      <article class="setting-item plugin-settings-skill-card ${item.enabled ? '' : 'off'} ${expanded ? '' : 'collapsed'}">
        <div class="plugin-settings-skill-card-top">
          <div class="plugin-settings-skill-card-title">
            <div class="plugin-settings-skill-card-name-row">
              <div class="plugin-settings-skill-name">${highlightSkillSearchText(item.name || 'unnamed-skill', skillsSearchKeyword)}</div>
              ${guide.scene ? `<span class="plugin-settings-skill-scene-pill">${highlightSkillSearchText(guide.scene, skillsSearchKeyword)}</span>` : ''}
              <div class="ps-skill-inline-chips">${renderPanelMetaChips(skillMetaChips)}${timeoutChipHtml}</div>
            </div>
            <div class="plugin-settings-skill-card-copy" title="${escapeHtml(item.description || '')}">${highlightSkillSearchText(item.description || '当前没有额外说明。', skillsSearchKeyword)}</div>
          </div>
          <div class="plugin-settings-skill-card-actions">
            <button type="button" class="plugin-settings-switch ${item.enabled ? '' : 'off'}" data-skill-toggle="${escapeHtml(item.name || '')}" role="switch" aria-checked="${item.enabled ? 'true' : 'false'}" aria-label="${item.enabled ? '关闭技能' : '开启技能'}：${escapeHtml(item.name || '')}"></button>
            <button type="button" class="feature-manage-btn feature-manage-btn-secondary ps-skill-expand-btn" data-skill-expand="${escapeHtml(item.name || '')}" aria-expanded="${expanded ? 'true' : 'false'}">${escapeHtml(toolToggleLabel)}</button>
          </div>
        </div>
        ${detailBody}
      </article>
    `;
    }).join('')
    : `<div class="setting-item plugin-settings-skill-empty-card"><div class="kv-label">当前筛选条件下暂无工具组</div><div class="setting-help">当前筛选：${escapeHtml(SKILL_FILTER_MAP[activeFilter].label)}${normalizedSkillsSearchKeyword ? `，搜索关键词：${escapeHtml(skillsSearchKeyword)}` : ''}。可切换筛选标签或一键重置视图查看全部工具组。</div><div class="actions" style="margin-top:10px"><button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-view-reset="1">重置筛选与搜索</button></div></div>`;

  const editorPayload = pluginSettingsState.skillsEditorPayload || {};
  const editorStats = editorPayload.stats || {};
  const editorSupported = editorPayload.supported !== false;
  const editorReason = String(editorPayload.reason || '').trim();
  const editorStatusText = escapeHtml(pluginSettingsState.skillsEditorStatus || '提示：如果控制台对外开放，不要在这里粘贴包含私钥的原始配置。');
  const editorSection = editorSupported
    ? `
    <details class="plugin-settings-special-panel plugin-settings-skills-editor-panel">
      <summary class="plugin-settings-skills-editor-summary">
        <div>
          <h3>高级原始配置编辑</h3>
          <div class="setting-status">平时建议使用上面的开关；只有需要直接修改原始配置时再展开这里。</div>
        </div>
        <div class="plugin-settings-panel-meta">${renderPanelMetaChips([
          { label: `当前来源：${pluginSettingsState.skillsEditorSource === 'runtime' ? '运行时覆盖' : pluginSettingsState.skillsEditorSource === 'default' ? '默认模板' : '当前生效配置'}`, tone: 'info' },
          { label: `生效 skill：${Number(editorStats.effectiveDefinitionCount || definitions.length)}`, tone: 'info' },
          { label: `生效 tool：${Number(editorStats.effectiveToolCount || totalToolCount)}`, tone: 'info' },
          ...(pluginSettingsState.skillsEditorDirty ? [{ label: '有未保存的原始编辑', tone: 'warning' }] : []),
        ])}</div>
      </summary>
      <div class="plugin-settings-skills-editor-body">
        <div class="plugin-settings-skills-editor-actions">
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-editor-load="effective">载入当前生效</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-editor-load="runtime">载入运行时覆盖</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-editor-load="default">载入默认模板</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-skills-editor-format="1">整理格式</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-warning" data-skills-editor-validate="1">检查格式</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-safe" data-skills-editor-save="1">保存原始配置</button>
          <button type="button" class="feature-manage-btn feature-manage-btn-danger" data-skills-editor-reset="1">清空运行时覆盖</button>
        </div>
        <textarea class="plugin-settings-skills-editor-textarea" data-skills-editor="1" spellcheck="false">${escapeHtml(pluginSettingsState.skillsEditorText || '{}')}</textarea>
        <div class="setting-help ps-skills-editor-dirty-hint" data-skills-editor-dirty-hint="1" ${pluginSettingsState.skillsEditorDirty ? '' : 'hidden'}>这里有未保存的原始 JSON 修改：需点击上方「保存原始配置」才会生效，页面主保存按钮不会提交此处内容。</div>
        <div class="setting-help">${editorStatusText}</div>
      </div>
    </details>
  `
    : `
    <details class="plugin-settings-special-panel plugin-settings-skills-editor-panel">
      <summary class="plugin-settings-skills-editor-summary">
        <div>
          <h3>高级原始配置编辑</h3>
          <div class="setting-status">当前控制台后端暂不支持这一块，结构化 Skills 开关仍可继续使用。</div>
        </div>
        <div class="plugin-settings-panel-meta">${renderPanelMetaChips([
          { label: '状态：暂不可用', tone: 'warning' },
          { label: '原因：后端接口缺失', tone: 'info' },
        ])}</div>
      </summary>
      <div class="plugin-settings-skills-editor-body">
        <div class="setting-item">
          <div class="kv-label">兼容模式</div>
          <div class="setting-help">${escapeHtml(editorReason || '当前控制台后端暂不支持原始配置编辑，因此已自动隐藏编辑区。')}</div>
        </div>
      </div>
    </details>
  `;

  const prevEditorDetails = document.querySelector('#plugin-settings-skills-box .plugin-settings-skills-editor-panel');
  const editorDetailsOpen = prevEditorDetails ? prevEditorDetails.open : false;
  document.getElementById('plugin-settings-skills-box').innerHTML = `${summarySection}<div class="plugin-settings-skills-grid">${cards}</div>${editorSection}`;
  const nextEditorDetails = document.querySelector('#plugin-settings-skills-box .plugin-settings-skills-editor-panel');
  if (nextEditorDetails) nextEditorDetails.open = editorDetailsOpen;
  document.getElementById('plugin-settings-skills-meta').innerHTML = renderPanelMetaChips([
    { label: data.enabled ? '系统：已启用' : '系统：已关闭', tone: data.enabled ? 'success' : 'warning' },
    { label: `技能：${enabledCount}/${definitions.length}`, tone: 'info' },
    { label: `工具：${enabledToolCount}/${totalToolCount}`, tone: 'info' },
    { label: `显示：${visibleCount}/${definitions.length}`, tone: viewFiltered ? 'warning' : 'info' },
  ]);
  ensureSkillsLayoutObserver();
}


