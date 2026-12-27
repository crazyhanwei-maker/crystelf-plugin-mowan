let sandboxPreviewTimer = null;
let sandboxPreviewSeq = 0;
let sandboxSending = false;

function buildSandboxPayload() {
  return {
    sessionId: document.getElementById('sandbox-session-id').value.trim() || 'default',
    userId: document.getElementById('sandbox-user-id').value.trim(),
    groupId: document.getElementById('sandbox-group-id').value.trim(),
    userName: document.getElementById('sandbox-user-name').value.trim(),
    botName: document.getElementById('sandbox-bot-name').value.trim(),
    isMaster: document.getElementById('sandbox-is-master').value.trim(),
    model: document.getElementById('sandbox-model').value.trim(),
    temperature: document.getElementById('sandbox-temperature').value.trim(),
    maxTokens: document.getElementById('sandbox-max-tokens').value.trim(),
    contextNote: document.getElementById('sandbox-context-note').value,
    groupHistory: document.getElementById('sandbox-group-history').value,
    memories: document.getElementById('sandbox-memories').value,
    knowledgeBase: document.getElementById('sandbox-knowledge-base').value,
    knowledgeTopK: document.getElementById('sandbox-knowledge-topk').value.trim(),
    knowledgeFilterTags: document.getElementById('sandbox-knowledge-filter-tags')?.value.trim() || '',
    systemPrompt: document.getElementById('sandbox-system-prompt').value,
    prompt: document.getElementById('sandbox-input').value.trim(),
  };
}

async function runSystemPromptPreview() {
  const seq = ++sandboxPreviewSeq;
  try {
    const data = await postJson('/api/sandbox-prompt-preview', buildSandboxPayload());
    if (seq !== sandboxPreviewSeq) return;
    document.getElementById('sandbox-system-prompt-preview').textContent = data.systemPrompt || '暂无系统提示词';
    const meta = document.getElementById('sb-prompt-meta');
    if (meta) meta.textContent = `长度 ${Number(data.systemPromptLength || 0)} 字符 · 命中知识片段 ${(data.knowledgeMatches || []).length} 条 · 来源 ${data.configSource || 'global'}`;
    renderRagMatches(data.knowledgeMatches || []);
    renderRagDebug(data);
  } catch (error) {
    if (seq !== sandboxPreviewSeq) return;
    document.getElementById('sandbox-system-prompt-preview').textContent = `生成失败：${error.message}`;
  }
}

function refreshSystemPromptPreview(options = {}) {
  const immediate = options === true || options.immediate === true;
  if (sandboxPreviewTimer) clearTimeout(sandboxPreviewTimer);
  if (immediate) return runSystemPromptPreview();
  sandboxPreviewTimer = setTimeout(() => {
    sandboxPreviewTimer = null;
    runSystemPromptPreview();
  }, 450);
  return Promise.resolve();
}

