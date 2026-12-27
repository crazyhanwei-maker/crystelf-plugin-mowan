

function switchSection(sectionId) {
  apiSettingsState.activeSection = sectionId;

  document.querySelectorAll('.api-settings-nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === sectionId);
  });

  document.querySelectorAll('.api-settings-section').forEach(section => {
    section.classList.toggle('hidden', section.id !== `section-${sectionId}`);
  });
}

function navigateToSection(sectionId) {
  if (!sectionId) return;
  switchSection(sectionId);
  const targetSection = document.getElementById(`section-${sectionId}`);
  if (targetSection?.scrollIntoView) {
    targetSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function getApiSettingsDraftFingerprint() {
  try {
    return JSON.stringify(buildApiSettingsPayloadFromDraft());
  } catch {
    return '';
  }
}

function renderApiSettingsUnsavedState() {
  const el = $('api-settings-unsaved');
  if (!el) return;
  const hasUnsavedChanges = apiSettingsState.hasUnsavedChanges === true;
  el.classList.toggle('hidden', !hasUnsavedChanges);
  if (hasUnsavedChanges) {
    el.innerHTML = '<strong>有未保存改动。</strong><span>单项测试和批量测试会使用当前页面草稿；机器人运行时仍使用已保存配置，保存后才会生效。</span>';
  }
}

function updateApiSettingsDirtyState() {
  const current = getApiSettingsDraftFingerprint();
  apiSettingsState.hasUnsavedChanges = Boolean(apiSettingsState.savedDraftFingerprint && current && current !== apiSettingsState.savedDraftFingerprint);
  renderApiSettingsUnsavedState();
}

function resetApiSettingsDirtyBaseline() {
  apiSettingsState.savedDraftFingerprint = getApiSettingsDraftFingerprint();
  apiSettingsState.hasUnsavedChanges = false;
  renderApiSettingsUnsavedState();
}

function refreshApiSettingsDraftViews() {
  renderPreview();
  renderApiOverview();
  checkInitialStatus();
  updateApiSettingsDirtyState();
}

document.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const overviewItem = target.closest?.('.api-settings-overview-item[data-section]');
  if (!overviewItem || target !== overviewItem) return;
  event.preventDefault();
  navigateToSection(overviewItem.dataset.section);
});

async function loadApiSettings() {
  try {
    hideMessages();
    const data = await fetchJson('/api/api-settings');
    apiSettingsState.config = data;
    apiSettingsState.localMemeScan = null;
    apiSettingsState.memeTestResult = null;
    apiSettingsState.memePullResult = null;
    loadDraftFromConfig();
    syncInputsFromDraft();
    applyMemeTestDefaults();
    resetApiSettingsDirtyBaseline();
    renderPreview();
    renderApiOverview();
    renderConfigSourceSummary();
    renderLocalMemeScan();
    renderMemeTestResult();
    renderMemePullResult();
    checkInitialStatus();
    $('api-settings-meta').textContent = `最后更新 ${new Date().toLocaleString('zh-CN')}`;
    return true;
  } catch (error) {
    // 保存流程依赖这个返回值：重载失败时不能继续提示“保存成功”。
    // 保留原脏基线，让页面继续提示草稿可能与磁盘配置不一致。
    updateApiSettingsDirtyState();
    showRisk(`加载失败: ${error.message}`);
    return false;
  }
}

