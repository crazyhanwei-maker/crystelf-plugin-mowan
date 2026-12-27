function renderFeatureSection() {
  const featureNames = {
    ai: '群聊 AI',
    privateAi: '私聊 AI',
    privateAiImage: '私聊生图与改图',
    privateAiVoice: '私聊语音',
    privateAiMeme: '私聊表情包',
    privateAiSkills: '私聊联网与工具',
    privateAiSafety: '私聊安全拦截',
    music: '点歌与音乐',
    rss: 'RSS 订阅',
    auth: '入群验证',
    welcome: '入群欢迎',
    groupManagement: '群消息风控',
    groupTitle: '群头衔申请',
    poke: '戳一戳',
    status: '运行状态查询',
    dependencyRepair: '依赖检查与修复',
    webConsole: '本地控制台',
    affinity: '好感度系统',
    userProfile: '用户画像',
    tts: '语音合成工具',
  };
  const data = pluginSettingsState.overview || {};
  const runtime = data.webConsoleRuntime || {};
  const backup = data.featureToggleBackup || {};
  const descriptions = {
    ai: '群聊 AI 主功能',
    privateAi: '私聊 AI 对话能力',
    privateAiImage: '私聊生图与改图能力',
    privateAiVoice: '私聊语音合成与语音模型切换',
    privateAiMeme: '私聊表情包发送能力',
    privateAiSkills: '私聊联网搜索与 Skills 工具',
    privateAiSafety: '私聊内容安全拦截与黑名单',
    music: '点歌与音乐能力',
    rss: 'RSS 推送能力',
    auth: '入群验证能力',
    welcome: '入群欢迎能力',
    groupManagement: '群消息风控与黑白名单',
    groupTitle: '群头衔申请能力',
    poke: '戳一戳能力',
    status: '群内运行状态查询',
    dependencyRepair: 'QQ 内依赖检查、确认修复与修复状态命令',
    webConsole: '本地控制台入口',
    affinity: '好感度系统',
    userProfile: '用户画像系统',
    tts: '语音工具能力',
  };
  const featureEntries = Object.entries(data.features || {});
  const enabledFeaturesCount = featureEntries.filter(([, enabled]) => enabled).length;
  const backupSummary = backup.hasBackup
    ? (backup.savedAt ? `已备份 ${backup.savedAt}` : '已有备份（未记录时间）')
    : '暂无备份';
  const actionPanel = `
    <details class="plugin-settings-feature-toolbox-details">
      <summary class="plugin-settings-feature-toolbox-summary">
        <span class="kv-label">开关批量操作、备份与帮助图工具</span>
        <span class="setting-status">${escapeHtml(backupSummary)} · 点击展开工具箱</span>
      </summary>
      <div class="plugin-settings-feature-toolbox">
        <div class="setting-item plugin-settings-feature-panel-card">
          <div class="plugin-settings-feature-action-groups">
            <div class="plugin-settings-feature-action-group">
              <div class="plugin-settings-feature-action-title">开关操作</div>
              <div class="actions plugin-settings-feature-actions">
                <button type="button" class="feature-manage-btn feature-manage-btn-safe" data-feature-manage="enable_all">全部开启</button>
                <button type="button" class="feature-manage-btn feature-manage-btn-danger" data-feature-manage="disable_all">全部关闭</button>
                <button type="button" class="feature-manage-btn feature-manage-btn-warning" data-feature-manage="reset">重置默认</button>
              </div>
              <div class="setting-help">快速切换整体启用状态；你在表单里未保存的草稿不受影响。</div>
            </div>
            <div class="plugin-settings-feature-action-group">
              <div class="plugin-settings-feature-action-title">备份与导出</div>
              <div class="actions plugin-settings-feature-actions">
                <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-feature-manage="backup">备份</button>
                <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-feature-manage="restore">恢复</button>
                <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-feature-manage="export_current">导出当前</button>
                <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-feature-manage="export_backup">导出备份</button>
              </div>
              <div class="setting-help">${escapeHtml(backup.hasBackup ? `当前状态：${backupSummary}` : '当前还没有功能开关备份。')}</div>
            </div>
            <div class="plugin-settings-feature-action-group plugin-settings-feature-help-group">
              <div class="plugin-settings-feature-action-title">帮助图预览</div>
              <div class="actions plugin-settings-feature-actions">
                <button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-feature-help-preview="1">预览帮助图</button>
                ${pluginSettingsState.helpPreviewDataUrl ? '<button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-feature-help-open="1">新窗口打开</button><button type="button" class="feature-manage-btn feature-manage-btn-secondary" data-feature-help-download="1">下载 PNG</button>' : ''}
              </div>
              <div class="setting-help">${escapeHtml(pluginSettingsState.helpPreviewStatus || '生成最新管理员功能开关帮助图预览。')}</div>
              ${pluginSettingsState.helpPreviewDataUrl
                ? `<div class="plugin-settings-help-preview"><img src="${pluginSettingsState.helpPreviewDataUrl}" alt="帮助图预览" /></div>`
                : ''}
            </div>
          </div>
          <div class="setting-help">${escapeHtml(pluginSettingsState.featureManageStatus || '导出与备份只读取或备份开关配置，不会清空其它页面未保存的草稿。')}</div>
        </div>
        <div class="setting-item plugin-settings-feature-panel-card plugin-settings-feature-history-card">
          <div class="plugin-settings-feature-panel-head">
            <div class="kv-label">最近操作记录</div>
          </div>
          <div class="plugin-settings-feature-history">
            ${pluginSettingsState.featureManageHistory.length > 0
              ? pluginSettingsState.featureManageHistory.slice(0, 5).map(item => `
                <div class="plugin-settings-feature-history-item ${item.success ? '' : 'tone-error'}">
                  <div><strong>${escapeHtml(item.createdAt)}</strong> · ${escapeHtml(item.action)}</div>
                  <div class="setting-help">${escapeHtml(item.message)}</div>
                </div>
              `).join('')
              : '<div class="setting-help">当前还没有操作记录。</div>'}
          </div>
        </div>
      </div>
    </details>
  `;
  const statusGrid = `<div class="plugin-settings-feature-status-grid">${featureEntries
    .map(([key, enabled]) => `
      <div class="feature-toggle-card ${enabled ? '' : 'off'}">
        <div class="feature-toggle-head">
          <span class="feature-toggle-name">${escapeHtml(featureNames[key] || key)}</span>
          <span class="feature-toggle-state">${enabled ? '开启' : '关闭'}</span>
        </div>
        <div class="feature-toggle-desc">${escapeHtml(descriptions[key] || '功能开关')}</div>
        <div class="feature-toggle-key">${escapeHtml(key)}${key === 'webConsole' && !runtime.running ? ' · 未运行或需重启' : ''}</div>
      </div>
    `).join('')}</div>`;
  document.getElementById('plugin-settings-feature-list').innerHTML = statusGrid + actionPanel;
  document.getElementById('plugin-settings-features-meta').innerHTML = renderPanelMetaChips([
    { label: `开启 ${enabledFeaturesCount} / 共 ${featureEntries.length} 个`, tone: 'info' },
    { label: runtime.running ? '控制台：运行中' : '控制台：未运行', tone: runtime.running ? 'success' : 'warning' },
    { label: backup.hasBackup ? '备份：已存在' : '备份：暂无', tone: backup.hasBackup ? 'success' : 'warning' },
  ]);
}
