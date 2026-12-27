async function fetchJson(url) {
  let response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
    });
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
  if (!value) return '\u672a\u77e5';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatSceneLabel(scene) {
  const key = String(scene || '').trim().toLowerCase();
  const sceneMap = {
    chat: '\u901a\u7528\u5bf9\u8bdd',
    chat_text: '\u6587\u672c\u5bf9\u8bdd',
    chat_multimodal: '\u591a\u6a21\u6001\u5bf9\u8bdd',
    chat_engine: '\u5bf9\u8bdd\u5f15\u64ce',
    chat_engine_fallback: '\u5bf9\u8bdd\u964d\u7ea7\u5904\u7406',
    chat_engine_final: '\u5bf9\u8bdd\u6700\u7ec8\u751f\u6210',
    humanize_generate: '\u62df\u4eba\u5316\u751f\u6210',
    poke_follow_reply: '\u6233\u4e00\u6233\u8ddf\u968f\u56de\u590d',
    poke_ai_reply: '\u6233\u4e00\u6233 AI \u56de\u590d',
    poke_image_summary: '\u6233\u4e00\u6233\u56fe\u7247\u6458\u8981',
    image_monitor_review: '\u56fe\u7247\u76d1\u63a7\u5ba1\u6838',
  };
  return sceneMap[key] || (key === 'unknown' ? '\u672a\u77e5\u573a\u666f' : String(scene || '').trim() || '\u672a\u77e5\u573a\u666f');
}

function isImageMonitorReviewUsage(data = {}) {
  return String(data.scene || '').trim().toLowerCase() === 'image_monitor_review';
}