function buildConfigPrecheckMessage(precheck, title = '配置保存预检') {
  const warnings = Array.isArray(precheck?.warnings) ? precheck.warnings : [];
  const changes = Array.isArray(precheck?.changes) ? precheck.changes : [];
  const summary = precheck?.summary || {};
  const lines = [
    `${title}已完成。`,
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

async function confirmApiSettingsPrecheck(payload) {
  const precheck = await postJson('/api/api-settings/precheck', payload);
  const errors = Array.isArray(precheck?.errors) ? precheck.errors : [];
  if (precheck?.ok === false) {
    showRisk(`保存预检未通过：${errors.join('；') || '存在配置错误'}`);
    return false;
  }

  const warningCount = Number(precheck?.summary?.warningCount || 0);
  const changeCount = Number(precheck?.summary?.changeCount || 0);
  if (warningCount > 0 || changeCount > 0) {
    const confirmed = await webConsoleConfirm(buildConfigPrecheckMessage(precheck, 'API 配置保存预检'), {
      title: '保存 API 配置预检',
      confirmText: '继续保存',
      cancelText: '取消',
    });
    if (!confirmed) {
      showRisk('已取消保存，配置未写入。');
      return false;
    }
  }
  return true;
}

function buildApiSettingsPayloadFromDraft() {
  const d = apiSettingsState.draft;
  return {
    ai: {
      baseApi: d['ai.baseApi'],
      ...buildApiSettingsCredentialPatch(d, 'ai.apiKey', 'apiKey'),
      userAgent: d['ai.userAgent'],
      apiProtocol: d['ai.apiProtocol'],
      reasoningEffort: d['ai.reasoningEffort'],
      modelType: d['ai.modelType'],
      workingModel: d['ai.workingModel'],
      multimodalModel: d['ai.multimodalModel'],
      timeout: d['ai.timeout'],
      fallbackApi: {
        enabled: d['ai.fallbackApi.enabled'],
        baseApi: d['ai.fallbackApi.baseApi'],
        apiProtocol: d['ai.fallbackApi.apiProtocol'],
        ...buildApiSettingsCredentialPatch(d, 'ai.fallbackApi.apiKey', 'apiKey'),
        modelType: d['ai.fallbackApi.modelType'],
        workingModel: d['ai.fallbackApi.workingModel'],
        multimodalModel: d['ai.fallbackApi.multimodalModel'],
        autoSwitchEnabled: d['ai.fallbackApi.autoSwitchEnabled'],
        failureThreshold: d['ai.fallbackApi.failureThreshold'],
        cooldownMs: d['ai.fallbackApi.cooldownMs'],
      },
      imageConfig: {
        enabled: d['ai.imageConfig.enabled'],
        imageMode: d['ai.imageConfig.imageMode'],
        model: d['ai.imageConfig.model'],
        baseApi: d['ai.imageConfig.baseApi'],
        jimengApiUrl: d['ai.imageConfig.jimengApiUrl'],
        ...buildApiSettingsCredentialPatch(d, 'ai.imageConfig.apiKey', 'apiKey'),
        size: d['ai.imageConfig.size'],
        quality: d['ai.imageConfig.quality'],
        responseFormat: d['ai.imageConfig.responseFormat'],
        outputFormat: d['ai.imageConfig.outputFormat'],
        watermark: d['ai.imageConfig.watermark'],
        webSearch: d['ai.imageConfig.webSearch'],
        sdWebUi: {
          baseApi: d['ai.imageConfig.sdWebUi.baseApi'],
          model: d['ai.imageConfig.sdWebUi.model'],
          username: d['ai.imageConfig.sdWebUi.username'],
          ...buildApiSettingsCredentialPatch(d, 'ai.imageConfig.sdWebUi.password', 'password'),
          samplerName: d['ai.imageConfig.sdWebUi.samplerName'],
          scheduler: d['ai.imageConfig.sdWebUi.scheduler'],
          steps: d['ai.imageConfig.sdWebUi.steps'],
          cfgScale: d['ai.imageConfig.sdWebUi.cfgScale'],
          width: d['ai.imageConfig.sdWebUi.width'],
          height: d['ai.imageConfig.sdWebUi.height'],
          negativePrompt: d['ai.imageConfig.sdWebUi.negativePrompt'],
          seed: d['ai.imageConfig.sdWebUi.seed'],
          denoisingStrength: d['ai.imageConfig.sdWebUi.denoisingStrength'],
        },
        background: d['ai.imageConfig.background'],
        timeout: d['ai.imageConfig.timeout'],
        fallbackReply: d['ai.imageConfig.fallbackReply'],
        fallbackTimeoutReply: d['ai.imageConfig.fallbackTimeoutReply'],
        fallbackApi: {
          enabled: d['ai.imageConfig.fallbackApi.enabled'],
          imageMode: d['ai.imageConfig.fallbackApi.imageMode'],
          model: d['ai.imageConfig.fallbackApi.model'],
          baseApi: d['ai.imageConfig.fallbackApi.baseApi'],
          jimengApiUrl: d['ai.imageConfig.fallbackApi.jimengApiUrl'],
          ...buildApiSettingsCredentialPatch(d, 'ai.imageConfig.fallbackApi.apiKey', 'apiKey'),
          size: d['ai.imageConfig.fallbackApi.size'],
          responseFormat: d['ai.imageConfig.fallbackApi.responseFormat'],
          outputFormat: d['ai.imageConfig.fallbackApi.outputFormat'],
          watermark: d['ai.imageConfig.fallbackApi.watermark'],
          webSearch: d['ai.imageConfig.fallbackApi.webSearch'],
          sdWebUi: {
            baseApi: d['ai.imageConfig.fallbackApi.sdWebUi.baseApi'],
            model: d['ai.imageConfig.fallbackApi.sdWebUi.model'],
            username: d['ai.imageConfig.fallbackApi.sdWebUi.username'],
            ...buildApiSettingsCredentialPatch(d, 'ai.imageConfig.fallbackApi.sdWebUi.password', 'password'),
            samplerName: d['ai.imageConfig.fallbackApi.sdWebUi.samplerName'],
            scheduler: d['ai.imageConfig.fallbackApi.sdWebUi.scheduler'],
            steps: d['ai.imageConfig.fallbackApi.sdWebUi.steps'],
            cfgScale: d['ai.imageConfig.fallbackApi.sdWebUi.cfgScale'],
            width: d['ai.imageConfig.fallbackApi.sdWebUi.width'],
            height: d['ai.imageConfig.fallbackApi.sdWebUi.height'],
            negativePrompt: d['ai.imageConfig.fallbackApi.sdWebUi.negativePrompt'],
            seed: d['ai.imageConfig.fallbackApi.sdWebUi.seed'],
            denoisingStrength: d['ai.imageConfig.fallbackApi.sdWebUi.denoisingStrength'],
          },
          autoSwitchEnabled: d['ai.imageConfig.fallbackApi.autoSwitchEnabled'],
          failureThreshold: d['ai.imageConfig.fallbackApi.failureThreshold'],
          cooldownMs: d['ai.imageConfig.fallbackApi.cooldownMs'],
        },
      },
      memeConfig: {
        apiBase: d['ai.memeConfig.apiBase'],
        localEnabled: d['ai.memeConfig.localEnabled'],
        preferLocal: d['ai.memeConfig.preferLocal'],
        localBaseDir: d['ai.memeConfig.localBaseDir'],
        fallbackApi: {
          enabled: d['ai.memeConfig.fallbackApi.enabled'],
          apiBase: d['ai.memeConfig.fallbackApi.apiBase'],
          autoSwitchEnabled: d['ai.memeConfig.fallbackApi.autoSwitchEnabled'],
          failureThreshold: d['ai.memeConfig.fallbackApi.failureThreshold'],
          cooldownMs: d['ai.memeConfig.fallbackApi.cooldownMs'],
        },
      },
    },
    imageMonitor: {
      enabled: d['imageMonitor.enabled'],
      storageEnabled: d['imageMonitor.storageEnabled'],
      apiBase: d['imageMonitor.apiBase'],
      ...buildApiSettingsCredentialPatch(d, 'imageMonitor.apiKey', 'apiKey'),
      model: d['imageMonitor.model'],
      saveReviewImages: d['imageMonitor.saveReviewImages'],
      saveMemeImages: d['imageMonitor.saveMemeImages'],
      saveMemeCharacters: d['imageMonitor.saveMemeCharacters'],
      saveMemeKeywords: d['imageMonitor.saveMemeKeywords'],
      analysisTimeoutMs: d['imageMonitor.analysisTimeoutMs'],
      fallbackReply: d['imageMonitor.fallbackReply'],
      fallbackTimeoutReply: d['imageMonitor.fallbackTimeoutReply'],
      violationAction: d['imageMonitor.violationAction'],
      riskThreshold: d['imageMonitor.riskThreshold'],
      monitorQuotedImages: d['imageMonitor.monitorQuotedImages'],
      allowedGroups: d['imageMonitor.allowedGroups'],
      blockedGroups: d['imageMonitor.blockedGroups'],
      maxImagesPerMessage: d['imageMonitor.maxImagesPerMessage'],
      duplicateWindowMs: d['imageMonitor.duplicateWindowMs'],
      temperature: d['imageMonitor.temperature'],
      prompt: d['imageMonitor.prompt'],
      fallbackApi: {
        enabled: d['imageMonitor.fallbackApi.enabled'],
        apiBase: d['imageMonitor.fallbackApi.apiBase'],
        ...buildApiSettingsCredentialPatch(d, 'imageMonitor.fallbackApi.apiKey', 'apiKey'),
        model: d['imageMonitor.fallbackApi.model'],
        autoSwitchEnabled: d['imageMonitor.fallbackApi.autoSwitchEnabled'],
        failureThreshold: d['imageMonitor.fallbackApi.failureThreshold'],
        cooldownMs: d['imageMonitor.fallbackApi.cooldownMs'],
      },
    },
    coreConfig: {
      tools: {
        search: {
          enabled: d['search.enabled'],
          apiMode: d['search.apiMode'],
          deepseek: {
            baseUrl: d['search.deepseek.baseUrl'],
            ...buildApiSettingsCredentialPatch(d, 'search.deepseek.apiKey', 'apiKey'),
          },
          apiUrl: d['search.apiUrl'],
          ...buildApiSettingsCredentialPatch(d, 'search.apiKey', 'apiKey'),
          markdownApiUrl: d['search.markdownApiUrl'],
          markdownStatusUrl: d['search.markdownStatusUrl'],
          timeoutMs: d['search.timeoutMs'],
          maxResults: d['search.maxResults'],
          fetchFull: d['search.fetchFull'],
          fallbackApi: {
            enabled: d['search.fallbackApi.enabled'],
            apiUrl: d['search.fallbackApi.apiUrl'],
            ...buildApiSettingsCredentialPatch(d, 'search.fallbackApi.apiKey', 'apiKey'),
            markdownApiUrl: d['search.fallbackApi.markdownApiUrl'],
            markdownStatusUrl: d['search.fallbackApi.markdownStatusUrl'],
            autoSwitchEnabled: d['search.fallbackApi.autoSwitchEnabled'],
            failureThreshold: d['search.fallbackApi.failureThreshold'],
            cooldownMs: d['search.fallbackApi.cooldownMs'],
          },
          openReach: {
            enabled: d['search.openReach.enabled'],
            baseUrl: d['search.openReach.baseUrl'],
            searchRegion: d['search.openReach.searchRegion'],
            timeoutMs: d['search.openReach.timeoutMs'],
          },
        },
      },
    },
  };
}

function buildApiSettingsPatch() {
  const draft = buildApiSettingsPayloadFromDraft();
  if (!apiSettingsState.savedDraftFingerprint) return draft;
  const baseline = JSON.parse(apiSettingsState.savedDraftFingerprint);

  function collectChanges(current, previous) {
    const changes = {};
    for (const [key, value] of Object.entries(current)) {
      if (value === undefined) continue;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const nested = collectChanges(value, previous?.[key]);
        if (Object.keys(nested).length) changes[key] = nested;
      } else if (JSON.stringify(value) !== JSON.stringify(previous?.[key])) {
        changes[key] = value;
      }
    }
    return changes;
  }

  return collectChanges(draft, baseline);
}

function setApiSettingsSaving(saving) {
  apiSettingsState.saving = saving === true;
  const button = $('api-settings-save-btn');
  if (button) {
    button.disabled = apiSettingsState.saving || isApiSettingsWriteBlocked();
    button.textContent = apiSettingsState.saving ? '正在保存...' : '保存 API 配置';
  }
}

async function saveApiSettings() {
  if (isApiSettingsWriteBlocked()) {
    showRisk(apiSettingsWriteBlockedMessage());
    return;
  }
  if (apiSettingsState.saving === true) {
    showRisk('正在保存 API 配置，请稍候；不要重复点击保存。');
    return;
  }
  setApiSettingsSaving(true);
  try {
    updateDraftFromInputs();
    const payload = buildApiSettingsPatch();
    if (!Object.keys(payload).length) {
      showSuccess('API 配置没有未保存改动。');
      return;
    }

    if (!await confirmApiSettingsPrecheck(payload)) {
      return;
    }

    const saved = await postJson('/api/api-settings/save', payload);
    const historyPersisted = saved?.data?.historyPersisted ?? saved?.historyPersisted;
    // loadApiSettings 会 hideMessages()；必须先完成重载，再展示本次保存结果，
    // 否则“历史记录写入失败”等真实警告会被加载清空，用户只看到旧页面状态。
    const reloaded = await loadApiSettings();
    if (!reloaded) {
      showRisk('API 配置可能已保存，但保存后重新加载配置失败。请刷新页面确认当前配置，不要直接重复保存。');
      return;
    }
    if (historyPersisted === false) {
      const warning = saved?.data?.historyWarning || saved?.historyWarning || '未知原因';
      showRisk(`API 配置已生效，但配置历史记录写入失败：${warning}`);
    } else {
      showSuccess('API 配置已保存，部分配置可能需要重启后完全生效。');
    }
  } catch (error) {
    showRisk(`保存失败: ${error.message}`);
  } finally {
    setApiSettingsSaving(false);
  }
}

function enhancePasswordFields() {
  document.querySelectorAll('input[type="password"]').forEach(input => {
    if (!(input instanceof HTMLInputElement)) return;
    input.setAttribute('autocomplete', 'new-password');
    if (input.closest('form.inline-field-form')) return;

    const form = document.createElement('form');
    form.className = 'inline-field-form';
    form.addEventListener('submit', event => event.preventDefault());

    const username = document.createElement('input');
    username.className = 'visually-hidden';
    username.type = 'text';
    username.autocomplete = 'username';
    username.tabIndex = -1;
    username.setAttribute('aria-hidden', 'true');

    input.parentNode?.insertBefore(form, input);
    form.appendChild(username);
    form.appendChild(input);
  });
}

document.addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;

  const navButton = target.closest?.('.api-settings-nav-btn');
  if (navButton) {
    navigateToSection(navButton.dataset.section);
    return;
  }

  const overviewItem = target.closest?.('.api-settings-overview-item[data-section]');
  if (overviewItem) {
    navigateToSection(overviewItem.dataset.section);
    return;
  }

  const fallbackSwitchMap = {
    'ai-fallback-enabled': 'ai.fallbackApi.enabled',
    'ai-fallback-autoSwitchEnabled': 'ai.fallbackApi.autoSwitchEnabled',
    'image-fallback-enabled': 'ai.imageConfig.fallbackApi.enabled',
    'image-fallback-autoSwitchEnabled': 'ai.imageConfig.fallbackApi.autoSwitchEnabled',
    'image-watermark': 'ai.imageConfig.watermark',
    'image-webSearch': 'ai.imageConfig.webSearch',
    'image-fallback-watermark': 'ai.imageConfig.fallbackApi.watermark',
    'image-fallback-webSearch': 'ai.imageConfig.fallbackApi.webSearch',
    'imageMonitor-fallback-enabled': 'imageMonitor.fallbackApi.enabled',
    'imageMonitor-fallback-autoSwitchEnabled': 'imageMonitor.fallbackApi.autoSwitchEnabled',
    'imageMonitor-monitorQuotedImages': 'imageMonitor.monitorQuotedImages',
    'search-fallback-enabled': 'search.fallbackApi.enabled',
    'search-fallback-autoSwitchEnabled': 'search.fallbackApi.autoSwitchEnabled',
    'search-fetchFull': 'search.fetchFull',
    'search-openreach-enabled': 'search.openReach.enabled',
    'meme-fallback-enabled': 'ai.memeConfig.fallbackApi.enabled',
    'meme-fallback-autoSwitchEnabled': 'ai.memeConfig.fallbackApi.autoSwitchEnabled',
  };
  if (fallbackSwitchMap[target.id]) {
    const draftKey = fallbackSwitchMap[target.id];
    apiSettingsState.draft[draftKey] = !apiSettingsState.draft[draftKey];
    updateSwitchButton(target.id, apiSettingsState.draft[draftKey]);
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'imageMonitor-enabled') {
    apiSettingsState.draft['imageMonitor.enabled'] = !apiSettingsState.draft['imageMonitor.enabled'];
    updateSwitchButton('imageMonitor-enabled', apiSettingsState.draft['imageMonitor.enabled']);
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'imageMonitor-storageEnabled') {
    apiSettingsState.draft['imageMonitor.storageEnabled'] = !apiSettingsState.draft['imageMonitor.storageEnabled'];
    updateSwitchButton('imageMonitor-storageEnabled', apiSettingsState.draft['imageMonitor.storageEnabled']);
    syncImageMonitorStorageControls();
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'imageMonitor-saveReviewImages') {
    apiSettingsState.draft['imageMonitor.saveReviewImages'] = !apiSettingsState.draft['imageMonitor.saveReviewImages'];
    updateSwitchButton('imageMonitor-saveReviewImages', apiSettingsState.draft['imageMonitor.saveReviewImages']);
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'imageMonitor-saveMemeImages') {
    apiSettingsState.draft['imageMonitor.saveMemeImages'] = !apiSettingsState.draft['imageMonitor.saveMemeImages'];
    updateSwitchButton('imageMonitor-saveMemeImages', apiSettingsState.draft['imageMonitor.saveMemeImages']);
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'search-enabled') {
    apiSettingsState.draft['search.enabled'] = !apiSettingsState.draft['search.enabled'];
    updateSwitchButton('search-enabled', apiSettingsState.draft['search.enabled']);
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'meme-localEnabled') {
    apiSettingsState.draft['ai.memeConfig.localEnabled'] = !apiSettingsState.draft['ai.memeConfig.localEnabled'];
    updateSwitchButton('meme-localEnabled', apiSettingsState.draft['ai.memeConfig.localEnabled']);
    apiSettingsState.localMemeScan = null;
    apiSettingsState.memeTestResult = null;
    apiSettingsState.memePullResult = null;
    renderLocalMemeScan();
    renderMemeTestResult();
    renderMemePullResult();
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'meme-preferLocal') {
    apiSettingsState.draft['ai.memeConfig.preferLocal'] = !apiSettingsState.draft['ai.memeConfig.preferLocal'];
    updateSwitchButton('meme-preferLocal', apiSettingsState.draft['ai.memeConfig.preferLocal']);
    apiSettingsState.localMemeScan = null;
    apiSettingsState.memeTestResult = null;
    apiSettingsState.memePullResult = null;
    renderLocalMemeScan();
    renderMemeTestResult();
    renderMemePullResult();
    refreshApiSettingsDraftViews();
    return;
  }

  if (target.id === 'api-settings-save-btn') {
    saveApiSettings();
    return;
  }

  if (target.id === 'api-settings-test-btn') {
    testApiConnection();
    return;
  }

  if (target.dataset.apiTestTarget) {
    runApiTargetTest(target.dataset.apiTestTarget, target.dataset.apiTestRole || 'primary');
    return;
  }

  if (target.id === 'api-settings-batch-test-btn') {
    batchTestAllApis();
    return;
  }

  if (target.id === 'api-settings-export-batch-report-btn') {
    downloadBatchTestReport();
    showSuccess('API 批量测试报告已导出。');
    return;
  }

  if (target.id === 'meme-local-scan-btn') {
    updateDraftFromInputs();
    scanLocalMemeDirectory();
    return;
  }

  if (target.id === 'meme-test-btn') {
    runMemeDeliveryTest();
    return;
  }

  if (target.id === 'meme-pull-btn') {
    runMemePullToLocal();
  }
});

