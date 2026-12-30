// 更新日志页：读取 /api/update-log（GIT.md 更新记录章节），artd 时间线风格渲染。
// 检查更新与安全更新统一跳转 /version-update.html，本页不再直接调用旧的公开 main 检查/更新接口。
(function () {
  'use strict';

  function escapeHtml(value = '') {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderInlineText(value = '') {
    // 先整体 HTML 转义防 XSS，再将 Markdown 行内代码标记 `...` 渲染为 <code>
    return escapeHtml(value).replace(/`([^`\n]+)`/g, '<code class="update-log-code">$1</code>');
  }

  function detectChangeType(item) {
    const match = String(item).match(/^(新增|修复|优化|调整|重构|移除|安全|性能|官网)[:：]/);
    if (!match) return { type: '', text: item };
    const labels = {
      新增: '新增',
      修复: '修复',
      优化: '优化',
      调整: '调整',
      重构: '重构',
      移除: '移除',
      安全: '安全',
      性能: '性能',
      官网: '官网',
    };
    return { type: labels[match[1]] || '', text: String(item).slice(match[0].length).trim() };
  }

  function renderTimeline(versions, currentVersion) {
    const box = document.getElementById('update-log-timeline');
    if (!box) return;
    if (!versions.length) {
      box.innerHTML = '<div class="setting-status">暂无更新记录。GIT.md 中未找到更新记录章节。</div>';
      return;
    }
    box.innerHTML = versions.map((version, index) => {
      const isLatest = version.version === currentVersion || (index === 0 && !currentVersion);
      const items = (version.items || []).map(raw => {
        const { type, text } = detectChangeType(raw);
        const chip = type
          ? `<span class="update-log-chip update-log-chip-${encodeURIComponent(type)}">${escapeHtml(type)}</span>`
          : '<span class="update-log-mini-dot" aria-hidden="true"></span>';
        return `<div class="update-log-item">${chip}<span>${renderInlineText(text || raw)}</span></div>`;
      }).join('');
      // 旧版本默认折叠（当前版本保持展开），点击标题展开/收起
      return `
        <div class="update-log-version${isLatest ? ' is-latest' : ' is-collapsed'}">
          <div class="update-log-version-node"><span class="update-log-version-dot"></span></div>
          <div class="update-log-version-body">
            <div class="update-log-version-head"${isLatest ? '' : ' role="button" tabindex="0" aria-expanded="false"'}>
              <strong>v${escapeHtml(version.version)}</strong>
              ${isLatest
                ? '<span class="update-log-current-tag">当前版本</span>'
                : `<span class="update-log-version-count">${(version.items || []).length} 条</span><span class="update-log-version-chevron" aria-hidden="true">▾</span>`}
            </div>
            <div class="update-log-items">${items}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  const timelineBox = document.getElementById('update-log-timeline');
  timelineBox?.addEventListener('click', event => {
    const head = event.target.closest?.('.update-log-version:not(.is-latest) .update-log-version-head');
    if (!head) return;
    const version = head.closest('.update-log-version');
    const collapsed = version.classList.toggle('is-collapsed');
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  });
  timelineBox?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const head = event.target.closest?.('.update-log-version:not(.is-latest) .update-log-version-head');
    if (!head) return;
    event.preventDefault();
    head.click();
  });

  async function load() {
    const box = document.getElementById('update-log-timeline');
    try {
      const data = await fetch('/api/update-log', { cache: 'no-store' }).then(r => r.json());
      if (!data?.success) throw new Error(data?.error || '加载失败');
      const tag = document.getElementById('update-log-version-tag');
      if (tag) tag.textContent = `当前版本 v${data.currentVersion || '?'}`;
      renderTimeline(data.versions || [], data.currentVersion || '');
    } catch (error) {
      if (box) box.innerHTML = `<div class="setting-status tone-error">更新日志加载失败：${escapeHtml(error.message || error)}</div>`;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', load);
  } else {
    load();
  }
})();
