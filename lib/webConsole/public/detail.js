async function fetchJson(url) {
  let response;
  try {
    response = await fetch(url, { cache: 'no-store' });
  } catch (networkError) {
    const error = new Error(`${url} -> 网络请求异常 (${networkError?.message || 'Failed to fetch'})`);
    error.url = url;
    error.status = 0;
    throw error;
  }
  if (!response.ok) {
    let serverMessage = '';
    try {
      const rawText = await response.text();
      try {
        const parsed = JSON.parse(rawText);
        serverMessage = String(parsed?.error || parsed?.message || '');
      } catch {
        serverMessage = rawText.slice(0, 200);
      }
    } catch {
      // Ignore body read errors on failed responses.
    }
    const error = new Error(`${url} -> ${response.status}${serverMessage ? ` (${serverMessage})` : ''}`);
    error.url = url;
    error.status = Number(response.status || 0);
    error.serverMessage = serverMessage;
    throw error;
  }
  return await response.json();
}

function formatTime(value) {
  if (!value) return '未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function toCleanList(value) {
  return Array.isArray(value)
    ? value.map(item => String(item ?? '').trim()).filter(Boolean)
    : [];
}

function formatAffinityLevel(level) {
  const key = String(level || '').trim();
  const map = { cold: '冷淡', neutral: '中立', warm: '友好', close: '亲密' };
  return map[key] || key || '未知';
}

// 所有状态卡只写入 .page 内部的 #detail-state-root，绝不触碰 document.body，
// 保留 console-shell.js 挂载的侧栏、顶栏和全局弹窗 DOM。
function setDetailViewMode(mode) {
  const stateRoot = document.getElementById('detail-state-root');
  const contentRoot = document.getElementById('detail-content-root');
  if (stateRoot) {
    stateRoot.hidden = mode !== 'state';
    if (mode === 'content') stateRoot.innerHTML = '';
  }
  if (contentRoot) contentRoot.hidden = mode !== 'content';
}

function bindDetailStateActions() {
  const root = document.getElementById('detail-state-root');
  if (!root || root.dataset.bound === '1') return;
  root.dataset.bound = '1';
  root.addEventListener('click', event => {
    const origin = event.target;
    if (!(origin instanceof Element)) return;
    if (origin.closest('[data-action="reload-page"]')) {
      event.preventDefault();
      window.location.reload();
    }
  });
}

function renderStateCard(options = {}) {
  bindDetailStateActions();
  setDetailViewMode('state');

  const meta = document.getElementById('detail-meta');
  if (meta && options.metaText) meta.textContent = options.metaText;

  const root = document.getElementById('detail-state-root');
  if (!root) return;
  const kind = options.kind || 'empty';
  const iconSvg = (kind === 'empty' || kind === 'picker')
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6"/></svg>';
  const backHref = options.backHref || '/index.html';
  const showReload = Boolean(options.showReload);
  const techText = String(options.techText || '').trim();
  const choices = Array.isArray(options.choices) ? options.choices : [];

  root.innerHTML = `
    <section class="detail-state-card is-${escapeHtml(kind)}" data-state-kind="${escapeHtml(kind)}" aria-live="polite">
      <div class="detail-state-icon" aria-hidden="true">${iconSvg}</div>
      ${options.pill ? `<span class="detail-state-pill">${escapeHtml(options.pill)}</span>` : ''}
      <h2 class="detail-state-title">${escapeHtml(options.title || '')}</h2>
      <p class="detail-state-desc">${escapeHtml(options.description || '')}</p>
      ${choices.length ? `
        <div class="detail-state-options">
          ${choices.map(item => `
            <a class="detail-state-option" href="${escapeHtml(item.href)}">
              <span class="detail-state-option-main">${escapeHtml(item.label)}</span>
              ${item.subLabel ? `<span class="detail-state-option-sub">${escapeHtml(item.subLabel)}</span>` : ''}
            </a>
          `).join('')}
        </div>
      ` : ''}
      <div class="detail-state-actions">
        <a class="detail-state-btn detail-state-btn-primary" data-action="back-list" href="${escapeHtml(backHref)}">返回列表</a>
        ${showReload ? '<button type="button" class="detail-state-btn detail-state-btn-secondary" data-action="reload-page">重新加载</button>' : ''}
      </div>
      ${techText ? `<details class="detail-state-tech"><summary>技术详情</summary><pre class="detail-state-tech-pre">${escapeHtml(techText)}</pre></details>` : ''}
    </section>
  `;
}

