async function refreshTtsModelsList() {
  if (pluginSettingsState.ttsModelsRefreshing) return;
  pluginSettingsState.ttsModelsRefreshing = true;
  pluginSettingsState.ttsModelsRefreshStatus = '正在从远端拉取模型列表...';
  renderForm();
  try {
    const result = await postJson('/api/tts/models/refresh', {});
    if (result?.success) {
      pluginSettingsState.ttsModelsRefreshStatus = `已拉取 ${result.count || 0} 个模型；保存并重开页面后更新默认模型下拉。`;
      // 只读展示内容不写业务 draft，避免误报「1 项未保存」或把只读字段带进保存
      if (result.summary) {
        pluginSettingsState.ttsModelSummaryDisplay = result.summary;
      }
    } else {
      pluginSettingsState.ttsModelsRefreshStatus = `刷新失败：${result?.error || '未知错误'}`;
    }
  } catch (error) {
    pluginSettingsState.ttsModelsRefreshStatus = `刷新失败：${error?.message || error}`;
  } finally {
    pluginSettingsState.ttsModelsRefreshing = false;
    renderForm();
  }
}

async function clearPluginSettingsLocalCache() {
  const cache = window.CrystelfLocalCache;
  const summary = cache?.getSummary?.() || { available: false, count: 0 };
  if (!summary.available) {
    setPluginSettingsRisk('当前浏览器不允许读取本机缓存。');
    renderConsoleSection();
    return;
  }
  if (summary.count <= 0) {
    setPluginSettingsRisk('当前浏览器没有检测到控制台本机缓存。');
    renderConsoleSection();
    return;
  }

  const labelText = summary.labels?.length
    ? `\n\n将清理：${summary.labels.slice(0, 8).join('、')}${summary.labels.length > 8 ? '等' : ''}`
    : '';
  const confirmed = await webConsoleConfirm(
    `将清理当前浏览器保存的 ${summary.count} 项控制台缓存（约 ${summary.totalBytesLabel}）。这不会修改服务器配置，也不会退出当前登录；刷新页面后会恢复默认视图。${labelText}`,
    { title: '清理本机缓存', confirmText: '清理缓存', cancelText: '取消' },
  );
  if (!confirmed) {
    return;
  }

  const result = cache.clear();
  pluginSettingsState.featureManageHistory = [];
  pluginSettingsState.knowledgeHistory = [];
  pluginSettingsState.skillsFilter = 'all';
  pluginSettingsState.skillsSearchKeyword = '';
  pluginSettingsState.skillsExpanded = {};
  pluginSettingsState.navCollapsed = false;
  syncNavCollapsedState();
  setPluginSettingsRisk(`已清理 ${result.removedCount} 项本机缓存${result.failedCount > 0 ? `，${result.failedCount} 项清理失败` : ''}。刷新页面后会恢复默认视图。`);
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  renderFeatureSection();
  renderConsoleSection();
  renderSkillsSection();
}