function setRawJson(data) {
  document.getElementById('raw-json-box').textContent = JSON.stringify(data, null, 2);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizeUrl(value, options = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';

  const allowRelative = options.allowRelative !== false;

  try {
    if (allowRelative && /^\/(?!\/)/.test(raw)) {
      const parsed = new URL(raw, window.location.origin);
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }

    if (!/^https?:\/\//i.test(raw)) {
      return '';
    }

    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

// 详情页上下文配置：按当前页面给出准确的列表回跳地址与文案。
function getLogDetailContext() {
  if (location.pathname.includes('usage-log-detail')) {
    return {
      kindName: 'usage',
      listHref: '/usage-center.html?view=logs',
      recordName: '\u7528\u91cf\u65e5\u5fd7',
      listLabel: '\u8fd4\u56de\u7528\u91cf\u65e5\u5fd7\u5217\u8868',
      missingDesc: '\u8bf7\u5148\u4ece AI \u7528\u91cf\u4e2d\u5fc3\u7684\u300c\u7528\u91cf\u65e5\u5fd7\u300d\u5217\u8868\u4e2d\u70b9\u51fb\u4e00\u6761\u65e5\u5fd7\u8fdb\u5165\u8be6\u60c5\u3002',
    };
  }
  return {
    kindName: 'affinity',
    listHref: '/affinity-center.html',
    recordName: '\u597d\u611f\u65e5\u5fd7',
    listLabel: '\u8fd4\u56de\u597d\u611f\u5ea6\u5217\u8868',
    missingDesc: '\u8bf7\u5148\u4ece\u597d\u611f\u5ea6\u4e2d\u5fc3\u7684\u65e5\u5fd7\u5217\u8868\u4e2d\u70b9\u51fb\u4e00\u6761\u597d\u611f\u53d8\u66f4\u8bb0\u5f55\u8fdb\u5165\u8be6\u60c5\u3002',
  };
}

function setDetailViewMode(mode) {
  const stateRoot = document.getElementById('detail-state-root');
  const contentRoot = document.getElementById('detail-content-root');
  if (stateRoot) {
    stateRoot.hidden = mode !== 'state';
    if (mode === 'content') stateRoot.innerHTML = '';
  }
  if (contentRoot) contentRoot.hidden = mode !== 'content';
  ['copy-json-btn', 'toggle-raw-btn'].forEach(id => {
    const button = document.getElementById(id);
    if (button) button.classList.toggle('hidden', mode !== 'content');
  });
}

function bindDetailStateActions() {
  const root = document.getElementById('detail-state-root');
  if (!root || root.dataset.bound === '1') return;
  root.dataset.bound = '1';
  root.addEventListener('click', event => {
    const origin = event.target;
    if (!(origin instanceof Element)) return;
    const reloadButton = origin.closest('[data-action="reload-page"]');
    if (reloadButton) {
      event.preventDefault();
      window.location.reload();
    }
  });
}

function renderDetailStateCard(options = {}) {
  bindDetailStateActions();
  setDetailViewMode('state');
  const context = getLogDetailContext();
  const meta = document.getElementById('detail-meta');
  if (meta) meta.textContent = options.metaText || '\u8bf7\u5148\u4ece\u5217\u8868\u9009\u62e9\u8bb0\u5f55';

  const root = document.getElementById('detail-state-root');
  if (!root) return;
  const kind = options.kind || 'empty';
  const iconSvg = kind === 'empty'
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6"/></svg>';
  const listHref = sanitizeUrl(options.listHref || context.listHref, { allowRelative: true }) || context.listHref;
  const listLabel = options.listLabel || '\u8fd4\u56de\u5217\u8868';
  const showReload = options.showReload !== false;
  const techText = String(options.techText || '').trim();

  root.innerHTML = `
    <section class="detail-state-card is-${escapeHtml(kind)}" data-state-kind="${escapeHtml(kind)}" aria-live="polite">
      <div class="detail-state-icon" aria-hidden="true">${iconSvg}</div>
      ${options.pill ? `<span class="detail-state-pill">${escapeHtml(options.pill)}</span>` : ''}
      <h2 class="detail-state-title">${escapeHtml(options.title || '')}</h2>
      <p class="detail-state-desc">${escapeHtml(options.description || '')}</p>
      <div class="detail-state-actions">
        <a class="detail-state-btn detail-state-btn-primary" data-action="back-list" href="${escapeHtml(listHref)}">${escapeHtml(listLabel)}</a>
        ${showReload ? '<button type="button" class="detail-state-btn detail-state-btn-secondary" data-action="reload-page">\u91cd\u65b0\u52a0\u8f7d</button>' : ''}
      </div>
      ${techText ? `<details class="detail-state-tech"><summary>\u6280\u672f\u8be6\u60c5</summary><pre class="detail-state-tech-pre">${escapeHtml(techText)}</pre></details>` : ''}
    </section>
  `;
}

function renderFatalError(error) {
  const context = getLogDetailContext();
  const status = Number(error?.status || 0) || 0;
  const rawMessage = error?.message || String(error || 'Unknown error');
  const requestUrl = error?.url || '';
  const isNotFound = status === 404;
  const techLines = [
    `\u539f\u59cb\u62a5\u9519\uff1a${rawMessage}`,
    requestUrl ? `\u63a5\u53e3\u5730\u5740\uff1a${requestUrl}` : '',
    status ? `HTTP \u72b6\u6001\u7801\uff1a${status}` : '',
    error?.serverMessage ? `\u670d\u52a1\u7aef\u4fe1\u606f\uff1a${error.serverMessage}` : '',
    `\u9875\u9762\u5730\u5740\uff1a${location.pathname}${location.search}`,
  ].filter(Boolean).join('\n');

  renderDetailStateCard({
    kind: isNotFound ? 'not-found' : 'error',
    pill: status ? `HTTP ${status}` : '\u8bf7\u6c42\u5f02\u5e38',
    metaText: isNotFound ? '\u8bb0\u5f55\u4e0d\u5b58\u5728\u6216\u5df2\u88ab\u6e05\u7406' : '\u8bf7\u6c42\u5f02\u5e38\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5',
    title: isNotFound ? '未找到该日志记录' : '详情暂时无法打开',
    description: isNotFound
      ? '\u8be5\u8bb0\u5f55\u53ef\u80fd\u5df2\u88ab\u5b9a\u671f\u6e05\u7406\u6216\u94fe\u63a5\u4e2d\u7684 ID \u6709\u8bef\uff0c\u53ef\u8fd4\u56de\u5217\u8868\u67e5\u770b\u73b0\u6709\u8bb0\u5f55\u3002'
      : '\u8bf7\u6c42\u8be6\u60c5\u6570\u636e\u65f6\u51fa\u73b0\u5f02\u5e38\uff0c\u53ef\u80fd\u662f\u7f51\u7edc\u6ce2\u52a8\u6216\u670d\u52a1\u6682\u65f6\u7e41\u5fd9\uff0c\u53ef\u91cd\u65b0\u52a0\u8f7d\u6216\u8fd4\u56de\u5217\u8868\u67e5\u770b\u5176\u4ed6\u8bb0\u5f55\u3002',
    listHref: context.listHref,
    listLabel: '\u8fd4\u56de\u5217\u8868',
    showReload: true,
    techText: techLines,
  });
}

function renderMissingLogDetail(message, backHref) {
  const context = getLogDetailContext();
  renderDetailStateCard({
    kind: 'empty',
    pill: '\u672a\u4f20\u5165\u8bb0\u5f55 ID',
    metaText: '\u8bf7\u5148\u4ece\u5217\u8868\u9009\u62e9\u8bb0\u5f55',
    title: '\u8bf7\u5148\u4ece\u5217\u8868\u9009\u62e9\u4e00\u6761\u8bb0\u5f55',
    description: message || context.missingDesc,
    listHref: backHref || context.listHref,
    listLabel: '\u8fd4\u56de\u5217\u8868',
    showReload: false,
  });
}

function renderCards(cards) {
  document.getElementById('detail-cards').innerHTML = cards.map(item => `
    <div class="detail-stat ${item.tone ? `tone-${item.tone}` : ''}">
      <span class="detail-stat-label">${escapeHtml(item.label)}</span>
      <strong class="detail-stat-value">${escapeHtml(item.value)}</strong>
    </div>
  `).join('');
}

function renderKeyValues(items) {
  // 短值进多列紧凑网格；长值（路径/长文本/多行）独占整行
  document.getElementById('detail-main').innerHTML = items.map(item => {
    const value = String(item.value ?? '');
    const wide = value.length > 48 || value.includes('\n');
    return `
    <div class="kv-item${wide ? ' kv-item-wide' : ''}">
      <div class="kv-head">
        <div class="kv-label">${escapeHtml(item.label)}</div>
        <button class="mini-btn" data-copy-value="${escapeHtml(value)}">复制</button>
      </div>
      <div class="kv-value${wide ? ' kv-value-long' : ''}">${escapeHtml(value)}</div>
    </div>
  `;
  }).join('');
}

function renderPreviewSections(items) {
  // 短内容压成单行紧凑块（不保留换行的场景）；长内容维持可滚动大块
  document.getElementById('detail-preview').innerHTML = items.map(item => {
    const value = String(item.value ?? '无');
    const compact = !item.preserveLineBreaks && value.length <= 120 && !value.includes('\n');
    return `
    <div class="preview-section${item.preserveLineBreaks ? ' preview-section-full' : ''}${compact ? ' preview-section-compact' : ''}">
      <div class="preview-head">
        <h3>${escapeHtml(item.label)}</h3>
        <button class="mini-btn" data-copy-value="${escapeHtml(item.value)}">复制</button>
      </div>
      <pre class="preview-box${item.preserveLineBreaks ? ' preview-box-full' : ''}${compact ? ' preview-box-compact' : ''}">${escapeHtml(item.value || '无')}</pre>
    </div>
  `;
  }).join('');
}

function renderActionItem(item) {
  const label = escapeHtml(item.label);
  const href = sanitizeUrl(item.href, { allowRelative: true });

  if (href) {
    return `<a class="link-btn" href="${escapeHtml(href)}">${label}</a>`;
  }

  return `<button class="${item.danger ? 'danger' : ''}" data-copy-value="${escapeHtml(item.copyValue || '')}">${label}</button>`;
}

function renderDetailActions(items) {
  document.getElementById('detail-actions').innerHTML = items.map(item => renderActionItem(item)).join('');
}

function renderLinkedProfileSummary(data) {
  const element = document.getElementById('linked-profile-summary');
  if (!element) return;

  const profile = data?.profile;
  if (!profile) {
    element.textContent = '\u672a\u627e\u5230\u53ef\u5173\u8054\u7684\u7528\u6237\u753b\u50cf';
    return;
  }

  const profileHref = sanitizeUrl(`/profile-detail.html?sessionId=${encodeURIComponent(profile.sessionId || '')}&userId=${encodeURIComponent(profile.userId || '')}`);
  element.innerHTML = `
    <div class="profile-summary-grid">
      <div class="summary-item summary-span-2">
        <div class="summary-label">\u7528\u6237</div>
        <div class="summary-value">${escapeHtml(profile.userName || profile.userId)}</div>
      </div>
      <div class="summary-item summary-span-2">
        <div class="summary-label">\u4f1a\u8bdd</div>
        <div class="summary-value">${escapeHtml(profile.sessionId || '\u65e0')}</div>
      </div>
      <div class="summary-item summary-span-4">
        <div class="summary-label">\u6982\u62ec</div>
        <div class="summary-value">${escapeHtml(profile.summary || '\u6682\u65e0')}</div>
      </div>
      <div class="summary-item summary-span-2">
        <div class="summary-label">\u7279\u5f81</div>
        <div class="summary-value">${escapeHtml((profile.traits || []).join('\u3001') || '\u6682\u65e0')}</div>
      </div>
      <div class="summary-item summary-span-2">
        <div class="summary-label">\u8bf4\u8bdd\u98ce\u683c</div>
        <div class="summary-value">${escapeHtml((profile.speakingStyle || []).join('\u3001') || '\u6682\u65e0')}</div>
      </div>
      <div class="summary-item summary-span-2">
        <div class="summary-label">\u4e92\u52a8\u504f\u597d</div>
        <div class="summary-value">${escapeHtml((profile.interactionPreferences || []).join('\u3001') || '\u6682\u65e0')}</div>
      </div>
      <div class="summary-item summary-span-2">
        <div class="summary-label">\u5e38\u804a\u8bdd\u9898</div>
        <div class="summary-value">${escapeHtml((profile.notableTopics || []).join('\u3001') || '\u6682\u65e0')}</div>
      </div>
      <div class="summary-item">
        <div class="summary-label">\u7f6e\u4fe1\u5ea6</div>
        <div class="summary-value">${escapeHtml(profile.confidence || '\u4e2d')}</div>
      </div>
      <div class="summary-item">
        <div class="summary-label">\u53c2\u8003\u6d88\u606f\u6570</div>
        <div class="summary-value">${escapeHtml(profile.sourceMessageCount || 0)}</div>
      </div>
      <div class="summary-item summary-span-4">
        <div class="actions summary-actions">
          <a class="link-btn" href="${escapeHtml(profileHref)}">\u8df3\u8f6c\u5230\u753b\u50cf\u8be6\u60c5</a>
        </div>
      </div>
    </div>
  `;
}

async function copyRawJson() {
  const text = document.getElementById('raw-json-box').textContent;
  await navigator.clipboard.writeText(text);
}

function bindCommonActions() {
  if (document.body?.dataset.logDetailCommonBound === '1') return;
  if (document.body) document.body.dataset.logDetailCommonBound = '1';
  document.getElementById('toggle-raw-btn')?.addEventListener('click', () => {
    document.getElementById('raw-json-box').classList.toggle('hidden');
  });

  document.getElementById('copy-json-btn').addEventListener('click', () => {
    copyRawJson().catch(() => {});
  });

  document.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.dataset.copyValue !== undefined) {
      navigator.clipboard.writeText(target.dataset.copyValue).catch(() => {});
    }
  });
}

