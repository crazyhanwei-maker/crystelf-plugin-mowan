(function () {
  'use strict';

  const state = {
    overview: null,
    preview: null,
    task: null,
    readOnly: false,
    selectedRemote: '',
    busyPreview: false,
    busyApply: false,
    loadingOverview: false,
    restarting: false,
    pollTimer: null,
    restartPollTimer: null,
    toastTimer: null,
  };

  const STAGE_PROGRESS = {
    prepare: 12,
    fetch: 32,
    backup: 55,
    merge: 82,
    done: 100,
  };

  const STAGE_LABELS = {
    prepare: '准备',
    fetch: '拉取',
    backup: '备份',
    merge: '合并',
    done: '完成',
    failed: '失败',
    interrupted: '中断',
  };

  const RELATION_META = {
    up_to_date: { text: '已是最新', tone: 'ok' },
    behind: { text: '可安全更新', tone: 'warn' },
    remote_newer: { text: '远端有新提交', tone: 'info' },
    local_ahead: { text: '本地领先', tone: 'info' },
    diverged: { text: '已分叉', tone: 'error' },
    unknown: { text: '未知', tone: '' },
    error: { text: '检查失败', tone: 'error' },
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
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function shortHash(value, length = 8) {
    const text = String(value || '').trim();
    return text ? text.slice(0, length) : '—';
  }

  function tag(text, tone) {
    const cls = tone ? ` vu-tone-${tone}` : '';
    return `<span class="tag vu-tag${cls}">${esc(text)}</span>`;
  }

  function relationMeta(relation) {
    return RELATION_META[relation] || RELATION_META.unknown;
  }

  function toast(text) {
    const el = $('vu-toast');
    if (!el) return;
    el.textContent = String(text || '');
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function showTopAlert(text) {
    const el = $('vu-alert');
    if (!el) return;
    if (!text) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = String(text);
    el.classList.remove('hidden');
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
        const error = new Error(data?.error || `HTTP ${r.status}`);
        error.code = data?.code || '';
        throw error;
      }
      return data;
    });
  }

  function fileStatusClass(status = '') {
    const code = String(status || '').toUpperCase();
    if (code.startsWith('A')) return 'is-added';
    if (code.startsWith('D')) return 'is-deleted';
    if (code.startsWith('R') || code.startsWith('C')) return 'is-renamed';
    if (code.startsWith('M') || code.startsWith('T') || code.startsWith('U')) return 'is-modified';
    return '';
  }

  function renderFileRow(item = {}) {
    const status = String(item.status || 'M').trim() || 'M';
    const path = item.from
      ? `${esc(item.from)} → ${esc(item.path)}`
      : esc(item.path || '');
    return `
      <div class="vu-file-row">
        <span class="vu-file-status ${fileStatusClass(status)}">${esc(status.slice(0, 2))}</span>
        <span class="vu-file-path">${path}</span>
      </div>`;
  }

  function renderLocalCard() {
    const overview = state.overview || {};
    const local = overview.local || {};
    const badge = $('vu-repo-badge');
    const body = $('vu-local-body');
    if (!body) return;
    if (!overview.isGitRepo) {
      if (badge) {
        badge.className = 'tag vu-tag vu-tone-error';
        badge.textContent = '非 Git 仓库';
      }
      body.innerHTML = `<div class="vu-empty">${esc(overview.error || '当前插件目录不是独立的 Git 仓库，无法检查或安全更新。')}</div>`;
      return;
    }
    const dirty = local.dirty || {};
    const isClean = dirty.isClean !== false && !dirty.trackedCount && !dirty.untrackedCount;
    if (badge) {
      badge.className = `tag vu-tag ${isClean ? 'vu-tone-ok' : 'vu-tone-warn'}`;
      badge.textContent = isClean ? '工作区干净' : '工作区有改动';
    }
    const dirtySummary = isClean
      ? '无未提交改动'
      : `${Number(dirty.trackedCount || 0)} 个已跟踪文件改动 · ${Number(dirty.untrackedCount || 0)} 个未跟踪文件`;
    const trackedList = (dirty.dirtyTracked || []).map(item => renderFileRow({ status: item.status, path: item.path })).join('');
    const untrackedList = (dirty.untracked || []).map(path => renderFileRow({ status: '??', path })).join('');
    const dirtyDetails = isClean
      ? ''
      : `<details class="vu-details">
          <summary>查看本地改动明细（${Number(dirty.trackedCount || 0) + Number(dirty.untrackedCount || 0)}）</summary>
          <div class="vu-dirty-list">
            ${trackedList}
            ${untrackedList}
            ${dirty.truncated ? '<div class="vu-muted">文件过多，仅展示前 200 条。</div>' : ''}
          </div>
        </details>`;
    body.innerHTML = `
      <div class="vu-kv-list">
        <div class="vu-kv"><span>插件版本</span><span>v${esc(local.version || '?')}</span></div>
        <div class="vu-kv"><span>当前分支</span><span class="vu-mono">${esc(local.branch || 'detached HEAD')}</span></div>
        <div class="vu-kv"><span>当前提交</span><span class="vu-mono">${esc(local.headShort || shortHash(local.head))}</span></div>
        <div class="vu-kv"><span>工作区</span><span>${esc(dirtySummary)}</span></div>
      </div>
      ${local.detached ? '<div class="vu-remote-error" style="margin-top:8px">当前处于 detached HEAD，无法确定要更新的分支。</div>' : ''}
      ${dirtyDetails}`;
  }

  function renderRemotes() {
    const overview = state.overview || {};
    const box = $('vu-remotes');
    const summary = $('vu-remote-summary');
    if (!box) return;
    const remotes = Array.isArray(overview.remotes) ? overview.remotes : [];
    if (summary) {
      summary.textContent = remotes.length ? `${remotes.length} 个远端 · 分支 ${overview.local?.branch || '—'}` : '未发现远端';
    }
    if (!overview.isGitRepo) {
      box.innerHTML = '<div class="vu-empty">仓库不可用，无法检查远端。</div>';
      return;
    }
    if (!remotes.length) {
      box.innerHTML = '<div class="vu-empty">当前仓库没有配置远端地址，无法检查更新。</div>';
      return;
    }
    box.innerHTML = remotes.map(remote => {
      const meta = relationMeta(remote.relation);
      const selected = remote.name === state.selectedRemote;
      const busy = state.busyPreview || state.busyApply || state.task?.status === 'running';
      const reachable = remote.reachable === true;
      const commitLine = remote.remoteCommit
        ? `远端提交 <span class="vu-mono">${esc(shortHash(remote.remoteCommit))}</span>`
        : (reachable ? '远端提交未知' : '无法连接远端');
      return `
        <div class="vu-remote-card${selected ? ' is-selected' : ''}" data-remote-card="${esc(remote.name)}">
          <div class="vu-remote-top">
            <span class="vu-remote-name">${esc(remote.name)}</span>
            <span class="vu-remote-branch">${esc(remote.branch || overview.local?.branch || '')}</span>
            ${tag(meta.text, meta.tone)}
          </div>
          <div class="vu-remote-url">${esc(remote.url || '')}</div>
          <div class="vu-remote-meta">
            <span>${commitLine}</span>
            <span>· ${esc(fmtTime(remote.checkedAt))}</span>
          </div>
          ${remote.error ? `<div class="vu-remote-error">${esc(remote.error)}</div>` : ''}
          <div class="vu-remote-actions">
            <button type="button" class="link-btn vu-btn vu-btn-secondary vu-btn-small" data-action="preview" data-remote="${esc(remote.name)}"${busy ? ' disabled' : ''}>
              ${state.busyPreview && selected ? '<span class="vu-spinner"></span> 拉取预览中...' : '拉取并预览'}
            </button>
          </div>
        </div>`;
    }).join('');
  }

  function renderRestartCard() {
    const overview = state.overview || {};
    const restart = overview.restart || {};
    const badge = $('vu-restart-badge');
    const body = $('vu-restart-body');
    if (!body) return;
    const pm2 = restart.available === true;
    const taskRunning = state.task?.status === 'running';
    if (badge) {
      badge.className = `tag vu-tag ${pm2 ? 'vu-tone-ok' : 'vu-tone-warn'}`;
      badge.textContent = pm2 ? 'pm2 托管' : '需手动重启';
    }
    const button = pm2
      ? `<button id="vu-restart-btn" type="button" class="link-btn vu-btn vu-btn-secondary" data-action="restart"${state.readOnly || taskRunning || state.restarting ? ' disabled' : ''}>${state.restarting ? '<span class="vu-spinner"></span> 正在重启...' : '重启进程'}</button>`
      : '';
    body.innerHTML = `
      <p class="vu-restart-note">${esc(restart.message || '检查进程托管方式...')}</p>
      ${state.readOnly ? '<p class="vu-restart-note">当前控制台为只读模式，无法重启进程。</p>' : ''}
      ${taskRunning ? '<p class="vu-restart-note">更新任务执行中，完成后才可重启。</p>' : ''}
      ${button}`;
  }

  function renderPreview() {
    const section = $('vu-preview-section');
    const body = $('vu-preview-body');
    const title = $('vu-preview-title');
    const subtitle = $('vu-preview-subtitle');
    const badge = $('vu-preview-badge');
    if (!section || !body) return;
    const preview = state.preview;
    if (!preview) {
      section.classList.add('hidden');
      body.innerHTML = '';
      return;
    }
    section.classList.remove('hidden');
    const meta = relationMeta(preview.state);
    if (title) title.textContent = `更新预览 · ${preview.remote?.name || ''} / ${preview.branch || ''}`;
    if (subtitle) {
      subtitle.textContent = `本地 ${preview.localShort || '—'} → 远端 ${preview.remoteShort || '—'} · 检查于 ${fmtTime(preview.checkedAt)}`;
    }
    if (badge) {
      badge.className = `tag vu-tag${meta.tone ? ` vu-tone-${meta.tone}` : ''}`;
      badge.textContent = meta.text;
    }

    let bannerClass = 'is-warn';
    let bannerIcon = '⚡';
    let bannerTitle = '';
    let bannerDesc = '';
    if (preview.state === 'behind') {
      bannerClass = 'is-ok';
      bannerIcon = '✓';
      bannerTitle = `可安全更新：远端有 ${Number(preview.commitCount || 0)} 个新提交`;
      bannerDesc = `涉及 ${Number(preview.fileCount || 0)} 个文件变更，可通过 fast-forward 直接更新到 ${shortHash(preview.remoteHash)}。`;
    } else if (preview.state === 'up_to_date') {
      bannerClass = 'is-ok';
      bannerIcon = '✓';
      bannerTitle = '已是最新版本';
      bannerDesc = '当前分支与远端提交完全一致，无需更新。';
    } else if (preview.state === 'local_ahead') {
      bannerClass = 'is-warn';
      bannerIcon = '↑';
      bannerTitle = '本地版本领先远端';
      bannerDesc = '本地存在尚未推送的新提交，无需从该远端更新。';
    } else if (preview.state === 'diverged') {
      bannerClass = 'is-error';
      bannerIcon = '!';
      bannerTitle = '本地与远端已分叉';
      bannerDesc = '无法通过 fast-forward 安全更新，请手动 rebase / merge 处理后再试。';
    } else {
      bannerClass = 'is-warn';
      bannerIcon = '?';
      bannerTitle = '无法确定更新关系';
      bannerDesc = '请重新检查或选择其他远端。';
    }

    const collisionCount = preview.collisions?.all?.length || 0;
    const flags = [
      preview.requiresRestart
        ? '<span class="vu-flag is-warn">包含后端/业务代码改动，需重启进程生效</span>'
        : '<span class="vu-flag is-ok">仅前端静态/文档变更，无需重启进程</span>',
      preview.requiresDependencyInstall
        ? '<span class="vu-flag is-warn">依赖清单变更，更新后需安装依赖</span>'
        : '<span class="vu-flag is-ok">依赖清单无变化</span>',
      collisionCount > 0
        ? `<span class="vu-flag is-warn">${collisionCount} 个本地改动与远端冲突，将自动备份</span>`
        : '<span class="vu-flag is-ok">无冲突本地改动</span>',
    ];
    if (preview.dirty && (preview.dirty.trackedCount || preview.dirty.untrackedCount)) {
      flags.push(`<span class="vu-flag is-info">本地改动：${Number(preview.dirty.trackedCount || 0)} 已跟踪 / ${Number(preview.dirty.untrackedCount || 0)} 未跟踪</span>`);
    }

    const commits = Array.isArray(preview.commits) ? preview.commits : [];
    const commitsHtml = commits.length
      ? commits.map(commit => `
          <div class="vu-commit">
            <span class="vu-commit-hash">${esc(shortHash(commit.hash || commit.shortHash))}</span>
            <span class="vu-commit-subject">${esc(commit.subject || '')}</span>
            <span class="vu-commit-meta">${esc(commit.author || '')} · ${esc(fmtTime(commit.date))}</span>
          </div>`).join('')
      : '<div class="vu-empty">没有需要拉取的新提交。</div>';
    const files = Array.isArray(preview.files) ? preview.files : [];
    const filesHtml = files.length
      ? files.map(renderFileRow).join('')
      : '<div class="vu-empty">没有文件变更。</div>';

    const trackedCollisions = preview.collisions?.tracked || [];
    const untrackedCollisions = preview.collisions?.untracked || [];
    const collisionsHtml = collisionCount > 0
      ? `<div class="vu-collisions">
          <div class="vu-collision-box${trackedCollisions.length ? '' : ' is-empty'}">
            <div class="vu-collision-title">已跟踪文件冲突（${trackedCollisions.length}）</div>
            <div class="vu-collision-note">更新前会把当前内容原样备份到插件目录外，再还原这些文件以完成 ff-only。</div>
            <div class="vu-dirty-list" style="max-height:140px;padding:0">
              ${trackedCollisions.map(item => renderFileRow({ status: item.status, path: item.path })).join('') || '<span class="vu-muted">无</span>'}
            </div>
          </div>
          <div class="vu-collision-box${untrackedCollisions.length ? '' : ' is-empty'}">
            <div class="vu-collision-title">未跟踪文件冲突（${untrackedCollisions.length}）</div>
            <div class="vu-collision-note">更新前会把这些未跟踪文件移动到备份目录的 untracked/ 下，不会删除。</div>
            <div class="vu-dirty-list" style="max-height:140px;padding:0">
              ${untrackedCollisions.map(path => renderFileRow({ status: '??', path })).join('') || '<span class="vu-muted">无</span>'}
            </div>
          </div>
        </div>`
      : '<div class="vu-muted" style="margin-top:10px">本地没有与本次远端变更冲突的文件，无需备份。</div>';

    const warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
    const warningsHtml = warnings.length
      ? `<ul class="vu-warning-list">${warnings.map(item => `<li>${esc(item)}</li>`).join('')}</ul>`
      : '';

    const taskRunning = state.task?.status === 'running';
    const canApply = preview.canApply === true;
    const applyDisabled = state.readOnly || state.busyApply || taskRunning;
    let actionHtml = '';
    if (canApply) {
      const label = collisionCount > 0
        ? `备份 ${collisionCount} 个冲突改动并安全更新`
        : `安全更新到 ${preview.remoteShort || '远端最新'}`;
      actionHtml = `
        <div class="vu-preview-actions">
          <span class="vu-muted">${state.readOnly ? '当前控制台为只读模式，无法执行更新。' : `仅执行 fast-forward；${collisionCount > 0 ? '冲突改动会先备份，未冲突改动保留。' : '不会改动未提交的其他文件。'}`}</span>
          <button id="vu-apply-btn" type="button" class="link-btn vu-btn vu-btn-primary" data-action="apply"${applyDisabled ? ' disabled' : ''}>
            ${state.busyApply ? '<span class="vu-spinner"></span> 正在提交更新...' : esc(label)}
          </button>
        </div>`;
    }

    body.innerHTML = `
      <div class="vu-preview-banner ${bannerClass}">
        <span class="vu-banner-icon">${bannerIcon}</span>
        <div class="vu-banner-body">
          <span class="vu-banner-title">${esc(bannerTitle)}</span>
          <span class="vu-banner-desc">${esc(bannerDesc)}</span>
        </div>
      </div>
      <div class="vu-flags">${flags.join('')}</div>
      <div class="vu-preview-columns">
        <div class="vu-block">
          <div class="vu-block-head"><span>远端新提交</span><span>${Number(preview.commitCount || 0)} 个</span></div>
          <div class="vu-block-body"><div class="vu-commit-list">${commitsHtml}</div></div>
        </div>
        <div class="vu-block">
          <div class="vu-block-head"><span>变更文件</span><span>${Number(preview.fileCount || 0)} 个${preview.shortStat?.insertions || preview.shortStat?.deletions ? ` · +${Number(preview.shortStat.insertions || 0)} -${Number(preview.shortStat.deletions || 0)}` : ''}</span></div>
          <div class="vu-block-body"><div class="vu-change-list">${filesHtml}</div></div>
        </div>
      </div>
      ${collisionsHtml}
      ${warningsHtml}
      ${actionHtml}`;
  }

  function computeStageForProgress(job = {}) {
    if (job.status === 'success') return 'done';
    if (job.stage && STAGE_PROGRESS[job.stage]) return job.stage;
    const events = Array.isArray(job.events) ? job.events : [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (STAGE_PROGRESS[events[i].stage]) return events[i].stage;
    }
    return 'prepare';
  }

  function notificationText(job = {}) {
    const notification = job?.notification;
    if (!notification || typeof notification !== 'object') return '';
    const map = {
      pending: '正在发送主人通知...',
      sent: '已发送主人通知（QQ / 微信桥可用通道）',
      queued: '主人通知已排队（Bot 未就绪时自动重试）',
      failed: '主人通知发送失败',
      skipped: '无需发送更新通知',
      disabled: '未配置主人通知通道',
    };
    return map[notification.status] || '';
  }

  function renderTaskResult(job = {}) {
    const result = job.result || null;
    if (job.status === 'failed') {
      const lines = [];
      if (job.code) lines.push(`错误代码：${job.code}`);
      if (job.error) lines.push(job.error);
      if (result?.backupDir) lines.push(`备份目录：${result.backupDir}`);
      if (Array.isArray(result?.rollbackRestored) && result.rollbackRestored.length) {
        lines.push(`已恢复冲突本地改动：${result.rollbackRestored.join('、')}`);
      }
      const notifyLine = notificationText(job);
      if (notifyLine) lines.push(`通知：${notifyLine}`);
      return `
        <div class="vu-task-result is-error">
          <div class="vu-result-title">更新失败</div>
          <div class="vu-result-grid">${lines.map(line => `<div class="vu-result-line">${esc(line)}</div>`).join('')}</div>
        </div>`;
    }
    if (!result) {
      return job.status === 'running'
        ? '<div class="vu-task-result"><div class="vu-result-title">更新执行中，正在按阶段推进...</div><div class="vu-result-line">请保持页面打开；任务状态会持久化，刷新页面后仍可继续查看。</div></div>'
        : '';
    }
    if (result.updated === false || result.alreadyUpToDate) {
      return `
        <div class="vu-task-result is-success">
          <div class="vu-result-title">当前已是最新版本，无需更新</div>
          <div class="vu-result-line">远端 ${esc(result.remote?.name || '')} / ${esc(result.branch || '')} 与本地提交一致（${esc(shortHash(result.toHash || result.fromHash))}）。</div>
        </div>`;
    }
    const lines = [
      `远端：${result.remote?.name || ''} · 分支 ${result.branch || ''}`,
      `提交：${shortHash(result.fromHash)} → ${shortHash(result.toHash)} · ${Number(result.commitCount || 0)} 个提交 · ${Number(result.filesChanged || 0)} 个文件`,
      result.requiresRestart
        ? '生效方式：包含后端代码改动，需要重启 Yunzai 进程后生效。'
        : '生效方式：仅前端静态/文档变更，刷新页面即可生效。',
    ];
    if (result.requiresDependencyInstall) {
      lines.push('依赖清单（package.json / lockfile）有变化，请先执行依赖安装再重启。');
    }
    if (result.backupDir) {
      lines.push(`备份目录：${result.backupDir}（可在「更新备份」页预览并恢复冲突改动）`);
    }
    const notifyLine = notificationText(job);
    if (notifyLine) lines.push(`通知：${notifyLine}`);
    const tracked = Array.isArray(result.trackedBackups) ? result.trackedBackups : [];
    const untracked = Array.isArray(result.untrackedBackups) ? result.untrackedBackups : [];
    const backupList = [
      ...tracked.map(item => `tracked/${item.path}${item.existed ? '（已备份工作区内容）' : '（原本不存在）'}`),
      ...untracked.map(item => `untracked/${item.path}${item.existed ? '（已移出工作区）' : '（原本不存在）'}`),
    ];
    const backupHtml = backupList.length
      ? `<div class="vu-result-line">冲突文件备份明细：</div>
         <div class="vu-result-list">${backupList.map(line => `<div class="vu-file-path">${esc(line)}</div>`).join('')}</div>`
      : '';
    const restart = state.overview?.restart || {};
    const taskRunning = state.task?.status === 'running';
    let actionHtml = '';
    if (result.requiresRestart && job.status === 'success') {
      actionHtml = restart.available === true
        ? `<div class="vu-task-actions">
             <button type="button" class="link-btn vu-btn vu-btn-primary" data-action="restart"${state.readOnly || taskRunning || state.restarting ? ' disabled' : ''}>${state.restarting ? '<span class="vu-spinner"></span> 正在重启...' : '立即重启进程'}</button>
             ${state.readOnly ? '<span class="vu-muted">只读模式下请手动重启。</span>' : ''}
           </div>`
        : '<div class="vu-task-actions"><span class="vu-muted">当前不是 pm2 托管，请手动重启 Yunzai 进程并刷新页面。</span></div>';
    }
    return `
      <div class="vu-task-result is-success">
        <div class="vu-result-title">安全更新完成</div>
        <div class="vu-result-grid">${lines.map(line => `<div class="vu-result-line">${esc(line)}</div>`).join('')}</div>
        ${backupHtml}
        ${actionHtml}
      </div>`;
  }

  function renderTask() {
    const section = $('vu-task-section');
    const body = $('vu-task-body');
    const subtitle = $('vu-task-subtitle');
    const badge = $('vu-task-badge');
    if (!section || !body) return;
    const job = state.task;
    if (!job) {
      section.classList.add('hidden');
      body.innerHTML = '';
      return;
    }
    section.classList.remove('hidden');
    const running = job.status === 'running';
    const failed = job.status === 'failed';
    const success = job.status === 'success';
    if (subtitle) {
      subtitle.textContent = `任务 ${job.id || ''} · 开始于 ${fmtTime(job.createdAt)}${job.finishedAtMs ? ` · 结束于 ${fmtTime(job.finishedAtMs)}` : ''}`;
    }
    if (badge) {
      badge.className = `tag vu-tag ${running ? 'vu-tone-info' : (success ? 'vu-tone-ok' : 'vu-tone-error')}`;
      badge.innerHTML = running ? '<span class="vu-spinner"></span> 执行中' : (success ? '成功' : (job.stage === 'interrupted' ? '已中断' : '失败'));
    }
    const stage = computeStageForProgress(job);
    const percent = job.status === 'success' ? 100 : Number(STAGE_PROGRESS[stage] || 12);
    const events = Array.isArray(job.events) ? job.events.slice(-30) : [];
    const eventsHtml = events.length
      ? `<div class="vu-events">${events.map(event => `
          <div class="vu-event${event.level === 'error' ? ' is-error' : ''}">
            <span class="vu-event-time">${esc(fmtTime(event.time).split(' ').pop() || '')}</span>
            <span class="vu-event-stage">${esc(STAGE_LABELS[event.stage] || event.stage || '')}</span>
            <span class="vu-event-message">${esc(event.message || '')}</span>
          </div>`).join('')}</div>`
      : '';
    body.innerHTML = `
      <div class="vu-task-progress">
        <div class="vu-progress-track"><div class="vu-progress-fill${failed ? ' is-failed' : (success ? ' is-done' : '')}" style="width:${percent}%"></div></div>
      </div>
      ${eventsHtml}
      ${renderTaskResult(job)}`;
  }

  function renderAll() {
    renderLocalCard();
    renderRemotes();
    renderRestartCard();
    renderPreview();
    renderTask();
  }

  function stopTaskPolling() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function startTaskPolling() {
    stopTaskPolling();
    const tick = async () => {
      try {
        const data = await getFetchJson()('/api/plugin-update/task');
        if (data?.job) {
          const previous = state.task?.status;
          state.task = data.job;
          renderAll();
          if (data.job.status === 'running') {
            state.pollTimer = setTimeout(tick, 1200);
            return;
          }
          if (previous === 'running') {
            if (data.job.status === 'success') {
              toast(data.job.result?.alreadyUpToDate ? '当前已是最新版本' : '安全更新完成');
            } else {
              toast(`更新失败：${data.job.error || data.job.code || '未知错误'}`);
            }
            await loadOverview({ silent: true });
          }
          return;
        }
      } catch (error) {
        // 轮询失败时继续重试，直到任务结束或页面关闭
        state.pollTimer = setTimeout(tick, 2000);
      }
    };
    state.pollTimer = setTimeout(tick, 600);
  }

  async function loadOverview(options = {}) {
    if (state.loadingOverview) return;
    state.loadingOverview = true;
    const refreshBtn = $('vu-refresh-btn');
    const silent = options.silent === true;
    if (refreshBtn && !silent) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = '检查中...';
    }
    try {
      showTopAlert('');
      const data = await getFetchJson()(`/api/plugin-update/overview${options.refresh ? '?refresh=1' : ''}`);
      if (!data || data.success === false) {
        throw new Error(data?.error || '获取版本状态失败');
      }
      state.overview = data;
      const remotes = Array.isArray(data.remotes) ? data.remotes : [];
      if (!state.selectedRemote || !remotes.some(item => item.name === state.selectedRemote)) {
        state.selectedRemote = remotes[0]?.name || '';
      }
      if (data.task) {
        state.task = data.task;
        if (data.task.status === 'running') startTaskPolling();
      }
      renderAll();
      if (data.task?.status === 'running' && !state.pollTimer) startTaskPolling();
    } catch (error) {
      showTopAlert(`加载仓库状态失败：${error?.message || error}`);
    } finally {
      state.loadingOverview = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = '重新检查';
      }
    }
  }

  async function runPreview(remoteName) {
    if (state.busyPreview || state.busyApply || state.task?.status === 'running') return;
    const remote = String(remoteName || state.selectedRemote || '').trim();
    if (!remote) {
      toast('没有可预览的远端');
      return;
    }
    state.selectedRemote = remote;
    state.busyPreview = true;
    state.preview = null;
    renderRemotes();
    renderPreview();
    toast(`正在拉取 ${remote} 分支信息并生成预览...`);
    try {
      const data = await getPostJson()('/api/plugin-update/preview', { remote });
      state.preview = data;
      renderAll();
    } catch (error) {
      toast(`预览失败：${error?.message || error}`);
      showTopAlert(`预览 ${remote} 失败：${error?.message || error}`);
    } finally {
      state.busyPreview = false;
      renderAll();
    }
  }

  async function runApply() {
    if (state.busyApply || state.busyPreview || state.readOnly) return;
    const preview = state.preview;
    if (!preview?.canApply) return;
    const remote = preview.remote?.name || state.selectedRemote;
    const collisionCount = preview.collisions?.all?.length || 0;
    const message = [
      `即将从 ${remote} 更新 ${preview.branch || ''} 分支：${preview.localShort || '—'} → ${preview.remoteShort || '—'}。`,
      '约束：仅执行 fast-forward，不会执行 reset --hard 或 clean -f。',
      collisionCount > 0
        ? `冲突处理：先把 ${collisionCount} 个冲突的本地改动备份到插件目录外的备份目录，再还原这些文件；未冲突的本地改动会原样保留。`
        : '冲突处理：没有冲突的本地改动，无需备份。',
      preview.requiresRestart
        ? '生效方式：更新包含后端/业务代码，完成后需要重启 Yunzai 进程。'
        : '生效方式：仅前端静态/文档变更，完成后刷新页面即可生效。',
      '任务会在后台执行并持久化进度，请不要重复提交。',
    ].join('\n');
    let confirmed = false;
    try {
      confirmed = await window.webConsoleConfirm(message, {
        title: '确认安全更新',
        confirmText: '开始安全更新',
        cancelText: '取消',
      });
    } catch {
      confirmed = false;
    }
    if (!confirmed) return;
    state.busyApply = true;
    renderPreview();
    try {
      const data = await getPostJson()('/api/plugin-update/apply', { remote, confirmed: true });
      if (data?.job) {
        state.task = data.job;
        renderAll();
        startTaskPolling();
      } else {
        toast('更新任务已提交');
      }
    } catch (error) {
      toast(`提交更新失败：${error?.message || error}`);
      showTopAlert(`提交更新失败：${error?.message || error}`);
    } finally {
      state.busyApply = false;
      renderAll();
    }
  }

  function stopRestartPolling() {
    if (state.restartPollTimer) {
      clearTimeout(state.restartPollTimer);
      state.restartPollTimer = null;
    }
  }

  async function pollRestartHealth(attempt = 0) {
    if (attempt > 20) {
      state.restarting = false;
      renderAll();
      toast('重启后等待超时，请手动刷新页面确认服务是否恢复');
      return;
    }
    try {
      const res = await fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' });
      if (res.ok) {
        toast('进程已重启，正在刷新页面...');
        setTimeout(() => window.location.reload(), 500);
        return;
      }
    } catch {
      // 进程退出期间连接失败属于预期情况
    }
    state.restartPollTimer = setTimeout(() => pollRestartHealth(attempt + 1), 2000);
  }

  async function runRestart() {
    if (state.readOnly || state.restarting || state.task?.status === 'running') return;
    let confirmed = false;
    try {
      confirmed = await window.webConsoleConfirm(
        '即将重启 Yunzai 进程（灵晶插件随宿主一起重启）。\n'
        + '当前进程由 pm2 托管，确认后约 2.5 秒退出并由 pm2 自动拉起；页面会短暂断连，随后自动刷新。',
        { title: '确认重启进程', confirmText: '立即重启', cancelText: '取消' },
      );
    } catch {
      confirmed = false;
    }
    if (!confirmed) return;
    state.restarting = true;
    renderAll();
    try {
      const data = await getPostJson()('/api/plugin-update/restart', { confirmed: true });
      toast(data?.message || '已安排重启');
      stopRestartPolling();
      state.restartPollTimer = setTimeout(() => pollRestartHealth(0), 1200);
    } catch (error) {
      state.restarting = false;
      renderAll();
      const message = error?.message || String(error);
      if (window.webConsoleAlert) {
        window.webConsoleAlert?.(`重启失败：${message}`, { title: '无法自动重启' });
      } else {
        toast(`重启失败：${message}`);
      }
    }
  }

  function bind() {
    $('vu-refresh-btn')?.addEventListener('click', () => {
      loadOverview({ refresh: true }).catch(() => {});
    });
    $('vu-remotes')?.addEventListener('click', event => {
      const button = event.target.closest?.('[data-action="preview"]');
      if (!button) return;
      runPreview(button.getAttribute('data-remote') || '').catch(() => {});
    });
    $('vu-preview-body')?.addEventListener('click', event => {
      const button = event.target.closest?.('[data-action="apply"]');
      if (!button) return;
      runApply().catch(() => {});
    });
    $('vu-task-body')?.addEventListener('click', event => {
      const button = event.target.closest?.('[data-action="restart"]');
      if (!button) return;
      runRestart().catch(() => {});
    });
    $('vu-restart-body')?.addEventListener('click', event => {
      const button = event.target.closest?.('[data-action="restart"]');
      if (!button) return;
      runRestart().catch(() => {});
    });
  }

  async function init() {
    bind();
    try {
      const auth = await fetch('/api/auth/status', { cache: 'no-store', credentials: 'same-origin' }).then(r => r.json());
      state.readOnly = auth?.readOnly === true;
    } catch {
      state.readOnly = false;
    }
    await loadOverview({ refresh: false });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      init().catch(() => {});
    });
  } else {
    init().catch(() => {});
  }
})();
