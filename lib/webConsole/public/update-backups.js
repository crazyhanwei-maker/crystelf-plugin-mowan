(function () {
  'use strict';

  const state = {
    data: null,
    readOnly: false,
    loading: false,
    previewId: '',
    preview: null,
    selectedPaths: new Set(),
    busyPreview: false,
    busyRestore: false,
    busyCleanup: false,
    busyPolicy: false,
    lastResult: null,
    restoreError: '',
    toastTimer: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTime(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function fmtBytes(value) {
    const bytes = Number(value || 0);
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let index = 0;
    let size = bytes;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }
    return `${size >= 10 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
  }

  function shortHash(value) {
    return String(value || '').slice(0, 8) || '—';
  }

  function tag(text, tone) {
    const cls = tone ? ` vu-tone-${tone}` : '';
    return `<span class="tag vu-tag${cls}">${esc(text)}</span>`;
  }

  function toast(text) {
    const el = $('ub-toast');
    if (!el) return;
    el.textContent = String(text || '');
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function showAlert(text) {
    const el = $('ub-alert');
    if (!el) return;
    el.textContent = String(text || '');
    el.classList.toggle('hidden', !text);
  }

  function getFetchJson() {
    if (window.CrystelfRequest && typeof window.CrystelfRequest.fetchJson === 'function') {
      return url => window.CrystelfRequest.fetchJson(url);
    }
    return url => fetch(url, { cache: 'no-store', credentials: 'same-origin' }).then(r => r.json());
  }

  function getPostJson() {
    if (window.CrystelfRequest && typeof window.CrystelfRequest.postJson === 'function') {
      return (url, body) => window.CrystelfRequest.postJson(url, body);
    }
    return (url, body) => fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(async r => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data?.success === false) {
        throw new Error(data?.error || `HTTP ${r.status}`);
      }
      return data;
    });
  }

  function renderStats() {
    const box = $('ub-stats');
    if (!box) return;
    const summary = state.data?.summary || {};
    const scheduled = state.data?.scheduledSummary || {};
    const items = [
      { label: '更新备份', value: String(Number(summary.count || 0)), note: `${Number(summary.validCount || 0)} 份 manifest 有效` },
      { label: '过期备份', value: String(Number(summary.expiredCount || 0)), note: summary.expiredCount > 0 ? '可点击上方清理' : '当前无过期备份', tone: summary.expiredCount > 0 },
      { label: '更新备份占用', value: fmtBytes(summary.totalBytes), note: '位于插件目录之外' },
      { label: '配置定时备份', value: String(Number(scheduled.count || 0)), note: `共 ${fmtBytes(scheduled.totalBytes)}` },
      { label: 'Agent 工作区备份', value: String(Number(scheduled.agentCount || 0)), note: `${fmtBytes(scheduled.agentBytes)}（含在配置备份内）` },
    ];
    box.innerHTML = items.map(item => `
      <div class="ub-stat">
        <span class="ub-stat-label">${esc(item.label)}</span>
        <strong class="ub-stat-value">${esc(item.value)}</strong>
        <span class="ub-stat-note" ${item.tone ? 'style="color:var(--vu-amber)"' : ''}>${esc(item.note)}</span>
      </div>`).join('');
  }

  function renderPolicy() {
    const data = state.data || {};
    const retention = data.settings?.retentionDays || 30;
    const input = $('ub-retention-input');
    if (input && document.activeElement !== input && !state.busyPolicy) input.value = String(retention);
    const saveBtn = $('ub-save-policy-btn');
    const cleanupBtn = $('ub-cleanup-btn');
    const disabled = state.readOnly || state.busyPolicy || state.busyCleanup;
    if (saveBtn) {
      saveBtn.disabled = disabled;
      saveBtn.textContent = state.busyPolicy ? '保存中...' : '保存保留策略';
    }
    if (cleanupBtn) {
      cleanupBtn.disabled = disabled;
      cleanupBtn.textContent = state.busyCleanup
        ? '清理中...'
        : `清理过期备份（>${retention} 天${data.summary?.expiredCount ? ` · ${data.summary.expiredCount}` : ''}）`;
    }
    const status = $('ub-policy-status');
    if (status) {
      status.textContent = state.readOnly ? '只读模式下不能修改策略或清理备份' : `当前保留 ${retention} 天`;
    }
    const badge = $('ub-readonly-badge');
    if (badge) badge.classList.toggle('hidden', !state.readOnly);
  }

  function renderUpdateBackups() {
    const list = $('ub-update-list');
    const summaryEl = $('ub-update-summary');
    if (!list) return;
    const entries = Array.isArray(state.data?.updateBackups) ? state.data.updateBackups : [];
    if (summaryEl) {
      summaryEl.textContent = entries.length
        ? `共 ${entries.length} 份备份（安全更新冲突时自动生成）${state.previewId ? ` · 当前预览 ${state.previewId}` : ''}`
        : '暂无任何更新冲突备份（执行安全更新且遇到冲突本地改动时会自动生成）。';
    }
    if (!entries.length) {
      list.innerHTML = '<div class="ub-empty">暂无更新冲突备份。</div>';
      return;
    }
    list.innerHTML = entries.map(entry => {
      const selected = entry.id === state.previewId;
      const tags = [
        entry.expired ? tag(`已过期（>${entry.retentionDays} 天）`, 'warn') : tag(`保留 ${entry.retentionDays} 天`, 'ok'),
        !entry.validManifest ? tag('manifest 异常', 'error') : tag('manifest 有效', 'ok'),
        entry.patchSaved ? tag('含 patch', 'info') : '',
        entry.restoreCount > 0 ? tag(`恢复过 ${entry.restoreCount} 次`, 'accent') : '',
      ].filter(Boolean).join('');
      const lastRestore = entry.lastRestore
        ? `最近恢复 ${fmtTime(entry.lastRestore.at)}（恢复 ${entry.lastRestore.restoredCount} / 删除 ${entry.lastRestore.deletedCount} / 跳过 ${entry.lastRestore.skippedCount}）`
        : '尚未从此备份恢复';
      return `
        <article class="ub-backup-card${selected ? ' is-selected' : ''}${entry.expired ? ' is-expired' : ''}" data-backup-id="${esc(entry.id)}">
          <div class="ub-backup-head">
            <div class="ub-backup-title">
              <strong>${esc(entry.branch || '分支未知')} · ${esc(entry.remote?.name || '远端未知')}</strong>
              <span class="ub-backup-id">${esc(entry.id)}</span>
            </div>
            <div class="ub-backup-actions">
              ${tags}
              <button type="button" class="link-btn vu-btn vu-btn-secondary vu-btn-small" data-ub-action="preview" data-id="${esc(entry.id)}"${state.busyPreview ? ' disabled' : ''}>${selected && state.busyPreview ? '加载中...' : '预览并恢复'}</button>
              <button type="button" class="link-btn vu-btn vu-btn-danger vu-btn-small" data-ub-action="delete" data-id="${esc(entry.id)}"${state.readOnly || state.busyCleanup ? ' disabled' : ''}>删除此备份</button>
            </div>
          </div>
          <div class="ub-backup-meta">
            <div class="ub-kv"><span>创建时间</span><span>${esc(fmtTime(entry.createdAt))} · 到期 ${esc(fmtTime(entry.expiresAt))}</span></div>
            <div class="ub-kv"><span>提交跨度</span><span class="ub-mono">${esc(shortHash(entry.fromHash))} → ${esc(shortHash(entry.toHash))}</span></div>
            <div class="ub-kv"><span>备份文件</span><span>已跟踪 ${entry.trackedCount} · 未跟踪 ${entry.untrackedCount} · 占用 ${fmtBytes(entry.sizeBytes)}</span></div>
            <div class="ub-kv"><span>恢复记录</span><span>${esc(lastRestore)}</span></div>
          </div>
          ${entry.manifestError ? `<div class="vu-remote-error">${esc(entry.manifestError)}</div>` : ''}
        </article>`;
    }).join('');
  }

  function actionMeta(item = {}) {
    if (item.action === 'create') return { text: '新建恢复', cls: 'is-create' };
    if (item.action === 'overwrite') return { text: '覆盖恢复', cls: 'is-overwrite' };
    if (item.action === 'delete') return { text: '删除还原', cls: 'is-delete' };
    if (item.action === 'error') return { text: '无法恢复', cls: 'is-error' };
    return { text: '跳过（已一致）', cls: 'is-skip' };
  }

  function renderRestorePreview() {
    const section = $('ub-restore-section');
    const body = $('ub-restore-body');
    const actions = $('ub-restore-actions');
    const resultBox = $('ub-restore-result');
    const badge = $('ub-restore-badge');
    if (!section || !body || !actions) return;
    const preview = state.preview;
    if (!preview || preview.id !== state.previewId) {
      section.classList.add('hidden');
      body.innerHTML = '';
      actions.innerHTML = '';
      if (resultBox) resultBox.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    const summary = preview.summary || {};
    const title = $('ub-restore-title');
    const subtitle = $('ub-restore-subtitle');
    if (title) title.textContent = `恢复预览 · ${preview.id}`;
    if (subtitle) {
      subtitle.textContent = `${preview.manifest?.remote?.name || ''} / ${preview.manifest?.branch || ''} · 备份时间 ${fmtTime(preview.manifest?.createdAt)} · 跨度 ${shortHash(preview.manifest?.fromHash)} → ${shortHash(preview.manifest?.toHash)}`;
    }
    if (badge) {
      badge.className = 'tag vu-tag vu-tone-info';
      badge.textContent = `已选 ${state.selectedPaths.size} / ${preview.items.length}`;
    }

    const itemsHtml = preview.items.length
      ? preview.items.map(item => {
        const meta = actionMeta(item);
        const actionable = item.restorable !== false && item.action !== 'error' && item.action !== 'skip';
        const checked = state.selectedPaths.has(item.key);
        return `
          <div class="ub-item${actionable ? '' : ' is-disabled'}">
            <input type="checkbox" class="ub-item-check" data-ub-key="${esc(item.key)}"${checked ? ' checked' : ''}${!actionable ? ' disabled' : ''} aria-label="选择 ${esc(item.path)}" />
            <div class="ub-item-main">
              <span class="ub-item-path">${esc(item.path)}</span>
              <span class="ub-item-reason">${esc(item.reason || '')}${item.existedBeforeUpdate ? '' : ' · 更新前本地不存在'}${item.type === 'untracked' ? ' · 原未跟踪文件' : ''}</span>
            </div>
            <div class="ub-item-meta">
              <span class="ub-action-badge ${meta.cls}">${meta.text}</span>
              ${item.requiresOverwriteConfirm ? '<span class="ub-action-badge is-overwrite">覆盖需确认</span>' : ''}
              ${item.requiresDeleteConfirm ? '<span class="ub-action-badge is-delete">删除需确认</span>' : ''}
            </div>
          </div>`;
      }).join('')
      : '<div class="ub-empty">该备份 manifest 中没有可恢复条目。</div>';

    const warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
    body.innerHTML = `
      <div class="ub-restore-banner">
        <strong>操作方式：</strong>仅恢复勾选的可执行条目（新建恢复 ${summary.createCount} · 覆盖 ${summary.overwriteCount} · 删除还原 ${summary.deleteCount} · 已一致跳过 ${summary.skipCount}）。只修改工作区文件，不改写 Git 提交；覆盖或删除前会自动把当前文件保存到恢复安全副本目录。
      </div>
      ${warnings.length ? `<ul class="ub-warning-list">${warnings.map(line => `<li>${esc(line)}</li>`).join('')}</ul>` : ''}
      <div class="ub-item-list">${itemsHtml}</div>`;

    const hasSelection = state.selectedPaths.size > 0;
    const allSelected = state.selectedPaths.size > 0 && state.selectedPaths.size === preview.items.filter(item => item.restorable !== false && item.action !== 'error' && item.action !== 'skip').length;
    const disabled = state.readOnly || state.busyRestore || !hasSelection;
    actions.innerHTML = `
      <span class="vu-muted">${state.readOnly ? '只读模式无法执行恢复' : '未勾选的文件保持现状不动；取消勾选的部分不会恢复。'}</span>
      <button type="button" class="link-btn vu-btn vu-btn-ghost" data-ub-action="select-all"${state.busyRestore ? ' disabled' : ''}>${allSelected ? '取消全选' : '全选可执行项'}</button>
      <button type="button" class="link-btn vu-btn vu-btn-primary" data-ub-action="confirm-restore"${disabled ? ' disabled' : ''}>${state.busyRestore ? '正在恢复...' : `恢复勾选的 ${state.selectedPaths.size} 个文件`}</button>`;
  }

  function renderScheduledBackups() {
    const list = $('ub-scheduled-list');
    const summary = $('ub-scheduled-summary');
    if (!list) return;
    const items = Array.isArray(state.data?.scheduledBackups) ? state.data.scheduledBackups : [];
    const total = state.data?.scheduledSummary?.count || 0;
    if (summary) {
      summary.textContent = total
        ? `最近 ${total} 份配置定时备份，其中 ${state.data.scheduledSummary.agentCount} 份包含 Agent 会话数据`
        : '暂无配置定时备份（可在任务中心「配置定时备份」手动触发一次）。';
    }
    if (!items.length) {
      list.innerHTML = '<div class="ub-empty">暂无配置定时备份。</div>';
      return;
    }
    list.innerHTML = items.map(item => `
      <div class="ub-scheduled-row">
        <div class="ub-scheduled-name" title="${esc(item.name)}">${esc(item.name)}</div>
        <div class="ub-scheduled-meta">${esc(fmtTime(item.time))} · 共 ${fmtBytes(item.sizeBytes)}${item.hasAgentData ? ` · Agent 会话 ${item.agentFileCount} 文件 / ${fmtBytes(item.agentBytes)}` : ' · 仅配置数据'}${item.agentDataDamaged ? ' · Agent 数据异常' : ''}</div>
        <div>${item.hasAgentData ? tag('含 Agent', 'accent') : tag('仅配置', '')}${item.agentDataDamaged ? tag('异常', 'error') : ''}</div>
      </div>`).join('');
  }

  function renderAll() {
    renderStats();
    renderPolicy();
    renderUpdateBackups();
    renderRestorePreview();
    renderRestoreResult();
    renderScheduledBackups();
  }

  async function loadCenter(options = {}) {
    if (state.loading) return;
    state.loading = true;
    const btn = $('ub-refresh-btn');
    if (btn && !options.silent) {
      btn.disabled = true;
      btn.textContent = '刷新中...';
    }
    try {
      const data = await getFetchJson()('/api/plugin-update/backups');
      if (!data || data.success === false) {
        throw new Error(data?.error || '备份中心返回异常');
      }
      state.data = data;
      showAlert('');
      if (state.previewId) {
        const stillThere = (data?.updateBackups || []).some(item => item.id === state.previewId);
        if (!stillThere) {
          state.previewId = '';
          state.preview = null;
          state.selectedPaths.clear();
          state.lastResult = null;
          state.restoreError = '';
        }
      }
      renderAll();
    } catch (error) {
      showAlert(`加载备份列表失败：${error?.message || error}`);
    } finally {
      state.loading = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = '刷新';
      }
    }
  }

  function selectActionableItems(preview) {
    state.selectedPaths.clear();
    for (const item of preview?.items || []) {
      if (item.restorable !== false && item.action !== 'error' && item.action !== 'skip') {
        state.selectedPaths.add(item.key);
      }
    }
  }

  async function openPreview(id) {
    const targetId = String(id || '').trim();
    if (!targetId || state.busyPreview) return;
    state.previewId = targetId;
    state.busyPreview = true;
    state.lastResult = null;
    state.restoreError = '';
    renderAll();
    try {
      const data = await getPostJson()('/api/plugin-update/backups/preview', { id: targetId });
      if (state.previewId !== targetId) return;
      state.preview = data;
      selectActionableItems(data);
      renderAll();
      $('ub-restore-section')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } catch (error) {
      toast(`预览失败：${error?.message || error}`);
    } finally {
      state.busyPreview = false;
      renderAll();
    }
  }

  function renderRestoreResult() {
    const box = $('ub-restore-result');
    if (!box) return;
    const payload = state.lastResult;
    const errorText = state.restoreError;
    if (!state.preview || (!payload && !errorText)) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    box.classList.toggle('tone-error', Boolean(errorText));
    if (errorText) {
      box.textContent = `恢复失败：${errorText}`;
      return;
    }
    const lines = [String(payload.message || '恢复完成')];
    if (payload.created?.length) lines.push(`新建：${payload.created.join('、')}`);
    if (payload.overwritten?.length) lines.push(`覆盖：${payload.overwritten.join('、')}`);
    if (payload.deleted?.length) lines.push(`删除：${payload.deleted.join('、')}`);
    if (payload.unrestorable?.length) {
      lines.push(`无法恢复：${payload.unrestorable.map(item => `${item.path}（${item.reason}）`).join('、')}`);
    }
    if (payload.safetyBackupDir) {
      lines.push(`恢复前安全副本目录：${payload.safetyBackupDir}`);
    }
    for (const warning of payload.warnings || []) lines.push(`提示：${warning}`);
    box.textContent = lines.join('\n');
  }

  async function executeRestore() {
    if (state.readOnly || state.busyRestore || !state.previewId) return;
    const allPaths = Array.from(state.selectedPaths);
    if (!allPaths.length) return;
    const items = state.preview?.items || [];
    const chosen = items.filter(item => state.selectedPaths.has(item.key));
    const needsOverwrite = chosen.some(item => item.requiresOverwriteConfirm);
    const needsDelete = chosen.some(item => item.action === 'delete' || item.requiresDeleteConfirm);
    const lines = [
      `即将从备份 ${state.previewId} 恢复 ${allPaths.length} 个文件到插件工作区：`,
      ...chosen.slice(0, 25).map(item => `· ${item.path}（${actionMeta(item).text}）`),
      chosen.length > 25 ? `… 等共 ${chosen.length} 个文件` : '',
      '',
      '只修改工作区文件，不执行 git reset / checkout；覆盖或删除前会把当前文件复制到恢复安全副本目录。',
      needsOverwrite ? '注意：其中包含当前内容与备份/HEAD 都不同的文件，确认后将用备份内容覆盖。' : '',
      needsDelete ? '注意：包含更新前已删除的文件，确认后会删除当前对应文件。' : '',
    ].filter(Boolean);
    const ok = await window.webConsoleConfirm(lines.join('\n'), {
      title: '确认恢复备份文件',
      confirmText: '确认恢复',
      cancelText: '取消',
    }).catch(() => false);
    if (!ok) return;
    state.busyRestore = true;
    renderRestorePreview();
    try {
      const result = await getPostJson()('/api/plugin-update/backups/restore', {
        id: state.previewId,
        paths: allPaths,
        confirmed: true,
        allowOverwrite: needsOverwrite,
        allowDelete: needsDelete,
      });
      state.lastResult = result;
      state.restoreError = '';
      await loadCenter({ silent: true });
      try {
        const fresh = await getPostJson()('/api/plugin-update/backups/preview', { id: state.previewId });
        if (state.preview?.id === fresh.id) {
          state.preview = fresh;
          selectActionableItems(fresh);
        }
      } catch { /* ignore refresh preview failure */ }
      renderAll();
      toast('备份恢复完成');
    } catch (error) {
      state.lastResult = null;
      state.restoreError = error?.message || String(error);
      renderAll();
      toast(`恢复失败：${error?.message || error}`);
    } finally {
      state.busyRestore = false;
      renderAll();
    }
  }

  async function cleanupBackups(ids = null) {
    if (state.readOnly || state.busyCleanup) return;
    const explicit = Array.isArray(ids) && ids.length > 0;
    const retention = Number($('ub-retention-input')?.value || state.data?.settings?.retentionDays || 30);
    if (!Number.isInteger(retention) || retention < 1 || retention > 3650) {
      toast('请填写 1~3650 之间的有效保留天数');
      return;
    }
    const cutoffMs = Date.now() - retention * 86400000;
    const expiredCount = (state.data?.updateBackups || []).filter(item => {
      const created = Date.parse(item.createdAt || '');
      return Number.isFinite(created) && created < cutoffMs;
    }).length;
    const message = explicit
      ? `确认删除备份 ${ids[0]}？\n删除后备份内的冲突本地改动将无法再从这里恢复，请谨慎操作。`
      : `确认清理超过 ${retention} 天的过期更新备份（当前有 ${expiredCount} 份过期）？\n同时会清理超过 ${retention} 天的恢复前安全副本。不会删除配置定时备份。`;
    const ok = await window.webConsoleConfirm(message, {
      title: explicit ? '确认删除该备份' : '确认清理过期备份',
      confirmText: explicit ? '删除此备份' : '开始清理',
      cancelText: '取消',
    }).catch(() => false);
    if (!ok) return;
    state.busyCleanup = true;
    renderPolicy();
    try {
      const body = { confirmed: true };
      if (explicit) body.ids = ids;
      else body.retentionDays = retention;
      const result = await getPostJson()('/api/plugin-update/backups/cleanup', body);
      if (state.previewId && (explicit && ids.includes(state.previewId) || (!explicit && (result.deleted || []).some(item => item.id === state.previewId)))) {
        state.previewId = '';
        state.preview = null;
        state.selectedPaths.clear();
        state.lastResult = null;
        state.restoreError = '';
      }
      await loadCenter({ silent: true });
      toast(result.message || '清理完成');
    } catch (error) {
      toast(`清理失败：${error?.message || error}`);
    } finally {
      state.busyCleanup = false;
      renderPolicy();
      renderUpdateBackups();
    }
  }

  async function savePolicy() {
    if (state.readOnly || state.busyPolicy) return;
    const retention = Number($('ub-retention-input')?.value || 0);
    if (!Number.isInteger(retention) || retention < 1 || retention > 3650) {
      toast('保留天数需为 1~3650 的整数');
      return;
    }
    state.busyPolicy = true;
    renderPolicy();
    try {
      await getPostJson()('/api/plugin-update/backups/settings', { retentionDays: retention });
      await loadCenter({ silent: true });
      toast('保留策略已保存');
    } catch (error) {
      toast(`保存失败：${error?.message || error}`);
    } finally {
      state.busyPolicy = false;
      renderPolicy();
    }
  }

  function bind() {
    $('ub-refresh-btn')?.addEventListener('click', () => loadCenter());
    $('ub-save-policy-btn')?.addEventListener('click', () => savePolicy());
    $('ub-cleanup-btn')?.addEventListener('click', () => cleanupBackups(null));

    $('ub-update-list')?.addEventListener('click', event => {
      const button = event.target.closest?.('[data-ub-action]');
      if (!button || button.disabled) return;
      const id = button.getAttribute('data-id') || '';
      const action = button.getAttribute('data-ub-action');
      if (action === 'preview') openPreview(id).catch(() => {});
      if (action === 'delete') cleanupBackups([id]).catch(() => {});
    });

    $('ub-restore-body')?.addEventListener('change', event => {
      const input = event.target.closest?.('.ub-item-check');
      if (!input) return;
      const key = input.getAttribute('data-ub-key') || '';
      if (!key) return;
      if (input.checked) state.selectedPaths.add(key);
      else state.selectedPaths.delete(key);
      renderRestorePreview();
    });

    $('ub-restore-actions')?.addEventListener('click', event => {
      const button = event.target.closest?.('[data-ub-action]');
      if (!button || button.disabled) return;
      const action = button.getAttribute('data-ub-action');
      if (action === 'select-all') {
        const actionable = (state.preview?.items || []).filter(item => item.restorable !== false && item.action !== 'error' && item.action !== 'skip');
        const allSelected = actionable.length > 0 && actionable.every(item => state.selectedPaths.has(item.key));
        state.selectedPaths.clear();
        if (!allSelected) actionable.forEach(item => state.selectedPaths.add(item.key));
        renderRestorePreview();
      } else if (action === 'confirm-restore') {
        executeRestore().catch(() => {});
      }
    });
  }

  async function init() {
    bind();
    try {
      const auth = await getFetchJson()('/api/auth/status');
      state.readOnly = auth?.readOnly === true;
    } catch {
      state.readOnly = false;
    }
    await loadCenter();
    const params = new URLSearchParams(window.location.search);
    const preselect = String(params.get('backup') || '').trim();
    if (preselect && (state.data?.updateBackups || []).some(item => item.id === preselect)) {
      openPreview(preselect).catch(() => {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      init().catch(() => {});
    });
  } else {
    init().catch(() => {});
  }
})();
