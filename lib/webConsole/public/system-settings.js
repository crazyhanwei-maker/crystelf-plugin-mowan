// 系统设置页：配置备份/恢复 + 本地控制台设置。
// 控制台设置复用插件设置的渲染层（plugin-settings-render/console-render），
// 保存走 /api/plugin-settings/save（按字段合并，只提交本页渲染出的字段）。
(function () {
  const shared = window.CrystelfConfigBackup || {};
  const request = window.CrystelfRequest || {};
  let modalResolver = null;
  let modalReadSelection = null;
  const modal = document.getElementById('modal-mask');
  const modalContent = document.getElementById('modal-content');
  const modalConfirm = document.getElementById('modal-confirm-btn');

  // renderField / renderFieldHead 等复用函数按全局名调用 escapeHtml（auth.js 只挂在 CrystelfUi 上）
  function escapeHtml(value) {
    const text = String(value ?? '').replace(/\x1b\[[0-9;]*m/g, '');
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  window.escapeHtml = escapeHtml;

  function selectedRestoreFiles() {
    return [...modalContent.querySelectorAll('[data-restore-file]:checked')]
      .map(input => input.dataset.restoreFile).filter(Boolean);
  }

  // 恢复/回滚结果里 warnings 常与 omitted 摘要、历史失败提示同义；统一归一化后
  // 只保留信息更完整的一条，避免弹窗里重复出现同一件事。
  function normalizeRestoreMessageLine(value = '') {
    return String(value || '')
      .replace(/\s+/g, '')
      .replace(/[，。；：、,.!?！？;:]/g, '')
      .toLowerCase();
  }

  function appendRestoreMessageLine(lines, value) {
    const text = String(value || '').trim();
    if (!text) return;
    const normalized = normalizeRestoreMessageLine(text);
    if (!normalized) return;
    const duplicate = lines.some(line => {
      const existing = normalizeRestoreMessageLine(line);
      if (!existing) return false;
      if (existing === normalized) return true;
      const shorter = existing.length <= normalized.length ? existing : normalized;
      const longer = existing.length <= normalized.length ? normalized : existing;
      return shorter.length >= 8 && longer.includes(shorter);
    });
    if (!duplicate) lines.push(text);
  }

  // 逐条展示未恢复字段及其具体原因，不再统一写成“当前无值”。
  function appendOmittedSecretDetails(lines, omitted) {
    if (!Array.isArray(omitted) || omitted.length === 0) return;
    lines.push(`${omitted.length} 个凭据/字段未恢复，请按下列原因手动处理：`);
    for (const item of omitted) {
      const path = item?.path || item?.file || '未知位置';
      const reason = item?.message || '当前配置没有可沿用的值，请手动填写。';
      lines.push(`- ${path}：${reason}`);
    }
  }

  function buildConfigRestoreResultMessage(result = {}) {
    const lines = [];
    appendRestoreMessageLine(lines, `已恢复 ${result.count || 0} 个配置文件：${(result.restoredKeys || []).join('、')}`);
    appendOmittedSecretDetails(lines, result.omittedSecrets);
    if (result.historyPersisted === false) {
      appendRestoreMessageLine(lines, `配置已生效，但配置历史记录写入失败：${result.historyWarning || '未知原因'}`);
    }
    for (const warning of Array.isArray(result.warnings) ? result.warnings : []) {
      appendRestoreMessageLine(lines, warning);
    }
    return lines.join('\n\n');
  }

  function openModal(title, content, { confirmText = '确认', cancelText = '取消', showCancel = true, html = false, chooseFiles = false } = {}) {
    if (modalResolver) return Promise.resolve(false);
    document.getElementById('modal-title').textContent = title;
    if (html) modalContent.innerHTML = content;
    else modalContent.textContent = content;
    modalConfirm.textContent = confirmText;
    modalReadSelection = chooseFiles ? selectedRestoreFiles : null;
    modalConfirm.disabled = chooseFiles && !selectedRestoreFiles().length;
    const cancelBtn = document.getElementById('modal-cancel-btn');
    cancelBtn.textContent = cancelText;
    cancelBtn.classList.toggle('hidden', !showCancel);
    return new Promise(resolve => {
      modalResolver = resolve;
      modal.showModal();
      (showCancel ? cancelBtn : modalConfirm).focus();
    });
  }

  function closeModal(confirmed) {
    if (!modalResolver || (confirmed && modalConfirm.disabled)) return;
    const result = confirmed && modalReadSelection ? modalReadSelection() : confirmed;
    const resolve = modalResolver;
    modalResolver = null;
    modalReadSelection = null;
    modal.close();
    resolve(result);
  }

  document.getElementById('modal-cancel-btn').addEventListener('click', () => closeModal(false));
  modalConfirm.addEventListener('click', () => closeModal(true));
  modal.addEventListener('cancel', event => {
    event.preventDefault();
    closeModal(false);
  });
  modalContent.addEventListener('change', () => {
    if (modalReadSelection) modalConfirm.disabled = !selectedRestoreFiles().length;
  });
  modalContent.addEventListener('click', event => {
    const mode = event.target.closest?.('[data-restore-select]')?.dataset.restoreSelect;
    if (!mode) return;
    modalContent.querySelectorAll('[data-restore-file]').forEach(box => {
      box.checked = mode !== 'none';
    });
    if (modalReadSelection) modalConfirm.disabled = !selectedRestoreFiles().length;
  });

  // ===== 配置备份与恢复 =====
  document.getElementById('sys-backup-btn').addEventListener('click', () => {
    shared
      .downloadConfigBackup()
      .then(() => openModal('备份完成', '配置备份已导出。', { showCancel: false }))
      .catch(error => openModal('备份失败', error.message, { showCancel: false }));
  });

  const configRestoreBtn = document.getElementById('sys-restore-btn');
  const configRestoreInput = document.getElementById('sys-restore-input');
  let configRestoreBusy = false;
  let configHistoryRollbackBusy = false;
  let consoleSaveBusy = false;
  let consoleSettingsStale = false;
  let consoleSettingsLoadSeq = 0;

  function configMutationBusy() {
    return configRestoreBusy || configHistoryRollbackBusy;
  }

  configRestoreBtn.addEventListener('click', () => {
    if (!configMutationBusy() && !consoleSaveBusy && !agentBackupBusy && canMutateRestore()) configRestoreInput.click();
  });

  configRestoreInput.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || configMutationBusy() || consoleSaveBusy || agentBackupBusy || !canMutateRestore()) return;
    configRestoreBusy = true;
    syncConfigMutationControls();
    try {
      const parsed = await shared.readConfigBackupFile(file);
      const selectedFiles = await openModal('选择恢复文件', shared.renderRestoreSelectionHtml(parsed), {
        confirmText: '预览所选项', html: true, chooseFiles: true,
      });
      if (!selectedFiles?.length) return;
      const { preview } = await shared.previewRestoreConfigBackup(parsed, selectedFiles);
      const hasConflicts = Number(preview?.credentialConflictCount || 0) > 0;
      const confirmed = await openModal('恢复预览', shared.renderRestorePreviewHtml(preview, { selectable: false }), {
        confirmText: hasConflicts ? '关闭' : '恢复所选项', html: true, showCancel: !hasConflicts,
      });
      if (!confirmed || hasConflicts) return;
      // 预览期间可能已在另一标签页开启只读；确认恢复文件后、发请求前再检查一次，
      // 不要等后端 403 才告诉用户。
      if (!canMutateRestore()) {
        await openModal('只读模式', '控制台当前为只读或未登录状态，无法恢复配置。请先解除只读并重新登录。', { showCancel: false });
        return;
      }
      const result = await shared.postJson('/api/config-restore', { ...parsed, selectedFiles });
      const settingsWarning = await refreshConsoleSettingsAfterConfigChange();
      const message = [buildConfigRestoreResultMessage(result), settingsWarning].filter(Boolean).join('\n\n');
      await openModal('恢复完成', message, { showCancel: false });
    } catch (error) {
      await openModal('恢复失败', error.message, { showCancel: false });
    } finally {
      configRestoreBusy = false;
      syncConfigMutationControls();
      configRestoreBtn.focus();
    }
  });

  // ===== Agent 会话数据备份/恢复 =====
  const agentBackupSelect = document.getElementById('agent-backup-select');
  const agentBackupStatus = document.getElementById('agent-backup-status');
  const agentBackupRefresh = document.getElementById('agent-backup-refresh-btn');
  const agentBackupRestore = document.getElementById('agent-backup-restore-btn');
  let canRestore = false;
  // 全局只读既影响控制台设置保存，也影响回滚/恢复入口；放在恢复区之前声明，
  // 保证下方 syncRestoreControls 在首次同步时就能读到。
  let consoleReadOnly = false;
  // auth 快照是否已经成功读到：读到时它比加载时的 payload.meta 更新，
  // 后续 renderConsoleSettings 不能用旧 meta 把它覆盖回去。
  let authReadOnlyKnown = false;
  let restoreAccessRequest = null;
  let restoreAccessSeq = 0;
  let restoreAccessRetryTimer = 0;
  let restoreAccessFailureCount = 0;
  let restoreAccessRequired = false;
  let agentBackupLoading = false;
  let agentBackupBusy = false;
  const RESTORE_ACCESS_RETRY_MS = 20000;
  const RESTORE_ACCESS_RETRY_LIMIT = 3;
  const RESTORE_ACCESS_POLL_MS = 30000;
  const SETTINGS_REFRESH_TIMEOUT_MS = 8000;

  function canMutateRestore() {
    return canRestore === true && consoleReadOnly !== true && !restoreAccessRequired;
  }

  async function fetchSettingsWithDeadline(url) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), SETTINGS_REFRESH_TIMEOUT_MS);
    try {
      return await request.fetchJson(url, { signal: controller.signal });
    } finally {
      window.clearTimeout(timer);
    }
  }

  function clearRestoreAccessRetry() {
    if (!restoreAccessRetryTimer) return;
    window.clearTimeout?.(restoreAccessRetryTimer);
    restoreAccessRetryTimer = 0;
  }

  // 首次网络失败时入口不能一直锁死：低频自动重试（最多 3 次），
  // 之后由 30s 周期刷新继续兜底；页面隐藏时暂停，回到前台由 visibility/focus 立即补拉。
  function scheduleRestoreAccessRetry() {
    if (restoreAccessRetryTimer) return;
    if (restoreAccessFailureCount >= RESTORE_ACCESS_RETRY_LIMIT) return;
    if (typeof window.setTimeout !== 'function') return;
    restoreAccessRetryTimer = window.setTimeout(() => {
      restoreAccessRetryTimer = 0;
      if (document.hidden === true) return;
      // force：失败请求的 finally 可能还没清空在途引用，不能被单飞挡回而白等一轮
      refreshRestoreAccess({ force: true });
    }, RESTORE_ACCESS_RETRY_MS);
  }

  // /api/auth/status 同时带 readOnly 与 canWrite：保存只读设置后、窗口重新聚焦或
  // 页面重新可见时都重新拉一次，避免入口停留在旧的“可写”状态。
  function refreshRestoreAccess(options = {}) {
    // force 用于保存只读设置成功之后：即使页面加载时的旧请求还在途，也要拿到新快照
    if (restoreAccessRequest && options.force !== true) return restoreAccessRequest;
    const seq = ++restoreAccessSeq;
    let readOnlyChanged = false;
    const pending = fetchSettingsWithDeadline('/api/auth/status').then(status => {
      // 更晚发起的请求已返回：丢弃这个旧快照，避免保存只读后又被旧的可写状态覆盖
      if (seq !== restoreAccessSeq) return;
      canRestore = status?.authorized === true && status?.canWrite === true;
      restoreAccessRequired = false;
      if (typeof status?.readOnly === 'boolean') {
        const previousReadOnly = consoleReadOnly;
        consoleReadOnly = status.readOnly;
        authReadOnlyKnown = true;
        readOnlyChanged = consoleReadOnly !== previousReadOnly;
      }
      restoreAccessFailureCount = 0;
      clearRestoreAccessRetry();
    }).catch(() => {
      if (seq !== restoreAccessSeq) return;
      // 普通轮询失败保留上次状态；配置变更后则继续等待权威权限快照。
      restoreAccessFailureCount += 1;
      scheduleRestoreAccessRetry();
    }).finally(() => {
      if (restoreAccessRequest === pending) restoreAccessRequest = null;
      if (seq !== restoreAccessSeq) return;
      // 只读状态变化时重绘设置区：夹具与真实浏览器都走同一条渲染路径，
      // 横幅/保存按钮不依赖就地插入；草稿仍在 pluginSettingsState.draft 中。
      if (readOnlyChanged
        && typeof renderConsoleSettings === 'function'
        && typeof pluginSettingsState !== 'undefined'
        && pluginSettingsState?.payload) {
        renderConsoleSettings();
      }
      // 只读横幅、保存按钮与恢复/回滚/Agent 备份入口必须和 auth 快照一起刷新
      if (typeof syncConsoleReadOnlyBanner === 'function') syncConsoleReadOnlyBanner();
      if (typeof syncConsoleSaveButton === 'function') syncConsoleSaveButton();
      syncRestoreControls();
      // 局部夹具可能只加载恢复区（不含控制台设置/历史面板），缺少这些函数时跳过
      if (typeof syncConfigHistoryRollbackControls === 'function') syncConfigHistoryRollbackControls();
    });
    restoreAccessRequest = pending;
    return pending;
  }

  function syncRestoreControls() {
    const blocked = !canMutateRestore();
    configRestoreBtn.disabled = blocked || configMutationBusy() || consoleSaveBusy || agentBackupBusy;
    configRestoreBtn.title = blocked ? '只读或未登录状态下无法恢复配置' : '';
    agentBackupSelect.disabled = agentBackupLoading || agentBackupBusy || !agentBackupSelect.value;
    agentBackupRefresh.disabled = agentBackupLoading || agentBackupBusy;
    agentBackupRestore.disabled = blocked || configMutationBusy() || agentBackupSelect.disabled;
    agentBackupRestore.title = blocked ? '只读或未登录状态下无法恢复 Agent 会话数据' : '';
  }

  function formatBackupBytes(bytes) {
    const value = Math.max(0, Number(bytes || 0));
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${value} B`;
  }

  async function loadAgentBackups() {
    if (agentBackupLoading) return;
    const previousName = agentBackupSelect.value;
    agentBackupLoading = true;
    syncRestoreControls();
    agentBackupStatus.textContent = '正在读取定时备份...';
    try {
      const result = await request.fetchJson('/api/agent-workbench/backups');
      const items = Array.isArray(result?.items) ? result.items : [];
      agentBackupSelect.innerHTML = items.length
        ? items.map(item => `<option value="${escapeHtml(item.name)}">${escapeHtml(new Date(item.time).toLocaleString())} · ${formatBackupBytes(item.sizeBytes)} · ${Number(item.fileCount || 0)} 个文件</option>`).join('')
        : '<option value="">暂无包含 Agent 数据的备份</option>';
      if (items.some(item => item.name === previousName)) agentBackupSelect.value = previousName;
      agentBackupStatus.textContent = items.length
        ? `可用备份 ${items.length} 份；恢复会覆盖当前会话库，操作前需停止所有任务。`
        : '暂无包含 Agent 数据的定时备份。启用“配置定时备份”后会在每日快照中包含会话数据。';
    } catch (error) {
      agentBackupSelect.innerHTML = '<option value="">读取失败</option>';
      agentBackupStatus.textContent = `读取备份失败：${error.message}`;
    } finally {
      agentBackupLoading = false;
      syncRestoreControls();
    }
  }

  agentBackupRefresh.addEventListener('click', () => loadAgentBackups());
  agentBackupRestore.addEventListener('click', async () => {
    const name = String(agentBackupSelect.value || '').trim();
    if (!name || configMutationBusy() || agentBackupLoading || agentBackupBusy) return;
    // 只读/未登录时直接说明，不能先弹出覆盖性的恢复确认再被后端 403 拒绝
    if (!canMutateRestore()) {
      await openModal('只读模式', '控制台当前为只读或未登录状态，无法恢复 Agent 会话数据。请先解除只读并重新登录。', { showCancel: false });
      return;
    }
    agentBackupBusy = true;
    syncConfigMutationControls();
    try {
      const confirmed = await openModal(
        '恢复 Agent 会话数据',
        `将用备份“${name}”覆盖当前 Agent 任务库、消息与附件。

恢复前会自动保存当前数据的安全副本。请先停止所有运行中或排队的任务。`,
        { confirmText: '确认恢复' },
      );
      if (!confirmed) return;
      // 确认框打开期间权限可能已变化：发请求前再检查，避免确认后必然 403
      if (!canMutateRestore()) {
        await openModal('只读模式', '控制台当前为只读或未登录状态，无法恢复 Agent 会话数据。请先解除只读并重新登录。', { showCancel: false });
        return;
      }
      agentBackupStatus.textContent = '正在恢复会话数据...';
      const result = await request.postJson('/api/agent-workbench/backups/restore', { name, confirmed: true });
      const summary = `已恢复 ${Number(result.taskCount || 0)} 个会话${result.parkedPendingCount ? `，${result.parkedPendingCount} 个排队任务已转为中断，需手动继续` : ''}。`;
      await loadAgentBackups();
      agentBackupStatus.textContent = `${summary} ${agentBackupStatus.textContent}`;
      await openModal('恢复完成', summary + (result.safetyDir ? `

恢复前数据已保存在：${result.safetyDir}` : ''), { showCancel: false });
    } catch (error) {
      agentBackupStatus.textContent = `恢复失败：${error.message}`;
      await openModal('恢复失败', error.message, { showCancel: false });
    } finally {
      agentBackupBusy = false;
      syncConfigMutationControls();
      if (!agentBackupRestore.disabled) agentBackupRestore.focus();
    }
  });
  syncRestoreControls();
  loadAgentBackups();
  refreshRestoreAccess();
  // 另一标签页切换全局只读/退出登录后，回到本页要立即反映到回滚与恢复入口
  window.addEventListener?.('focus', () => { refreshRestoreAccess(); });
  document.addEventListener?.('visibilitychange', () => {
    if (document.hidden !== true) refreshRestoreAccess();
  });
  // 长时间停留在本页时也要跟上其他标签页的只读切换；隐藏时暂停，避免后台空转
  if (typeof window.setInterval === 'function') {
    window.setInterval(() => {
      if (document.hidden === true) return;
      refreshRestoreAccess();
    }, RESTORE_ACCESS_POLL_MS);
  }

  // ===== 本地控制台设置 =====
  // 渲染风格对齐开源 UI（artd.pro / Element Plus）：左标签右控件的设置行，细线分隔
  const consoleBox = document.getElementById('plugin-settings-console-box');
  const saveStatus = document.getElementById('sys-console-save-status');

  // 子分组可折叠：点标题切换；默认只展开第一组（在渲染后初始化）
  consoleBox?.addEventListener('click', event => {
    const head = event.target.closest('.console-settings-group > .section-head');
    if (!head) return;
    head.parentElement.classList.toggle('is-collapsed');
  });

  const CONSOLE_FIELD_GROUPS = [
    {
      title: '访问与安全',
      description: '控制台是否启用、是否只读，以及登录口令等安全项。控制台网页始终要求登录。',
      fields: ['config.webConsole', 'config.webConsoleReadOnly', 'config.webConsoleToken', 'config.webConsolePublicUrl'],
    },
    {
      title: '网络与分页',
      description: '控制台监听地址、端口冲突处理，以及列表分页规模。',
      fields: ['config.webConsoleHost', 'config.webConsolePort', 'config.webConsolePortAutoIncrement', 'config.webConsoleBackgroundSourceUrl', 'config.webConsolePageSize', 'config.webConsoleMaxPageSize'],
    },
    {
      title: '日志与展示',
      description: '控制日志是否暴露、敏感信息是否脱敏，以及详情页展示上限。',
      fields: ['config.webConsoleExposeLogs', 'config.webConsoleMaskSensitiveConfig', 'config.webConsoleLogTailLength', 'config.webConsoleProfileRecentMessagesLimit', 'config.webConsoleAffinityHistoryLimit'],
    },
    {
      title: 'API 超时',
      description: '常用接口的请求超时时间。优先先调这里，再决定是否补保底文案。',
      fields: ['ai.timeout', 'ai.imageConfig.timeout', 'imageMonitor.analysisTimeoutMs', 'coreConfig.tools.search.timeoutMs', 'coreConfig.tools.webAgent.timeoutMs', 'coreConfig.tools.webAgent.maxDownloadBytes'],
    },
    {
      title: '群聊网页 Agent',
      description: '群聊 AI 已经可以按需搜索和读取网页；开启增强后，只有用户明确要求时才允许下载并发送公网文件。',
      fields: ['coreConfig.tools.webAgent.enabled', 'coreConfig.tools.webAgent.allowDownloads'],
    },
    {
      title: 'API 保底文案',
      description: '接口失败或超时后的兜底文案。图像生成支持回退到 AI 通用保底，图片监控留空则保持静默。',
      fields: ['ai.imageConfig.fallbackReply', 'ai.imageConfig.fallbackTimeoutReply', 'imageMonitor.fallbackReply', 'imageMonitor.fallbackTimeoutReply'],
    },
    {
      title: '自动更新',
      description: '插件维护项：是否自动更新插件，以及 RSS 订阅数量上限。',
      fields: ['config.autoUpdate', 'config.maxFeed'],
    },
  ];

  function renderConsoleFieldControl(item) {
    const value = pluginSettingsState.draft[item.field];
    const props = item.componentProps || {};
    const fieldAttr = `data-field="${escapeHtml(item.field)}"`;
    const placeholder = props.placeholder ? ` placeholder="${escapeHtml(props.placeholder)}"` : '';
    switch (item.component) {
      case 'Switch':
        return `<button type="button" class="plugin-settings-switch ${value ? '' : 'off'}" data-switch-field="${escapeHtml(item.field)}" aria-label="${escapeHtml(item.label)}"></button>`;
      case 'InputPassword':
        return `<input type="password" ${fieldAttr} value="${escapeHtml(value ?? '')}" autocomplete="new-password"${placeholder} />`;
      case 'InputNumber':
        return `<input type="number" ${fieldAttr} value="${escapeHtml(value ?? '')}"${placeholder} />`;
      case 'InputTextArea':
        return `<textarea ${fieldAttr} rows="3"${placeholder}>${escapeHtml(value ?? '')}</textarea>`;
      default:
        return `<input type="text" ${fieldAttr} value="${escapeHtml(value ?? '')}"${placeholder} />`;
    }
  }

  function renderConsoleFieldRow(item) {
    if (!item) return '';
    const isBlock = item.component === 'InputTextArea';
    const label = `
      <div class="console-settings-item-text">
        <span class="console-settings-item-label">${escapeHtml(item.label)}</span>
        ${item.bottomHelpMessage ? `<div class="setting-help">${escapeHtml(item.bottomHelpMessage)}</div>` : ''}
      </div>
    `;
    return `
      <div class="console-settings-item${isBlock ? ' console-settings-item-block' : ''}">
        ${label}
        <div class="console-settings-item-control">${renderConsoleFieldControl(item)}</div>
      </div>
    `;
  }

  function syncConsoleSaveButton() {
    const saveBtn = document.getElementById('sys-console-save-btn');
    if (!saveBtn) return;
    saveBtn.disabled = consoleReadOnly || restoreAccessRequired || consoleSaveBusy || configMutationBusy()
      || consoleSettingsStale || !pluginSettingsState.payload;
    saveBtn.title = consoleReadOnly ? '全局只读模式下无法保存控制台设置'
      : (consoleSettingsStale ? '请重新加载当前设置后再保存' : '');
  }

  // 只读状态可能来自 auth 快照（另一标签页切换）而不是设置 payload：
  // 横幅必须能就地插入/移除，不能等整页重绘，也不能覆盖用户正在编辑的草稿。
  function syncConsoleReadOnlyBanner() {
    if (!consoleBox) return;
    const existing = typeof consoleBox.querySelector === 'function'
      ? consoleBox.querySelector('[data-console-readonly-banner]')
      : null;
    if (!consoleReadOnly) {
      existing?.remove?.();
      return;
    }
    if (existing) return;
    // 局部夹具/降级环境没有 insertAdjacentHTML 时跳过，不阻断其他状态同步
    if (typeof consoleBox.insertAdjacentHTML !== 'function') return;
    consoleBox.insertAdjacentHTML('afterbegin', renderReadOnlyBanner());
    bindReadOnlyOff();
  }

  function renderConsoleSettings() {
    if (consoleSettingsStale) return;
    const itemMap = new Map((pluginSettingsState.payload?.items || []).map(item => [item.field, item]));
    // 运行状态面板已移除：能打开本页即代表控制台在运行
    const payloadReadOnly = pluginSettingsState.payload?.meta?.webConsoleReadOnly === true;
    // auth 快照成功读到后就是最新事实：不能被加载时的旧 payload.meta 覆盖回去。
    // 保存只读开关的响应也会先同步到 consoleReadOnly，再进入重绘。
    if (!authReadOnlyKnown) consoleReadOnly = payloadReadOnly;
    const readOnly = consoleReadOnly;
    const groupSections = CONSOLE_FIELD_GROUPS.map(group => {
      const rows = group.fields.map(field => renderConsoleFieldRow(itemMap.get(field))).join('');
      return `
        <section class="panel console-settings-group">
          <div class="section-head">
            <div>
              <h2>${escapeHtml(group.title)}</h2>
              <div class="setting-help">${escapeHtml(group.description)}</div>
            </div>
          </div>
          <div class="console-settings-list">${rows}</div>
        </section>
      `;
    }).join('');
    consoleBox.innerHTML = (readOnly ? renderReadOnlyBanner() : '') + groupSections;
    // 默认只展开第一组，其余折叠（点击标题可展开）
    // querySelectorAll / classList 在测试 mock 里可能缺失，逐项防护避免整段渲染抛错
    const groups = typeof consoleBox.querySelectorAll === 'function' ? consoleBox.querySelectorAll('.console-settings-group') : [];
    [...groups].forEach((group, index) => {
      if (index > 0 && group?.classList?.toggle) group.classList.toggle('is-collapsed', true);
    });
    if (readOnly) bindReadOnlyOff();
    syncConsoleSaveButton();
  }

  // 只读模式警示条 + 口令关闭入口（默认只读应为关闭，此处是唯一网页端解除口）
  function renderReadOnlyBanner() {
    return `
      <section class="panel readonly-banner-panel" data-console-readonly-banner>
        <div class="readonly-banner">
          <div class="readonly-banner-text">
            <strong>只读模式已开启</strong>
            <span>页面内容正常展示，但保存、回滚等修改操作会被拒绝。输入登录口令解除。</span>
          </div>
          <div class="readonly-off-row">
            <input id="readonly-off-password" type="password" autocomplete="off" placeholder="登录口令" />
            <button id="readonly-off-btn" type="button">关闭只读模式</button>
          </div>
        </div>
      </section>
    `;
  }

  function bindReadOnlyOff() {
    document.getElementById('readonly-off-btn')?.addEventListener('click', async () => {
      const button = document.getElementById('readonly-off-btn');
      const input = document.getElementById('readonly-off-password');
      const password = String(input?.value || '').trim();
      if (!password) {
        openModal('缺少口令', '请先输入控制台登录口令。', { showCancel: false });
        return;
      }
      if (button) button.disabled = true;
      try {
        await request.postJson('/api/web-console/read-only/disable', { password });
        openModal('已关闭只读模式', '页面将刷新以重新加载设置。', { showCancel: false });
        window.setTimeout(() => window.location.reload(), 900);
      } catch (error) {
        openModal('关闭失败', error.message || String(error), { showCancel: false });
        if (button) button.disabled = false;
      }
    });
  }

  function applyConsoleSettings(payload) {
    pluginSettingsState.payload = payload;
    pluginSettingsState.draft = Object.fromEntries((payload?.items || []).map(item => [item.field, item.value]));
    consoleSettingsStale = false;
    renderConsoleSettings();
  }

  async function loadConsoleSettings() {
    const seq = ++consoleSettingsLoadSeq;
    try {
      const payload = await fetchSettingsWithDeadline('/api/plugin-settings');
      if (seq === consoleSettingsLoadSeq) applyConsoleSettings(payload);
    } catch (error) {
      if (seq === consoleSettingsLoadSeq) throw error;
    }
  }

  async function refreshConsoleSettingsAfterConfigChange() {
    // 恢复成功后旧草稿不得再次提交，即使设置重新加载失败。
    consoleSettingsStale = true;
    pluginSettingsState.payload = null;
    pluginSettingsState.draft = {};
    consoleBox.textContent = '正在重新读取控制台设置…';
    setSaveStatus('');
    syncConsoleSaveButton();
    restoreAccessRequired = true;
    syncConfigMutationControls();
    refreshRestoreAccess({ force: true });
    try {
      await loadConsoleSettings();
      return restoreAccessRequired ? '正在重新确认控制台权限，确认后可继续修改设置。' : '';
    } catch (error) {
      const detail = `控制台设置刷新失败：${error.message || error}。请重新加载页面后再保存设置。`;
      consoleBox.textContent = detail;
      setSaveStatus(detail);
      return `配置已生效，但${detail}`;
    }
  }

  function setSaveStatus(text) {
    if (saveStatus) saveStatus.textContent = text || '';
  }

  // 收集本页实际渲染出的字段（只提交这些，避免覆盖其他页面的未保存草稿）
  function collectRenderedConsoleFields() {
    const fields = new Set();
    consoleBox?.querySelectorAll('[data-field], [data-switch-field]').forEach(control => {
      const field = control.dataset.field || control.dataset.switchField || '';
      if (field) fields.add(field);
    });
    return [...fields];
  }

  function syncConfigMutationControls() {
    syncConsoleSaveButton();
    syncRestoreControls();
    syncConfigHistoryRollbackControls();
  }

  document.getElementById('sys-console-save-btn').addEventListener('click', async () => {
    if (consoleReadOnly) {
      setSaveStatus('全局只读模式下无法保存控制台设置。');
      return;
    }
    if (restoreAccessRequired || consoleSaveBusy || configMutationBusy() || consoleSettingsStale || !pluginSettingsState.payload) return;
    consoleSaveBusy = true;
    syncConfigMutationControls();
    setSaveStatus('正在保存...');
    try {
      const data = {};
      for (const field of collectRenderedConsoleFields()) {
        data[field] = pluginSettingsState.draft[field];
      }
      const result = await request.postJson('/api/plugin-settings/save', { data });
      // 保存响应里的只读状态比旧的 auth 快照新（本页刚切换只读开关）：
      // 先同步到内存状态，避免重绘时又被旧快照覆盖。
      const savedReadOnly = result.data?.meta?.webConsoleReadOnly;
      if (typeof savedReadOnly === 'boolean') {
        consoleReadOnly = savedReadOnly;
        authReadOnlyKnown = true;
      }
      applyConsoleSettings(result.data);
      setSaveStatus('保存成功，部分配置可能需要重启控制台后生效');
      // 只读开关可能刚被打开/关闭：立即用 auth 快照刷新 canRestore 与回滚/恢复入口，
      // 而不是等 30 秒轮询或下一次点击才更新。
      refreshRestoreAccess({ force: true });
    } catch (error) {
      setSaveStatus(`保存失败：${error.message || error}`);
    } finally {
      consoleSaveBusy = false;
      syncConfigMutationControls();
    }
  });

  // 字段编辑：开关点击切换，输入框实时写入草稿，下拉选择后重渲染（与插件设置页行为一致）
  consoleBox?.addEventListener('click', event => {
    const switchBtn = event.target.closest?.('[data-switch-field]');
    if (!switchBtn || consoleSettingsStale) return;
    const field = switchBtn.dataset.switchField;
    pluginSettingsState.draft[field] = !pluginSettingsState.draft[field];
    renderConsoleSettings();
  });

  consoleBox?.addEventListener('input', event => {
    const target = event.target;
    if (consoleSettingsStale || !(target instanceof HTMLElement) || !target.dataset.field) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      pluginSettingsState.draft[target.dataset.field] = target.value;
    }
  });

  consoleBox?.addEventListener('change', event => {
    const target = event.target;
    if (consoleSettingsStale || !(target instanceof HTMLSelectElement) || !target.dataset.field) return;
    pluginSettingsState.draft[target.dataset.field] = target.multiple
      ? Array.from(target.selectedOptions).map(option => option.value)
      : target.value;
    renderConsoleSettings();
  });

  // 外观主题控件（原插件设置页未接线的功能，这里补齐）
  document.addEventListener('click', async event => {
    const modeBtn = event.target.closest?.('[data-console-theme-mode]');
    if (modeBtn) {
      window.CrystelfTheme?.setMode?.(modeBtn.dataset.consoleThemeMode);
      renderConsoleSettings();
      return;
    }
    const accentBtn = event.target.closest?.('[data-console-theme-accent]');
    if (accentBtn) {
      window.CrystelfTheme?.setAccent?.(accentBtn.dataset.consoleThemeAccent);
      renderConsoleSettings();
      return;
    }
    const wallpaperBtn = event.target.closest?.('[data-console-background-refresh]');
    if (wallpaperBtn) {
      if (wallpaperBtn.disabled) return;
      wallpaperBtn.disabled = true;
      const original = wallpaperBtn.textContent;
      wallpaperBtn.textContent = '切换中...';
      try {
        await window.CrystelfTheme?.refreshBackground?.();
        wallpaperBtn.textContent = '已切换';
      } catch {
        wallpaperBtn.textContent = '切换失败';
      }
      window.setTimeout(() => {
        wallpaperBtn.textContent = original;
        wallpaperBtn.disabled = false;
      }, 1200);
      return;
    }
    const cacheBtn = event.target.closest?.('[data-console-cache-action="clear"]');
    if (cacheBtn) {
      if (cacheBtn.disabled) return;
      cacheBtn.disabled = true;
      try {
        await window.CrystelfLocalCache?.clear?.();
        renderConsoleSettings();
      } finally {
        cacheBtn.disabled = false;
      }
    }
  });

  // 折叠面板：点击标题/头部切换收起态（配置变更历史默认收起）
  document.addEventListener('click', event => {
    const head = event.target.closest('.collapsible-panel > .section-head, .collapsible-panel > h2.collapsible-head');
    if (!head) return;
    if (event.target.closest('button, a, input, select, textarea')) return;
    head.closest('.collapsible-panel')?.classList.toggle('collapsed');
  });

  // 配置变更历史：默认收起，展开时自动拉取最新记录（展开即刷新，无需独立按钮）
  const configHistoryBox = document.getElementById('config-history-box');
  const configHistoryPanel = configHistoryBox?.closest('.config-history-panel');
  let configHistoryInFlight = false;

  // 只读/未登录时回滚按钮视觉上也要禁用，不能只靠点击后拦截
  function syncConfigHistoryRollbackControls() {
    const canRollback = canMutateRestore() && !configMutationBusy() && !consoleSaveBusy && !agentBackupBusy;
    configHistoryBox?.querySelectorAll?.('[data-config-history-rollback]').forEach(button => {
      button.disabled = !canRollback;
      button.title = canMutateRestore() ? '' : '只读或未登录状态下无法回滚配置';
    });
  }

  async function loadConfigHistoryPanel() {
    if (!configHistoryBox || typeof refreshConfigHistoryPanel !== 'function') return;
    if (configHistoryInFlight) return;
    configHistoryInFlight = true;
    try {
      await refreshConfigHistoryPanel();
      syncConfigHistoryRollbackControls();
    } catch (error) {
      configHistoryBox.innerHTML = `<div class="setting-status tone-error">配置变更历史加载失败：${escapeHtml(error.message || error)}</div>`;
    } finally {
      configHistoryInFlight = false;
    }
  }

  if (configHistoryPanel) {
    document.addEventListener('click', event => {
      const head = event.target.closest('.collapsible-panel > .section-head, .collapsible-panel > h2.collapsible-head');
      if (!head || head.closest('.collapsible-panel') !== configHistoryPanel) return;
      if (event.target.closest('button, a, input, select, textarea')) return;
      // 全局折叠开关在前面的监听器里已切换 collapsed 类；展开态即触发加载
      if (!configHistoryPanel.classList.contains('collapsed')) loadConfigHistoryPanel();
    });
  }

  if (configHistoryBox) {
    document.addEventListener('click', async event => {
      const rollbackBtn = event.target.closest?.('[data-config-history-rollback]');
      if (!rollbackBtn || configMutationBusy() || consoleSaveBusy || agentBackupBusy) return;
      if (!canMutateRestore()) {
        openModal('只读模式', '控制台当前为只读或未登录状态，无法回滚配置。请先解除只读并重新登录。', { showCancel: false });
        return;
      }
      const historyId = rollbackBtn.dataset.configHistoryRollback || '';
      // 在途保护：确认框关闭到请求完成之间再次点击不能发第二次回滚
      configHistoryRollbackBusy = true;
      rollbackBtn.disabled = true;
      syncConfigMutationControls();
      try {
        const confirmed = await openModal(
          '回滚配置',
          '确认回滚这次配置变更？回滚会把相关配置文件恢复到该次保存之前的状态，并写入一条新的回滚记录。',
          { confirmText: '确认回滚', cancelText: '取消', showCancel: true },
        );
        if (!confirmed) return;
        // 确认框期间在另一标签页开启只读：发请求前再检查，避免确认后必然 403
        if (!canMutateRestore()) {
          await openModal('只读模式', '控制台当前为只读或未登录状态，无法回滚配置。请先解除只读并重新登录。', { showCancel: false });
          return;
        }
        let result;
        try {
          result = await postJson('/api/config-history/rollback', { id: historyId });
        } catch (error) {
          await openModal('回滚失败', error.message || String(error), { showCancel: false });
          return;
        }
        const lines = [`已恢复 ${result.count || 0} 个配置文件：${(result.restoredKeys || []).join('、')}`];
        appendOmittedSecretDetails(lines, result.credentialOmitted);
        if (result.historyPersisted === false) {
          lines.push(`配置已回滚，但配置历史记录写入失败：${result.historyWarning || '未知原因'}`);
        }
        const settingsWarning = await refreshConsoleSettingsAfterConfigChange();
        if (settingsWarning) lines.push(settingsWarning);
        // 回滚已成功；历史面板刷新失败只能作为附带警告，不能改写成“回滚失败”
        try {
          await refreshConfigHistoryPanel();
          syncConfigHistoryRollbackControls();
        } catch (refreshError) {
          lines.push(`配置回滚已成功，但配置变更历史刷新失败：${refreshError.message || String(refreshError)}`);
        }
        await openModal('回滚完成', lines.join('\n\n'), { showCancel: false });
      } finally {
        configHistoryRollbackBusy = false;
        if (rollbackBtn.isConnected !== false) rollbackBtn.disabled = !canMutateRestore();
        syncConfigMutationControls();
      }
    });
  }

  loadConsoleSettings().catch(error => {
    if (consoleBox) {
      consoleBox.innerHTML = `<div class="setting-status tone-error">控制台设置加载失败：${escapeHtml(error.message || error)}</div>`;
    }
  });
})();

// 系统设置分区 Tab（备份与存储 / 控制台设置 / 导航设置）+ 导航勾选路径 title 补全
(function () {
  const tabs = Array.from(document.querySelectorAll('[data-sys-view]'));
  if (!tabs.length) return;
  const views = {
    backup: document.getElementById('sys-view-backup'),
    console: document.getElementById('sys-view-console'),
    nav: document.getElementById('sys-view-nav'),
  };

  // 导航勾选行隐藏的 /xxx.html 路径移到 title，悬停仍可见完整地址
  const navItemsBox = document.getElementById('plugin-settings-nav-items');
  const fillNavTitles = () => {
    navItemsBox?.querySelectorAll('label').forEach(label => {
      if (label.title) return;
      const href = label.querySelector('input[data-nav-show-href]')?.getAttribute('data-nav-show-href') || '';
      const name = label.querySelector('span')?.textContent?.trim() || '';
      if (href) label.title = `${name}（${href}）`;
    });
  };
  if (navItemsBox && typeof MutationObserver !== 'undefined') {
    new MutationObserver(fillNavTitles).observe(navItemsBox, { childList: true, subtree: true });
    fillNavTitles();
  }

  function activate(viewName, { updateHash = true, focusTab = false } = {}) {
    if (!views[viewName]) viewName = 'backup';
    for (const key of Object.keys(views)) {
      const panel = views[key];
      if (!panel) continue;
      const active = key === viewName;
      panel.hidden = !active;
      // 与 plugin-settings-nav.js 的 MutationObserver（按 hidden class 判定）保持同步，切到导航时自动加载
      panel.classList.toggle('hidden', !active);
    }
    for (const tab of tabs) {
      const active = tab.dataset.sysView === viewName;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
      if (active && focusTab) tab.focus();
    }
    if (updateHash) {
      try {
        const nextHash = viewName === 'backup' ? '#tab=backup' : `#tab=${viewName}`;
        if (window.history?.replaceState) window.history.replaceState(null, '', nextHash);
        else window.location.hash = nextHash;
      } catch { /* 隐私模式忽略 */ }
    }
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activate(tab.dataset.sysView || 'backup'));
    tab.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const next = tabs[(index + delta + tabs.length) % tabs.length];
      if (next) activate(next.dataset.sysView || 'backup', { focusTab: true });
    });
  });

  window.addEventListener('hashchange', () => {
    const m = /(?:^#|&)tab=(backup|console|nav)\b/.exec(window.location.hash || '');
    if (m) activate(m[1], { updateHash: false });
  });

  const initial = /(?:^#|&)tab=(backup|console|nav)\b/.exec(window.location.hash || '');
  activate(initial ? initial[1] : 'backup', { updateHash: false });
})();