document.addEventListener('click', async event => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.dataset.undoRecommendation) {
    const undo = pluginSettingsState.recommendationUndo;
    if (undo?.fields) {
      Object.entries(undo.fields).forEach(([field, value]) => {
        pluginSettingsState.draft[field] = value;
      });
      pluginSettingsState.recommendationStatus = undo.message || '已恢复推荐配置应用前的值';
      pluginSettingsState.recommendationUndo = null;
      renderForm();
      renderConsoleSection();
      return;
    }
  }
  if (target.dataset.applyGroupRecommendation) {
    if (pluginSettingsState.searchKeyword) return;
    // 只作用于当前分组（而非全局搜索命中项），避免跨分类误改草稿
    const groupItems = (pluginSettingsState.payload?.items || []).filter(item =>
      item.category === pluginSettingsState.activeCategory
      && item.group === pluginSettingsState.activeGroup
      && !item.readonly
      && !isAiKnowledgeField(item.field)
    );
    const previous = {};
    const appliedLabels = [];
    groupItems.forEach(item => {
      if (Object.prototype.hasOwnProperty.call(FIELD_RECOMMENDATION_VALUES, item.field)) {
        previous[item.field] = pluginSettingsState.draft[item.field];
        pluginSettingsState.draft[item.field] = FIELD_RECOMMENDATION_VALUES[item.field];
        appliedLabels.push(item.label);
      }
    });
    pluginSettingsState.recommendationUndo = {
      fields: previous,
      message: '已撤销本组推荐配置，恢复到应用前的值',
    };
    pluginSettingsState.recommendationStatus = appliedLabels.length > 0
      ? `已应用本组推荐配置：${appliedLabels.join('、')}`
      : '当前分组没有可应用的推荐配置';
    renderForm();
    renderConsoleSection();
    return;
  }
  if (target.dataset.applyRecommendation) {
    const field = target.dataset.applyRecommendation;
    if (Object.prototype.hasOwnProperty.call(FIELD_RECOMMENDATION_VALUES, field)) {
      const item = (pluginSettingsState.payload?.items || []).find(entry => entry.field === field);
      pluginSettingsState.recommendationUndo = {
        fields: { [field]: pluginSettingsState.draft[field] },
        message: `已撤销推荐值：${item?.label || field}`,
      };
      pluginSettingsState.draft[field] = FIELD_RECOMMENDATION_VALUES[field];
      pluginSettingsState.recommendationStatus = `已应用推荐值：${item?.label || field}`;
      renderForm();
      renderConsoleSection();
      return;
    }
  }
  const skillsGlobalBtn = target.closest?.('[data-skills-global-toggle]');
  if (skillsGlobalBtn) {
    const field = skillsGlobalBtn.dataset.skillsGlobalToggle;
    if (pluginSettingsState.skillsDraft && ['enabled', 'autoLoad'].includes(field)) {
      const nextVal = !pluginSettingsState.skillsDraft[field];
      if (field === 'enabled' && nextVal === false) {
        const enabledNames = (pluginSettingsState.skillsDraft.definitions || []).filter(d => d.enabled).length;
        const ok = await webConsoleConfirm(
          `确认关闭整个技能系统吗？关闭后当前 ${enabledNames} 个已开启的工具组都不会再提供给 AI（需点击「保存插件设置」后才会真正生效）。`,
          { title: '关闭整个技能系统', confirmText: '关闭技能系统' }
        );
        if (!ok) return;
      }
      pluginSettingsState.skillsDraft[field] = nextVal;
      refreshSkillsDirty();
      pluginSettingsState.skillsActionNotice = field === 'enabled'
        ? (nextVal ? '已开启技能系统草稿，保存插件设置后生效。' : '已关闭整个技能系统草稿（尚未生效），确认后请点击「保存插件设置」。')
        : (nextVal ? '已开启自动加载草稿，保存插件设置后生效。' : '已切换为手动加载草稿，保存插件设置后生效。');
      renderSkillsSection();
      updatePluginDirtyUi();
      document.querySelector(`[data-skills-global-toggle="${field}"]`)?.focus({ preventScroll: true });
    }
    return;
  }
  const skillsAllToggleBtn = target.closest?.('[data-skills-all-toggle]');
  if (skillsAllToggleBtn) {
    if (!pluginSettingsState.skillsDraft) return;
    // 批量作用域固定为点击瞬间的「当前筛选 + 搜索」可见结果，避免筛选后误开/误关全部工具组
    const filteredBefore = getFilteredSkillDefinitions();
    if (filteredBefore.length === 0) return;
    const enabled = skillsAllToggleBtn.dataset.skillsAllToggle === 'enable';
    const viewFiltered = isSkillsViewFiltered();
    const scopeLabel = viewFiltered ? `当前筛选/搜索出的 ${filteredBefore.length} 个工具组` : `全部 ${filteredBefore.length} 个工具组`;
    if (!enabled) {
      const ok = await webConsoleConfirm(
        `确认关闭${scopeLabel}吗？这些工具组及其组内全部工具都会被关闭（修改需点击「保存插件设置」后才会生效）。`,
        { title: viewFiltered ? '关闭当前工具组' : '关闭全部工具组', confirmText: '确认关闭' }
      );
      if (!ok) return;
    }
    const targetNames = new Set(filteredBefore.map(item => item.name));
    pluginSettingsState.skillsDraft.definitions = (pluginSettingsState.skillsDraft.definitions || []).map((item) => {
      if (!targetNames.has(item.name)) return item;
      const tools = (Array.isArray(item.tools) ? item.tools : []).map(tool => ({ ...tool, enabled }));
      return {
        ...item,
        enabled,
        enabledToolCount: tools.filter(tool => tool.enabled).length,
        tools,
      };
    });
    refreshSkillsDirty();
    pluginSettingsState.skillsActionNotice = `已${enabled ? '开启' : '关闭'}${scopeLabel}（含组内工具）草稿，保存插件设置后生效。`;
    renderSkillsSection();
    updatePluginDirtyUi();
    return;
  }
  const skillsExpandAllBtn = target.closest?.('[data-skills-expand-all]');
  if (skillsExpandAllBtn) {
    const mode = skillsExpandAllBtn.dataset.skillsExpandAll;
    setSkillsExpandedByFilter(mode === 'expand');
    renderSkillsSection();
    document.querySelector(`[data-skills-expand-all="${mode}"]`)?.focus({ preventScroll: true });
    return;
  }
  const skillsPresetBtn = target.closest?.('[data-skills-preset]');
  if (skillsPresetBtn) {
    applySkillPreset(skillsPresetBtn.dataset.skillsPreset);
    pluginSettingsState.skillsActionNotice = '已按推荐组合增开常用工具草稿（不会关闭已开启的其他工具），保存插件设置后生效。';
    renderSkillsSection();
    updatePluginDirtyUi();
    return;
  }
  const skillsFilterBtn = target.closest?.('[data-skills-filter]');
  if (skillsFilterBtn) {
    pluginSettingsState.skillsFilter = normalizeSkillFilterValue(skillsFilterBtn.dataset.skillsFilter || 'all');
    persistSkillFilter();
    schedulePluginSettingsSkillsRender.cancel?.();
    renderSkillsSection();
    document.querySelector(`[data-skills-filter="${pluginSettingsState.skillsFilter}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (target.dataset.skillsSearchClear || target.closest?.('[data-skills-search-clear]')) {
    pluginSettingsState.skillsSearchKeyword = '';
    persistSkillsSearchKeyword();
    schedulePluginSettingsSkillsRender.cancel?.();
    renderSkillsSection();
    document.querySelector('[data-skills-search]')?.focus({ preventScroll: true });
    return;
  }
  if (target.dataset.skillsViewReset || target.closest?.('[data-skills-view-reset]')) {
    resetSkillsViewState();
    pluginSettingsState.skillsActionNotice = '';
    renderSkillsSection();
    updatePluginDirtyUi();
    document.querySelector('[data-skills-view-reset]')?.focus({ preventScroll: true });
    return;
  }
  if (target.dataset.skillsEditorLoad) {
    syncSkillsEditorFromSource(target.dataset.skillsEditorLoad || 'effective');
    pluginSettingsState.skillsEditorDirty = false;
    pluginSettingsState.skillsEditorStatus = `已载入${pluginSettingsState.skillsEditorSource === 'runtime' ? '运行时覆盖' : pluginSettingsState.skillsEditorSource === 'default' ? '默认模板' : '当前生效配置'}。`;
    renderSkillsSection();
    updatePluginDirtyUi();
    return;
  }
  if (target.dataset.skillsEditorFormat) {
    try {
      pluginSettingsState.skillsEditorText = formatPrettyJson(getParsedSkillsEditorConfig());
      pluginSettingsState.skillsEditorDirty = true;
      pluginSettingsState.skillsEditorStatus = '原始工具配置已整理格式（尚未保存，需点「保存原始配置」生效）。';
      renderSkillsSection();
    } catch (error) {
      pluginSettingsState.skillsEditorStatus = error.message;
      renderSkillsSection();
    }
    return;
  }
  if (target.dataset.skillsEditorValidate) {
    validateSkillsEditorConfig().then(() => updatePluginDirtyUi()).catch(error => {
      pluginSettingsState.skillsEditorStatus = `校验失败：${error.message}`;
      renderSkillsSection();
    });
    return;
  }
  if (target.dataset.skillsEditorSave) {
    const extraNote = pluginSettingsState.skillsDirty ? ' 注意：上方未保存的技能开关草稿将以本次原始配置保存结果为准。' : '';
    const normalDirtyNote = Object.keys(getPluginDirtyFieldsMap()).length ? ' 普通表单未保存的修改会为你保留。' : '';
    if (await webConsoleConfirm(`确认要保存当前原始工具配置吗？这会直接覆盖运行中的工具配置。${extraNote}${normalDirtyNote}`, { title: '保存原始工具配置' })) {
      saveSkillsEditorConfig().catch(error => {
        pluginSettingsState.skillsEditorStatus = `保存失败：${error.message}`;
        renderSkillsSection();
      });
    }
    return;
  }
  if (target.dataset.skillsEditorReset) {
    const extraNote = pluginSettingsState.skillsDirty ? ' 注意：上方未保存的技能开关草稿也会被重置覆盖。' : '';
    if (await webConsoleConfirm(`确认要清空运行中的工具配置覆盖，并恢复默认工具配置吗？${extraNote}`, { title: '恢复默认工具配置' })) {
      resetSkillsEditorConfig().catch(error => {
        pluginSettingsState.skillsEditorStatus = `恢复默认失败：${error.message}`;
        renderSkillsSection();
      });
    }
    return;
  }
  const skillToggleBtn = target.closest?.('[data-skill-toggle]');
  if (skillToggleBtn) {
    const skillName = skillToggleBtn.dataset.skillToggle;
    if (pluginSettingsState.skillsDraft) {
      pluginSettingsState.skillsDraft.definitions = (pluginSettingsState.skillsDraft.definitions || []).map(item => (
        item.name === skillName ? { ...item, enabled: !item.enabled } : item
      ));
      refreshSkillsDirty();
      renderSkillsSection();
      updatePluginDirtyUi();
      document.querySelector(`[data-skill-toggle="${skillName}"]`)?.focus({ preventScroll: true });
    }
    return;
  }
  const skillExpandBtn = target.closest?.('[data-skill-expand]');
  if (skillExpandBtn) {
    const skillName = skillExpandBtn.dataset.skillExpand;
    const skill = (pluginSettingsState.skillsDraft?.definitions || []).find(item => item.name === skillName);
    setSkillExpanded(skillName, !isSkillExpanded(skill));
    renderSkillsSection();
    document.querySelector(`[data-skill-expand="${skillName}"]`)?.focus({ preventScroll: true });
    return;
  }
  const skillToolToggleBtn = target.closest?.('[data-skill-tool-toggle]');
  if (skillToolToggleBtn) {
    const skillName = skillToolToggleBtn.dataset.skillToolToggle;
    const toolName = skillToolToggleBtn.dataset.toolName || '';
    if (pluginSettingsState.skillsDraft) {
      pluginSettingsState.skillsDraft.definitions = (pluginSettingsState.skillsDraft.definitions || []).map((item) => {
        if (item.name !== skillName) return item;
        const tools = (Array.isArray(item.tools) ? item.tools : []).map((tool) => (
          tool.name === toolName ? { ...tool, enabled: !tool.enabled } : tool
        ));
        return {
          ...item,
          enabledToolCount: tools.filter(tool => tool.enabled).length,
          tools,
        };
      });
      refreshSkillsDirty();
      renderSkillsSection();
      updatePluginDirtyUi();
      document.querySelector(`[data-skill-tool-toggle="${skillName}"][data-tool-name="${toolName}"]`)?.focus({ preventScroll: true });
    }
    return;
  }
  if (target.dataset.featureManage) {
    const action = target.dataset.featureManage;
    manageFeatureToggles(action).then(result => {
      if (result?.data?.exportText) {
        const filename = action === 'export_backup' ? 'feature-toggle-backup.json' : 'feature-toggle-current.json';
        downloadTextFile(filename, result.data.exportText);
      }
    }).catch(error => {
      pluginSettingsState.featureManageStatus = `操作失败：${error.message}`;
      pushFeatureManageHistory(action, pluginSettingsState.featureManageStatus, false);
      renderFeatureSection();
    });
    return;
  }
  if (target.dataset.featureHelpPreview) {
    loadFeatureHelpPreview().catch(error => {
      pluginSettingsState.helpPreviewStatus = `帮助图预览失败：${error.message}`;
      renderFeatureSection();
    });
    return;
  }
  if (target.dataset.featureHelpOpen) {
    if (pluginSettingsState.helpPreviewDataUrl) {
      window.open(pluginSettingsState.helpPreviewDataUrl, '_blank');
    }
    return;
  }
  if (target.dataset.featureHelpDownload) {
    if (pluginSettingsState.helpPreviewDataUrl) {
      downloadDataUrl('feature-toggle-help-preview.png', pluginSettingsState.helpPreviewDataUrl);
    }
    return;
  }
  if (target.dataset.privateSafetyRefresh) {
    refreshPrivateAiSafetySection().catch(error => {
      pluginSettingsState.privateAiSafetyStatus = `刷新失败：${error.message}`;
      renderPrivateAiSafetySection();
    });
    return;
  }
  if (target.dataset.privateSafetySearchClear) {
    setPrivateSafetyView({
      keyword: '',
      action: 'all',
      blacklistPage: 1,
      warningPage: 1,
      recordPage: 1,
    });
    pluginSettingsState.privateAiSafetyStatus = '已清空筛选条件。';
    renderPrivateAiSafetySection();
    return;
  }
  if (target.dataset.privateSafetyPageKind) {
    const kind = target.dataset.privateSafetyPageKind;
    const step = Number(target.dataset.privateSafetyPageStep || 0);
    const view = getPrivateSafetyView();
    const pageFieldMap = {
      blacklist: 'blacklistPage',
      warning: 'warningPage',
      record: 'recordPage',
    };
    const field = pageFieldMap[kind];
    if (field) {
      setPrivateSafetyView({ [field]: Math.max(1, Number(view[field] || 1) + step) });
      renderPrivateAiSafetySection();
    }
    return;
  }
  if (target.dataset.privateSafetyUnblock) {
    const userId = target.dataset.privateSafetyUnblock;
    if (!await webConsoleConfirm(`确认解除 QQ ${userId} 的私聊安全黑名单吗？`, { title: '解除私聊黑名单' })) {
      return;
    }
    postJson('/api/plugin-settings/private-ai-safety/unblock', { userId }).then(result => {
      pluginSettingsState.privateAiSafety = result?.data || null;
      pluginSettingsState.privateAiSafetyStatus = result?.existed ? `已解除 QQ ${userId} 的黑名单。` : `QQ ${userId} 不在黑名单中。`;
      renderPrivateAiSafetySection();
    }).catch(error => {
      pluginSettingsState.privateAiSafetyStatus = `解除失败：${error.message}`;
      renderPrivateAiSafetySection();
    });
    return;
  }
  if (target.dataset.privateSafetyClearCache) {
    if (!await webConsoleConfirm('确认清理私聊安全 LLM 复审缓存吗？不会删除黑名单和警告记录。', { title: '清理复审缓存' })) {
      return;
    }
    postJson('/api/plugin-settings/private-ai-safety/clear-cache', {}).then(result => {
      pluginSettingsState.privateAiSafety = result?.data || null;
      pluginSettingsState.privateAiSafetyStatus = `已清理 ${result?.removed || 0} 条复审缓存。`;
      renderPrivateAiSafetySection();
    }).catch(error => {
      pluginSettingsState.privateAiSafetyStatus = `清理缓存失败：${error.message}`;
      renderPrivateAiSafetySection();
    });
    return;
  }
  if (target.dataset.privateSafetyClearRecords || target.dataset.privateSafetyClearAll) {
    const clearBlacklist = Boolean(target.dataset.privateSafetyClearAll);
    const message = clearBlacklist
      ? '确认清空私聊安全警告、事件记录和全部黑名单吗？'
      : '确认清空私聊安全警告与事件记录吗？现有黑名单会保留。';
    if (!await webConsoleConfirm(message, { title: clearBlacklist ? '清空全部记录与黑名单' : '清空警告记录' })) {
      return;
    }
    postJson('/api/plugin-settings/private-ai-safety/clear-records', { clearBlacklist }).then(result => {      pluginSettingsState.privateAiSafety = result?.data || null;
      pluginSettingsState.privateAiSafetyStatus = clearBlacklist ? '已清空警告、事件记录和黑名单。' : '已清空警告与事件记录，黑名单保留。';
      renderPrivateAiSafetySection();
    }).catch(error => {
      pluginSettingsState.privateAiSafetyStatus = `清空失败：${error.message}`;
      renderPrivateAiSafetySection();
    });
    return;
  }
  if (target.dataset.consoleThemeMode) {
    window.CrystelfTheme?.setMode?.(target.dataset.consoleThemeMode);
    renderConsoleSection();
    return;
  }
  if (target.dataset.consoleThemeAccent) {
    window.CrystelfTheme?.setAccent?.(target.dataset.consoleThemeAccent);
    renderConsoleSection();
    return;
  }
  if (target.dataset.consoleBackgroundRefresh) {
    const previousText = target.textContent;
    target.textContent = '切换中...';
    target.disabled = true;
    window.CrystelfTheme?.refreshBackground?.()
      .then(() => {
        target.textContent = '已切换';
      })
      .catch(error => {
        target.textContent = '切换失败';
        setPluginSettingsRisk(`壁纸切换失败：${error.message}`);
      })
      .finally(() => {
        window.setTimeout(() => {
          target.disabled = false;
          target.textContent = previousText || '换一张壁纸';
        }, 1200);
    });
    return;
  }
  if (target.dataset.consoleCacheAction === 'clear') {
    await clearPluginSettingsLocalCache();
    return;
  }
  if (target.dataset.knowledgeEditorAction) {
    const field = 'ai.knowledgeBase';
    if (target.dataset.knowledgeEditorAction === 'fill-demo') {
      pluginSettingsState.draft[field] = buildKnowledgeDemoText();
    }
    if (target.dataset.knowledgeEditorAction === 'clear') {
      pluginSettingsState.draft[field] = '';
    }
    renderForm();
    return;
  }
  if (target.dataset.knowledgeGeneratorAction === 'generate') {
    generateKnowledgeBaseFromWeb().catch(() => {});
    return;
  }
  if (target.dataset.knowledgeGeneratorAction === 'apply') {
    applyGeneratedKnowledgePreview();
    return;
  }
  if (target.dataset.ttsModelsRefresh) {
    refreshTtsModelsList();
    return;
  }
  if (target.dataset.personaPresetSave) {
    saveCurrentAsPersonaPreset().catch(error => setPersonaPresetStatus(`保存预设失败：${error?.message || error}`));
    return;
  }
  if (target.dataset.personaPresetApply) {
    applyPersonaPresetToDraft().catch(error => setPersonaPresetStatus(`恢复预设失败：${error?.message || error}`));
    return;
  }
  if (target.dataset.personaPresetDelete) {
    deletePersonaPresetByName().catch(error => setPersonaPresetStatus(`删除预设失败：${error?.message || error}`));
    return;
  }
  if (target.dataset.knowledgeHistoryAction === 'preview') {
    pluginSettingsState.knowledgeHistoryPreviewId = target.dataset.knowledgeHistoryId || '';
    renderForm();
    return;
  }
  if (target.dataset.knowledgeHistoryAction === 'restore') {
    restoreKnowledgeHistory(target.dataset.knowledgeHistoryId);
    return;
  }
  if (target.dataset.settingsCategory) {
    pluginSettingsState.activeCategory = target.dataset.settingsCategory;
    pluginSettingsState.recommendationStatus = '';
    pluginSettingsState.recommendationUndo = null;
    renderCategoryTabs();
    renderGroupTabs();
    renderForm();
  }
  if (target.dataset.settingsGroup || target.closest?.('[data-settings-group]')) {
    // 分组按钮内层有 <span>（名称/计数），点在文字上时 target 是 span——用 closest 向上找按钮
    const groupBtn = target.closest('[data-settings-group]');
    pluginSettingsState.activeGroup = groupBtn.dataset.settingsGroup;
    pluginSettingsState.recommendationStatus = '';
    pluginSettingsState.recommendationUndo = null;
    renderGroupTabs();
    renderForm();
  }
  if (target.dataset.switchField) {
    const field = target.dataset.switchField;
    pluginSettingsState.draft[field] = !pluginSettingsState.draft[field];
    renderForm();
    renderConsoleSection();
  }
  if (target.dataset.pluginTopTab) {
    switchPluginTopTab(target.dataset.pluginTopTab);
  }
});

// 「收起导航」按钮已随设置导航抽屉一起移除（分类/分组导航在侧边栏「灵晶设置」菜单）

function createPluginSettingsDebouncedTask(fn, delay = 140) {
  if (typeof window.CrystelfUi?.debounce === 'function') {
    return window.CrystelfUi.debounce(fn, delay);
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

const schedulePluginSettingsSearchRender = createPluginSettingsDebouncedTask(() => {
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
}, 140);

const schedulePluginSettingsSkillsRender = createPluginSettingsDebouncedTask(() => {
  const activeElement = document.activeElement;
  const searchWasFocused = activeElement instanceof HTMLInputElement && activeElement.dataset.skillsSearch !== undefined;
  const caret = searchWasFocused ? (activeElement.selectionStart ?? activeElement.value.length) : 0;
  renderSkillsSection();
  // 重渲染会替换搜索框，恢复焦点和光标，避免暂停输入后无法继续
  if (searchWasFocused) {
    const nextInput = document.querySelector('[data-skills-search]');
    if (nextInput) {
      nextInput.focus({ preventScroll: true });
      try {
        nextInput.setSelectionRange(caret, caret);
      } catch {}
    }
  }
}, 140);

if (pluginSettingsState.searchKeyword) {
  const searchInput = document.getElementById('plugin-settings-search');
  if (searchInput) searchInput.value = pluginSettingsState.searchKeyword;
}

document.getElementById('plugin-settings-search').addEventListener('input', event => {
  pluginSettingsState.searchKeyword = normalizeSearchText(event.target.value);
  schedulePluginSettingsSearchRender();
});

document.getElementById('plugin-settings-search-clear-btn').addEventListener('click', () => {
  pluginSettingsState.searchKeyword = '';
  document.getElementById('plugin-settings-search').value = '';
  schedulePluginSettingsSearchRender.cancel?.();
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
});

document.addEventListener('input', event => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.dataset.privateSafetySearch !== undefined) {
    const caret = target.selectionStart ?? target.value.length;
    setPrivateSafetyView({
      keyword: target.value,
      blacklistPage: 1,
      warningPage: 1,
      recordPage: 1,
    });
    renderPrivateAiSafetySection();
    // 重渲染会替换输入框，恢复焦点和光标位置，否则连续输入只进第一个字符
    const nextInput = document.querySelector('[data-private-safety-search]');
    if (nextInput) {
      nextInput.focus({ preventScroll: true });
      try {
        nextInput.setSelectionRange(caret, caret);
      } catch {}
    }
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.knowledgeGeneratorQuery !== undefined) {
    pluginSettingsState.knowledgeGenerateQuery = target.value;
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.skillsSearch !== undefined) {
    pluginSettingsState.skillsSearchKeyword = target.value;
    persistSkillsSearchKeyword();
    schedulePluginSettingsSkillsRender();
    return;
  }
  if (target instanceof HTMLTextAreaElement && target.dataset.skillsEditor !== undefined) {
    pluginSettingsState.skillsEditorText = target.value;
    pluginSettingsState.skillsEditorDirty = true;
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.skillsField) {
    if (pluginSettingsState.skillsDraft) {
      pluginSettingsState.skillsDraft[target.dataset.skillsField] = target.value;
      refreshSkillsDirty();
    }
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.personaPresetName !== undefined) {
    pluginSettingsState.personaPresetNameDraft = target.value;
    return;
  }
  if (!(target instanceof HTMLElement) || !target.dataset.field) return;
  const field = target.dataset.field;
  const item = (pluginSettingsState.payload?.items || []).find(entry => entry.field === field);
  if (item?.component === 'InputNumber') {
    if (String(document.getElementById('plugin-settings-risk')?.textContent || '').startsWith('提示：')) {
      setPluginSettingsRisk('', true);
    }
  }
  if (target instanceof HTMLTextAreaElement) {
    if (item?.component === 'InputArray') {
      pluginSettingsState.draft[field] = target.value.split('\n').map(line => line.trim()).filter(Boolean);
    } else {
      pluginSettingsState.draft[field] = target.value;
    }
    return;
  }
  if (target instanceof HTMLInputElement) {
    pluginSettingsState.draft[field] = target.value;
  }
});

document.addEventListener('change', event => {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.dataset.personaPresetSelect !== undefined) {
    pluginSettingsState.personaPresetSelected = target.value || '';
    return;
  }
  if (target instanceof HTMLSelectElement && target.dataset.privateSafetyAction !== undefined) {
    setPrivateSafetyView({
      action: target.value || 'all',
      recordPage: 1,
    });
    renderPrivateAiSafetySection();
    return;
  }
  if (target instanceof HTMLSelectElement && target.dataset.privateSafetyPageSize !== undefined) {
    setPrivateSafetyView({
      pageSize: Number(target.value || 10) || 10,
      blacklistPage: 1,
      warningPage: 1,
      recordPage: 1,
    });
    renderPrivateAiSafetySection();
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.skillsField) {
    if (pluginSettingsState.skillsDraft) {
      const trimmed = target.value.trim();
      const numeric = Number(trimmed);
      pluginSettingsState.skillsDraft[target.dataset.skillsField] = (trimmed === '' || !Number.isFinite(numeric) || numeric <= 0) ? 15000 : numeric;
      refreshSkillsDirty();
      renderSkillsSection();
    }
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.knowledgePreviewId) {
    const id = target.dataset.knowledgePreviewId;
    if (target.checked) {
      if (!pluginSettingsState.knowledgeSelectedPreviewIds.includes(id)) {
        pluginSettingsState.knowledgeSelectedPreviewIds.push(id);
      }
    } else {
      pluginSettingsState.knowledgeSelectedPreviewIds = pluginSettingsState.knowledgeSelectedPreviewIds.filter(item => item !== id);
    }
    return;
  }
  if (target instanceof HTMLSelectElement && target.dataset.knowledgeGenerateMode !== undefined) {
    pluginSettingsState.knowledgeGenerateMode = target.value || 'replace';
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.field) {
    const field = target.dataset.field;
    const item = (pluginSettingsState.payload?.items || []).find(entry => entry.field === field);
    if (item?.component === 'InputNumber') {
      const raw = target.value.trim();
      if (raw === '' || !Number.isFinite(Number(raw))) {
        // 空串/非法数字不能写入配置（否则温度等字段会变成 '' 送进模型接口），恢复为服务端原值
        pluginSettingsState.draft[field] = item.value;
        target.value = item.value ?? '';
        setPluginSettingsRisk(`提示：「${item.label}」不能为空或非法数字，已自动恢复原值（${item.value ?? ''}）。`);
      } else {
        const numeric = Number(raw);
        pluginSettingsState.draft[field] = numeric;
        if (target.value !== String(numeric)) target.value = String(numeric);
      }
      updatePluginDirtyUi();
      return;
    }
  }
  if (target instanceof HTMLTextAreaElement && target.dataset.field) {
    const item = (pluginSettingsState.payload?.items || []).find(entry => entry.field === target.dataset.field);
    if (item?.component === 'InputArray') {
      const arr = target.value.split(/[\r\n,，;；]+/).map(line => line.trim()).filter(Boolean);
      pluginSettingsState.draft[target.dataset.field] = arr;
      const joined = arr.join('\n');
      if (target.value !== joined) target.value = joined;
      updatePluginDirtyUi();
    }
    return;
  }
  if (!(target instanceof HTMLSelectElement) || !target.dataset.field) return;
  const field = target.dataset.field;
  if (target.multiple) {
    pluginSettingsState.draft[field] = Array.from(target.selectedOptions).map(option => option.value);
  } else {
    pluginSettingsState.draft[field] = target.value;
  }
  renderConsoleSection();
});

document.getElementById('plugin-settings-save-btn').addEventListener('click', () => {
  savePluginSettings().catch(error => {
    setPluginSettingsRisk(`保存失败：${error.message}`);
  });
});

document.getElementById('plugin-settings-mobile-save-btn')?.addEventListener('click', () => {
  savePluginSettings().catch(error => {
    setPluginSettingsRisk(`保存失败：${error.message}`);
  });
});

document.getElementById('plugin-settings-mobile-group')?.addEventListener('change', event => {
  pluginSettingsState.activeGroup = event.target.value;
  pluginSettingsState.recommendationStatus = '';
  pluginSettingsState.recommendationUndo = null;
  renderGroupTabs();
  renderForm();
});

// 手机端长说明折叠：只有真正被截断的说明才显示“?”按钮，点开看全文。
// 不能按字数判断——一行放得下的说明如果也生成按钮，点开不会有任何变化。
const mobileHelpMedia = window.matchMedia('(max-width: 760px)');

function collapseSettingHelp(help) {
  let span = help.querySelector('.setting-help-text');
  if (!span) {
    const text = String(help.textContent || '').trim();
    if (!text) return;
    span = document.createElement('span');
    span.className = 'setting-help-text';
    span.textContent = text;
    help.replaceChildren(span);
  }
  help.classList.remove('is-expanded');
  help.classList.add('is-compact');
  // 强制布局后测量：scrollHeight 包含被 line-clamp 裁掉的内容
  const truncated = span.scrollHeight > span.clientHeight + 1;
  let toggle = help.querySelector('.setting-help-toggle');
  if (!truncated) {
    help.classList.remove('is-compact');
    toggle?.remove();
    help.dataset.helpEnhanced = '1';
    return;
  }
  if (!toggle) {
    toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'setting-help-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.title = '展开说明';
    toggle.textContent = '展开';
    toggle.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      const expanded = help.classList.toggle('is-expanded');
      toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      toggle.title = expanded ? '收起说明' : '展开说明';
      toggle.textContent = expanded ? '收起' : '展开';
    });
    help.append(toggle);
  }
  help.dataset.helpEnhanced = '1';
}

function enhanceMobileSettingHelp(root = document) {
  if (!mobileHelpMedia.matches) return;
  root.querySelectorAll('#plugin-settings-form .setting-help').forEach(help => {
    if (help.dataset.helpEnhanced === '1') return;
    collapseSettingHelp(help);
  });
}

const pluginSettingsFormHost = document.getElementById('plugin-settings-form');
if (pluginSettingsFormHost) {
  new MutationObserver(() => enhanceMobileSettingHelp(pluginSettingsFormHost))
    .observe(pluginSettingsFormHost, { childList: true, subtree: true });
  enhanceMobileSettingHelp(pluginSettingsFormHost);

  // 点说明文字同样可以展开，避免手机上点不中 18px 的小圆钮
  pluginSettingsFormHost.addEventListener('click', event => {
    const help = event.target.closest?.('.setting-help.is-compact');
    if (!help || event.target.closest('.setting-help-toggle')) return;
    if (!event.target.closest('.setting-help-text')) return;
    help.querySelector('.setting-help-toggle')?.click();
  });

  // 旋转/缩放后可用宽度变化，重新判断哪些说明需要折叠
  let helpRelayoutTimer = 0;
  const relayoutSettingHelp = () => {
    clearTimeout(helpRelayoutTimer);
    helpRelayoutTimer = setTimeout(() => {
      if (!mobileHelpMedia.matches) return;
      pluginSettingsFormHost.querySelectorAll('.setting-help').forEach(help => {
        delete help.dataset.helpEnhanced;
      });
      enhanceMobileSettingHelp(pluginSettingsFormHost);
    }, 180);
  };
  window.addEventListener('resize', relayoutSettingHelp);
  mobileHelpMedia.addEventListener?.('change', relayoutSettingHelp);
}

refreshPluginSettings().catch(error => {
  setPluginSettingsRisk(`加载失败：${error.message}`);
});

loadKnowledgeHistory();
loadFeatureManageHistory();

window.addEventListener('crystelf-theme-change', () => {
  if (pluginSettingsState.activeTopTab === 'plugin-settings-console-panel') {
    renderConsoleSection();
  }
});
// ===== 页内分类/分组切换、全局搜索与未保存修改保护 =====
document.getElementById('ps-quick-category')?.addEventListener('change', event => {
  selectPluginQuickGroup(event.target.value, '');
});

document.getElementById('ps-quick-group')?.addEventListener('change', event => {
  selectPluginQuickGroup(pluginSettingsState.activeCategory, event.target.value);
});

const scheduleQuickSearch = createPluginSettingsDebouncedTask(() => {
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  syncPluginQuickUrl();
}, 160);

document.getElementById('ps-quick-search')?.addEventListener('input', event => {
  pluginSettingsState.searchKeyword = normalizeSearchText(event.target.value);
  const legacy = document.getElementById('plugin-settings-search');
  if (legacy) legacy.value = event.target.value;
  scheduleQuickSearch();
});

document.getElementById('ps-quick-search')?.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  scheduleQuickSearch.cancel?.();
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  syncPluginQuickUrl();
});

document.getElementById('ps-quick-search-clear')?.addEventListener('click', () => {
  pluginSettingsState.searchKeyword = '';
  scheduleQuickSearch.cancel?.();
  const quickInput = document.getElementById('ps-quick-search');
  const legacy = document.getElementById('plugin-settings-search');
  if (quickInput) quickInput.value = '';
  if (legacy) legacy.value = '';
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  syncPluginQuickUrl('replace');
  quickInput?.focus();
});

async function confirmDiscardUnsavedPluginChanges() {
  const ok = await webConsoleConfirm('确定放弃所有尚未保存的修改吗？表单和 Skills 开关将恢复到上次保存的值。', {
    title: '放弃未保存修改',
    confirmText: '放弃修改',
  });
  if (ok) discardUnsavedPluginChanges();
}

document.getElementById('ps-dirty-discard')?.addEventListener('click', confirmDiscardUnsavedPluginChanges);
document.getElementById('plugin-settings-mobile-discard-btn')?.addEventListener('click', confirmDiscardUnsavedPluginChanges);

// 左侧三级导航点灵晶设置子分组时改为页内平滑切换（保留未保存草稿、生成历史记录，不整页刷新）
document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest('a.console-nav-link') : null;
  if (!link) return;
  const href = link.getAttribute('href') || '';
  if (!href.startsWith('/plugin-settings.html?')) return;
  try {
    const url = new URL(href, window.location.origin);
    const cat = url.searchParams.get('category');
    const group = url.searchParams.get('group');
    if (!cat) return;
    event.preventDefault();
    selectPluginQuickGroup(cat, group || '');
  } catch {}
});

// 浏览器前进/后退按历史记录恢复分组与搜索词（不丢 draft 草稿）
window.addEventListener('popstate', () => {
  if (!pluginSettingsState.payload || pluginSettingsState.authStatus?.bootstrapMode === true) return;
  const params = new URLSearchParams(window.location.search);
  const category = params.get('category') || pluginSettingsState.activeCategory;
  const group = params.get('group') || '';
  const search = normalizeSearchText(params.get('search') || '');
  pluginSettingsState.searchKeyword = search;
  const quickSearch = document.getElementById('ps-quick-search');
  if (quickSearch) quickSearch.value = params.get('search') || '';
  const legacySearch = document.getElementById('plugin-settings-search');
  if (legacySearch) legacySearch.value = params.get('search') || '';
  if (category) pluginSettingsState.activeCategory = category;
  if (group || !search) pluginSettingsState.activeGroup = group;
  switchPluginTopTab('plugin-settings-config-panel');
  renderCategoryTabs();
  renderGroupTabs();
  renderForm();
  syncShellSidebarHighlight();
});

// 搜索结果卡上的「所属分组」跳转（事件委托）
document.getElementById('plugin-settings-form')?.addEventListener('click', event => {
  const btn = event.target.closest?.('[data-ps-jump-group]');
  if (!btn) return;
  event.preventDefault();
  event.stopPropagation();
  selectPluginQuickGroup(btn.dataset.psJumpCat || pluginSettingsState.activeCategory, btn.dataset.psJumpGroup || '');
});

// 有未保存修改时，刷新或点主导航深链离开前提醒，避免静默丢失草稿
window.addEventListener('beforeunload', event => {
  if (typeof hasPluginUnsavedChanges === 'function' && hasPluginUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = '';
  }
});

// 实时刷新未保存计数与描边（updatePluginDirtyUi 只改按钮文案与 class，不重绘输入框，不影响光标）
let dirtyUiRaf = 0;
function schedulePluginDirtyUiRefresh() {
  if (dirtyUiRaf) return;
  dirtyUiRaf = window.requestAnimationFrame(() => {
    dirtyUiRaf = 0;
    if (typeof updatePluginDirtyUi === 'function') updatePluginDirtyUi();
  });
}
['input', 'change', 'click'].forEach(evtName => {
  document.addEventListener(evtName, event => {
    // 搜索结果分组跳转按钮已自带 renderForm，跳过重复调度
    schedulePluginDirtyUiRefresh();
  }, true);
});
