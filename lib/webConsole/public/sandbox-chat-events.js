// 输入变化：持久化 + 防抖预览系统提示词（不再每敲一个字符就打一次后端）
const previewInputIds = [
  'sandbox-session-id', 'sandbox-user-id', 'sandbox-group-id', 'sandbox-user-name',
  'sandbox-bot-name', 'sandbox-is-master', 'sandbox-model', 'sandbox-temperature',
  'sandbox-max-tokens', 'sandbox-context-note', 'sandbox-group-history',
  'sandbox-memories', 'sandbox-system-prompt', 'sandbox-input',
  'sandbox-knowledge-base', 'sandbox-knowledge-topk', 'sandbox-knowledge-filter-tags',
];

previewInputIds.forEach(id => {
  const el = document.getElementById(id);
  if (!el) return;
  const handler = () => {
    if (id === 'sandbox-group-history') syncGroupHistoryEditorFromText();
    if (id === 'sandbox-memories') syncMemoryEditorFromText();
    if (id === 'sandbox-knowledge-base') syncKnowledgeEditorFromText();
    persistSandboxState();
    refreshSystemPromptPreview();
    if (['sandbox-session-id', 'sandbox-user-id', 'sandbox-group-id'].includes(id)) {
      scheduleConfigStatusRefresh();
    }
  };
  el.addEventListener('input', handler);
  if (el.tagName === 'SELECT') el.addEventListener('change', handler);
});

// 对比模型输入持久化（不触发提示词预览，因为对比参数不进主系统提示词）
['sandbox-web-read-url', 'sandbox-web-read-max-length', 'sandbox-compare-model-a', 'sandbox-compare-model-b', 'sandbox-compare-temp-a', 'sandbox-compare-temp-b'].forEach(id => {
  document.getElementById(id)?.addEventListener('input', () => persistSandboxState());
});

let configStatusTimer = null;
function scheduleConfigStatusRefresh() {
  if (configStatusTimer) clearTimeout(configStatusTimer);
  configStatusTimer = setTimeout(() => refreshConfigStatus().catch(() => {}), 300);
}

document.getElementById('sandbox-send-btn').addEventListener('click', () => {
  sendSandboxMessage().catch(() => {});
});

document.getElementById('sandbox-web-read-btn').addEventListener('click', () => {
  runWebRead().catch(() => {});
});

document.getElementById('sandbox-web-read-inject-btn').addEventListener('click', () => {
  injectWebReadIntoInput();
});

document.getElementById('sandbox-web-read-url').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    runWebRead().catch(() => {});
  }
});

document.getElementById('sandbox-input').addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    sendSandboxMessage().catch(() => {});
  }
});

// 气泡内复制按钮
document.getElementById('sandbox-history').addEventListener('click', event => {
  const btn = event.target.closest?.('[data-bubble-copy]');
  if (!btn) return;
  const item = sandboxState.history[Number(btn.dataset.bubbleCopy)];
  if (!item) return;
  copySandboxText(item.content || '', btn);
});

async function copySandboxText(text, btn) {
  try {
    await navigator.clipboard.writeText(text || '');
  } catch {
    const helper = document.createElement('textarea');
    helper.value = text || '';
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    try { document.execCommand('copy'); } catch {}
    helper.remove();
  }
  if (btn) {
    const original = btn.textContent;
    btn.textContent = '✓';
    setTimeout(() => { btn.textContent = original; }, 1000);
  }
}

document.getElementById('sandbox-group-history-editor').addEventListener('input', () => {
  syncGroupHistoryTextFromEditor();
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-group-history-editor').addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.dataset.historyAction !== 'remove') return;
  target.closest('.sandbox-history-row')?.remove();
  if (document.querySelectorAll('.sandbox-history-row:not(.sandbox-memory-row):not(.sandbox-knowledge-row)').length === 0) {
    renderGroupHistoryEditor([{ nickname: '', userId: '', type: 'text', content: '' }]);
  }
  syncGroupHistoryTextFromEditor();
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-add-history-row-btn').addEventListener('click', () => {
  const rows = getGroupHistoryRowsFromEditor();
  rows.push({ nickname: '', userId: '', type: 'text', content: '' });
  renderGroupHistoryEditor(rows);
});