async function initUsageLogDetail() {
  const params = new URLSearchParams(location.search);
  const id = params.get('id') || '';
  if (!id) {
    renderMissingLogDetail('\u8bf7\u5148\u4ece AI \u7528\u91cf\u65e5\u5fd7\u4e2d\u5fc3\u6253\u5f00\u67d0\u6761\u65e5\u5fd7\u8be6\u60c5\u3002', '/usage-center.html?view=logs');
    return;
  }
  const data = await fetchJson(`/api/logs/usage/detail?id=${encodeURIComponent(id)}`);

  document.getElementById('detail-meta').textContent = `${data.scene_label || formatSceneLabel(data.scene) || '\u672a\u77e5\u573a\u666f'} \u00b7 ${formatTime(data.time)}`;

  renderCards([
    { label: '\u8bf7\u6c42\u6570', value: 1 },
    { label: '总用量', value: Number(data.total_tokens || 0) },
    { label: '\u8017\u65f6(ms)', value: Number(data.elapsed_ms || 0) },
    { label: '\u72b6\u6001', value: data.error ? '\u5931\u8d25' : '\u6210\u529f', tone: data.error ? 'error' : 'success' },
  ]);

  renderDetailActions([
    data.session_id && data.user_id
      ? { label: '对话排查', href: `/session-debug.html?sessionId=${encodeURIComponent(data.session_id)}&userId=${encodeURIComponent(data.user_id)}` }
      : null,
    data.session_id && data.user_id
      ? { label: '\u67e5\u770b\u7528\u6237\u753b\u50cf', href: `/profile-detail.html?sessionId=${encodeURIComponent(data.session_id)}&userId=${encodeURIComponent(data.user_id)}` }
      : null,
    data.group_id && data.user_id
      ? { label: '\u67e5\u770b\u597d\u611f\u5386\u53f2', href: `/affinity-detail.html?groupId=${encodeURIComponent(data.group_id)}&userId=${encodeURIComponent(data.user_id)}` }
      : null,
    { label: '\u590d\u5236\u7528\u6237 ID', copyValue: data.user_id || '' },
    { label: '\u590d\u5236\u4f1a\u8bdd ID', copyValue: data.session_id || '' },
  ].filter(Boolean));

  renderKeyValues([
    { label: '\u65f6\u95f4', value: formatTime(data.time) },
    { label: '\u573a\u666f', value: data.scene_label || formatSceneLabel(data.scene) },
    { label: '\u6a21\u578b', value: data.model || '\u672a\u77e5' },
    { label: '\u63d0\u4f9b\u65b9', value: data.provider || '\u672a\u77e5' },
    { label: '\u4f1a\u8bdd', value: data.session_id || '\u65e0' },
    { label: '\u7fa4\u53f7', value: data.group_id || '\u65e0' },
    { label: '\u7528\u6237', value: data.user_id || '\u65e0' },
    { label: '\u5de5\u5177\u6570', value: data.tool_count ?? 0 },
    { label: '输入用量', value: data.prompt_tokens ?? 0 },
    { label: '缓存命中输入', value: data.cached_tokens ?? 0 },
    { label: '输出用量', value: data.completion_tokens ?? 0 },
  ]);

  renderPreviewSections([
    ...(!isImageMonitorReviewUsage(data) ? [{ label: '提示词预览', value: data.display_prompt_preview || data.prompt_preview || '\u65e0' }] : []),
    { label: '回复预览', value: data.display_response_preview || data.response_preview || '\u65e0' },
    ...(!isImageMonitorReviewUsage(data) && data.prompt_full ? [{ label: '用户输入全文', value: data.prompt_full, preserveLineBreaks: true }] : []),
    ...(data.response_full ? [{ label: 'AI 回复全文', value: data.response_full, preserveLineBreaks: true }] : []),
    { label: '\u9519\u8bef\u4fe1\u606f', value: data.error || '\u65e0' },
  ]);

  if (data.session_id && data.user_id) {
    try {
      const profile = await fetchJson(`/api/profile-detail?sessionId=${encodeURIComponent(data.session_id)}&userId=${encodeURIComponent(data.user_id)}`);
      renderLinkedProfileSummary(profile);
    } catch {
      renderLinkedProfileSummary(null);
    }
  } else {
    renderLinkedProfileSummary(null);
  }

  setRawJson(data);
  setDetailViewMode('content');
  bindCommonActions();
}

