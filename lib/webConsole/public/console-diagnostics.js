// 控制台诊断页：日志排查 + 页面巡检与脱敏排障包
// 这两个工具原先在控制台首页（index.html），现已迁到独立页面，首页只留入口链接。
// 依赖：auth.js 提供 window.CrystelfRequest；dashboard-core.js 提供 escapeHtml / formatNumber /
// formatTime / postJson / openModal；dashboard-support.js 提供 window.CrystelfConsolePageCheck
// 与 window.CrystelfSupportBundle。

function renderLogDiagnosisResult(data = {}) {
  const box = document.getElementById('log-diagnosis-result');
  if (!box) return;
  const files = Array.isArray(data.selectedFiles) && data.selectedFiles.length > 0
    ? data.selectedFiles
    : (Array.isArray(data.files) ? data.files.filter(item => item.selected) : []);
  const fileHtml = files.length > 0
    ? files.map(item => `
      <span class="detail-tag ${Number(item.hitCount || 0) > 0 ? 'tone-error' : 'tone-neutral'}">
        ${escapeHtml(item.displayPath || '未知日志')} · 命中 ${formatNumber(item.hitCount || 0)}
      </span>
    `).join('')
    : '<span class="detail-tag tone-neutral">未选中日志片段</span>';
  const usage = data.usage
    ? `用量 ${formatNumber(Number(data.usage.total_tokens || data.usage.totalTokens || 0))}`
    : '用量暂无';

  box.innerHTML = [
    '<div class="log-diagnosis-summary">',
    `<span>排查时间：${escapeHtml(formatTime(data.diagnosedAt))}</span>`,
    `<span>命中：${escapeHtml(formatNumber(data.hitCount || 0))}</span>`,
    `<span>来源：${escapeHtml(data.source || 'auto')}</span>`,
    `<span>${escapeHtml(usage)}</span>`,
    '</div>',
    `<div class="detail-tags log-diagnosis-files">${fileHtml}</div>`,
    '<div class="log-diagnosis-analysis">',
    `<pre>${escapeHtml(data.analysis || '暂无排查结论')}</pre>`,
    '</div>',
    data.excerptPreview
      ? `<details class="log-diagnosis-preview"><summary>查看送检日志片段预览</summary><pre>${escapeHtml(data.excerptPreview)}</pre></details>`
      : '',
  ].join('');
}

function setLogDiagnosisLoading(isLoading) {
  const button = document.getElementById('log-diagnosis-run-btn');
  if (!button) return;
  button.disabled = isLoading;
  button.textContent = isLoading ? '排查中...' : '开始排查';
}

async function runLogDiagnosis() {
  const box = document.getElementById('log-diagnosis-result');
  if (box) {
    box.innerHTML = '<div class="setting-help">正在读取日志并生成排查建议，请稍等...</div>';
  }
  setLogDiagnosisLoading(true);
  try {
    const data = await postJson('/api/logs/diagnose', {
      source: document.getElementById('log-diagnosis-source')?.value || 'auto',
      includeWarnings: document.getElementById('log-diagnosis-include-warnings')?.checked !== false,
    });
    renderLogDiagnosisResult(data);
  } catch (error) {
    if (box) {
      box.innerHTML = `<div class="setting-status tone-error">日志排查失败：${escapeHtml(error.message)}</div>`;
    }
  } finally {
    setLogDiagnosisLoading(false);
  }
}

document.getElementById('log-diagnosis-run-btn')?.addEventListener('click', () => {
  runLogDiagnosis();
});

document.getElementById('console-page-check-run-btn')?.addEventListener('click', () => {
  window.CrystelfConsolePageCheck?.run?.().catch(error => {
    const box = document.getElementById('console-page-check-result');
    if (box) {
      box.innerHTML = `<div class="setting-status tone-error">页面巡检失败：${escapeHtml(error.message || '未知错误')}</div>`;
    }
  });
});

document.getElementById('support-bundle-export-btn')?.addEventListener('click', () => {
  window.CrystelfSupportBundle?.export?.();
});
