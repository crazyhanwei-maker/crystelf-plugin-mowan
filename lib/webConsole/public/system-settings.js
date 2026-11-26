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
  configRestoreBtn.addEventListener('click', () => {
    if (!configRestoreBusy && canRestore) configRestoreInput.click();
  });

  configRestoreInput.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || configRestoreBusy || !canRestore) return;
    configRestoreBusy = true;
    syncRestoreControls();
    try {
      const { parsed, preview } = await shared.previewRestoreConfigBackup(file);
      const selectedFiles = await openModal('恢复预览', shared.renderRestorePreviewHtml(preview), {
        confirmText: '恢复所选项', html: true, chooseFiles: true,
      });
      if (!selectedFiles || !canRestore) return;
      const result = await shared.postJson('/api/config-restore', { ...parsed, selectedFiles });
      await openModal('恢复完成', `已恢复 ${result.count || 0} 个键：${(result.restoredKeys || []).join(', ')}`, { showCancel: false });
    } catch (error) {
      await openModal('恢复失败', error.message, { showCancel: false });
    } finally {
      configRestoreBusy = false;
      syncRestoreControls();
      configRestoreBtn.focus();
    }
  });

  // ===== Agent 会话数据备份/恢复 =====
  const agentBackupSelect = document.getElementById('agent-backup-select');
  const agentBackupStatus = document.getElementById('agent-backup-status');
  const agentBackupRefresh = document.getElementById('agent-backup-refresh-btn');
  const agentBackupRestore = document.getElementById('agent-backup-restore-btn');
  let canRestore = false;
  let agentBackupLoading = false;
  let agentBackupBusy = false;

  function syncRestoreControls() {
    configRestoreBtn.disabled = !canRestore || configRestoreBusy || agentBackupBusy;
    agentBackupSelect.disabled = agentBackupLoading || agentBackupBusy || !agentBackupSelect.value;
    agentBackupRefresh.disabled = agentBackupLoading || agentBackupBusy;
    agentBackupRestore.disabled = !canRestore || configRestoreBusy || agentBackupSelect.disabled;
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
    if (!name || !canRestore || configRestoreBusy || agentBackupLoading || agentBackupBusy) return;
    agentBackupBusy = true;
    syncRestoreControls();
    try {
      const confirmed = await openModal(
        '恢复 Agent 会话数据',
        `将用备份“${name}”覆盖当前 Agent 任务库、消息与附件。

恢复前会自动保存当前数据的安全副本。请先停止所有运行中或排队的任务。`,
        { confirmText: '确认恢复' },
      );
      if (!confirmed || !canRestore) return;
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
      syncRestoreControls();
      if (!agentBackupRestore.disabled) agentBackupRestore.focus();
    }
  });
  syncRestoreControls();
  loadAgentBackups();
  request.fetchJson('/api/auth/status').then(status => {
    canRestore = status?.authorized && status.canWrite === true;
    syncRestoreControls();
  }).catch(() => {});

  // ===== 本地控制台设置 =====
  // 渲染风格对齐开源 UI（artd.pro / Element Plus）：左标签右控件的设置行，细线分隔
  const consoleBox = document.getElementById('plugin-settings-console-box');
  const saveStatus = document.getElementById('sys-console-save-status');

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

  function renderConsoleSettings() {
    const itemMap = new Map((pluginSettingsState.payload?.items || []).map(item => [item.field, item]));
    // 运行状态面板已移除：能打开本页即代表控制台在运行
    const readOnly = pluginSettingsState.payload?.meta?.webConsoleReadOnly === true;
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
    if (readOnly) bindReadOnlyOff();
  }

  // 只读模式警示条 + 口令关闭入口（默认只读应为关闭，此处是唯一网页端解除口）
  function renderReadOnlyBanner() {
    return `
      <section class="panel readonly-banner-panel">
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

  async function loadConsoleSettings() {
    const payload = await request.fetchJson('/api/plugin-settings');
    pluginSettingsState.payload = payload;
    pluginSettingsState.draft = {};
    for (const item of payload?.items || []) {
      pluginSettingsState.draft[item.field] = item.value;
    }
    renderConsoleSettings();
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

  document.getElementById('sys-console-save-btn').addEventListener('click', async () => {
    const saveBtn = document.getElementById('sys-console-save-btn');
    saveBtn.disabled = true;
    setSaveStatus('正在保存...');
    try {
      const data = {};
      for (const field of collectRenderedConsoleFields()) {
        data[field] = pluginSettingsState.draft[field];
      }
      const result = await request.postJson('/api/plugin-settings/save', { data });
      pluginSettingsState.payload = result.data;
      pluginSettingsState.draft = {};
      for (const item of result.data?.items || []) {
        pluginSettingsState.draft[item.field] = item.value;
      }
      renderConsoleSettings();
      setSaveStatus('保存成功，部分配置可能需要重启控制台后生效');
    } catch (error) {
      setSaveStatus(`保存失败：${error.message || error}`);
    } finally {
      saveBtn.disabled = false;
    }
  });

  // 字段编辑：开关点击切换，输入框实时写入草稿，下拉选择后重渲染（与插件设置页行为一致）
  consoleBox?.addEventListener('click', event => {
    const switchBtn = event.target.closest?.('[data-switch-field]');
    if (!switchBtn) return;
    const field = switchBtn.dataset.switchField;
    pluginSettingsState.draft[field] = !pluginSettingsState.draft[field];
    renderConsoleSettings();
  });

  consoleBox?.addEventListener('input', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.dataset.field) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      pluginSettingsState.draft[target.dataset.field] = target.value;
    }
  });

  consoleBox?.addEventListener('change', event => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement) || !target.dataset.field) return;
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

  async function loadConfigHistoryPanel() {
    if (!configHistoryBox || typeof refreshConfigHistoryPanel !== 'function') return;
    if (configHistoryInFlight) return;
    configHistoryInFlight = true;
    try {
      await refreshConfigHistoryPanel();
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
      if (!rollbackBtn) return;
      const historyId = rollbackBtn.dataset.configHistoryRollback || '';
      const confirmed = await openModal(
        '回滚配置',
        '确认回滚这次配置变更？回滚会把相关配置文件恢复到该次保存之前的状态，并写入一条新的回滚记录。',
        { confirmText: '确认回滚', cancelText: '取消', showCancel: true },
      );
      if (!confirmed) return;
      try {
        const result = await postJson('/api/config-history/rollback', { id: historyId });
        await refreshConfigHistoryPanel();
        openModal('回滚完成', `已恢复 ${result.count || 0} 个配置文件：${(result.restoredKeys || []).join('、')}`, { showCancel: false });
      } catch (error) {
        openModal('回滚失败', error.message || String(error), { showCancel: false });
      }
    });
  }

  loadConsoleSettings().catch(error => {
    if (consoleBox) {
      consoleBox.innerHTML = `<div class="setting-status tone-error">控制台设置加载失败：${escapeHtml(error.message || error)}</div>`;
    }
  });
})();