function buildTechDetails(error, extraLines = []) {
  const lines = [...extraLines];
  if (error) {
    lines.push(`原始报错：${error?.message || String(error)}`);
    if (error?.url) lines.push(`接口地址：${error.url}`);
    if (Number(error?.status || 0)) lines.push(`HTTP 状态码：${error.status}`);
    if (error?.serverMessage) lines.push(`服务端信息：${error.serverMessage}`);
  }
  lines.push(`页面地址：${location.pathname}${location.search}`);
  return lines.filter(Boolean).join('\n');
}

function renderFetchFailure(error, options) {
  const status = Number(error?.status || 0) || 0;
  const isNotFound = status === 404 || options.treatEmptyAsNotFound === true;
  renderStateCard({
    kind: isNotFound ? 'not-found' : 'error',
    pill: status ? `HTTP ${status}` : '请求异常',
    metaText: isNotFound ? '未找到对应记录' : '请求异常，请稍后重试',
    title: isNotFound ? '未找到对应记录' : '详情暂时无法打开',
    description: isNotFound
      ? options.notFoundDesc
      : '请求详情数据时出现异常，可能是网络波动或服务暂时繁忙，可尝试重新加载或返回列表查看其他记录。',
    backHref: options.backHref,
    showReload: true,
    techText: buildTechDetails(error, options.extraTech || []),
  });
}

function buildProfileHref(sessionId, userId) {
  return `/profile-detail.html?sessionId=${encodeURIComponent(sessionId)}&userId=${encodeURIComponent(userId)}`;
}

function renderProfileDetail(data, resolvedIds = {}) {
  const profile = data.profile;
  const messages = Array.isArray(data.recentMessages) ? data.recentMessages : [];
  const displayUserId = String(profile.userId ?? resolvedIds.userId ?? '');
  const displaySessionId = String(profile.sessionId ?? resolvedIds.sessionId ?? '');
  const displayName = String(profile.userName || displayUserId || '未知用户');
  const avatarChar = Array.from(displayName.trim())[0] || '用';

  document.getElementById('detail-meta').textContent = `${displayName} · ${displaySessionId}`;

  const tagGroups = [
    { label: '特征', values: toCleanList(profile.traits) },
    { label: '说话风格', values: toCleanList(profile.speakingStyle) },
    { label: '互动偏好', values: toCleanList(profile.interactionPreferences) },
    { label: '常聊话题', values: toCleanList(profile.notableTopics) },
  ];

  const kvItems = [
    { label: '用户 ID', value: displayUserId || '未知' },
    { label: '会话 ID', value: displaySessionId || '未知' },
    { label: '置信度', value: profile.confidence || '中' },
    { label: '参考消息数', value: String(profile.sourceMessageCount || 0) },
    { label: '更新时间', value: formatTime(profile.updatedAt) },
    { label: '最近消息样本', value: `${messages.length} 条` },
  ];

  document.getElementById('profile-detail-page').innerHTML = `
    <div class="dp-profile-head">
      <div class="dp-profile-id">
        <div class="dp-avatar" aria-hidden="true">${escapeHtml(avatarChar)}</div>
        <div>
          <div class="dp-profile-name">${escapeHtml(displayName)}</div>
          <div class="dp-profile-sub">用户 ${escapeHtml(displayUserId || '未知')} · 会话 ${escapeHtml(displaySessionId || '未知')}</div>
        </div>
      </div>
      <div class="dp-badges">
        <span class="dp-badge">置信度：${escapeHtml(profile.confidence || '中')}</span>
        <span class="dp-badge">参考消息 ${escapeHtml(profile.sourceMessageCount || 0)} 条</span>
      </div>
    </div>

    <section class="dp-section">
      <div class="dp-section-head"><h3 class="dp-section-title">画像概括</h3></div>
      <div class="dp-text-block">${escapeHtml(profile.summary || '暂无概括')}</div>
    </section>

    <section class="dp-section">
      <div class="dp-section-head"><h3 class="dp-section-title">基础信息</h3></div>
      <div class="dp-kv-grid">
        ${kvItems.map(item => `
          <div class="dp-kv">
            <div class="dp-kv-label">${escapeHtml(item.label)}</div>
            <div class="dp-kv-value">${escapeHtml(item.value)}</div>
          </div>
        `).join('')}
      </div>
    </section>

    <section class="dp-section">
      <div class="dp-section-head"><h3 class="dp-section-title">画像特征</h3></div>
      <div class="dp-chip-grid">
        ${tagGroups.map(group => `
          <div class="dp-chip-group">
            <div class="dp-chip-group-label">${escapeHtml(group.label)}</div>
            <div class="dp-chips">
              ${group.values.length
                ? group.values.map(tag => `<span class="dp-chip">${escapeHtml(tag)}</span>`).join('')
                : '<span class="dp-muted">暂无</span>'}
            </div>
          </div>
        `).join('')}
      </div>
    </section>

    <section class="dp-section">
      <div class="dp-section-head">
        <h3 class="dp-section-title">最近相关消息</h3>
        <span class="dp-section-hint">${messages.length ? `共 ${messages.length} 条` : ''}</span>
      </div>
      ${messages.length ? `
        <div class="dp-msg-list">
          ${messages.map(item => `
            <div class="dp-msg-item">
              <div class="dp-msg-meta">
                <span>${escapeHtml(item.userName || displayName)}</span>
                <span>${escapeHtml(formatTime(item.timestamp))}</span>
              </div>
              <div class="dp-msg-content">${escapeHtml(item.content || '')}</div>
            </div>
          `).join('')}
        </div>
      ` : '<div class="dp-muted">暂无最近相关消息</div>'}
    </section>
  `;
  setDetailViewMode('content');
}