async function initAffinityLogDetail() {
  const params = new URLSearchParams(location.search);
  const id = params.get('id') || '';
  if (!id) {
    renderMissingLogDetail('\u8bf7\u5148\u4ece\u597d\u611f\u65e5\u5fd7\u5217\u8868\u6253\u5f00\u67d0\u6761\u65e5\u5fd7\u8be6\u60c5\u3002', '/affinity-center.html');
    return;
  }
  const data = await fetchJson(`/api/logs/affinity/detail?id=${encodeURIComponent(id)}`);

  document.getElementById('detail-meta').textContent = `${data.group_id || '\u672a\u77e5\u7fa4'} / ${data.user_id || '\u672a\u77e5\u7528\u6237'} \u00b7 ${formatTime(data.time)}`;

  renderCards([
    { label: '\u53d8\u5316\u503c', value: Number(data.delta ?? 0), tone: Number(data.delta ?? 0) > 0 ? 'success' : Number(data.delta ?? 0) < 0 ? 'error' : 'neutral' },
    { label: '\u7ed3\u679c\u5206', value: Number(data.current_score ?? 0) },
    { label: '\u6863\u4f4d', value: data.level || '\u672a\u77e5' },
    { label: '\u4e92\u52a8\u6570', value: Number(data.interaction_count ?? 0) },
  ]);

  renderDetailActions([
    data.group_id && data.user_id
      ? { label: '\u67e5\u770b\u597d\u611f\u5386\u53f2', href: `/affinity-detail.html?groupId=${encodeURIComponent(data.group_id)}&userId=${encodeURIComponent(data.user_id)}` }
      : null,
    { label: '\u590d\u5236\u7fa4\u53f7', copyValue: data.group_id || '' },
    { label: '\u590d\u5236\u7528\u6237 ID', copyValue: data.user_id || '' },
    { label: '\u590d\u5236\u539f\u56e0', copyValue: data.reason || '' },
  ].filter(Boolean));

  renderKeyValues([
    { label: '\u65f6\u95f4', value: formatTime(data.time) },
    { label: '\u7fa4\u53f7', value: data.group_id || '\u65e0' },
    { label: '\u7528\u6237', value: data.user_id || '\u65e0' },
    { label: '\u539f\u56e0', value: data.reason || '\u65e0' },
    { label: '\u4fdd\u62a4', value: data.guard || '\u65e0' },
    { label: '\u5339\u914d\u5173\u952e\u8bcd', value: data.matched_keyword || '\u65e0' },
    { label: '\u4e0a\u6b21\u5206\u503c', value: data.previous_score ?? 0 },
    { label: '\u5f53\u524d\u5206\u503c', value: data.current_score ?? 0 },
    { label: '\u5206\u503c\u53d8\u5316\u8bf4\u660e', value: `${data.previous_score ?? 0} -> ${data.current_score ?? 0} (${Number(data.delta ?? 0) > 0 ? '+' : ''}${Number(data.delta ?? 0)})` },
  ]);

  renderPreviewSections([
    { label: '\u6587\u672c\u9884\u89c8', value: data.text_preview || '\u65e0' },
    { label: '\u539f\u56e0\u8bf4\u660e', value: data.reason || '\u65e0' },
    { label: '\u4fdd\u62a4\u72b6\u6001', value: data.guard || '\u65e0' },
  ]);

  if (data.group_id && data.user_id) {
    try {
      const sessionId = `group:${data.group_id}`;
      const profile = await fetchJson(`/api/profile-detail?sessionId=${encodeURIComponent(sessionId)}&userId=${encodeURIComponent(data.user_id)}`);
      renderLinkedProfileSummary(profile);
    } catch {
      renderLinkedProfileSummary(null);
    }
  } else {
    renderLinkedProfileSummary(null);
  }

  setRawJson(data);
  setDetailViewMode('content');
  bindCommonActions();
}

const runner = location.pathname.includes('usage-log-detail') ? initUsageLogDetail : initAffinityLogDetail;
bindCommonActions();
bindDetailStateActions();
runner().catch(error => {
  renderFatalError(error);
});