async function runWebRead() {
  const url = document.getElementById('sandbox-web-read-url').value.trim();
  const maxLength = document.getElementById('sandbox-web-read-max-length').value.trim();
  const resultBox = document.getElementById('sandbox-web-read-result');
  const btn = document.getElementById('sandbox-web-read-btn');
  if (!url) {
    document.getElementById('sandbox-web-read-status').textContent = '请先输入要读取的网页 URL。';
    return;
  }
  if (btn) btn.disabled = true;
  document.getElementById('sandbox-web-read-status').textContent = '正在读取网页正文，请稍候...';
  if (resultBox) resultBox.textContent = '正在读取网页...';
  try {
    const data = await postJson('/api/sandbox-web-read', { url, maxLength });
    sandboxState.webReadResult = data.markdown || '';
    document.getElementById('sandbox-web-read-status').textContent = `读取成功：${data.url} · size=${data.size || 0}`;
    if (resultBox) resultBox.textContent = data.markdown || '未返回正文';
    persistSandboxState();
  } catch (error) {
    document.getElementById('sandbox-web-read-status').textContent = `读取失败：${error.message}`;
    if (resultBox) resultBox.textContent = `读取失败：${error.message}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

function switchSandboxRightTab(target) {
  document.querySelectorAll('[data-right-tab]').forEach(button => {
    const active = button.dataset.rightTab === target;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-right-view]').forEach(view => {
    const hidden = view.dataset.rightView !== target;
    view.classList.toggle('hidden', hidden);
  });
  try {
    const url = new URL(window.location.href);
    if (target === 'chat') url.searchParams.delete('view');
    else url.searchParams.set('view', target);
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {}
}

function injectWebReadIntoInput() {
  const markdown = String(sandboxState.webReadResult || '').trim();
  if (!markdown) {
    document.getElementById('sandbox-web-read-status').textContent = '当前没有可注入的网页正文，请先读取网页。';
    return;
  }
  const input = document.getElementById('sandbox-input');
  input.value = [
    '请基于以下网页正文内容回答我的问题：',
    '',
    markdown,
    '',
    '我的问题是：',
  ].join('\n');
  input.focus();
  document.getElementById('sandbox-web-read-status').textContent = '已注入输入框，可在左侧输入框末尾补充问题后发送。';
  persistSandboxState();
  switchSandboxRightTab('chat');
  refreshSystemPromptPreview();
}

async function refreshConfigStatus() {
  try {
    const sessionId = document.getElementById('sandbox-session-id').value.trim();
    const userId = document.getElementById('sandbox-user-id').value.trim();
    const groupId = document.getElementById('sandbox-group-id').value.trim();
    const query = new URLSearchParams();
    if (sessionId) query.set('sessionId', sessionId);
    if (userId) query.set('userId', userId);
    if (groupId) query.set('groupId', groupId);
    const data = await fetchJson(`/api/sandbox-config-status${query.toString() ? `?${query.toString()}` : ''}`);
    renderConfigStatus(data);
  } catch (error) {
    document.getElementById('sandbox-config-status').textContent = `读取失败：${error.message}`;
    const pill = document.getElementById('sb-config-pill');
    if (pill) {
      pill.textContent = '读取失败';
      pill.classList.add('is-bad');
    }
  }
}

function setCompareLoading(loading) {
  const btn = document.getElementById('sandbox-run-compare-btn');
  if (!btn) return;
  btn.disabled = loading;
  btn.textContent = loading ? '对比运行中...' : '运行对比';
  if (loading) {
    document.getElementById('sandbox-compare-diff').textContent = '正在并行请求模型 A 与模型 B，请稍候...';
    document.getElementById('sandbox-compare-result').innerHTML = '<div class="detail-box">模型 A 请求中...</div><div class="detail-box">模型 B 请求中...</div>';
  }
}

async function runCompare() {
  const prompt = document.getElementById('sandbox-input').value.trim();
  if (!prompt) {
    document.getElementById('sandbox-compare-diff').textContent = '请先在左侧输入要对比测试的问题。';
    return;
  }
  const basePayload = buildSandboxPayload();
  const maxTokens = document.getElementById('sandbox-max-tokens').value.trim();
  const history = sandboxState.history.map(item => ({ role: item.role, content: item.content }));
  const requestA = {
    ...basePayload,
    prompt,
    history,
    model: document.getElementById('sandbox-compare-model-a').value.trim() || document.getElementById('sandbox-model').value.trim(),
    temperature: document.getElementById('sandbox-compare-temp-a').value.trim() || document.getElementById('sandbox-temperature').value.trim(),
    maxTokens,
  };
  const requestB = {
    ...basePayload,
    prompt,
    history,
    model: document.getElementById('sandbox-compare-model-b').value.trim() || document.getElementById('sandbox-model').value.trim(),
    temperature: document.getElementById('sandbox-compare-temp-b').value.trim() || document.getElementById('sandbox-temperature').value.trim(),
    maxTokens,
  };
  setCompareLoading(true);
  try {
    const [a, b] = await Promise.all([
      postJson('/api/sandbox-chat', requestA).catch(error => ({ error: error.message, request: requestA })),
      postJson('/api/sandbox-chat', requestB).catch(error => ({ error: error.message, request: requestB })),
    ]);
    sandboxState.compareResult = { a, b };
    renderCompareResult();
    persistSandboxState();
  } finally {
    setCompareLoading(false);
  }
}

function setSandboxSending(sending) {
  sandboxSending = sending;
  const btn = document.getElementById('sandbox-send-btn');
  if (!btn) return;
  btn.disabled = sending;
  btn.textContent = sending ? '思考中...' : '发送测试';
}

async function sendSandboxMessage() {
  if (sandboxSending) return;
  const input = document.getElementById('sandbox-input');
  const basePayload = buildSandboxPayload();
  const prompt = input.value.trim();
  if (!prompt) {
    input.focus();
    return;
  }
  switchSandboxRightTab('chat');
  const history = sandboxState.history.map(item => ({ role: item.role, content: item.content }));
  sandboxState.history.push({ role: 'user', content: prompt, time: Date.now() });
  sandboxState.history.push({ role: 'assistant', content: '', time: Date.now(), pending: true });
  input.value = '';
  setSandboxSending(true);
  renderHistory();

  try {
    const data = await postJson('/api/sandbox-chat', {
      ...basePayload,
      prompt,
      history,
    });
    const last = sandboxState.history[sandboxState.history.length - 1];
    if (last?.pending) {
      last.content = data.reply || '';
      last.time = Date.now();
      last.pending = false;
    } else {
      sandboxState.history.push({ role: 'assistant', content: data.reply || '', time: Date.now() });
    }
    renderHistory();
    renderSummary(data);
  } catch (error) {
    const last = sandboxState.history[sandboxState.history.length - 1];
    if (last?.pending) {
      last.content = `请求失败：${error.message}`;
      last.time = Date.now();
      last.pending = false;
      last.error = true;
    } else {
      sandboxState.history.push({ role: 'assistant', content: `请求失败：${error.message}`, time: Date.now(), error: true });
    }
    renderHistory();
  } finally {
    setSandboxSending(false);
    persistSandboxState();
    refreshSystemPromptPreview();
  }
}
