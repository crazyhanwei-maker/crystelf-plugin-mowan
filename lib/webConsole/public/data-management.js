(function () {
  'use strict';

  const DATASET_ORDER = ['sessions', 'messages', 'profiles', 'memories', 'artifacts'];
  const DATASET_META = {
    sessions: {
      label: '会话记录（整会话）',
      desc: '删除会话及关联消息、话题、表达、画像、图片；不删除记忆与产物',
    },
    messages: {
      label: '会话消息',
      desc: '仅删除匹配条件的消息，保留会话记录与其他数据',
    },
    profiles: {
      label: '用户画像',
      desc: '按会话 / 用户 / 时间 / 关键词匹配画像摘要与标签',
    },
    memories: {
      label: '记忆条目',
      desc: '删除匹配的记忆（支持类型、标签、关键词与时间筛选）',
    },
    artifacts: {
      label: '记忆产物（人设 / 技能）',
      desc: '删除人设卡 / 技能 Markdown 产物及其索引记录',
    },
  };
  const EFFECTIVE_LABELS = {
    sessions: '会话',
    messages: '消息',
    topics: '话题',
    expressions: '表达',
    profiles: '画像',
    images: '图片',
    memories: '记忆',
    artifacts: '记忆产物',
  };
  const ARTIFACT_TYPE_LABELS = { persona: '人设卡', skill: '技能' };

  const state = {
    overview: null,
    readOnly: false,
    selectedDatasets: new Set(),
    preview: null,
    previewKey: '',
    busyPreview: false,
    busyExport: false,
    busyCleanup: false,
    busyImport: false,
    importDoc: null,
    importInfo: null,
    importFileName: '',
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

  function fmtBytes(bytes) {
    const value = Number(bytes || 0);
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let size = value;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit += 1;
    }
    return `${size >= 100 || unit === 0 ? Math.round(size) : Math.round(size * 10) / 10} ${units[unit]}`;
  }

  function fmtTime(value) {
    if (value === null || value === undefined || value === '') return '—';
    const date = new Date(typeof value === 'number' ? value : String(value));
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function toast(text) {
    const el = $('dm-toast');
    if (!el) return;
    el.textContent = String(text || '');
    el.classList.remove('hidden');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function showAlert(text) {
    const el = $('dm-alert');
    if (!el) return;
    if (!text) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = String(text);
    el.classList.remove('hidden');
  }

  function setFilterStatus(text, isError) {
    const el = $('dm-filter-status');
    if (!el) return;
    el.textContent = String(text || '');
    el.className = isError ? 'dm-muted dm-tone-error' : 'dm-muted';
    el.style.color = isError ? 'var(--dm-red)' : '';
  }

  function getFetchJson() {
    if (window.CrystelfRequest && typeof window.CrystelfRequest.fetchJson === 'function') {
      return url => window.CrystelfRequest.fetchJson(url);
    }
    return url => fetch(url, { cache: 'no-store', credentials: 'same-origin' }).then(async r => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data?.success === false) {
        const error = new Error(data?.error || `HTTP ${r.status}`);
        error.code = data?.code || '';
        throw error;
      }
      return data;
    });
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
        const error = new Error(data?.error || `HTTP ${r.status}`);
        error.code = data?.code || '';
        throw error;
      }
      return data;
    });
  }

  function downloadJson(fileName, object) {
    const text = JSON.stringify(object, null, 2);
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName || 'crystelf-data-export.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function getSelectedDatasets() {
    return DATASET_ORDER.filter(key => state.selectedDatasets.has(key));
  }

  function parseTimeInput(id) {
    const el = $(id);
    const raw = String(el?.value || '').trim();
    if (!raw) return null;
    const ms = new Date(raw).getTime();
    if (!Number.isFinite(ms)) throw new Error('时间格式无效');
    return ms;
  }

  function readFilters() {
    const fromMs = parseTimeInput('dm-from');
    const toMs = parseTimeInput('dm-to');
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      throw new Error('开始时间不能晚于结束时间');
    }
    return {
      sessionId: String($('dm-session-id')?.value || '').trim(),
      userId: String($('dm-user-id')?.value || '').trim(),
      query: String($('dm-query')?.value || '').trim(),
      memoryKind: String($('dm-memory-kind')?.value || '').trim(),
      artifactType: String($('dm-artifact-type')?.value || '').trim(),
      fromMs,
      toMs,
    };
  }

  function currentRequestKey() {
    try {
      return JSON.stringify({ datasets: getSelectedDatasets(), filters: readFilters() });
    } catch {
      return '';
    }
  }

  function renderStats() {
    const box = $('dm-stats');
    if (!box) return;
    const overview = state.overview || {};
    const totals = overview.totals || {};
    const storage = overview.storage || {};
    const cards = [
      { label: '会话', value: totals.sessions || 0, sub: 'sessions' },
      { label: '消息', value: totals.messages || 0, sub: 'messages' },
      { label: '用户画像', value: totals.profiles || 0, sub: 'profiles' },
      { label: '记忆条目', value: totals.memories || 0, sub: `话题 ${Number(totals.topics || 0)} · 表达 ${Number(totals.expressions || 0)}` },
      { label: '记忆产物', value: totals.artifacts || 0, sub: '人设 / 技能 Markdown' },
      {
        label: '备份与体积',
        value: Number(storage.backupCount || 0),
        sub: `聊天库 ${fmtBytes(storage.chatDb?.sizeBytes)} · 产物 ${fmtBytes(storage.artifacts?.sizeBytes)}`,
      },
    ];
    box.innerHTML = cards.map(card => `
      <div class="dm-stat-card">
        <div class="dm-stat-label">${esc(card.label)}</div>
        <div class="dm-stat-value">${Number(card.value || 0)}</div>
        <div class="dm-stat-sub">${esc(card.sub || '')}</div>
      </div>`).join('');
  }

  function renderDatasetCards() {
    const box = $('dm-dataset-grid');
    if (!box) return;
    const counts = new Map(((state.overview || {}).datasets || []).map(item => [item.key, item.count]));
    box.innerHTML = DATASET_ORDER.map(key => {
      const meta = DATASET_META[key];
      const checked = state.selectedDatasets.has(key);
      return `
        <label class="dm-dataset-card${checked ? ' is-checked' : ''}" data-dataset-card="${esc(key)}">
          <input type="checkbox" value="${esc(key)}"${checked ? ' checked' : ''}${state.readOnly ? '' : ''} />
          <span class="dm-dataset-text">
            <span class="dm-dataset-title">${esc(meta.label)} <span class="dm-dataset-count">共 ${Number(counts.get(key) || 0)} 条</span></span>
            <span class="dm-dataset-desc">${esc(meta.desc)}</span>
          </span>
        </label>`;
    }).join('');
  }

  function fillOverviewSelectors(overview) {
    const sessionsList = $('dm-session-list');
    if (sessionsList) {
      sessionsList.innerHTML = (overview.sessions || []).map(session => (
        `<option value="${esc(session.id)}">${esc(session.type === 'private' ? '私聊' : '群聊')} · 消息 ${Number(session.messageCount || 0)} · ${esc(fmtTime(session.updatedAt))}</option>`
      )).join('');
    }
    const usersList = $('dm-user-list');
    if (usersList) {
      usersList.innerHTML = (overview.userIds || []).map(userId => `<option value="${esc(userId)}"></option>`).join('');
    }
    const kindSelect = $('dm-memory-kind');
    if (kindSelect) {
      const current = kindSelect.value;
      const kinds = Array.from(new Set(['fact', 'preference', 'event', 'knowledge', ...(overview.memoryKinds || [])]));
      kindSelect.innerHTML = '<option value="">全部类型</option>' + kinds.map(kind => `<option value="${esc(kind)}">${esc(kind)}</option>`).join('');
      if (kinds.includes(current)) kindSelect.value = current;
    }
  }

  function effectiveChips(effective = {}) {
    const entries = Object.entries(EFFECTIVE_LABELS)
      .map(([key, label]) => [key, label, Number(effective?.[key] || 0)]);
    const nonZero = entries.filter(([, , value]) => value > 0);
    if (!nonZero.length) return '';
    return nonZero.map(([key, label, value]) => (
      `<span class="dm-chip${key === 'artifacts' || key === 'memories' ? ' is-warn' : ''}" data-effective-key="${esc(key)}">${esc(label)} ${value}</span>`
    )).join('');
  }

  function renderSampleRow(datasetKey, sample = {}) {
    if (datasetKey === 'sessions') {
      const typeLabel = sample.type === 'private' ? '私聊' : (sample.type === 'group' ? '群聊' : (sample.type || '会话'));
      return `
        <div class="dm-sample-row">
          <div class="dm-sample-top">
            <span class="dm-sample-id">${esc(sample.id)}</span>
            <span class="dm-sample-meta">${esc(typeLabel)} · 目标 ${esc(sample.targetId || '—')} · ${esc(fmtTime(sample.updatedAt))}</span>
          </div>
          <div class="dm-sample-text">整会话删除：将同时移除会话内 ${Number(sample.messageCount || 0)} 条消息及关联话题 / 表达 / 画像 / 图片。</div>
        </div>`;
    }
    if (datasetKey === 'messages') {
      const who = sample.userName || sample.userId || (sample.role === 'assistant' ? 'Bot' : '未知用户');
      return `
        <div class="dm-sample-row">
          <div class="dm-sample-top">
            <span class="dm-sample-id">${esc(who)}</span>
            <span class="dm-sample-meta">${esc(sample.role || '')} · ${esc(fmtTime(sample.timestamp))} · 会话 ${esc(sample.sessionId || '')}</span>
          </div>
          <div class="dm-sample-text">${esc(sample.preview || '')}</div>
        </div>`;
    }
    if (datasetKey === 'profiles') {
      return `
        <div class="dm-sample-row">
          <div class="dm-sample-top">
            <span class="dm-sample-id">${esc(sample.userName || sample.userId || '未知用户')}</span>
            <span class="dm-sample-meta">会话 ${esc(sample.sessionId || '')} · ${esc(fmtTime(sample.updatedAt))}</span>
          </div>
          <div class="dm-sample-text">${esc(sample.preview || '（无摘要）')}</div>
        </div>`;
    }
    if (datasetKey === 'memories') {
      const tags = Array.isArray(sample.tags) && sample.tags.length ? ` · 标签 ${sample.tags.map(t => `#${t}`).join(' ')}` : '';
      return `
        <div class="dm-sample-row">
          <div class="dm-sample-top">
            <span class="dm-sample-id">#${esc(sample.id)} · ${esc(sample.kind || 'fact')}</span>
            <span class="dm-sample-meta">会话 ${esc(sample.sessionId || '')}${sample.userId ? ` · 用户 ${esc(sample.userId)}` : ''} · ${esc(fmtTime(sample.updatedAt))}${esc(tags)}</span>
          </div>
          <div class="dm-sample-text">${esc(sample.preview || '')}</div>
        </div>`;
    }
    if (datasetKey === 'artifacts') {
      return `
        <div class="dm-sample-row">
          <div class="dm-sample-top">
            <span class="dm-sample-id">${esc(sample.name || sample.id || '未命名产物')}</span>
            <span class="dm-sample-meta">${esc(ARTIFACT_TYPE_LABELS[sample.type] || sample.type || '')} · 会话 ${esc(sample.sessionId || '—')}${sample.userId ? ` · 用户 ${esc(sample.userId)}` : ''} · ${esc(fmtTime(sample.updatedAt))}</span>
          </div>
          <div class="dm-sample-text">${esc(sample.preview || '')}</div>
        </div>`;
    }
    return '';
  }

  function renderDatasetResultCard(summary = {}) {
    const matched = Number(summary.matched || 0);
    const samples = Array.isArray(summary.samples) ? summary.samples : [];
    const metaParts = [];
    if (summary.key === 'sessions' && summary.breakdown) {
      const b = summary.breakdown;
      metaParts.push(`级联移除：消息 ${Number(b.messages || 0)} · 话题 ${Number(b.topics || 0)} · 表达 ${Number(b.expressions || 0)} · 画像 ${Number(b.profiles || 0)} · 图片 ${Number(b.images || 0)}`);
    }
    if (summary.key === 'messages' && summary.affectedSessions !== undefined) {
      metaParts.push(`涉及 ${Number(summary.affectedSessions || 0)} 个会话`);
    }
    const samplesHtml = matched === 0
      ? '<div class="dm-empty-state" style="padding:12px 10px">没有匹配的数据</div>'
      : `
        <div class="dm-sample-list">${samples.map(sample => renderSampleRow(summary.key, sample)).join('')}</div>
        ${matched > samples.length ? `<div class="dm-result-meta" style="padding:5px 10px 8px">仅展示前 ${samples.length} 条，共匹配 ${matched} 条。</div>` : ''}`;
    return `
      <div class="dm-result-card${matched === 0 ? ' is-empty' : ''}">
        <div class="dm-result-head">
          <strong>${esc(summary.label || DATASET_META[summary.key]?.label || summary.key)}</strong>
          <span>匹配 ${matched} 条</span>
        </div>
        ${metaParts.length ? `<div class="dm-result-meta">${esc(metaParts.join(' · '))}</div>` : ''}
        ${samplesHtml}
      </div>`;
  }

  function updatePreviewActionState() {
    const actions = $('dm-preview-actions');
    if (!actions) return;
    const preview = state.preview;
    if (!preview) {
      actions.innerHTML = '<span class="dm-muted">先在「选择范围」中勾选数据类型并点击「预览影响」，再在这里确认清理。</span>';
      return;
    }
    const stale = !state.previewKey || state.previewKey !== currentRequestKey();
    const total = Number(preview.effectiveTotal || 0);
    const busy = state.busyCleanup || state.busyPreview || state.busyExport || state.busyImport;
    const disabled = state.readOnly || stale || total <= 0 || busy;
    let reason = '';
    if (state.readOnly) reason = '当前控制台为只读模式，无法执行清理。';
    else if (stale) reason = '筛选条件或数据类型已变更，请重新点击「预览影响」后再清理。';
    else if (total <= 0) reason = '当前筛选条件下没有匹配数据，无需清理。';
    else reason = `将清理 ${total} 条记录；执行前会自动写入可再导入的备份，动作不可撤销。`;
    actions.innerHTML = `
      <span class="dm-muted">${esc(reason)}</span>
      <button id="dm-cleanup-btn" type="button" class="link-btn dm-btn dm-btn-danger" data-action="cleanup"${disabled ? ' disabled' : ''}>
        ${state.busyCleanup ? '清理执行中...' : `按预览结果清理（${total} 条）`}
      </button>`;
  }

  function renderPreview() {
    const body = $('dm-preview-body');
    const badge = $('dm-preview-badge');
    const preview = state.preview;
    if (!body) return;
    if (!preview) {
      if (badge) {
        badge.className = 'tag dm-tag';
        badge.textContent = '尚未预览';
      }
      body.innerHTML = lastCleanupResult
        ? '<div class="dm-empty-state">本次预览已完成清理。如需继续清理，请重新选择范围并点击「预览影响」。</div>'
        : '<div class="dm-empty-state">尚未预览。选择数据类型和筛选条件后，点击「预览影响」查看将被清理的数据明细与备份提示。</div>';
      updatePreviewActionState();
      return;
    }
    const total = Number(preview.effectiveTotal || 0);
    if (badge) {
      badge.className = `tag dm-tag ${total > 0 ? 'dm-tone-warn' : 'dm-tone-info'}`;
      badge.textContent = total > 0 ? `预计影响 ${total} 条` : '无匹配数据';
    }
    const chips = effectiveChips(preview.effective);
    const summaries = DATASET_ORDER
      .map(key => preview.datasets?.[key])
      .filter(Boolean);
    const warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
    body.innerHTML = `
      <div class="dm-preview-banner ${total > 0 ? 'is-warn' : 'is-ok'}">
        <span class="dm-banner-icon">${total > 0 ? '!' : '✓'}</span>
        <div class="dm-banner-body">
          <div class="dm-banner-title">${total > 0 ? `预计清理 ${total} 条关联记录` : '当前筛选条件下没有匹配数据'}</div>
          <div class="dm-banner-desc">预览已锁定本次匹配结果，有效期至 ${esc(fmtTime(preview.expiresAt))}；执行清理只删除这份预览锁定的记录。</div>
          ${chips ? `<div class="dm-chips">${chips}</div>` : ''}
        </div>
      </div>
      ${warnings.length ? `<ul class="dm-warning-list">${warnings.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
      <div class="dm-dataset-results">${summaries.map(renderDatasetResultCard).join('')}</div>`;
    updatePreviewActionState();
    renderCleanupResultBoxState();
  }

  let lastCleanupResult = null;

  function renderCleanupResultBoxState() {
    const box = $('dm-cleanup-result');
    if (!box || box.classList.contains('hidden')) return;
    if (lastCleanupResult) renderCleanupResult(lastCleanupResult);
  }

  function renderCleanupResult(result = {}) {
    const box = $('dm-cleanup-result');
    if (!box) return;
    lastCleanupResult = result;
    const deleted = result.deleted || {};
    const chips = Object.entries(EFFECTIVE_LABELS)
      .map(([key, label]) => [label, Number(deleted[key] || 0)])
      .filter(([, value]) => value > 0)
      .map(([label, value]) => `<span class="dm-chip is-warn">${esc(label)} ${value}</span>`)
      .join('');
    const backup = result.backup || {};
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    box.className = 'dm-result-box';
    box.innerHTML = `
      <div class="dm-result-title">${esc(result.message || `已清理 ${Number(deleted.total || 0)} 条记录`)}</div>
      ${chips ? `<div class="dm-chips">${chips}</div>` : ''}
      ${backup.id ? `<div class="dm-result-line" style="margin-top:7px">清理前备份：<span class="dm-mono">${esc(backup.path || backup.id)}</span></div>` : ''}
      ${warnings.length ? warnings.map(item => `<div class="dm-result-line">提示：${esc(item)}</div>`).join('') : ''}
      <div class="dm-result-actions">
        ${backup.id ? `<button type="button" class="link-btn dm-btn dm-btn-secondary dm-btn-small" data-action="download-backup" data-id="${esc(backup.id)}">下载清理前备份 JSON</button>` : ''}
        <button type="button" class="link-btn dm-btn dm-btn-ghost dm-btn-small" data-action="refresh-data">刷新统计与备份</button>
      </div>`;
  }

  function renderImportInfo() {
    const box = $('dm-import-info');
    const btn = $('dm-import-btn');
    const info = state.importInfo;
    if (!box) return;
    if (!info) {
      box.classList.add('hidden');
      box.innerHTML = '';
      if (btn) btn.disabled = true;
      return;
    }
    box.classList.remove('hidden');
    const chips = DATASET_ORDER
      .map(key => [key, Number(info.counts[key] || 0)])
      .filter(([, value]) => value > 0)
      .map(([key, value]) => `<span class="dm-chip">${esc(DATASET_META[key]?.label || key)} ${value}</span>`)
      .join('');
    const warningText = info.format && info.format !== 'crystelf-data-export' && info.format !== 'crystelf-data-backup'
      ? `<div class="dm-result-line" style="color:var(--dm-red)">文件格式标记为 ${esc(info.format)}，服务端可能拒绝；仅建议导入本页导出的 JSON。</div>`
      : '';
    box.innerHTML = `
      <div class="dm-result-title">待导入文件：${esc(state.importFileName || info.fileName || '')}</div>
      <div class="dm-result-line">格式 ${esc(info.format || '未标记（按原始数据对象解析）')}${info.kind ? ` · 类型 ${esc(info.kind)}` : ''}${info.exportedAt ? ` · 导出时间 ${esc(fmtTime(info.exportedAt))}` : ''} · 共 ${info.total} 条记录</div>
      <div class="dm-import-counts">${chips}</div>
      <div class="dm-result-line">合并规则：画像 / 会话较新覆盖较旧、较旧跳过；消息 / 记忆 / 产物按业务键去重跳过；导入前自动保存当前全量备份。</div>
      ${warningText}`;
    if (btn) btn.disabled = state.readOnly || state.busyImport || info.total <= 0;
  }

  function renderImportResult(result = null, errorMessage = '') {
    const box = $('dm-import-result');
    if (!box) return;
    if (errorMessage) {
      box.className = 'dm-result-box is-error';
      box.innerHTML = `
        <div class="dm-result-title">导入失败</div>
        <div class="dm-result-line">${esc(errorMessage)}</div>`;
      return;
    }
    if (!result) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const imported = result.imported || {};
    const counts = imported.counts || {};
    const chips = DATASET_ORDER
      .map(key => {
        const item = counts[key] || {};
        const parts = [];
        if (Number(item.created || 0) > 0) parts.push(`新增 ${Number(item.created || 0)}`);
        if (Number(item.updated || 0) > 0) parts.push(`更新 ${Number(item.updated || 0)}`);
        if (Number(item.skipped || 0) > 0) parts.push(`跳过 ${Number(item.skipped || 0)}`);
        if (!parts.length) return '';
        return `<span class="dm-chip">${esc(DATASET_META[key]?.label || key)}：${esc(parts.join(' / '))}</span>`;
      })
      .filter(Boolean)
      .join('');
    const backup = result.backup || {};
    const warnings = Array.isArray(imported.warnings) ? imported.warnings : [];
    box.className = 'dm-result-box';
    box.innerHTML = `
      <div class="dm-result-title">${esc(result.message || '导入完成')}</div>
      <div class="dm-chips">${chips}</div>
      <div class="dm-result-line" style="margin-top:7px">导入前全量备份：<span class="dm-mono">${esc(backup.path || backup.id || '')}</span></div>
      ${warnings.length ? warnings.map(item => `<div class="dm-result-line">提示：${esc(item)}</div>`).join('') : ''}
      <div class="dm-result-actions">
        ${backup.id ? `<button type="button" class="link-btn dm-btn dm-btn-secondary dm-btn-small" data-action="download-backup" data-id="${esc(backup.id)}">下载导入前备份 JSON</button>` : ''}
        <button type="button" class="link-btn dm-btn dm-btn-ghost dm-btn-small" data-action="refresh-data">刷新统计与备份</button>
      </div>`;
  }

  function renderBackups(items = []) {
    const box = $('dm-backups-list');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="dm-empty-state">暂无数据备份。执行清理或导入时会自动在备份目录生成 JSON 备份。</div>';
      return;
    }
    box.innerHTML = items.map(item => `
      <div class="dm-backup-row">
        <div class="dm-backup-meta">
          <span class="dm-backup-name">${esc(item.fileName || item.id)}</span>
          <span class="dm-backup-sub">${item.kind === 'import-before' ? '导入前备份' : '清理前备份'} · ${esc(fmtBytes(item.sizeBytes))} · ${esc(fmtTime(item.createdAt))}</span>
        </div>
        <button type="button" class="link-btn dm-btn dm-btn-secondary dm-btn-small" data-action="download-backup" data-id="${esc(item.id)}">下载</button>
      </div>`).join('');
  }

  async function refreshBackupList() {
    try {
      const data = await getFetchJson()('/api/data-management/backups');
      renderBackups(data?.items || []);
    } catch (error) {
      const box = $('dm-backups-list');
      if (box) box.innerHTML = `<div class="dm-empty-state">备份列表加载失败：${esc(error?.message || error)}</div>`;
    }
  }

  async function loadOverview() {
    const button = $('dm-refresh-btn');
    if (button) {
      button.disabled = true;
      button.textContent = '刷新中...';
    }
    try {
      showAlert('');
      const data = await getFetchJson()('/api/data-management/overview');
      state.overview = data;
      renderStats();
      renderDatasetCards();
      fillOverviewSelectors(data);
    } catch (error) {
      showAlert(`加载数据统计失败：${error?.message || error}`);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = '刷新统计';
      }
    }
  }

  async function refreshDataAndBackups() {
    await Promise.all([loadOverview(), refreshBackupList()]);
  }

  async function runPreview() {
    if (state.busyPreview) return;
    const datasets = getSelectedDatasets();
    if (!datasets.length) {
      setFilterStatus('请至少勾选一种数据类型', true);
      toast('请至少勾选一种数据类型');
      return;
    }
    let filters;
    try {
      filters = readFilters();
    } catch (error) {
      setFilterStatus(error.message, true);
      toast(error.message);
      return;
    }
    state.busyPreview = true;
    const button = $('dm-preview-btn');
    if (button) {
      button.disabled = true;
      button.textContent = '预览中...';
    }
    setFilterStatus('正在统计匹配数据...', false);
    lastCleanupResult = null;
    const resultBox = $('dm-cleanup-result');
    if (resultBox) resultBox.classList.add('hidden');
    try {
      const data = await getPostJson()('/api/data-management/preview', { datasets, filters });
      state.preview = data;
      state.previewKey = JSON.stringify({ datasets, filters });
      lastCleanupResult = null;
      renderPreview();
      setFilterStatus(`预览完成：预计影响 ${Number(data.effectiveTotal || 0)} 条记录`, false);
    } catch (error) {
      state.preview = null;
      state.previewKey = '';
      renderPreview();
      setFilterStatus(`预览失败：${error?.message || error}`, true);
      toast(`预览失败：${error?.message || error}`);
    } finally {
      state.busyPreview = false;
      if (button) {
        button.disabled = false;
        button.textContent = '预览影响';
      }
      updatePreviewActionState();
    }
  }

  async function runExport() {
    if (state.busyExport) return;
    const datasets = getSelectedDatasets();
    if (!datasets.length) {
      setFilterStatus('请至少勾选一种数据类型', true);
      toast('请至少勾选一种数据类型');
      return;
    }
    let filters;
    try {
      filters = readFilters();
    } catch (error) {
      setFilterStatus(error.message, true);
      toast(error.message);
      return;
    }
    state.busyExport = true;
    const button = $('dm-export-btn');
    if (button) {
      button.disabled = true;
      button.textContent = '导出中...';
    }
    try {
      const data = await getPostJson()('/api/data-management/export', { datasets, filters });
      downloadJson(data.fileName, data.document);
      const total = Object.values(data.counts || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
      toast(`已导出 ${total} 条记录`);
      setFilterStatus(`导出完成：${total} 条记录（${data.fileName}）`, false);
    } catch (error) {
      setFilterStatus(`导出失败：${error?.message || error}`, true);
      toast(`导出失败：${error?.message || error}`);
    } finally {
      state.busyExport = false;
      if (button) {
        button.disabled = false;
        button.textContent = '导出所选 JSON';
      }
      updatePreviewActionState();
    }
  }

  function buildCleanupConfirmMessage(preview = {}) {
    const effective = preview.effective || {};
    const total = Number(preview.effectiveTotal || 0);
    const summary = Object.entries(EFFECTIVE_LABELS)
      .map(([key, label]) => [label, Number(effective[key] || 0)])
      .filter(([, value]) => value > 0)
      .map(([label, value]) => `${label} ${value} 条`)
      .join('、');
    const lines = [
      `即将清理预览锁定的 ${total} 条数据：${summary || '无'}。`,
    ];
    if (Number(effective.sessions || 0) > 0) {
      lines.push('整会话删除会同时移除会话下的消息、话题、表达、画像与图片记录（不会删除记忆库与记忆产物）。');
    }
    lines.push('执行前会自动生成可再导入的 JSON 备份；清理不可撤销，请确认已完成必要导出。');
    return lines.join('\n');
  }

  async function runCleanup() {
    if (state.busyCleanup || state.readOnly) return;
    const preview = state.preview;
    if (!preview?.planToken) return;
    if (state.previewKey !== currentRequestKey()) {
      setFilterStatus('筛选条件已变更，请重新预览后再清理', true);
      toast('筛选条件已变更，请重新预览');
      return;
    }
    if (Number(preview.effectiveTotal || 0) <= 0) return;
    let confirmed = false;
    try {
      confirmed = await window.webConsoleConfirm(buildCleanupConfirmMessage(preview), {
        title: '确认清理数据',
        confirmText: '确认清理',
        cancelText: '取消',
      });
    } catch {
      confirmed = false;
    }
    if (!confirmed) return;
    state.busyCleanup = true;
    updatePreviewActionState();
    try {
      const result = await getPostJson()('/api/data-management/cleanup', {
        planToken: preview.planToken,
        confirmed: true,
      });
      state.preview = null;
      state.previewKey = '';
      const resultBox = $('dm-cleanup-result');
      if (resultBox) {
        resultBox.classList.remove('hidden');
        renderCleanupResult(result);
      }
      renderPreview();
      setFilterStatus(`清理完成：${Number(result.deleted?.total || 0)} 条记录`, false);
      toast(result.message || '清理完成');
      await refreshDataAndBackups();
    } catch (error) {
      const message = error?.message || String(error);
      showAlert(`清理失败：${message}`);
      toast(`清理失败：${message}`);
      if (/DATA_CLEANUP_PLAN_(EXPIRED|STALE)|没有匹配|已不存在/.test(String(error?.code || '')) || /重新预览/.test(message)) {
        state.preview = null;
        state.previewKey = '';
        renderPreview();
      }
    } finally {
      state.busyCleanup = false;
      updatePreviewActionState();
    }
  }

  async function downloadBackup(id) {
    const target = String(id || '').trim();
    if (!target) return;
    try {
      const data = await getFetchJson()(`/api/data-management/backup?id=${encodeURIComponent(target)}`);
      if (!data?.document) throw new Error('备份文件内容为空');
      downloadJson(data.fileName || target, data.document);
      toast(`已下载备份 ${data.fileName || target}`);
    } catch (error) {
      toast(`下载备份失败：${error?.message || error}`);
      showAlert(`下载备份失败：${error?.message || error}`);
    }
  }

  async function handleImportFile(file) {
    state.importDoc = null;
    state.importInfo = null;
    state.importFileName = '';
    renderImportInfo();
    const nameEl = $('dm-import-file-name');
    const resultBox = $('dm-import-result');
    if (resultBox) resultBox.classList.add('hidden');
    if (!file) {
      if (nameEl) nameEl.textContent = '尚未选择文件';
      return;
    }
    state.importFileName = file.name || 'import.json';
    if (nameEl) nameEl.textContent = `${state.importFileName}（${fmtBytes(file.size)}）`;
    if (Number(file.size) > 7.8 * 1024 * 1024) {
      renderImportResult(null, '文件超过约 7.8MB 的请求上限，请按会话或时间分批导出后再导入。');
      return;
    }
    let parsed;
    try {
      const text = await file.text();
      parsed = JSON.parse(text);
    } catch {
      renderImportResult(null, '文件不是合法的 JSON，无法解析。');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      renderImportResult(null, '导入文件顶层必须是 JSON 对象。');
      return;
    }
    const source = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : parsed;
    const counts = {};
    let total = 0;
    for (const key of ['sessions', 'messages', 'topics', 'expressions', 'profiles', 'images', 'memories', 'artifacts']) {
      const count = Array.isArray(source[key]) ? source[key].length : 0;
      counts[key] = count;
      total += count;
    }
    if (total <= 0) {
      renderImportResult(null, '文件中没有可识别的会话、画像、记忆或产物记录。');
      return;
    }
    state.importDoc = parsed;
    state.importInfo = {
      fileName: state.importFileName,
      format: String(parsed.format || ''),
      kind: String(parsed.kind || ''),
      exportedAt: parsed.exportedAt || parsed.createdAt || '',
      counts,
      total,
    };
    renderImportInfo();
    const resultBox2 = $('dm-import-result');
    if (resultBox2) resultBox2.classList.add('hidden');
  }

  async function runImport() {
    if (state.busyImport || state.readOnly) return;
    const info = state.importInfo;
    const doc = state.importDoc;
    if (!info || !doc) return;
    const summary = DATASET_ORDER
      .map(key => [DATASET_META[key]?.label || key, Number(info.counts[key] || 0)])
      .filter(([, value]) => value > 0)
      .map(([label, value]) => `${label} ${value} 条`)
      .join('、');
    const message = [
      `即将导入并合并：${summary}（共 ${info.total} 条）。`,
      '合并规则：画像 / 会话较新覆盖较旧、较旧跳过；消息 / 记忆 / 产物 / 话题 / 表达按业务键去重跳过。',
      '导入前会自动保存当前全量备份，导入后部分超出单会话容量上限的记录会被自动裁剪。',
    ].join('\n');
    let confirmed = false;
    try {
      confirmed = await window.webConsoleConfirm(message, {
        title: '确认导入并合并',
        confirmText: '确认导入',
        cancelText: '取消',
      });
    } catch {
      confirmed = false;
    }
    if (!confirmed) return;
    state.busyImport = true;
    const button = $('dm-import-btn');
    if (button) {
      button.disabled = true;
      button.textContent = '导入中...';
    }
    try {
      const result = await getPostJson()('/api/data-management/import', { document: doc, confirmed: true });
      const resultBox = $('dm-import-result');
      if (resultBox) {
        resultBox.classList.remove('hidden');
        renderImportResult(result);
      }
      toast(result.message || '导入完成');
      const resultBoxRef = $('dm-import-result');
      if (resultBoxRef) resultBoxRef.classList.remove('hidden');
      state.importDoc = null;
      state.importInfo = null;
      renderImportInfo();
      await refreshDataAndBackups();
    } catch (error) {
      const messageText = error?.message || String(error);
      renderImportResult(null, messageText);
      toast(`导入失败：${messageText}`);
    } finally {
      state.busyImport = false;
      if (button) button.textContent = '确认导入并合并';
      renderImportInfo();
    }
  }

  function resetFilters() {
    for (const id of ['dm-session-id', 'dm-user-id', 'dm-query', 'dm-from', 'dm-to']) {
      const el = $(id);
      if (el) el.value = '';
    }
    for (const id of ['dm-memory-kind', 'dm-artifact-type']) {
      const el = $(id);
      if (el) el.value = '';
    }
    state.selectedDatasets.clear();
    state.preview = null;
    state.previewKey = '';
    renderDatasetCards();
    renderPreview();
    setFilterStatus('', false);
  }

  function bind() {
    $('dm-refresh-btn')?.addEventListener('click', () => {
      refreshDataAndBackups().catch(() => {});
    });
    $('dm-dataset-grid')?.addEventListener('change', event => {
      const input = event.target.closest?.('input[type="checkbox"]');
      if (!input) return;
      const key = String(input.value || '');
      if (input.checked) state.selectedDatasets.add(key);
      else state.selectedDatasets.delete(key);
      input.closest('.dm-dataset-card')?.classList.toggle('is-checked', input.checked);
      updatePreviewActionState();
    });
    for (const id of ['dm-session-id', 'dm-user-id', 'dm-query', 'dm-from', 'dm-to', 'dm-memory-kind', 'dm-artifact-type']) {
      $(id)?.addEventListener('input', updatePreviewActionState);
      $(id)?.addEventListener('change', updatePreviewActionState);
    }
    $('dm-preview-btn')?.addEventListener('click', () => {
      runPreview().catch(() => {});
    });
    $('dm-export-btn')?.addEventListener('click', () => {
      runExport().catch(() => {});
    });
    $('dm-reset-btn')?.addEventListener('click', resetFilters);
    $('dm-preview-actions')?.addEventListener('click', event => {
      if (event.target.closest?.('[data-action="cleanup"]')) {
        runCleanup().catch(() => {});
      }
    });
    document.addEventListener('click', event => {
      const button = event.target.closest?.('[data-action="download-backup"]');
      if (button) {
        downloadBackup(button.getAttribute('data-id') || '').catch(() => {});
        return;
      }
      if (event.target.closest?.('[data-action="refresh-data"]')) {
        refreshDataAndBackups().catch(() => {});
      }
    });
    $('dm-import-pick-btn')?.addEventListener('click', () => {
      $('dm-import-file')?.click();
    });
    $('dm-import-file')?.addEventListener('change', event => {
      const file = event.target.files?.[0];
      handleImportFile(file).catch(error => {
        renderImportResult(null, error?.message || String(error));
      });
    });
    $('dm-import-btn')?.addEventListener('click', () => {
      runImport().catch(() => {});
    });
    $('dm-backups-refresh-btn')?.addEventListener('click', () => {
      refreshBackupList().catch(() => {});
    });
  }

  async function init() {
    bind();
    renderDatasetCards();
    renderPreview();
    refreshBackupList().catch(() => {});
    try {
      const auth = await fetch('/api/auth/status', { cache: 'no-store', credentials: 'same-origin' }).then(r => r.json());
      state.readOnly = auth?.readOnly === true;
    } catch {
      state.readOnly = false;
    }
    if (state.readOnly) {
      $('dm-readonly-badge')?.classList.remove('hidden');
      const importPick = $('dm-import-pick-btn');
      if (importPick) {
        importPick.disabled = true;
        importPick.title = '只读模式下不可导入';
      }
    }
    await loadOverview();
    renderPreview();
    updatePreviewActionState();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      init().catch(() => {});
    });
  } else {
    init().catch(() => {});
  }
})();
