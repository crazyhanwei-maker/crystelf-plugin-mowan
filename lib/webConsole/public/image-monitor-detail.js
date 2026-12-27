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
  if (!value) return '未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatImageMonitorAction(action) {
  switch (String(action || '').trim().toLowerCase()) {
    case 'alert':
    case 'warn':
      return '告警提示';
    case 'recall':
      return '自动撤回';
    // 运行时把 ignore 归一为 record，展示同样按记录处理，不能显示成“不处置”。
    case 'ignore':
    case 'record':
    default:
      return '仅记录';
  }
}

function formatImageMonitorRisk(level) {
  switch (String(level || '').trim().toLowerCase()) {
    case 'high':
      return '高风险';
    case 'medium':
      return '中风险';
    case 'low':
      return '低风险';
    case 'none':
    default:
      return '无风险';
  }
}

function formatMemeSaveStatus(data = {}) {
  if (data.memeSaved === true) return '已入库';
  if (data.isMeme !== true) return '未入库：非表情包';
  const reasonMap = {
    save_disabled: '未入库：保存关闭',
    unknown_character: '未入库：角色未知',
    filter_not_matched: '未入库：未命中白名单',
  };
  return reasonMap[String(data.memeSaveReason || '')] || '未入库';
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

function setRawJson(data) {
  const box = document.getElementById('raw-json-box');
  if (box) box.textContent = JSON.stringify(data, null, 2);
}

// 状态卡只渲染进 .page 内的 #detail-state-root，绝不替换 document.body / documentElement 子节点，
// 以完整保留 console-shell.js 挂载的侧栏、顶栏与全局对话框节点。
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
    if (origin.closest('[data-action="reload-page"]')) {
      event.preventDefault();
      window.location.reload();
    }
  });
}

const IMAGE_MONITOR_LIST_HREF = '/image-monitor-center.html';

function renderDetailStateCard(options = {}) {
  bindDetailStateActions();
  setDetailViewMode('state');
  const meta = document.getElementById('detail-meta');
  if (meta) meta.textContent = options.metaText || '请先从列表选择记录';

  const root = document.getElementById('detail-state-root');
  if (!root) return;
  const kind = options.kind || 'empty';
  const iconSvg = kind === 'empty'
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6"/></svg>';
  const listHref = sanitizeUrl(options.listHref || IMAGE_MONITOR_LIST_HREF, { allowRelative: true }) || IMAGE_MONITOR_LIST_HREF;
  const showReload = options.showReload !== false;
  const techText = String(options.techText || '').trim();

  root.innerHTML = `
    <section class="detail-state-card is-${escapeHtml(kind)}" data-state-kind="${escapeHtml(kind)}" aria-live="polite">
      <div class="detail-state-icon" aria-hidden="true">${iconSvg}</div>
      ${options.pill ? `<span class="detail-state-pill">${escapeHtml(options.pill)}</span>` : ''}
      <h2 class="detail-state-title">${escapeHtml(options.title || '')}</h2>
      <p class="detail-state-desc">${escapeHtml(options.description || '')}</p>
      <div class="detail-state-actions">
        <a class="detail-state-btn detail-state-btn-primary" data-action="back-list" href="${escapeHtml(listHref)}">返回列表</a>
        ${showReload ? '<button type="button" class="detail-state-btn detail-state-btn-secondary" data-action="reload-page">重新加载</button>' : ''}
      </div>
      ${techText ? `<details class="detail-state-tech"><summary>技术详情</summary><pre class="detail-state-tech-pre">${escapeHtml(techText)}</pre></details>` : ''}
    </section>
  `;
}

function renderFatalError(error) {
  const status = Number(error?.status || 0) || 0;
  const rawMessage = error?.message || String(error || 'Unknown error');
  const requestUrl = error?.url || '';
  const isNotFound = status === 404;
  const techLines = [
    `原始报错：${rawMessage}`,
    requestUrl ? `接口地址：${requestUrl}` : '',
    status ? `HTTP 状态码：${status}` : '',
    error?.serverMessage ? `服务端信息：${error.serverMessage}` : '',
    `页面地址：${location.pathname}${location.search}`,
  ].filter(Boolean).join('\n');

  renderDetailStateCard({
    kind: isNotFound ? 'not-found' : 'error',
    pill: status ? `HTTP ${status}` : '请求异常',
    metaText: isNotFound ? '记录不存在或已被清理' : '请求异常，请稍后重试',
    title: isNotFound ? '未找到该监控记录' : '详情暂时无法打开',
    description: isNotFound
      ? '该图片监控记录可能已被清理、链接中的 ID 有误，或记录类型（审核 / 表情包）与参数不符，可返回图片监控中心查看现有记录。'
      : '请求详情数据时出现异常，可能是网络波动或服务暂时繁忙，可重新加载或返回图片监控中心查看其他记录。',
    showReload: true,
    techText: techLines,
  });
}