document.getElementById('sandbox-memory-editor').addEventListener('input', () => {
  syncMemoryTextFromEditor();
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-knowledge-editor')?.addEventListener('input', () => {
  syncKnowledgeTextFromEditor();
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-memory-editor').addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.dataset.memoryAction !== 'remove') return;
  target.closest('.sandbox-memory-row')?.remove();
  if (document.querySelectorAll('.sandbox-memory-row').length === 0) {
    renderMemoryEditor([{ keywords: '', content: '', createdAt: '' }]);
  }
  syncMemoryTextFromEditor();
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-knowledge-editor')?.addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.dataset.knowledgeAction !== 'remove') return;
  target.closest('.sandbox-knowledge-row')?.remove();
  if (document.querySelectorAll('.sandbox-knowledge-row').length === 0) {
    renderKnowledgeEditor([{ title: '', tags: '', content: '' }]);
  }
  syncKnowledgeTextFromEditor();
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-add-memory-row-btn').addEventListener('click', () => {
  const rows = getMemoryRowsFromEditor();
  rows.push({ keywords: '', content: '', createdAt: '' });
  renderMemoryEditor(rows);
});

document.getElementById('sandbox-add-knowledge-row-btn')?.addEventListener('click', () => {
  const rows = getKnowledgeRowsFromEditor();
  rows.push({ title: '', tags: '', content: '' });
  renderKnowledgeEditor(rows);
});

document.getElementById('sandbox-fill-knowledge-demo-btn')?.addEventListener('click', () => {
  renderKnowledgeEditor([
    { title: '验证功能', tags: '', content: '新成员进群后可开启验证，管理员可手动重置或绕过验证。' },
    { title: '欢迎功能', tags: '', content: '支持欢迎文案与欢迎图片配置。' },
  ]);
  syncKnowledgeTextFromEditor();
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-clear-knowledge-btn')?.addEventListener('click', () => {
  renderKnowledgeEditor([{ title: '', tags: '', content: '' }]);
  syncKnowledgeTextFromEditor();
  renderRagMatches([]);
  renderRagDebug({});
  persistSandboxState();
});

document.getElementById('sandbox-clear-btn').addEventListener('click', () => {
  sandboxState.history = [];
  sandboxState.compareResult = null;
  renderHistory();
  renderCompareResult();
  renderMediaResult({});
  document.getElementById('sandbox-raw').textContent = '尚无原始响应';
  document.getElementById('sandbox-tool-calls').innerHTML = '<div class="list-item">尚未触发工具调用，也暂无最终回答</div>';
  document.getElementById('sandbox-summary').textContent = '尚未发送请求';
  persistSandboxState();
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-save-template-btn').addEventListener('click', () => {
  saveCurrentAsTemplate();
});

document.getElementById('sandbox-custom-template-list').addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const action = target.dataset.templateAction;
  const name = target.dataset.templateName;
  if (!action || !name) return;
  if (action === 'load') applyCustomTemplate(name);
  if (action === 'delete') deleteCustomTemplate(name);
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-snapshot-list').addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const action = target.dataset.snapshotAction;
  const name = target.dataset.snapshotName;
  if (!action || !name) return;
  if (action === 'load') applySnapshot(name);
  if (action === 'delete') deleteSnapshot(name);
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-knowledge-library-list')?.addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const action = target.dataset.knowledgeLibraryAction;
  const name = target.dataset.knowledgeLibraryName;
  if (!action || !name) return;
  if (action === 'load') applyKnowledgeLibrary(name);
  if (action === 'delete') deleteKnowledgeLibrary(name);
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-copy-last-btn').addEventListener('click', event => {
  const lastAssistant = [...sandboxState.history].reverse().find(item => item.role === 'assistant' && !item.pending);
  copySandboxText(lastAssistant?.content || '（暂无回复可复制）', event.currentTarget);
});

document.getElementById('sandbox-copy-prompt-btn').addEventListener('click', event => {
  copySandboxText(document.getElementById('sandbox-system-prompt-preview').textContent || '', event.currentTarget);
});

document.getElementById('sandbox-refresh-prompt-btn').addEventListener('click', () => {
  refreshSystemPromptPreview(true);
});

document.getElementById('sandbox-export-btn').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({
    exportedAt: new Date().toISOString(),
    history: sandboxState.history,
    compareResult: sandboxState.compareResult,
    summary: document.getElementById('sandbox-summary').textContent,
    raw: document.getElementById('sandbox-raw').textContent,
  }, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'sandbox-chat-export.json';
  link.click();
  URL.revokeObjectURL(url);
});

document.getElementById('sandbox-export-templates-btn').addEventListener('click', () => {
  exportCustomTemplates();
});

document.getElementById('sandbox-save-snapshot-btn').addEventListener('click', () => {
  saveCurrentAsSnapshot();
});

