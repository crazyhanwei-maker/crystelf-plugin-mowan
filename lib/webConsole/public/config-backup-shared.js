// 配置备份/恢复共享逻辑：首页与系统设置页共用。
// 同时挂到 window 全局函数名上，dashboard-events.js 沿用旧调用方式无需改动。
(function () {
  function escapeHtml(value) {
    const text = String(value ?? '');
    if (window.CrystelfUi?.escapeHtml) {
      return window.CrystelfUi.escapeHtml(text);
    }
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function postJson(url, payload = {}) {
    if (window.CrystelfRequest?.postJson) {
      return window.CrystelfRequest.postJson(url, payload);
    }
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload || {}),
    }).then(async response => {
      if (!response.ok) {
        throw new Error(`请求失败: ${response.status}`);
      }
      return response.json();
    });
  }

  async function downloadConfigBackup() {
    const response = await fetch('/api/config-backup', { headers: window.CrystelfRequest?.buildHeaders?.() || {} });
    if (!response.ok) throw new Error(`备份失败: ${response.status}`);
    const text = await response.text();
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `crystelf-config-backup-${Date.now()}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function readConfigBackupFile(file) {
    const text = await file.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('备份文件格式不正确，请选择控制台导出的备份文件。');
    }
    if (!parsed?.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files) || !Object.keys(parsed.files).length) {
      throw new Error('备份文件没有可选的配置文件。');
    }
    return parsed;
  }

  const restoreSelectionActions = '<div class="restore-preview-actions"><button type="button" data-restore-select="all">全选</button><button type="button" data-restore-select="none">全不选</button></div>';

  function renderRestoreSelectionHtml(parsed) {
    const fileKeys = Object.keys(parsed.files);
    return [
      restoreSelectionActions,
      '<div class="restore-preview-group-body" style="max-height:480px;overflow:auto">',
      ...fileKeys.map(key => `<div><label class="restore-preview-check"><input type="checkbox" data-restore-file="${escapeHtml(key.trim())}" checked /> ${escapeHtml(key)}</label></div>`),
      '</div>',
    ].join('');
  }

  async function previewRestoreConfigBackup(parsed, selectedFiles) {
    if (!Array.isArray(selectedFiles) || !selectedFiles.length) {
      throw new Error('请选择至少一个要恢复的配置文件。');
    }
    const preview = await postJson('/api/config-restore-preview', { ...parsed, selectedFiles });
    return { parsed, preview };
  }

  function renderCredentialStatus(item) {
    if (item.credentialStatus === 'conflict') return '无法恢复（凭据冲突，原因见下方说明）';
    if (item.credentialStatus === 'omitted') return '无法恢复（原因见下方说明）';
    if (item.type === 'deleted') {
      if (item.retained !== true) return '将删除';
      if (item.credentialStatus === 'empty') return '保留（当前值为空）';
      if (item.credentialStatus === 'reuse') return '保留（沿用当前凭据）';
      return '保留（所在结构包含凭据）';
    }
    if (item.credentialStatus === 'reuse') return '将沿用当前值';
    return '';
  }

  function renderCredentialNotes(preview) {
    const conflicts = Array.isArray(preview?.credentialConflicts) ? preview.credentialConflicts : [];
    const omitted = Array.isArray(preview?.credentialOmitted) ? preview.credentialOmitted : [];
    const notes = [
      ...conflicts.map(item => ({ tone: 'conflict', path: item.path, message: item.message })),
      ...omitted.map(item => ({ tone: 'omitted', path: item.path, message: item.message })),
    ];
    if (notes.length === 0) return '';
    const visible = notes.slice(0, 40);
    return `
      <details class="restore-preview-credential-notes" open>
        <summary>未恢复凭据/字段说明（${notes.length}）</summary>
        <ul>
          ${visible.map(item => `
            <li>${item.tone === 'conflict' ? '地址冲突' : '未恢复'} ${escapeHtml(item.path || '未知位置')}：${escapeHtml(item.message || '请手动填写')}</li>
          `).join('')}
        </ul>
        ${notes.length > visible.length ? `<div class="restore-preview-note">另有 ${notes.length - visible.length} 条未展开，可在恢复结果中查看完整原因。</div>` : ''}
      </details>
    `;
  }

  function buildConfigRollbackResultMessage(result = {}) {
    const lines = [`已恢复 ${result.count || 0} 个配置文件：${(result.restoredKeys || []).join('、')}`];
    const omitted = Array.isArray(result.credentialOmitted) ? result.credentialOmitted : [];
    if (omitted.length) {
      lines.push(`${omitted.length} 个凭据/字段未恢复，请按下列原因手动处理：`);
      for (const item of omitted) {
        lines.push(`- ${item?.path || '未知位置'}：${item?.message || '当前配置没有可沿用的值，请手动填写。'}`);
      }
    }
    if (result.historyPersisted === false) {
      lines.push(`配置已回滚，但配置历史记录写入失败：${result.historyWarning || '未知原因'}`);
    }
    for (const warning of Array.isArray(result.warnings) ? result.warnings : []) {
      const text = String(warning || '').trim();
      if (text && !lines.includes(text)) lines.push(text);
    }
    return lines.join('\n\n');
  }

  function renderRestorePreviewHtml(preview, { selectable = true } = {}) {
    // 展示所有文件组；文件组/条目较多时用滚动容器而不是静默截断
    const groups = Array.isArray(preview?.groups) ? preview.groups : [];
    // 兼容旧预览/测试夹具缺失 changedCount 的载荷：有文件组时按各组 count 兜底，
    // 不能因为摘要字段缺失就把敏感键“保留凭据”等明细整体隐藏。
    const changedCount = Number(preview?.changedCount)
      || groups.reduce((sum, group) => sum + Math.max(0, Number(group?.count) || 0), 0);
    if (!changedCount) {
      return '<div class="restore-preview-empty">该备份未检测到可恢复变更。</div>';
    }
    const credentialSummary = [
      preview.credentialReusedCount ? `将沿用当前值 ${preview.credentialReusedCount} 项` : '',
      preview.credentialOmittedCount ? `未恢复 ${preview.credentialOmittedCount} 项（原因见下）` : '',
      preview.credentialConflictCount ? `凭据冲突 ${preview.credentialConflictCount} 项（原因见下）` : '',
    ].filter(Boolean).join(' / ');
    const scope = preview.previewScope || {};
    const scopeNote = scope.mode === 'selected'
      ? `预览范围：备份中已选的 ${scope.fileKeys?.length || 0} 个文件；未选文件不参与预览和恢复。`
      : '预览范围：备份中的全部文件。';
    const skippedFileKeys = Array.isArray(scope.skippedFileKeys) ? scope.skippedFileKeys : [];
    const restoredKeys = Array.isArray(preview.restoredKeys) ? preview.restoredKeys : [];
    const groupFileKeys = new Set(groups.map(group => String(group.file || '')));
    const unchangedFileKeys = restoredKeys.filter(key => !groupFileKeys.has(String(key)));
    const skippedNote = skippedFileKeys.length
      ? `<div class="restore-preview-skipped">未参与本次预览/恢复的文件 ${skippedFileKeys.length} 个：${escapeHtml(skippedFileKeys.join('、'))}</div>`
      : '';
    const unchangedNote = unchangedFileKeys.length
      ? `<div class="restore-preview-skipped">另有 ${unchangedFileKeys.length} 个文件与当前配置一致，未逐项展示：${escapeHtml(unchangedFileKeys.join('、'))}</div>`
      : '';
    return [
      `<div class="restore-preview-summary">变更项：<strong>${changedCount}</strong> / 配置文件数：<strong>${restoredKeys.length}</strong>。${escapeHtml(scopeNote)}${credentialSummary ? `<br />凭据：${escapeHtml(credentialSummary)}。` : ''}</div>`,
      skippedNote,
      unchangedNote,
      renderCredentialNotes(preview),
      selectable ? restoreSelectionActions : '',
      ...groups.map(group => {
        const items = Array.isArray(group.items) ? group.items : [];
        const unrendered = Math.max(0, Number(group.count || 0) - items.length);
        const title = `${escapeHtml(group.file)} / ${Number(group.count) || 0} 项`;
        return `
        <details class="restore-preview-group" open>
          <summary>${selectable ? `<label class="restore-preview-check"><input type="checkbox" data-restore-file="${escapeHtml(group.file)}" checked /> ${title}</label>` : title}</summary>
          <div class="restore-preview-group-body" style="max-height:480px;overflow:auto">
            ${items.map(item => {
              const credentialStatus = renderCredentialStatus(item);
              const deleted = item.type === 'deleted';
              const blocked = item.credentialStatus === 'conflict' || item.credentialStatus === 'omitted';
              const typeLabel = blocked
                ? '未恢复'
                : item.type === 'added' ? '新增' : deleted
                  ? (item.retained === true ? (item.sensitive === true ? '保留凭据' : '保留') : '将删除')
                  : '修改';
              let resultLabel = `恢复后：${escapeHtml(JSON.stringify(item.next))}`;
              if (blocked) {
                resultLabel = item.credentialStatus === 'conflict' ? '恢复后：存在冲突，无法恢复' : '恢复后：此项未恢复';
              } else if (deleted) {
                if (item.retained !== true) resultLabel = '恢复后：删除（备份中没有此项）';
                else if (item.credentialStatus === 'empty') resultLabel = '恢复后：保留当前值（当前为空）';
                else if (item.credentialStatus === 'reuse') resultLabel = '恢复后：保留当前凭据（备份中已脱敏）';
                else resultLabel = '恢复后：保留当前值（所在结构包含凭据）';
              }
              return `
              <div class="restore-preview-item ${item.type}">
                <div class="restore-preview-keyword">${typeLabel} / ${escapeHtml(item.key)}</div>
                <div>当前值：${escapeHtml(JSON.stringify(item.current))}</div>
                <div>${resultLabel}</div>
                ${credentialStatus ? `<div class="restore-preview-credential">凭据：${escapeHtml(credentialStatus)}</div>` : ''}
              </div>
            `;
            }).join('')}
            ${unrendered > 0 ? `<div class="restore-preview-note">该文件共 ${group.count} 项变更，后端预览仅返回前 ${items.length} 项；另有 ${unrendered} 项未逐项展示，恢复仍会处理整个文件。</div>` : ''}
          </div>
        </details>
      `;
      }),
    ].join('');
  }

  window.CrystelfConfigBackup = {
    downloadConfigBackup,
    readConfigBackupFile,
    renderRestoreSelectionHtml,
    previewRestoreConfigBackup,
    renderRestorePreviewHtml,
    buildConfigRollbackResultMessage,
    postJson,
  };
  // 旧全局函数名：dashboard-events.js 仍以裸函数形式调用
  window.downloadConfigBackup = downloadConfigBackup;
  window.previewRestoreConfigBackup = previewRestoreConfigBackup;
  window.renderRestorePreviewHtml = renderRestorePreviewHtml;
  window.buildConfigRollbackResultMessage = buildConfigRollbackResultMessage;
})();