async function fetchAndRenderProfile(sessionId, userId, backHref) {
  try {
    const data = await fetchJson(`/api/profile-detail?sessionId=${encodeURIComponent(sessionId)}&userId=${encodeURIComponent(userId)}`);
    if (!data || !data.profile) {
      const emptyError = new Error(`/api/profile-detail?sessionId=${sessionId}&userId=${userId} -> 404 (响应缺少 profile 字段)`);
      emptyError.status = 404;
      emptyError.url = `/api/profile-detail?sessionId=${sessionId}&userId=${userId}`;
      renderFetchFailure(emptyError, {
        backHref,
        notFoundDesc: '该用户可能暂无画像数据，或画像已被清理，也可能链接中的 sessionId / userId 有误。可返回用户画像列表查看现有画像。',
      });
      return;
    }
    renderProfileDetail(data, { sessionId, userId });
  } catch (error) {
    renderFetchFailure(error, {
      backHref,
      notFoundDesc: '该用户可能暂无画像数据，或该会话下的画像已被清理，也可能链接中的 sessionId / userId 有误。可返回用户画像列表查看现有画像。',
      extraTech: [`查询参数：sessionId=${sessionId}, userId=${userId}`],
    });
  }
}

async function initProfileDetail() {
  const params = new URLSearchParams(location.search);
  // 原有契约参数为 sessionId + userId；同时向后兼容 id / qq / uin 别名。
  const sessionId = String(params.get('sessionId') || '').trim();
  const userId = String(params.get('userId') || params.get('id') || params.get('qq') || params.get('uin') || '').trim();
  const backHref = '/profile-center.html';

  // 1. 完全未传定位参数 -> 引导空态
  if (!sessionId && !userId) {
    renderStateCard({
      kind: 'empty',
      pill: '未传入记录参数',
      metaText: '请先从列表选择一条记录',
      title: '请先从列表选择一条记录',
      description: '用户画像按「会话 + 用户」定位。请先从用户画像列表点击某用户的「详情」进入（链接会携带 sessionId 与 userId），也可单独携带 userId 尝试自动定位。',
      backHref,
      showReload: false,
    });
    return;
  }

  // 2. 双参数齐全 -> 按原接口契约直接查询
  if (sessionId && userId) {
    await fetchAndRenderProfile(sessionId, userId, backHref);
    return;
  }

  // 3. 传入了部分参数（如 ?userId=10001 缺少 sessionId）-> 先反查候选，绝不误判为「未传参数」
  let listUrl = '';
  let candidates = [];
  let lookupError = null;
  try {
    if (userId) {
      listUrl = `/api/profiles?query=${encodeURIComponent(userId)}&page=1&pageSize=100`;
      const listData = await fetchJson(listUrl);
      const items = Array.isArray(listData?.items) ? listData.items : [];
      candidates = items.filter(item => String(item?.userId ?? '') === userId && item?.sessionId);
    } else {
      listUrl = `/api/profiles?sessionId=${encodeURIComponent(sessionId)}&page=1&pageSize=100`;
      const listData = await fetchJson(listUrl);
      const items = Array.isArray(listData?.items) ? listData.items : [];
      candidates = items.filter(item => String(item?.sessionId ?? '') === sessionId && item?.userId);
    }
  } catch (error) {
    lookupError = error;
  }

  // 去重（同一 sessionId + userId 只出现一次）
  const seen = new Set();
  const uniqueCandidates = [];
  for (const item of candidates) {
    const key = `${item.sessionId}::${item.userId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueCandidates.push(item);
  }

  if (uniqueCandidates.length === 0) {
    renderStateCard({
      kind: 'not-found',
      pill: lookupError ? (lookupError.status ? `HTTP ${lookupError.status}` : '查询异常') : '无匹配画像',
      metaText: '未找到对应记录',
      title: '未找到对应记录',
      description: userId
        ? '该用户可能暂无画像数据，或仅传入 userId 未能定位到对应的会话画像。可返回用户画像列表确认现有画像。'
        : '该会话下未找到可用的用户画像记录，可返回用户画像列表选择具体用户。',
      backHref,
      showReload: true,
      techText: buildTechDetails(lookupError, [
        `传入参数：${userId ? `userId=${userId}` : ''}${userId && sessionId ? ', ' : ''}${sessionId ? `sessionId=${sessionId}` : ''}`.replace(/, $/, ''),
        listUrl ? `反查接口：${listUrl}` : '',
        `精确匹配结果数：0`,
        userId && !sessionId ? '说明：/api/profile-detail 需同时匹配 sessionId 与 userId，已尝试通过 /api/profiles 反查 sessionId。' : '',
      ]),
    });
    return;
  }

  if (uniqueCandidates.length === 1) {
    const only = uniqueCandidates[0];
    await fetchAndRenderProfile(String(only.sessionId), String(only.userId), backHref);
    return;
  }

  renderStateCard({
    kind: 'picker',
    pill: `匹配到 ${uniqueCandidates.length} 条画像`,
    metaText: '找到多个相关记录，请选择',
    title: '请选择要查看的画像记录',
    description: uniqueCandidates.length > 1 && userId && !sessionId
      ? '该用户在多个会话中都有画像记录，请选择要查看的具体会话画像。'
      : '该会话下有多位用户的画像记录，请选择要查看的用户。',
    backHref,
    showReload: false,
    choices: uniqueCandidates.slice(0, 12).map(item => ({
      href: buildProfileHref(String(item.sessionId), String(item.userId)),
      label: `${item.userName || item.userId} · ${item.sessionId}`,
      subLabel: `用户 ${item.userId}`,
    })),
  });
}

function renderAffinityDetail({ groupId, userId, current, entries }) {
  document.getElementById('detail-meta').textContent = `${groupId} / ${userId}`;

  const score = current ? Number(current.score ?? 0) : null;
  const interactionCount = current ? Number(current.interaction_count ?? 0) : null;
  const levelText = formatAffinityLevel(current?.level || entries[0]?.level);
  const scoreTone = score === null ? '' : score > 0 ? 'tone-success' : score < 0 ? 'tone-error' : '';

  document.getElementById('affinity-detail-page').innerHTML = `
    ${!current && entries.length > 0
      ? '<div class="dp-notice">当前好感记录已不存在或已被重置，以下为日志中保留的历史变更记录。</div>'
      : ''}

    <div class="dp-stat-grid">
      <div class="dp-stat ${scoreTone}">
        <div class="dp-stat-label">当前分值</div>
        <div class="dp-stat-value">${score === null ? '—' : escapeHtml(score)}</div>
      </div>
      <div class="dp-stat">
        <div class="dp-stat-label">互动次数</div>
        <div class="dp-stat-value">${interactionCount === null ? '—' : escapeHtml(interactionCount)}</div>
      </div>
      <div class="dp-stat">
        <div class="dp-stat-label">当前档位</div>
        <div class="dp-stat-value">${escapeHtml(current ? levelText : '未建立')}</div>
      </div>
      <div class="dp-stat">
        <div class="dp-stat-label">历史变更条数</div>
        <div class="dp-stat-value">${escapeHtml(entries.length)}</div>
      </div>
    </div>

    <section class="dp-section">
      <div class="dp-section-head"><h3 class="dp-section-title">当前概况</h3></div>
      <div class="dp-kv-grid">
        <div class="dp-kv">
          <div class="dp-kv-label">群号</div>
          <div class="dp-kv-value">${escapeHtml(groupId)}</div>
        </div>
        <div class="dp-kv">
          <div class="dp-kv-label">用户 ID</div>
          <div class="dp-kv-value">${escapeHtml(userId)}</div>
        </div>
        <div class="dp-kv">
          <div class="dp-kv-label">最近原因</div>
          <div class="dp-kv-value">${escapeHtml(current?.last_reason || current?.reason || '无')}</div>
        </div>
        <div class="dp-kv">
          <div class="dp-kv-label">最近更新时间</div>
          <div class="dp-kv-value">${escapeHtml(current?.updated_at ? formatTime(current.updated_at) : (entries[0]?.time ? formatTime(entries[0].time) : '未知'))}</div>
        </div>
      </div>
    </section>

    <section class="dp-section">
      <div class="dp-section-head">
        <h3 class="dp-section-title">变更历史</h3>
        <span class="dp-section-hint">${entries.length ? `最近 ${entries.length} 条` : ''}</span>
      </div>
      ${entries.length ? `
        <div class="dp-history-list">
          ${entries.map(item => {
            const delta = Number(item.delta ?? 0);
            const deltaClass = delta > 0 ? 'tone-success' : delta < 0 ? 'tone-error' : '';
            const deltaText = `${delta > 0 ? '+' : ''}${delta}`;
            return `
              <div class="dp-history-item">
                <span class="dp-delta ${deltaClass}">${escapeHtml(deltaText)}</span>
                <div>
                  <div class="dp-history-title">
                    变化后 ${escapeHtml(item.current_score ?? 0)} 分 · 档位 ${escapeHtml(formatAffinityLevel(item.level))}
                    ${item.guard ? `<span class="dp-badge">保护：${escapeHtml(item.guard)}</span>` : ''}
                  </div>
                  <div class="dp-history-meta">${escapeHtml(formatTime(item.time))} · 原因：${escapeHtml(item.reason || '无')}</div>
                  ${item.text_preview ? `<div class="dp-history-body">文本：${escapeHtml(item.text_preview)}</div>` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      ` : '<div class="dp-muted">暂无历史变更记录</div>'}
    </section>
  `;
  setDetailViewMode('content');
}

async function fetchAndRenderAffinity(groupId, userId, backHref) {
  try {
    const data = await fetchJson(`/api/affinity-history?groupId=${encodeURIComponent(groupId)}&userId=${encodeURIComponent(userId)}`);
    const current = data?.current || null;
    const entries = Array.isArray(data?.entries) ? data.entries : [];

    if (!current && entries.length === 0) {
      renderStateCard({
        kind: 'not-found',
        pill: '无匹配记录',
        metaText: '未找到对应记录',
        title: '未找到对应记录',
        description: '未找到该群该用户的好感度数据，该用户在该群可能暂无好感记录或已被重置。可返回好感度列表查看现有记录。',
        backHref,
        showReload: true,
        techText: buildTechDetails(null, [
          `查询参数：groupId=${groupId}, userId=${userId}`,
          `接口返回：current 为空且 entries 长度为 0`,
        ]),
      });
      return;
    }

    renderAffinityDetail({ groupId, userId, current, entries });
  } catch (error) {
    renderFetchFailure(error, {
      backHref,
      notFoundDesc: '未找到该群该用户的好感度记录，可能不存在或链接参数有误。可返回好感度列表查看现有记录。',
      extraTech: [`查询参数：groupId=${groupId}, userId=${userId}`],
    });
  }
}

async function initAffinityDetail() {
  const params = new URLSearchParams(location.search);
  const groupId = String(params.get('groupId') || '').trim();
  const userId = String(params.get('userId') || params.get('qq') || params.get('uin') || '').trim();
  const backHref = '/affinity-center.html';

  if (!groupId && !userId) {
    renderStateCard({
      kind: 'empty',
      pill: '未传入记录参数',
      metaText: '请先从列表选择一条记录',
      title: '请先从列表选择一条记录',
      description: '好感度历史按「群号 + 用户 ID」定位。请先从好感度列表点击目标用户的「详情」进入（链接会携带 groupId 与 userId）。',
      backHref,
      showReload: false,
    });
    return;
  }

  if (groupId && userId) {
    await fetchAndRenderAffinity(groupId, userId, backHref);
    return;
  }

  // 只传了 groupId 或 userId：尝试从好感度列表反查唯一定位
  let listUrl = '';
  let pairs = [];
  let lookupError = null;
  try {
    if (userId) {
      listUrl = `/api/affinity?query=${encodeURIComponent(userId)}&page=1&pageSize=100`;
      const listData = await fetchJson(listUrl);
      const items = Array.isArray(listData?.items) ? listData.items : [];
      pairs = items.filter(item => String(item?.user_id ?? '') === userId && item?.group_id);
    } else {
      listUrl = `/api/affinity?groupId=${encodeURIComponent(groupId)}&page=1&pageSize=100`;
      const listData = await fetchJson(listUrl);
      const items = Array.isArray(listData?.items) ? listData.items : [];
      pairs = items.filter(item => String(item?.group_id ?? '') === groupId && item?.user_id);
    }
  } catch (error) {
    lookupError = error;
  }

  const seen = new Set();
  const uniquePairs = [];
  for (const item of pairs) {
    const key = `${item.group_id}::${item.user_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniquePairs.push(item);
  }

  if (uniquePairs.length === 0) {
    renderStateCard({
      kind: 'not-found',
      pill: lookupError ? (lookupError.status ? `HTTP ${lookupError.status}` : '查询异常') : '无匹配记录',
      metaText: '未找到对应记录',
      title: '未找到对应记录',
      description: userId
        ? '未找到该用户的好感度记录（可能缺少群号参数且未能按用户反查到记录），该用户可能暂无好感数据。可返回好感度列表选择目标用户。'
        : '该群下未匹配到可定位的好感度用户记录，可返回好感度列表选择目标用户。',
      backHref,
      showReload: true,
      techText: buildTechDetails(lookupError, [
        `传入参数：${groupId ? `groupId=${groupId}` : ''}${groupId && userId ? ', ' : ''}${userId ? `userId=${userId}` : ''}`,
        listUrl ? `反查接口：${listUrl}` : '',
        '精确匹配结果数：0',
      ]),
    });
    return;
  }

  if (uniquePairs.length === 1) {
    await fetchAndRenderAffinity(String(uniquePairs[0].group_id), String(uniquePairs[0].user_id), backHref);
    return;
  }

  renderStateCard({
    kind: 'picker',
    pill: `匹配到 ${uniquePairs.length} 条记录`,
    metaText: '找到多条好感记录，请选择',
    title: '请选择要查看的好感记录',
    description: '根据已传入参数匹配到多个群/用户组合，请点击下方具体记录查看详情。',
    backHref,
    showReload: false,
    choices: uniquePairs.slice(0, 12).map(item => ({
      href: `/affinity-detail.html?groupId=${encodeURIComponent(item.group_id)}&userId=${encodeURIComponent(item.user_id)}`,
      label: `${item.display_name || item.user_id} · 群 ${item.group_id}`,
      subLabel: `当前 ${item.score ?? 0} 分`,
    })),
  });
}

bindDetailStateActions();
const pathName = location.pathname;
const runner = pathName.includes('profile-detail') ? initProfileDetail : initAffinityDetail;

runner().catch(error => {
  const isProfile = pathName.includes('profile-detail');
  renderFetchFailure(error, {
    backHref: isProfile ? '/profile-center.html' : '/affinity-center.html',
    notFoundDesc: isProfile
      ? '该用户可能暂无画像数据，或记录已被清理。可返回用户画像列表查看现有画像。'
      : '未找到对应的好感度记录。可返回好感度列表查看现有记录。',
  });
});