document.getElementById('sandbox-save-knowledge-library-btn')?.addEventListener('click', () => {
  saveCurrentAsKnowledgeLibrary();
});

document.getElementById('sandbox-export-snapshots-btn').addEventListener('click', () => {
  exportSnapshots();
});

document.getElementById('sandbox-export-knowledge-library-btn')?.addEventListener('click', () => {
  exportKnowledgeLibraries();
});

document.getElementById('sandbox-import-snapshots-btn').addEventListener('click', () => {
  document.getElementById('sandbox-import-snapshots-input').click();
});

document.getElementById('sandbox-import-knowledge-library-btn')?.addEventListener('click', () => {
  document.getElementById('sandbox-import-knowledge-library-input')?.click();
});

document.getElementById('sandbox-import-templates-btn').addEventListener('click', () => {
  document.getElementById('sandbox-import-templates-input').click();
});

document.getElementById('sandbox-import-templates-input').addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (!file) return;
  importCustomTemplates(file)
    .then(() => {
      document.getElementById('sandbox-template-status').textContent = `模板导入成功，当前自定义模板：${sandboxState.customTemplates.length} 个`;
      event.target.value = '';
    })
    .catch(error => {
      document.getElementById('sandbox-template-status').textContent = `模板导入失败：${error.message}`;
      event.target.value = '';
    });
});

document.getElementById('sandbox-import-snapshots-input').addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (!file) return;
  importSnapshots(file)
    .then(() => {
      document.getElementById('sandbox-snapshot-status').textContent = `快照导入成功，当前会话快照：${sandboxState.snapshots.length} 个`;
      event.target.value = '';
    })
    .catch(error => {
      document.getElementById('sandbox-snapshot-status').textContent = `快照导入失败：${error.message}`;
      event.target.value = '';
    });
});

document.getElementById('sandbox-import-knowledge-library-input')?.addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (!file) return;
  importKnowledgeLibraries(file)
    .then(() => {
      document.getElementById('sandbox-knowledge-library-status').textContent = `知识库导入成功，当前知识库：${sandboxState.knowledgeLibraries.length} 个`;
      event.target.value = '';
    })
    .catch(error => {
      document.getElementById('sandbox-knowledge-library-status').textContent = `知识库导入失败：${error.message}`;
      event.target.value = '';
    });
});

document.getElementById('sandbox-template-default-btn').addEventListener('click', () => {
  applyTemplate('default');
  refreshSystemPromptPreview();
});
document.getElementById('sandbox-template-role-btn').addEventListener('click', () => {
  applyTemplate('role');
  refreshSystemPromptPreview();
});
document.getElementById('sandbox-template-safe-btn').addEventListener('click', () => {
  applyTemplate('safe');
  refreshSystemPromptPreview();
});
document.getElementById('sandbox-template-long-btn').addEventListener('click', () => {
  applyTemplate('long');
  refreshSystemPromptPreview();
});

document.getElementById('sandbox-run-compare-btn').addEventListener('click', () => {
  runCompare().catch(error => {
    document.getElementById('sandbox-compare-diff').textContent = `对比失败：${error.message}`;
  });
});

// 快速测试建议 chip：填入输入框并触发防抖预览
document.querySelector('.sb-quick-prompts')?.addEventListener('click', event => {
  const btn = event.target.closest?.('[data-quick-prompt]');
  if (!btn) return;
  const input = document.getElementById('sandbox-input');
  input.value = btn.dataset.quickPrompt || '';
  input.focus();
  persistSandboxState();
  refreshSystemPromptPreview();
});

restoreSandboxState();
syncGroupHistoryEditorFromText();
syncMemoryEditorFromText();
renderHistory();
renderCompareResult();
renderCustomTemplates();
renderSnapshots();
renderKnowledgeLibraries();

// 恢复 URL 指定视图，默认展示「对话记录」
const initialView = (() => {
  try {
    const v = new URLSearchParams(window.location.search).get('view');
    return ['chat', 'debug', 'webread', 'compare'].includes(v) ? v : 'chat';
  } catch {
    return 'chat';
  }
})();
switchSandboxRightTab(initialView);
refreshConfigStatus().catch(() => {});
refreshSystemPromptPreview(true);

// 右栏 Tab 切换（事件委托，避免重复绑定）
document.addEventListener('click', event => {
  const tabButton = event.target.closest?.('[data-right-tab]');
  if (!tabButton) return;
  switchSandboxRightTab(tabButton.dataset.rightTab || 'chat');
});
