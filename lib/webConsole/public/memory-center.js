(function () {
  const request = window.CrystelfRequest || {};
  const ui = window.CrystelfUi || {};
  const fetchJson = request.fetchJson;
  const postJson = request.postJson;
  const alertConsole = window.webConsoleAlert || (message => console.warn('[memory-center]', message));
  const confirmConsole = window.webConsoleConfirm || (async () => false);

  const state = {
    payload: null,
    tab: 'memories',
    editingId: null,
    previewArtifactId: null,
    artifactFilter: '',
    distill: null,
    loading: false,
    page: 1,
    pageSize: 30,
  };

  function escapeHtml(value) {
    if (typeof ui.escapeHtml === 'function') return ui.escapeHtml(value);
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getElement(id) {
    return document.getElementById(id);
  }

  function formatTime(value) {
    if (!value) return '暂无';
    const time = new Date(value);
    if (Number.isNaN(time.getTime())) return String(value);
    return `${String(time.getMonth() + 1).padStart(2, '0')}/${String(time.getDate()).padStart(2, '0')} ${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
  }

  function formatNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toLocaleString('zh-CN') : '0';
  }

  function renderEmpty(title, detail = '') {
    return `<div class="empty-state"><strong>${escapeHtml(title)}</strong><div class="setting-help">${escapeHtml(detail)}</div></div>`;
  }

  const KIND_LABELS = {
    fact: '事实',
    preference: '偏好',
    event: '事件',
    relationship: '关系',
    skill: '技能',
    knowledge: '知识',
  };
  const SOURCE_LABELS = {
    distiller: '自动提炼',
    distill: '手动提炼',
    manual: '手动添加',
    marker: '对话记忆',
    'knowledge-import': '旧知识导入',
  };

  function kindLabel(kind) {
    return KIND_LABELS[kind] || kind || '未知';
  }

  function sourceLabel(source) {
    return SOURCE_LABELS[source] || source || '未知';
  }

  function buildQuery() {
    const params = new URLSearchParams();
    const sessionId = getElement('memory-filter-session').value.trim();
    const userId = getElement('memory-filter-user').value.trim();
    const query = getElement('memory-filter-query').value.trim();
    const kind = getElement('memory-filter-kind').value;
    const source = getElement('memory-filter-source').value;
    const includeDisabled = getElement('memory-filter-disabled').checked;
    if (sessionId) params.set('sessionId', sessionId);
    if (userId) params.set('userId', userId);
    if (query) params.set('query', query);
    if (kind) params.set('kind', kind);
    if (source) params.set('source', source);
    if (includeDisabled) params.set('includeDisabled', '1');
    return params.toString();
  }

  function getActiveFilterList() {
    const items = [];
    const session = getElement('memory-filter-session').value.trim();
    const user = getElement('memory-filter-user').value.trim();
    const query = getElement('memory-filter-query').value.trim();
    const kind = getElement('memory-filter-kind').value;
    const source = getElement('memory-filter-source').value;
    if (session) items.push({ key: 'session', label: `会话 ${session}` });
    if (user) items.push({ key: 'user', label: `用户 ${user}` });
    if (query) items.push({ key: 'query', label: `关键词「${query}」` });
    if (kind) items.push({ key: 'kind', label: `类型：${kindLabel(kind)}` });
    if (source) items.push({ key: 'source', label: `来源：${sourceLabel(source)}` });
    return items;
  }

  let refreshTimer = null;
  function scheduleRefresh(delay = 350) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      state.page = 1;
      refresh({ quiet: true });
    }, delay);
  }

  async function refresh(options = {}) {
    if (state.loading) return;
    state.loading = true;
    const status = getElement('refresh-status');
    if (status && !options.quiet) status.textContent = '正在刷新...';
    try {
      const query = buildQuery();
      const payload = await fetchJson(`/api/memory-library${query ? `?${query}` : ''}`);
      if (!payload?.success) throw new Error(payload?.error || '读取记忆数据失败');
      state.payload = payload;
      renderAll();
      if (status) status.textContent = `已更新 ${formatTime(new Date())}`;
    } catch (error) {
      if (status) status.textContent = `刷新失败：${error.message}`;
      if (!options.quiet) await alertConsole(`读取记忆数据失败：${error.message}`);
    } finally {
      state.loading = false;
    }
  }

  function renderAll() {
    renderPageMeta();
    renderStats();
    renderApplied();
    renderSessions();
    renderMemories();
    renderArtifacts();
    renderActiveFilters();
  }

  function renderPageMeta() {
    const payload = state.payload;
    const meta = getElement('page-meta');
    if (!meta || !payload) return;
    const memoryCount = payload.items?.length || 0;
    const artifactCount = payload.artifacts?.length || 0;
    meta.textContent = `共 ${formatNumber(payload.stats?.total || 0)} 条记忆（筛选出 ${formatNumber(memoryCount)} 条）· ${formatNumber(artifactCount)} 个人设/技能产物`;
  }

  function renderStats() {
    const container = getElement('memory-stats');
    const strip = getElement('mc-kind-strip');
    if (!container || !state.payload) return;
    const stats = state.payload.stats || {};
    const byKind = stats.byKind || {};
    const bySource = stats.bySource || {};
    const filteredCount = state.payload.items?.length || 0;
    const hasFilter = getActiveFilterList().length > 0;
    const disabledChecked = getElement('memory-filter-disabled').checked;
    const artifactCount = state.payload.artifacts?.length || 0;

    const cards = [
      { key: 'total', label: '记忆总数', value: stats.total || 0, sub: `当前筛选出 ${formatNumber(filteredCount)} 条`, active: !hasFilter },
      { key: 'disabled', label: '已停用记忆', value: stats.disabled || 0, sub: disabledChecked ? '当前已包含在列表中' : '点击在列表中包含已停用', active: disabledChecked },
      { key: 'distiller', label: '自动提炼', value: bySource.distiller || 0, sub: `对话记忆 ${formatNumber(bySource.marker || 0)} 条`, active: false },
      { key: 'artifacts', label: '人设与技能产物', value: artifactCount, sub: '点击查看产物列表', active: state.tab === 'artifacts' },
    ];
    container.innerHTML = cards.map(card => `
      <div class="memory-stat-card ${card.active ? 'is-active' : ''}" role="button" tabindex="0" data-stat-key="${card.key}" title="点击查看">
        <span>${escapeHtml(card.label)}</span>
        <strong>${formatNumber(card.value)}</strong>
        <span class="mc-stat-arrow" aria-hidden="true">›</span>
        <small>${escapeHtml(card.sub)}</small>
      </div>
    `).join('');

    if (strip) {
      const currentKind = getElement('memory-filter-kind').value;
      const kinds = [
        { value: 'fact', label: '事实' },
        { value: 'preference', label: '偏好' },
        { value: 'event', label: '事件' },
        { value: 'knowledge', label: '知识' },
        { value: 'relationship', label: '关系' },
      ];
      strip.innerHTML = `<span class="mc-applied-label">按类型：</span>` + kinds.map(k => {
        const active = currentKind === k.value;
        return `<button type="button" class="mc-kind-chip ${active ? 'is-active' : ''}" data-kind-chip="${k.value}" aria-pressed="${active}">${k.label}<span class="mc-chip-count">${formatNumber(byKind[k.value] || 0)}</span></button>`;
      }).join('');
    }
  }

  function renderApplied() {
    const container = getElement('applied-state');
    if (!container || !state.payload) return;
    const applied = state.payload.applied || {};
    const persona = applied.persona || {};
    const zcode = applied.zcodeInstructions || {};
    container.innerHTML = `
      <span class="mc-applied-label">当前生效</span>
      <span class="memory-applied-chip ${persona.name ? 'is-on' : ''}" title="${escapeHtml(persona.preview || '尚未应用人设卡')}">人设：${escapeHtml(persona.name || '未应用')}</span>
      <span class="memory-applied-chip ${zcode.length ? 'is-on' : ''}" title="${escapeHtml(zcode.preview || '尚未应用 ZCode 指令')}">ZCode 指令：${zcode.length ? `${formatNumber(zcode.length)} 字` : '未应用'}</span>
    `;
  }

  function renderSessions() {
    const list = getElement('memory-session-list');
    if (!list || !state.payload) return;
    const sessions = state.payload.sessions || [];
    list.innerHTML = sessions.map(session => {
      const label = session.type === 'private' ? '私聊' : '群聊';
      return `<option value="${escapeHtml(session.id)}">${escapeHtml(`${session.id}（${label} ${session.targetId || ''}）`)}</option>`;
    }).join('');
  }

  function renderActiveFilters() {
    const box = getElement('mc-active-filters');
    if (!box) return;
    const list = getActiveFilterList();
    box.classList.toggle('hidden', list.length === 0);
    box.innerHTML = list.length > 0
      ? list.map(item => `<span class="mc-active-tag">${escapeHtml(item.label)}<button type="button" data-clear-filter="${item.key}" aria-label="移除此筛选">×</button></span>`).join('')
      : '';
    renderStats();
  }

  function starRating(importance) {
    const n = Math.min(5, Math.max(1, Number(importance) || 3));
    return `<span class="mc-star-rating" title="重要度 ${n}/5">${'★'.repeat(n)}<span class="is-dim">${'★'.repeat(5 - n)}</span></span>`;
  }

  function buildPageNumbers(current, totalPages) {
    const pages = [];
    let start = Math.max(1, current - 2);
    let end = Math.min(totalPages, start + 4);
    start = Math.max(1, end - 4);
    if (start > 1) {
      pages.push(1);
      if (start > 2) pages.push('...');
    }
    for (let i = start; i <= end; i += 1) pages.push(i);
    if (end < totalPages) {
      if (end < totalPages - 1) pages.push('...');
      pages.push(totalPages);
    }
    return pages;
  }

  function renderMemoryPagination(total) {
    const container = getElement('mc-pagination');
    if (!container) return;
    const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
    if (totalPages <= 1) {
      container.innerHTML = '';
      return;
    }
    container.innerHTML = [
      `<span class="artd-pagination-total">共 ${formatNumber(total)} 条</span>`,
      `<button class="artd-page-btn" data-mc-page="prev" ${state.page <= 1 ? 'disabled' : ''} aria-label="上一页">‹</button>`,
      ...buildPageNumbers(state.page, totalPages).map(item => item === '...'
        ? '<span class="artd-page-ellipsis">···</span>'
        : `<button class="artd-page-btn${item === state.page ? ' is-active' : ''}" data-mc-page="${item}">${item}</button>`),
      `<button class="artd-page-btn" data-mc-page="next" ${state.page >= totalPages ? 'disabled' : ''} aria-label="下一页">›</button>`,
    ].join('');
  }

  function renderMemories() {
    const container = getElement('memory-list');
    const meta = getElement('memory-list-meta');
    const tabCount = getElement('mc-tab-mem-count');
    if (!container || !state.payload) return;
    const items = state.payload.items || [];
    if (tabCount) {
      tabCount.classList.toggle('hidden', items.length === 0);
      tabCount.textContent = formatNumber(items.length);
    }

    const totalPages = Math.max(1, Math.ceil(items.length / state.pageSize));
    if (state.page > totalPages) state.page = totalPages;
    const start = (state.page - 1) * state.pageSize;
    const visible = items.slice(start, start + state.pageSize);

    if (meta) {
      meta.textContent = items.length === 0
        ? '没有匹配的记忆'
        : `第 ${start + 1}-${Math.min(start + state.pageSize, items.length)} 条 / 筛选后 ${formatNumber(items.length)} 条（最多拉取 1000 条）`;
    }

    if (items.length === 0) {
      container.innerHTML = renderEmpty('没有匹配的记忆', getActiveFilterList().length ? '当前筛选条件下无结果，可点「重置筛选」恢复。' : '可以在右侧手动添加一条，或去「从聊天提炼」自动生成。');
      renderMemoryPagination(0);
      return;
    }

    container.innerHTML = visible.map(item => `
      <div class="list-item memory-list-item${item.disabled ? ' is-disabled' : ''}${String(state.editingId) === String(item.id) ? ' is-editing' : ''}" data-memory-id="${escapeHtml(item.id)}">
        <div class="memory-list-head">
          <div class="memory-list-content">${escapeHtml(item.content)}</div>
          <div class="mc-list-badges">
            <span class="mc-kind-badge kind-${escapeHtml(item.kind || 'fact')}">${escapeHtml(kindLabel(item.kind))}</span>
            ${item.disabled ? '<span class="mc-disabled-badge">已停用</span>' : ''}
          </div>
        </div>
        <div class="memory-list-meta">
          <span>${escapeHtml(item.sessionId === 'global' ? '全局知识' : (item.sessionId || '未知会话'))}</span>
          <span>${escapeHtml(item.sessionId === 'global' ? '知识条目' : (item.userName ? `${item.userName}（${item.userId || '-'}）` : (item.userId || '群级记忆')))}</span>
          <span>来源：${escapeHtml(sourceLabel(item.source))}</span>
          ${starRating(item.importance)}
          <span title="更新时间">${escapeHtml(formatTime(item.updatedAt || item.createdAt))}</span>
        </div>
        ${(item.tags || []).length ? `<div class="mc-tag-list">${(item.tags || []).map(tag => `<span class="memory-tag">#${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
        <div class="actions">
          <button type="button" data-action="edit-memory" data-memory-id="${escapeHtml(item.id)}">${String(state.editingId) === String(item.id) ? '正在编辑' : '编辑'}</button>
          <button type="button" data-action="toggle-memory" data-memory-id="${escapeHtml(item.id)}">${item.disabled ? '启用' : '停用'}</button>
          <button type="button" class="danger" data-action="delete-memory" data-memory-id="${escapeHtml(item.id)}">删除</button>
        </div>
      </div>
    `).join('');
    renderMemoryPagination(items.length);
  }

  function renderArtifacts() {
    const container = getElement('artifact-list');
    if (!container || !state.payload) return;
    const all = state.payload.artifacts || [];
    const tabCount = getElement('mc-tab-art-count');
    if (tabCount) {
      tabCount.classList.toggle('hidden', all.length === 0);
      tabCount.textContent = formatNumber(all.length);
    }
    document.querySelectorAll('[data-art-filter]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.artFilter === state.artifactFilter);
    });
    const artifacts = state.artifactFilter ? all.filter(a => a.type === state.artifactFilter) : all;
    if (artifacts.length === 0) {
      container.innerHTML = renderEmpty(
        all.length ? '当前分类下没有产物' : '还没有人设或技能产物',
        all.length ? '切换到「全部」查看其它产物。' : '在「从聊天提炼」里生成人设卡或技能，保存后会出现在这里。'
      );
      return;
    }
    container.innerHTML = artifacts.map(artifact => {
      const isPreviewing = String(state.previewArtifactId || '') === String(artifact.id);
      return `
      <div class="list-item memory-list-item memory-artifact-item${isPreviewing ? ' is-active-preview' : ''}" data-artifact-id="${escapeHtml(artifact.id)}">
        <div class="memory-list-head">
          <div>
            <div class="memory-list-content">${escapeHtml(artifact.name || artifact.id)}</div>
            <div class="mc-art-preview-text">${escapeHtml(artifact.preview || '')}</div>
          </div>
          <span class="mc-kind-badge kind-${artifact.type === 'persona' ? 'preference' : 'knowledge'}">${artifact.type === 'persona' ? '人设卡' : '技能'}</span>
        </div>
        <div class="memory-list-meta">
          <span>绑定会话：${escapeHtml(artifact.sessionId || '全局未绑定')}</span>
          <span>更新：${escapeHtml(formatTime(artifact.updatedAt || artifact.createdAt))}</span>
        </div>
        <div class="actions">
          <button type="button" data-action="view-artifact" data-artifact-id="${escapeHtml(artifact.id)}">${isPreviewing ? '查看中' : '查看'}</button>
          <button type="button" data-action="apply-artifact" data-artifact-id="${escapeHtml(artifact.id)}">${artifact.type === 'persona' ? '应用为人设' : '应用为 ZCode 指令'}</button>
          <button type="button" class="danger" data-action="delete-artifact" data-artifact-id="${escapeHtml(artifact.id)}">删除</button>
        </div>
      </div>`;
    }).join('');
  }

  function switchTab(tab, options = {}) {
    const valid = ['memories', 'distill', 'artifacts'];
    const next = valid.includes(tab) ? tab : 'memories';
    state.tab = next;
    document.querySelectorAll('[data-memory-tab]').forEach(button => {
      const active = button.dataset.memoryTab === next;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    valid.forEach(name => {
      const panel = getElement(`memory-tab-${name}`);
      if (!panel) return;
      const hidden = name !== next;
      panel.hidden = hidden;
      panel.classList.toggle('hidden', hidden);
    });

    if (next === 'distill' && !getElement('distill-session').value.trim()) {
      const currentFilter = getElement('memory-filter-session').value.trim();
      const firstSession = state.payload?.sessions?.[0]?.id || '';
      if (currentFilter || firstSession) getElement('distill-session').value = currentFilter || firstSession;
    }

    if (options.updateUrl !== false) {
      try {
        const url = new URL(window.location.href);
        if (next === 'memories') url.searchParams.delete('tab');
        else url.searchParams.set('tab', next);
        history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      } catch {}
    }
  }

  function resetFilters() {
    ['memory-filter-session', 'memory-filter-user', 'memory-filter-query'].forEach(id => {
      getElement(id).value = '';
    });
    getElement('memory-filter-kind').value = '';
    getElement('memory-filter-source').value = '';
    getElement('memory-filter-disabled').checked = false;
    state.page = 1;
    refresh({ quiet: true });
  }

  function resetMemoryForm() {
    state.editingId = null;
    getElement('memory-form-id').value = '';
    getElement('memory-form-session').value = getElement('memory-filter-session').value.trim();
    getElement('memory-form-user').value = '';
    getElement('memory-form-user-name').value = '';
    getElement('memory-form-kind').value = 'fact';
    getElement('memory-form-importance').value = '3';
    getElement('memory-form-tags').value = '';
    getElement('memory-form-content').value = '';
    getElement('memory-form-title').textContent = '添加记忆';
    getElement('memory-form-submit').textContent = '添加记忆';
    updateSessionPlaceholder();
    if (state.payload) renderMemories();
  }

  function updateSessionPlaceholder() {
    const kind = getElement('memory-form-kind').value;
    getElement('memory-form-session').placeholder = kind === 'knowledge'
      ? '留空 = 全局知识（所有会话可检索）'
      : '例如 group:123456';
    const hint = getElement('mc-session-hint');
    if (hint) hint.textContent = kind === 'knowledge' ? '（留空即全局知识）' : '（必填，格式 group:群号）';
  }

  async function importKnowledge() {
    if (!await confirmConsole('把旧知识库（ai.knowledgeBase）导入为全局知识条目？重复内容会自动跳过，旧配置不会被删除。', { title: '导入旧知识库', confirmText: '导入' })) return;
    const button = getElement('knowledge-import-btn');
    button.disabled = true;
    try {
      const result = await postJson('/api/memory-library/knowledge/import', {});
      const detail = result.total === 0
        ? (result.message || '旧知识库为空。')
        : `新增 ${formatNumber(result.imported || 0)} 条，跳过重复 ${formatNumber(result.skipped || 0)} 条（共 ${formatNumber(result.total || 0)} 条）。`;
      await alertConsole(`导入完成：${detail}`);
      if ((result.imported || 0) > 0) {
        getElement('memory-filter-kind').value = 'knowledge';
        getElement('memory-filter-disabled').checked = false;
        state.page = 1;
        await refresh({ quiet: true });
      }
    } catch (error) {
      await alertConsole(`导入失败：${error.message}`);
    } finally {
      button.disabled = false;
    }
  }

  function startEditMemory(id) {
    const item = (state.payload?.items || []).find(memory => String(memory.id) === String(id));
    if (!item) return;
    switchTab('memories');
    state.editingId = item.id;
    getElement('memory-form-id').value = String(item.id);
    getElement('memory-form-session').value = item.sessionId || '';
    getElement('memory-form-user').value = item.userId || '';
    getElement('memory-form-user-name').value = item.userName || '';
    getElement('memory-form-kind').value = item.kind || 'fact';
    getElement('memory-form-importance').value = String(item.importance || 3);
    getElement('memory-form-tags').value = (item.tags || []).join(', ');
    getElement('memory-form-content').value = item.content || '';
    getElement('memory-form-title').textContent = '编辑记忆';
    getElement('memory-form-submit').textContent = '保存修改';
    updateSessionPlaceholder();

    const formPanel = getElement('memory-form-panel');
    if (formPanel) {
      formPanel.open = true;
      formPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    renderMemories();
    setTimeout(() => getElement('memory-form-content')?.focus({ preventScroll: true }), 250);
  }

  async function submitMemory(event) {
    event.preventDefault();
    const id = getElement('memory-form-id').value;
    const payload = {
      sessionId: getElement('memory-form-session').value.trim(),
      userId: getElement('memory-form-user').value.trim(),
      userName: getElement('memory-form-user-name').value.trim(),
      kind: getElement('memory-form-kind').value,
      importance: Number(getElement('memory-form-importance').value || 3),
      tags: getElement('memory-form-tags').value.split(/[,，\s]+/).filter(Boolean),
      content: getElement('memory-form-content').value.trim(),
    };
    if (!payload.content) {
      await alertConsole('记忆内容不能为空。');
      return;
    }
    if (!payload.sessionId && payload.kind !== 'knowledge') {
      await alertConsole('会话不能为空；只有「知识」类型可以留空（默认全局）。');
      getElement('memory-form-session')?.focus();
      return;
    }
    const submitBtn = getElement('memory-form-submit');
    submitBtn.disabled = true;
    try {
      if (id) {
        await postJson('/api/memory-library/memories/update', { id, ...payload });
      } else {
        await postJson('/api/memory-library/memories/add', payload);
      }
      const savedSession = payload.sessionId;
      resetMemoryForm();
      getElement('memory-form-session').value = savedSession;
      await refresh({ quiet: true });
    } catch (error) {
      await alertConsole(`保存记忆失败：${error.message}`);
    } finally {
      submitBtn.disabled = false;
    }
  }

  async function handleMemoryAction(event) {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.memoryId;
    if (!id) return;
    if (action === 'edit-memory') {
      startEditMemory(id);
      return;
    }
    if (action === 'toggle-memory') {
      const item = (state.payload?.items || []).find(memory => String(memory.id) === String(id));
      if (!item) return;
      try {
        await postJson('/api/memory-library/memories/update', { id, disabled: !item.disabled });
        await refresh({ quiet: true });
      } catch (error) {
        await alertConsole(`更新记忆失败：${error.message}`);
      }
      return;
    }
    if (action === 'delete-memory') {
      if (!await confirmConsole('确定删除这条记忆吗？删除后不会再参与聊天检索。', { title: '删除记忆', confirmText: '删除' })) return;
      try {
        await postJson('/api/memory-library/memories/delete', { id });
        if (String(state.editingId) === String(id)) resetMemoryForm();
        await refresh({ quiet: true });
      } catch (error) {
        await alertConsole(`删除记忆失败：${error.message}`);
      }
    }
  }

  function updateDistillTargetVisibility() {
    const type = getElement('distill-type').value;
    const wrap = getElement('mc-distill-target-field');
    const input = getElement('distill-target');
    if (wrap) wrap.classList.toggle('hidden', type === 'memories');
    if (input) {
      input.placeholder = type === 'persona'
        ? '人设对象昵称，留空按群整体风格提炼'
        : '技能方向/名称，例如：群规答疑';
    }
  }

  async function runDistill(event) {
    event.preventDefault();
    const type = getElement('distill-type').value;
    const payload = {
      sessionId: getElement('distill-session').value.trim(),
      type,
      targetName: getElement('distill-target').value.trim(),
      userId: getElement('distill-user').value.trim(),
      limit: Number(getElement('distill-limit').value || 300),
    };
    if (!payload.sessionId) {
      await alertConsole('请先填写要提炼的会话。');
      return;
    }
    const status = getElement('distill-status');
    const submit = getElement('distill-submit');
    submit.disabled = true;
    status.textContent = type === 'memories' ? '正在提炼长期记忆（调用当前 AI，请稍候）...' : `正在提炼${type === 'persona' ? '人设卡' : '技能'}（调用当前 AI，请稍候）...`;
    getElement('distill-output-wrap').classList.add('hidden');
    getElement('distill-memories').classList.add('hidden');
    try {
      const result = await postJson(`/api/memory-library/distill/${type}`, payload);
      if (!result?.success) throw new Error(result?.error || '提炼失败');
      if (type === 'memories') {
        const entries = result.entries || [];
        status.textContent = `提炼完成：${entries.length} 条记忆已写入记忆库。`;
        const container = getElement('distill-memories');
        container.classList.remove('hidden');
        container.innerHTML = entries.length
          ? entries.map(entry => `
            <div class="memory-list-item">
              <div class="memory-list-head">
                <div class="memory-list-content">${escapeHtml(entry.content)}</div>
                <span class="mc-kind-badge kind-${escapeHtml(entry.kind || 'fact')}">${escapeHtml(kindLabel(entry.kind))}</span>
              </div>
              <div class="memory-list-meta">
                ${starRating(entry.importance || 3)}
                ${(entry.tags || []).map(tag => `<span class="memory-tag">#${escapeHtml(tag)}</span>`).join('')}
              </div>
            </div>
          `).join('')
          : renderEmpty('没有提炼出长期记忆', '这段聊天可能以寒暄为主，换个范围再试。');
        await refresh({ quiet: true });
      } else {
        const content = String(result.content || '').trim();
        state.distill = {
          type,
          content,
          name: result.suggestedName || (type === 'persona' ? '未命名人设卡' : '未命名技能'),
          sessionId: payload.sessionId,
          userId: payload.userId || '',
          userName: payload.targetName || '',
        };
        status.textContent = '提炼完成，请检查下方 Markdown 内容后点击保存。';
        const wrap = getElement('distill-output-wrap');
        wrap.classList.remove('hidden');
        getElement('distill-artifact-name').value = state.distill.name;
        getElement('distill-output').value = content;
        wrap.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    } catch (error) {
      status.textContent = `提炼失败：${error.message}`;
      await alertConsole(`提炼失败：${error.message}`);
    } finally {
      submit.disabled = false;
    }
  }

  async function saveDistillArtifact() {
    if (!state.distill) {
      await alertConsole('请先提炼内容。');
      return;
    }
    const content = getElement('distill-output').value.trim();
    if (!content) {
      await alertConsole('产物内容不能为空。');
      return;
    }
    if (state.distill.type === 'memories') return;
    const btn = getElement('distill-save-artifact');
    btn.disabled = true;
    try {
      await postJson('/api/memory-library/artifacts/save', {
        type: state.distill.type,
        name: getElement('distill-artifact-name').value.trim() || state.distill.name,
        content,
        sessionId: state.distill.sessionId,
        userId: state.distill.userId,
        userName: state.distill.userName,
      });
      await refresh({ quiet: true });
      switchTab('artifacts');
    } catch (error) {
      await alertConsole(`保存产物失败：${error.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  async function copyDistillOutput(event) {
    const content = getElement('distill-output').value;
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
    } catch {
      getElement('distill-output').select();
      document.execCommand('copy');
    }
    const btn = event?.currentTarget;
    if (btn) {
      const old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = old; }, 1200);
    }
  }

  async function viewArtifact(id) {
    try {
      const result = await postJson('/api/memory-library/artifacts/get', { id });
      if (!result?.artifact) throw new Error('产物不存在');
      const artifact = result.artifact;
      state.previewArtifactId = artifact.id;
      getElement('artifact-preview-panel').classList.remove('hidden');
      getElement('artifact-preview-title').textContent = `${artifact.type === 'persona' ? '人设卡' : '技能'}：${artifact.name}`;
      getElement('artifact-preview-meta').textContent = `会话 ${artifact.sessionId || '未绑定'} · 更新于 ${formatTime(artifact.updatedAt || artifact.createdAt)}`;
      getElement('artifact-preview').textContent = artifact.content || '';
      renderArtifacts();
      getElement('artifact-preview-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      await alertConsole(`读取产物失败：${error.message}`);
    }
  }

  async function applyArtifact(id) {
    const artifact = (state.payload?.artifacts || []).find(item => String(item.id) === String(id));
    if (!artifact) return;
    const label = artifact.type === 'persona' ? '应用为聊天人设卡（只补充语气/习惯，不覆盖基础身份）' : '追加到 ZCode 自定义指令';
    if (!await confirmConsole(`确定把「${artifact.name}」${label}吗？`, { title: '应用产物', confirmText: '应用' })) return;
    try {
      await postJson('/api/memory-library/artifacts/apply', { id });
      await refresh({ quiet: true });
      await alertConsole('已应用。人设卡只补充表达风格，下一轮聊天生效；ZCode 指令会在下一次任务启动时生效。');
    } catch (error) {
      await alertConsole(`应用产物失败：${error.message}`);
    }
  }

  async function deleteArtifact(id) {
    if (!await confirmConsole('确定删除这个产物吗？删除后无法恢复。', { title: '删除产物', confirmText: '删除' })) return;
    try {
      await postJson('/api/memory-library/artifacts/delete', { id });
      if (String(state.previewArtifactId) === String(id)) {
        state.previewArtifactId = null;
        getElement('artifact-preview-panel').classList.add('hidden');
      }
      await refresh({ quiet: true });
    } catch (error) {
      await alertConsole(`删除产物失败：${error.message}`);
    }
  }

  function handleArtifactAction(event) {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const id = target.dataset.artifactId;
    if (!id) return;
    if (target.dataset.action === 'view-artifact') viewArtifact(id);
    if (target.dataset.action === 'apply-artifact') applyArtifact(id);
    if (target.dataset.action === 'delete-artifact') deleteArtifact(id);
  }

  function bindEvents() {
    document.querySelector('.memory-tabs')?.addEventListener('click', event => {
      const btn = event.target.closest('[data-memory-tab]');
      if (btn) switchTab(btn.dataset.memoryTab);
    });

    getElement('refresh-btn').addEventListener('click', () => refresh());
    getElement('memory-filter-btn').addEventListener('click', () => {
      state.page = 1;
      refresh();
    });
    getElement('mc-filter-reset-btn').addEventListener('click', resetFilters);

    // 下拉与复选框即时筛选
    ['memory-filter-kind', 'memory-filter-source', 'memory-filter-disabled'].forEach(id => {
      getElement(id).addEventListener('change', () => {
        state.page = 1;
        refresh({ quiet: true });
      });
    });
    // 文本类输入防抖筛选 + 回车立即筛选
    [['memory-filter-query', 350], ['memory-filter-session', 500], ['memory-filter-user', 500]].forEach(([id, delay]) => {
      const el = getElement(id);
      el.addEventListener('input', () => scheduleRefresh(delay));
      el.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        if (refreshTimer) clearTimeout(refreshTimer);
        state.page = 1;
        refresh({ quiet: true });
      });
    });

    getElement('mc-active-filters').addEventListener('click', event => {
      const btn = event.target.closest('[data-clear-filter]');
      if (!btn) return;
      const key = btn.dataset.clearFilter;
      const map = { session: 'memory-filter-session', user: 'memory-filter-user', query: 'memory-filter-query', kind: 'memory-filter-kind', source: 'memory-filter-source' };
      if (map[key]) getElement(map[key]).value = '';
      state.page = 1;
      refresh({ quiet: true });
    });

    // KPI 统计卡与类型快捷胶囊联动
    const activateStatCard = card => {
      if (!card) return;
      const key = card.dataset.statKey;
      if (key === 'total') {
        resetFilters();
      } else if (key === 'disabled') {
        const cb = getElement('memory-filter-disabled');
        cb.checked = !cb.checked;
        state.page = 1;
        switchTab('memories', { updateUrl: true });
        refresh({ quiet: true });
      } else if (key === 'artifacts') {
        switchTab('artifacts');
      } else {
        getElement('memory-filter-source').value = 'distiller';
        state.page = 1;
        refresh({ quiet: true });
      }
    };
    getElement('memory-stats').addEventListener('click', event => activateStatCard(event.target.closest('[data-stat-key]')));
    getElement('memory-stats').addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const card = event.target.closest('[data-stat-key]');
      if (!card) return;
      event.preventDefault();
      activateStatCard(card);
    });

    getElement('mc-kind-strip').addEventListener('click', event => {
      const chip = event.target.closest('[data-kind-chip]');
      if (!chip) return;
      const kind = chip.dataset.kindChip;
      const select = getElement('memory-filter-kind');
      select.value = select.value === kind ? '' : kind;
      state.page = 1;
      switchTab('memories', { scroll: false });
      refresh({ quiet: true });
    });

    getElement('mc-page-size').addEventListener('change', event => {
      state.pageSize = Number(event.target.value) || 30;
      state.page = 1;
      renderMemories();
    });
    getElement('mc-pagination').addEventListener('click', event => {
      const btn = event.target.closest('[data-mc-page]');
      if (!btn || btn.disabled) return;
      const totalPages = Math.max(1, Math.ceil((state.payload?.items || []).length / state.pageSize));
      const target = btn.dataset.mcPage;
      if (target === 'prev') state.page = Math.max(1, state.page - 1);
      else if (target === 'next') state.page = Math.min(totalPages, state.page + 1);
      else state.page = Math.min(Math.max(1, Number(target) || 1), totalPages);
      renderMemories();
    });

    getElement('memory-form-kind').addEventListener('change', updateSessionPlaceholder);
    getElement('knowledge-import-btn').addEventListener('click', importKnowledge);
    getElement('memory-form').addEventListener('submit', submitMemory);
    getElement('memory-form-reset').addEventListener('click', () => resetMemoryForm());
    getElement('memory-list').addEventListener('click', handleMemoryAction);
    getElement('distill-type').addEventListener('change', updateDistillTargetVisibility);
    getElement('distill-form').addEventListener('submit', runDistill);
    getElement('distill-save-artifact').addEventListener('click', saveDistillArtifact);
    getElement('distill-copy').addEventListener('click', copyDistillOutput);
    getElement('artifact-list').addEventListener('click', handleArtifactAction);
    getElement('mc-art-filter').addEventListener('click', event => {
      const btn = event.target.closest('[data-art-filter]');
      if (!btn) return;
      state.artifactFilter = btn.dataset.artFilter;
      renderArtifacts();
    });
    getElement('artifact-preview-close').addEventListener('click', () => {
      state.previewArtifactId = null;
      getElement('artifact-preview-panel').classList.add('hidden');
      renderArtifacts();
    });
  }

  // 支持 /data-insight.html 带参跳转：?sessionId=&userId=&query=&kind= 以及 ?tab=
  function applyUrlParams() {
    const params = new URLSearchParams(window.location.search);
    const map = {
      sessionId: 'memory-filter-session',
      userId: 'memory-filter-user',
      query: 'memory-filter-query',
      kind: 'memory-filter-kind',
    };
    for (const [param, elementId] of Object.entries(map)) {
      const value = String(params.get(param) || '').trim();
      if (!value) continue;
      const element = getElement(elementId);
      if (element) element.value = value;
    }
    updateSessionPlaceholder();
    updateDistillTargetVisibility();
    const initialTab = params.get('tab') || (window.location.hash.match(/tab=(\w+)/)?.[1] || 'memories');
    switchTab(initialTab, { updateUrl: false });
  }

  // 手机/平板窄屏下表单默认收起，把记忆列表顶到首屏；桌面默认展开
  if (window.matchMedia('(max-width: 1024px)').matches) {
    const formPanel = getElement('memory-form-panel');
    if (formPanel) formPanel.open = false;
  }

  bindEvents();
  applyUrlParams();
  resetMemoryForm();
  refresh();
})();