document.addEventListener('change', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement) || (target.tagName !== 'SELECT' && !target.dataset.clearCredential)) return;
  // 部分浏览器/输入法下 select 只稳定触发 change；确保处置策略、风险阈值等下拉真正进入草稿。
  updateDraftFromInputs();
  syncImageModeFieldVisibility();
  refreshApiSettingsDraftViews();
});

document.addEventListener('input', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;

  if (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA') {
    if (target.id === 'image-imageMode' && target.value === 'ark-agent-plan') {
      if (!$('image-baseApi').value.trim()) $('image-baseApi').value = 'https://ark.cn-beijing.volces.com/api/plan/v3';
      if (!$('image-model').value.trim() || $('image-model').value === 'gpt-image-2') $('image-model').value = 'doubao-seedream-5.0-lite';
      $('image-size').value = '2K';
      $('image-responseFormat').value = 'url';
      $('image-outputFormat').value = 'png';
      apiSettingsState.draft['ai.imageConfig.watermark'] = false;
      updateSwitchButton('image-watermark', false);
    }
    if (target.id === 'image-fallback-imageMode' && target.value === 'ark-agent-plan') {
      if (!$('image-fallback-baseApi').value.trim()) $('image-fallback-baseApi').value = 'https://ark.cn-beijing.volces.com/api/plan/v3';
      if (!$('image-fallback-model').value.trim()) $('image-fallback-model').value = 'doubao-seedream-5.0-lite';
      $('image-fallback-size').value = '2K';
      $('image-fallback-responseFormat').value = 'url';
      $('image-fallback-outputFormat').value = 'png';
      apiSettingsState.draft['ai.imageConfig.fallbackApi.watermark'] = false;
      updateSwitchButton('image-fallback-watermark', false);
    }
    if (target.id === 'image-imageMode' && target.value === 'sensenova') {
      if (!$('image-baseApi').value.trim()) $('image-baseApi').value = 'https://token.sensenova.cn/v1';
      if (!$('image-model').value.trim() || $('image-model').value === 'gpt-image-2' || $('image-model').value === 'doubao-seedream-5.0-lite') {
        $('image-model').value = 'sensenova-u1.5-lite';
      }
      if ($('image-size').value === '3K') $('image-size').value = '2K';
      $('image-responseFormat').value = 'b64_json';
      $('image-outputFormat').value = 'png';
    }
    if (target.id === 'image-fallback-imageMode' && target.value === 'sensenova') {
      if (!$('image-fallback-baseApi').value.trim()) $('image-fallback-baseApi').value = 'https://token.sensenova.cn/v1';
      if (!$('image-fallback-model').value.trim() || $('image-fallback-model').value === 'gpt-image-2' || $('image-fallback-model').value === 'doubao-seedream-5.0-lite') {
        $('image-fallback-model').value = 'sensenova-u1.5-lite';
      }
      if ($('image-fallback-size').value === '3K') $('image-fallback-size').value = '2K';
      $('image-fallback-responseFormat').value = 'b64_json';
      $('image-fallback-outputFormat').value = 'png';
    }
    if (target.id === 'image-imageMode' && target.value === 'sd-webui') {
      if (!$('image-sdWebUi-baseApi').value.trim()) $('image-sdWebUi-baseApi').value = 'http://127.0.0.1:7860';
      if (!$('image-sdWebUi-samplerName').value.trim()) $('image-sdWebUi-samplerName').value = 'DPM++ 2M';
    }
    if (target.id === 'image-fallback-imageMode' && target.value === 'sd-webui') {
      if (!$('image-fallback-sdWebUi-baseApi').value.trim()) $('image-fallback-sdWebUi-baseApi').value = 'http://127.0.0.1:7860';
      if (!$('image-fallback-sdWebUi-samplerName').value.trim()) $('image-fallback-sdWebUi-samplerName').value = 'DPM++ 2M';
    }
    if (target.id === 'image-imageMode' && target.value === 'openai' && /^[234]K$/i.test($('image-size').value)) {
      $('image-size').value = 'auto';
    }
    updateDraftFromInputs();
    syncImageModeFieldVisibility();
    if (target.id === 'ai-apiProtocol' || target.id === 'ai-fallback-apiProtocol') {
      syncAiProtocolFieldHints();
    }

    if (target.id === 'meme-localBaseDir') {
      apiSettingsState.localMemeScan = null;
      renderLocalMemeScan();
    }

    if (target.id && target.id.startsWith('meme-')) {
      apiSettingsState.memeTestResult = null;
      apiSettingsState.memePullResult = null;
      renderMemeTestResult();
      renderMemePullResult();
    }

    refreshApiSettingsDraftViews();
  }
});

enhancePasswordFields();
detectApiSettingsReadOnly();
loadApiSettings();
