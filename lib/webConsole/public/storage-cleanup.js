// 系统设置页「日志与存储」：概览 → 预览 → 确认清理。
// 后端白名单与路径边界在 storageCleanupConsole.js；这里只负责展示与两步确认。
(function () {
  const request = window.CrystelfRequest || {};
  const box = document.getElementById('storage-cleanup-box');
  const refreshBtn = document.getElementById('storage-refresh-btn');
  if (!box) return;

  const RETENTION_OPTIONS = [1, 3, 7, 14, 30, 90];
  const PREVIEW_FILE_LIMIT = 10;

  let overview = null;
  const previews = new Map(); // categoryId -> { retentionDays, data }
  const results = new Map(); // categoryId -> { retentionDays, text, tone }

  function escapeHtml(value) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(value);
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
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

  function formatTime(value) {
    if (!value) return '—';
    if (typeof window.formatTime === 'function') return window.formatTime(value);
    return String(value);
  }

  function retentionOptionsHtml(category) {
    const days = new Set(RETENTION_OPTIONS);
    days.add(Number(category.retentionDays) || 7);
    return [...days].sort((left, right) => left - right).map(day => `
      <option value="${day}"${day === Number(category.retentionDays) ? ' selected' : ''}>${day} 天</option>
    `).join('');
  }

  function renderPreview(category) {
    const preview = previews.get(category.id);
    if (!preview) return '';
    const data = preview.data;
    const files = (data.files || []).slice(0, PREVIEW_FILE_LIMIT);
    const actionLabel = data.action === 'truncate' ? '清空' : '删除';
    const skipParts = [
      data.skipped?.active ? `活跃跳过 ${data.skipped.active}` : '',
      data.skipped?.symlink ? `符号链接跳过 ${data.skipped.symlink}` : '',
      data.skipped?.outsideRoot ? `越界跳过 ${data.skipped.outsideRoot}` : '',
      data.kept?.tooNew ? `保留期内 ${data.kept.tooNew}` : '',
    ].filter(Boolean);
    return `
      <div class="storage-preview" data-storage-preview="${escapeHtml(category.id)}">
        <div>
          将${actionLabel} <strong>${data.candidateCount}</strong> 个文件，释放 <strong>${formatBytes(data.totalBytes)}</strong>
          （保留 ${preview.retentionDays} 天）
        </div>
        ${skipParts.length ? `<div class="setting-help">${skipParts.join(' · ')}</div>` : ''}
        ${data.truncated ? '<div class="setting-help tone-error">目录过大，扫描已达上限，结果可能不完整。</div>' : ''}
        ${files.length ? `
          <ul class="storage-file-list">
            ${files.map(file => `<li>${escapeHtml(file.relativePath)} · ${formatBytes(file.size)} · ${escapeHtml(formatTime(file.mtime))}</li>`).join('')}
          </ul>
          ${data.filesTruncated ? `<div class="setting-help">仅列出前 ${files.length} 个，共 ${data.candidateCount} 个。</div>` : ''}
        ` : ''}
        <div class="actions">
          <button type="button" class="danger" data-storage-action="apply" data-category="${escapeHtml(category.id)}"${data.candidateCount ? '' : ' disabled'}>确认清理</button>
          <button type="button" data-storage-action="cancel" data-category="${escapeHtml(category.id)}">取消</button>
        </div>
      </div>
    `;
  }

  function renderResult(category) {
    const result = results.get(category.id);
    if (!result) return '';
    return `<div class="setting-status ${result.tone === 'error' ? 'tone-error' : ''}" data-storage-result="${escapeHtml(category.id)}">${escapeHtml(result.text)}</div>`;
  }

  function render() {
    if (!overview || !Array.isArray(overview.categories)) {
      box.innerHTML = '<div class="setting-status tone-error">无法读取存储概览。</div>';
      return;
    }
    box.innerHTML = overview.categories.map(category => `
      <div class="storage-category" data-category="${escapeHtml(category.id)}">
        <div class="storage-category-head">
          <div>
            <strong>${escapeHtml(category.label)}</strong>
            <div class="setting-help">
              ${escapeHtml(category.root)}
              ${category.exists
                ? ` · ${category.fileCount} 个文件 · ${formatBytes(category.totalBytes)} · 最早 ${escapeHtml(formatTime(category.oldestMtime))}`
                : ' · 目录不存在'}
            </div>
          </div>
          <div class="actions">
            <label class="inline-check">保留
              <select data-storage-retention="${escapeHtml(category.id)}" aria-label="${escapeHtml(category.label)}保留期">${retentionOptionsHtml(category)}</select>
            </label>
            <button type="button" data-storage-action="preview" data-category="${escapeHtml(category.id)}"${category.exists ? '' : ' disabled'}>预览</button>
          </div>
        </div>
        <div class="setting-help">${escapeHtml(category.description)}</div>
        ${renderPreview(category)}
        ${renderResult(category)}
      </div>
    `).join('');
  }

  function currentRetention(categoryId) {
    const select = box.querySelector(`[data-storage-retention="${categoryId}"]`);
    const value = Number(select?.value);
    return Number.isInteger(value) && value > 0 ? value : null;
  }

  async function loadOverview() {
    box.innerHTML = '加载中...';
    try {
      const response = await request.fetchJson?.('/api/system/storage/overview');
      overview = response?.data || response;
      render();
    } catch (error) {
      box.innerHTML = `<div class="setting-status tone-error">读取存储概览失败：${escapeHtml(error?.message || '未知错误')}</div>`;
    }
  }

  async function runPreview(categoryId) {
    const retentionDays = currentRetention(categoryId);
    results.delete(categoryId);
    try {
      const response = await request.postJson?.('/api/system/storage/cleanup/preview', { category: categoryId, retentionDays });
      previews.set(categoryId, { retentionDays, data: response?.data || response });
    } catch (error) {
      previews.delete(categoryId);
      results.set(categoryId, { tone: 'error', text: `预览失败：${error?.message || '未知错误'}` });
    }
    render();
  }

  async function runApply(categoryId) {
    const preview = previews.get(categoryId);
    const retentionDays = preview?.retentionDays ?? currentRetention(categoryId);
    try {
      const response = await request.postJson?.('/api/system/storage/cleanup/apply', { category: categoryId, retentionDays, confirm: true });
      const data = response?.data || response;
      const failureCount = Array.isArray(data.failures) ? data.failures.length : 0;
      results.set(categoryId, {
        tone: failureCount ? 'error' : '',
        text: `已处理 ${data.processed} 个文件，释放 ${formatBytes(data.freedBytes)}${failureCount ? `；失败 ${failureCount} 个（${data.failures.slice(0, 3).map(item => `${item.relativePath}: ${item.reason}`).join('；')}）` : ''}`,
      });
    } catch (error) {
      results.set(categoryId, { tone: 'error', text: `清理失败：${error?.message || '未知错误'}` });
    }
    previews.delete(categoryId);
    await loadOverview();
  }

  box.addEventListener('click', event => {
    const button = event.target.closest('[data-storage-action]');
    if (!button || button.disabled) return;
    const categoryId = button.dataset.category;
    const action = button.dataset.storageAction;
    if (action === 'preview') runPreview(categoryId);
    else if (action === 'apply') runApply(categoryId);
    else if (action === 'cancel') {
      previews.delete(categoryId);
      render();
    }
  });

  box.addEventListener('change', event => {
    const select = event.target.closest('[data-storage-retention]');
    if (!select) return;
    previews.delete(select.dataset.storageRetention);
    results.delete(select.dataset.storageRetention);
    render();
  });

  refreshBtn?.addEventListener('click', () => {
    previews.clear();
    results.clear();
    loadOverview();
  });

  loadOverview();
})();