function renderMissingParams(message) {
  renderDetailStateCard({
    kind: 'empty',
    pill: '未传入记录 ID',
    metaText: '请先从列表选择记录',
    title: '请先从列表选择一条记录',
    description: message || '请先从图片监控中心打开某条记录的详情页。',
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
  document.getElementById('detail-main').innerHTML = items.map(item => `
    <div class="kv-item">
      <div class="kv-head">
        <div class="kv-label">${escapeHtml(item.label)}</div>
      </div>
      <div class="kv-value">${escapeHtml(item.value)}</div>
    </div>
  `).join('');
}

function renderPreviewSections(items) {
  document.getElementById('detail-preview').innerHTML = items.map(item => {
    const rawValue = String(item.value || '无');
    const compact = rawValue.length <= 120 && !rawValue.includes('\n');
    return `
    <div class="preview-section${compact ? ' preview-section-compact' : ''}">
      <div class="preview-head"><h3>${escapeHtml(item.label)}</h3></div>
      <pre class="preview-box${compact ? ' preview-box-compact' : ''}">${escapeHtml(rawValue)}</pre>
    </div>
  `;
  }).join('');
}

function renderActionItem(item, options = {}) {
  const label = escapeHtml(item.label);
  const href = sanitizeUrl(item.href, { allowRelative: true });

  if (href) {
    const externalAttrs = options.newTab ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a class="link-btn" href="${escapeHtml(href)}"${externalAttrs}>${label}</a>`;
  }

  return `<button data-copy-value="${escapeHtml(item.copyValue || '')}">${label}</button>`;
}

function renderDetailActions(items) {
  document.getElementById('detail-actions').innerHTML = items.map(item => renderActionItem(item)).join('');
  document.getElementById('detail-actions-panel').innerHTML = items.map(item => renderActionItem(item, { newTab: true })).join(' ');
}

function buildImageMonitorDisplayUrls(value) {
  const data = typeof value === 'string' ? { originalImageUrl: value } : (value || {});
  const originalImageUrl = String(data.originalImageUrl || data.imageUrl || data.sourceUrl || '').trim();
  const safeOriginalImageUrl = sanitizeUrl(originalImageUrl, { allowRelative: false });
  const safePreviewUrl = sanitizeUrl(data.previewUrl || '', { allowRelative: true });
  const safeOpenImageUrl = sanitizeUrl(data.openImageUrl || '', { allowRelative: true });
  return {
    originalImageUrl,
    previewUrl: safePreviewUrl || (safeOriginalImageUrl ? `/api/image-proxy?url=${encodeURIComponent(safeOriginalImageUrl)}` : ''),
    openImageUrl: safeOpenImageUrl || safeOriginalImageUrl,
  };
}

function renderImagePreview(value) {
  const box = document.getElementById('detail-image-preview');
  const urls = buildImageMonitorDisplayUrls(value);

  if (!urls.previewUrl) {
    box.innerHTML = '<div class="detail-placeholder">这条记录没有可预览的图片地址</div>';
    return;
  }

  const openImageUrl = urls.openImageUrl || urls.previewUrl;
  box.innerHTML = `
    <div class="image-preview-shell">
      <a class="image-preview-link" href="${escapeHtml(openImageUrl)}" target="_blank" rel="noopener noreferrer">
        <img id="detail-image" class="image-preview" src="${escapeHtml(urls.previewUrl)}" alt="图片监控预览" referrerpolicy="no-referrer" />
      </a>
      <div class="image-preview-actions">
        <a class="link-btn" href="${escapeHtml(openImageUrl)}" target="_blank" rel="noopener noreferrer">打开图片</a>
      </div>
    </div>
  `;

  const img = document.getElementById('detail-image');
  img?.addEventListener('error', () => {
    box.innerHTML = `
      <div class="detail-placeholder">
        图片预览加载失败，本地文件可能不存在，或外链已过期。<br />
        <a class="link-btn" href="${escapeHtml(openImageUrl)}" target="_blank" rel="noopener noreferrer">尝试打开图片</a>
      </div>
    `;
  }, { once: true });
}

function bindCommonActions() {
  if (document.body?.dataset.imageDetailCommonBound === '1') return;
  if (document.body) document.body.dataset.imageDetailCommonBound = '1';
  document.getElementById('toggle-raw-btn')?.addEventListener('click', () => {
    document.getElementById('raw-json-box')?.classList.toggle('hidden');
  });

  document.getElementById('copy-json-btn')?.addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById('raw-json-box')?.textContent || '').catch(() => {});
  });

  document.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.dataset.copyValue !== undefined) {
      navigator.clipboard.writeText(target.dataset.copyValue).catch(() => {});
    }
  });
}

async function init() {
  const params = new URLSearchParams(location.search);
  const id = params.get('id') || '';
  const type = params.get('type') || 'review';
  if (!id) {
    renderMissingParams('请先从图片监控中心打开某条记录的详情页。未传入记录 ID 时无法定位具体图片记录。');
    bindCommonActions();
    return;
  }
  const data = await fetchJson(`/api/logs/image-monitor/detail?id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}`);
  const displayUrls = buildImageMonitorDisplayUrls(data);
  const originalImageUrl = data.originalImageUrl || data.imageUrl || data.sourceUrl || '';

  document.getElementById('detail-meta').textContent = `${type === 'meme' ? '表情包入库记录' : '图片监控审核记录'} · ${formatTime(data.reviewedAt || data.savedAt)}`;

  renderCards([
    { label: '记录类型', value: type === 'meme' ? '表情包入库' : '图片审核' },
    { label: '风险等级', value: formatImageMonitorRisk(data.riskLevel), tone: data.riskLevel === 'high' ? 'error' : data.riskLevel === 'medium' ? 'neutral' : 'success' },
    { label: '表情包判定', value: data.isMeme ? '是' : '否' },
    { label: '入库状态', value: formatMemeSaveStatus(data), tone: data.memeSaved === true ? 'success' : 'neutral' },
    { label: '表情情绪', value: data.memeEmotion || data.emotion || 'default' },
    { label: '处理方式', value: formatImageMonitorAction(data.violationAction) },
    { label: '是否告警', value: data.alerted ? '是' : '否' },
    { label: '是否撤回', value: data.recalled ? '是' : '否' },
  ]);

  renderDetailActions([
    { label: '复制图片地址', copyValue: originalImageUrl },
    { label: '复制消息 ID', copyValue: data.messageId || '' },
    { label: '复制图片哈希', copyValue: data.hash || '' },
    { label: '打开图片', href: displayUrls.openImageUrl || displayUrls.previewUrl },
  ]);

  renderImagePreview(data);

  renderKeyValues([
    { label: '时间', value: formatTime(data.reviewedAt || data.savedAt) },
    { label: '群号', value: data.groupId || '无' },
    { label: '用户', value: data.userId || '无' },
    { label: '角色目录', value: data.character || data.folder || '未知' },
    { label: '识别角色', value: data.memeCharacter || '无' },
    { label: '情绪目录', value: data.emotion || data.memeEmotion || 'default' },
    { label: '相对目录', value: data.relativeDir || '无' },
    { label: '消息 ID', value: data.messageId || '无' },
    { label: '风险等级', value: formatImageMonitorRisk(data.riskLevel) },
    { label: '处理方式', value: formatImageMonitorAction(data.violationAction) },
    { label: '入库状态', value: formatMemeSaveStatus(data) },
    { label: '是否告警', value: data.alerted ? '是' : '否' },
    { label: '是否撤回', value: data.recalled ? '是' : '否' },
    { label: '文件名', value: data.fileName || '无' },
    { label: '入库文件', value: data.memeFileName || '无' },
    { label: '图片哈希', value: data.hash || '无' },
    { label: '预览来源', value: data.localImageAvailable ? '本地文件' : '原始 URL' },
    { label: '本地预览文件', value: data.localImagePath || data.reviewRelativePath || data.relativeDir || '无' },
    { label: '原始图片地址', value: data.originalImageUrl || data.imageUrl || data.sourceUrl || '无' },
  ]);

  renderPreviewSections([
    { label: '标签', value: Array.isArray(data.memeTags) ? data.memeTags.join('、') : '无' },
    { label: '入库关键词', value: Array.isArray(data.memeKeywords) && data.memeKeywords.length > 0 ? data.memeKeywords.join('、') : '无' },
    { label: '文件名关键词', value: Array.isArray(data.keywords) && data.keywords.length > 0 ? data.keywords.join('、') : '无' },
    { label: '风险分类', value: Array.isArray(data.riskCategories) ? data.riskCategories.join('、') : '无' },
    { label: '摘要', value: data.summary || data.error || '无' },
  ]);

  setRawJson(data);
  setDetailViewMode('content');
  bindCommonActions();
}

bindCommonActions();
bindDetailStateActions();
init().catch(error => {
  renderFatalError(error);
});
