(function () {
  'use strict';

  const state = {
    items: [],
    total: 0,
    allCount: 0,
    stats: { live: 0, history: 0, errors: 0, running: 0 },
    selectedId: '',
    selectedSource: '',
    detail: null,
    detailCache: new Map(),
    showRawJson: false,
    loadingList: false,
    loadingDetail: false,
    autoTimer: null,
  };

  const PHASE_LABELS = {
    initial: '首轮生成',
    tool_followup: '工具后跟进',
    fallback: '工具失败兜底',
    final: '工具结果收尾',
    history: '模型调用',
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

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || ms === '') return '—';
    const n = Number(ms);
    if (!Number.isFinite(n)) return '—';
    if (n < 1000) return `${Math.round(n)} ms`;
    if (n < 10000) return `${(n / 1000).toFixed(2)} 秒`;
    return `${(n / 1000).toFixed(1)} 秒`;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const pad = v => String(v).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtClockMs(ms) {
    if (!Number.isFinite(Number(ms))) return '—';
    const d = new Date(ms);
    const pad = v => String(v).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  }

  function fmtOffset(ms, baseMs) {
    const diff = Math.max(0, Number(ms || 0) - Number(baseMs || 0));
    return `+${(diff / 1000).toFixed(2)}s`;
  }

  function statusBadge(status, errorCount) {
    if (status === 'running') return '<span class="trace-badge trace-badge-running">执行中</span>';
    if (status === 'error' || Number(errorCount) > 0) return '<span class="trace-badge trace-badge-error">异常/失败</span>';
    return '<span class="trace-badge trace-badge-success">完成</span>';
  }

  function toast(text) {
    const el = $('trace-toast');
    if (!el) return;
    el.textContent = String(text || '');
    el.classList.remove('hidden');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function getFetchJson() {
    if (window.CrystelfRequest && typeof window.CrystelfRequest.fetchJson === 'function') {
      return (url) => window.CrystelfRequest.fetchJson(url);
    }
    return (url) => fetch(url, { cache: 'no-store', credentials: 'same-origin' }).then(r => r.json());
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
    }).then(r => r.json());
  }

  function renderStats() {
    const box = $('trace-stats');
    if (!box) return;
    const s = state.stats || {};
    box.innerHTML = [
      `<span class="trace-stat-chip is-accent">实时完整链路：${Number(s.live || 0)} 条</span>`,
      `<span class="trace-stat-chip">历史用量记录：${Number(s.history || 0)} 条</span>`,
      `<span class="trace-stat-chip${s.errors ? ' is-error' : ''}">异常 / 失败：${Number(s.errors || 0)} 条</span>`,
      `<span class="trace-stat-chip">当前执行中：${Number(s.running || 0)} 条</span>`,
      '<span class="trace-stat-chip">提示：实时记录存于内存（最近 150 条），QQ 群/私聊与「对话测试」沙盒均会自动采集</span>',
    ].join('');
  }

  function renderList() {
    const box = $('trace-list');
    const meta = $('trace-list-meta');
    if (!box) return;
    if (meta) meta.textContent = `匹配 ${state.total} 条 · 显示 ${state.items.length} 条`;
    if (!state.items.length) {
      box.innerHTML = '<div class="trace-empty-state" style="min-height:240px;padding:16px"><strong>没有匹配的 Trace</strong><p>可以在「对话测试」沙盒发一条消息，或在 QQ 私聊/群聊触发一次主对话 AI 回复。</p></div>';
      return;
    }
    box.innerHTML = state.items.map(item => {
      const selected = item.id === state.selectedId ? ' is-selected' : '';
      const sourceBadge = item.source === 'live'
        ? '<span class="trace-badge trace-badge-live">实时链路</span>'
        : '<span class="trace-badge trace-badge-history">历史调用</span>';
      const tokens = item.tokens || {};
      const errHtml = item.errorPreview
        ? `<div class="trace-item-error">⚠ ${esc(item.errorPreview)}</div>`
        : '';
      return `
        <button type="button" class="trace-item${selected}" role="option" aria-selected="${item.id === state.selectedId ? 'true' : 'false'}" data-trace-id="${esc(item.id)}">
          <div class="trace-item-top">
            ${sourceBadge}
            <span class="trace-badge trace-badge-channel">${esc(item.channelLabel || '')}</span>
            ${statusBadge(item.status, item.errorCount)}
            <span class="trace-item-time">${esc(fmtTime(item.startedAt))}</span>
          </div>
          <div class="trace-item-main">${esc(item.inputPreview || '（无文本输入）')}</div>
          ${errHtml}
          <div class="trace-item-foot">
            <span>${esc(item.userName ? `${item.userName}` : (item.userId || item.sessionId || '—'))}</span>
            <span>${esc(item.model || '—')}</span>
            <span>${esc(fmtDuration(item.durationMs))}</span>
            <span>tok ${Number(tokens.totalTokens || 0)}</span>
            ${item.toolCallCount ? `<span>工具 ${Number(item.toolCallCount)}</span>` : ''}
            ${item.llmCount > 1 ? `<span>${Number(item.llmCount)} 轮</span>` : ''}
          </div>
        </button>
      `;
    }).join('');
  }

  function waterfallHtml(t) {
    const total = Math.max(1, Number(t.durationMs) || Number(t.llmDurationMs || 0) + Number(t.toolDurationMs || 0) || 1);
    const llm = Math.min(total, Math.max(0, Number(t.llmDurationMs) || 0));
    const tool = Math.min(Math.max(0, total - llm), Math.max(0, Number(t.toolDurationMs) || 0));
    const other = Math.max(0, total - llm - tool);
    const pct = v => Math.max(0, Math.min(100, (v / total) * 100)).toFixed(1);
    return `
      <div class="trace-card">
        <div class="trace-card-title">耗时构成</div>
        <div class="trace-waterfall" title="模型耗时 ${esc(fmtDuration(llm))} / 工具耗时 ${esc(fmtDuration(tool))}">
          <span class="trace-waterfall-llm" style="width:${pct(llm)}%"></span>
          <span class="trace-waterfall-tool" style="width:${pct(tool)}%"></span>
          <span class="trace-waterfall-other" style="width:${pct(other)}%"></span>
        </div>
        <div class="trace-legend">
          <span><i class="trace-waterfall-llm" style="display:inline-block;width:8px;height:8px;border-radius:50%;"></i>模型推理 ${esc(fmtDuration(llm))}（${pct(llm)}%）</span>
          <span><i class="trace-waterfall-tool" style="display:inline-block;width:8px;height:8px;border-radius:50%;"></i>工具执行 ${esc(fmtDuration(tool))}（${pct(tool)}%）</span>
          <span><i class="trace-waterfall-other" style="display:inline-block;width:8px;height:8px;border-radius:50%;"></i>上下文/拼装等其它 ${esc(fmtDuration(other))}（${pct(other)}%）</span>
        </div>
      </div>
    `;
  }

  function contextHtml(ctx) {
    if (!ctx) {
      return '<div class="trace-card"><div class="trace-card-title">上下文拼装</div><div class="trace-meta-text">历史记录不含 system prompt 分项构成；开启实时采集后的新 Trace 会展示完整上下文分段与全文。</div></div>';
    }
    const persona = ctx.persona || {};
    const toolNames = Array.isArray(ctx.availableToolNames) ? ctx.availableToolNames : [];
    return `
      <div class="trace-card">
        <div class="trace-card-title">上下文拼装（${Number(ctx.historyCount || 0)} 条历史 · ${Number(persona.baseChars || 0)} 字基础人设）</div>
        <div class="trace-section-pills">
          <span class="trace-section-pill">聊天历史 ${Number(ctx.historyCount || 0)} 条 / ${Number(ctx.historyChars || 0)} 字</span>
          <span class="trace-section-pill">基础人设 ${Number(persona.baseChars || 0)} 字</span>
          <span class="trace-section-pill">${persona.cardName ? `人设卡「${esc(persona.cardName)}」` : '人设卡'} ${Number(persona.cardChars || 0)} 字</span>
          <span class="trace-section-pill">System Prompt 约 ${Number(ctx.systemPromptChars || 0)} 字</span>
          <span class="trace-section-pill" title="${esc(toolNames.join(', '))}">可用工具 ${toolNames.length} 个</span>
          ${ctx.forceSearch ? '<span class="trace-section-pill">强制联网搜索</span>' : ''}
        </div>
        ${Array.isArray(ctx.sections) && ctx.sections.length ? `
          <div class="trace-ctx-table">
            ${ctx.sections.map(sec => `
              <div class="trace-ctx-row">
                <div class="trace-ctx-row-head"><span>${esc(sec.label || sec.key)}</span><span>${Number(sec.chars || 0)} 字</span></div>
                ${sec.preview ? `<div class="trace-ctx-row-preview">${esc(sec.preview)}</div>` : ''}
              </div>
            `).join('')}
          </div>
        ` : '<div class="trace-meta-text">各上下文段为空（模型将只依据人设与当前输入回复）。</div>'}
        ${toolNames.length ? `
          <details class="trace-details">
            <summary>查看本轮下发给模型的工具名（${toolNames.length}）</summary>
            <div class="trace-section-pills" style="margin-top:6px">${toolNames.map(n => `<span class="trace-section-pill">${esc(n)}</span>`).join('')}</div>
          </details>
        ` : ''}
      </div>
    `;
  }

  function stepHtml(step, baseMs, defaultOpenContent) {
    if (step.kind === 'tool') {
      const badgeClass = step.status === 'error' ? 'trace-badge-error' : (step.status === 'skipped' ? 'trace-badge-warn' : 'trace-badge-success');
      const badgeText = step.status === 'error' ? '工具失败' : (step.status === 'skipped' ? '已拦截跳过' : '工具成功');
      const cls = `trace-step kind-tool${step.status === 'error' ? ' is-error' : ''}${step.status === 'skipped' ? ' is-skipped' : ''}`;
      return `
        <div class="${cls}">
          <div class="trace-step-head">
            <span class="trace-badge trace-badge-warn">工具</span>
            <span class="trace-step-title">${esc(step.label || step.name)}</span>
            ${step.label && step.label !== step.name ? `<span class="trace-meta-text">${esc(step.name)}</span>` : ''}
            <span class="trace-badge ${badgeClass}">${badgeText}</span>
            <span class="trace-step-time">${esc(fmtOffset(step.startedAtMs, baseMs))} · 耗时 ${esc(fmtDuration(step.durationMs))}</span>
          </div>
          ${step.skipReason ? `<div class="trace-step-meta">跳过原因：${esc(step.skipReason)}</div>` : ''}
          ${step.error ? `<div class="trace-error-box">${esc(step.error)}</div>` : ''}
          <details class="trace-details"${step.status !== 'skipped' ? ' open' : ''}>
            <summary>工具入参</summary>
            <pre class="trace-pre">${esc(step.argsText || '{}')}</pre>
          </details>
          <details class="trace-details"${step.status === 'error' ? ' open' : ''}>
            <summary>工具返回</summary>
            <pre class="trace-pre">${esc(step.resultText || '(空)')}</pre>
          </details>
        </div>
      `;
    }
    const phaseLabel = PHASE_LABELS[step.phase] || step.phase || '模型调用';
    const badgeClass = step.status === 'error' ? 'trace-badge-error' : (step.status === 'empty' ? 'trace-badge-warn' : 'trace-badge-success');
    const badgeText = step.status === 'error' ? '调用异常' : (step.status === 'empty' ? '空输出' : '调用完成');
    const u = step.usage || {};
    const reqs = Array.isArray(step.toolCallRequests) ? step.toolCallRequests : [];
    const cls = `trace-step${step.status === 'error' ? ' is-error' : ''}`;
    return `
      <div class="${cls}">
        <div class="trace-step-head">
          <span class="trace-badge trace-badge-live">LLM</span>
          <span class="trace-step-title">${esc(phaseLabel)}</span>
          ${step.multimodal ? '<span class="trace-badge trace-badge-channel">多模态</span>' : ''}
          <span class="trace-badge ${badgeClass}">${badgeText}</span>
          <span class="trace-step-time">${esc(fmtOffset(step.startedAtMs, baseMs))} · ${esc(fmtDuration(step.durationMs))}</span>
        </div>
        <div class="trace-step-meta">
          <span>模型 ${esc(step.model || '—')}</span>
          <span>输入 ${Number(u.promptTokens || 0)}</span>
          <span>输出 ${Number(u.completionTokens || 0)}</span>
          ${Number(u.cachedTokens || 0) ? `<span>缓存命中 ${Number(u.cachedTokens)}</span>` : ''}
          <span>prompt ${Number(step.promptChars || 0)} 字符</span>
          ${step.toolCount ? `<span>可用工具 ${Number(step.toolCount)}</span>` : ''}
        </div>
        ${step.error ? `<div class="trace-error-box">${esc(step.error)}</div>` : ''}
        ${reqs.length ? `
          <details class="trace-details" open>
            <summary>模型请求调用 ${reqs.length} 个工具</summary>
            <div class="trace-section-pills" style="margin-top:6px">
              ${reqs.map(r => `<span class="trace-section-pill">${esc(r.name)}(${esc(String(r.arguments || '{}').slice(0, 120))})</span>`).join('')}
            </div>
          </details>
        ` : ''}
        ${step.content ? `
          <details class="trace-details"${defaultOpenContent || reqs.length === 0 ? ' open' : ''}>
            <summary>模型输出正文</summary>
            <pre class="trace-pre">${esc(step.content)}</pre>
          </details>
        ` : ''}
        ${step.reasoning ? `
          <details class="trace-details">
            <summary>模型思考过程（${String(step.reasoning).length} 字符）</summary>
            <pre class="trace-pre">${esc(step.reasoning)}</pre>
          </details>
        ` : ''}
        ${step.systemPrompt ? `
          <details class="trace-details">
            <summary>本轮完整 System Prompt（${Number(step.promptChars || step.systemPrompt.length)} 字符）</summary>
            <pre class="trace-pre">${esc(step.systemPrompt)}</pre>
          </details>
        ` : ''}
      </div>
    `;
  }

  function deliveryHtml(t) {
    const output = t.output || {};
    const delivery = t.delivery || null;
    const failure = output.failureReason || '';
    const segments = delivery && delivery.sentSegments.length ? delivery.sentSegments : (output.segments || []);
    const text = delivery && delivery.sentSegments.length ? delivery.sentSegments.join('\n') : output.text;
    const flagChips = [];
    if (output.usedFallbackPrompt) flagChips.push('使用了工具失败兜底 Prompt');
    if (output.usedFinalToolPrompt) flagChips.push('使用了工具结果收尾 Prompt');
    if (output.hasEmoji || (delivery && delivery.hasEmoji)) flagChips.push('包含表情包回复');
    if (output.voiceCount || (delivery && delivery.hasVoice)) flagChips.push('包含语音回复');
    if (output.deliveredToolOnly) flagChips.push('工具直接输出已投递');
    if (output.endedSession) flagChips.push('主动调用 end_session 结束会话');

    return `
      <div class="trace-card">
        <div class="trace-card-title">${t.source === 'history' ? '模型原始输出预览' : '最终产出与实际投递'}</div>
        ${flagChips.length ? `<div class="trace-section-pills">${flagChips.map(c => `<span class="trace-section-pill">${esc(c)}</span>`).join('')}</div>` : ''}
        ${failure ? `<div class="trace-error-box">${esc(failure)}</div>` : ''}
        ${text
          ? `<pre class="trace-pre">${esc(text)}</pre>`
          : '<div class="trace-meta-text">无文本回复（可能是工具直接投递、表情/语音回复或已被主动结束）。</div>'}
        ${t.source === 'live' && delivery ? `<div class="trace-step-meta">实际发送记录时间：${esc(fmtClockMs(delivery.recordedAtMs))} · 从模型开始到记录投递总耗时 ${esc(fmtDuration(delivery.totalMs))} · 发送段数 ${(delivery.sentSegments || []).length}</div>` : ''}
        ${t.source === 'history' && t.historyMeta ? `<div class="trace-step-meta">场景 ${esc(t.historyMeta.scene)} · 渠道 ${esc(t.historyMeta.provider)}${t.historyMeta.apiRole ? `（${esc(t.historyMeta.apiRole)}）` : ''}${t.historyMeta.errorCategoryLabel ? ` · ${esc(t.historyMeta.errorCategoryLabel)}` : ''}</div>` : ''}
      </div>
    `;
  }

  function renderDetail() {
    const box = $('trace-detail-body');
    if (!box) return;
    const t = state.detail;
    if (!t) {
      if (state.loadingDetail) {
        box.innerHTML = '<div class="trace-empty-state"><strong>正在加载 Trace 详情...</strong></div>';
      } else {
        box.innerHTML = '<div class="trace-empty-state"><strong>选择左侧任意一条 Trace</strong><p>查看耗时构成、上下文各段拼装、每轮模型输出与思考、每次工具调用的入参与结果，以及最终实际发出的回复。</p></div>';
      }
      return;
    }

    const tokens = t.tokens || {};
    const steps = Array.isArray(t.steps) ? t.steps : [];
    const lastIdx = steps.length - 1;
    box.innerHTML = `
      <div class="trace-detail-head">
        <div>
          <h2 class="trace-detail-title">
            ${t.source === 'live' ? '<span class="trace-badge trace-badge-live">实时完整链路</span>' : '<span class="trace-badge trace-badge-history">历史单次模型调用</span>'}
            ${statusBadge(t.status, t.errorCount)}
            <span>${esc(t.model || '未知模型')}</span>
          </h2>
          <div class="trace-detail-sub">Trace ID: ${esc(t.id)} · 会话 ${esc(t.sessionId || '—')} · ${esc(fmtTime(t.startedAt))}</div>
        </div>
        <div class="trace-detail-actions">
          <button type="button" class="trace-btn trace-btn-secondary" data-trace-action="copy-summary">复制排障摘要</button>
          <button type="button" class="trace-btn trace-btn-ghost" data-trace-action="toggle-json">${state.showRawJson ? '收起原始 JSON' : '原始 JSON'}</button>
        </div>
      </div>

      <div class="trace-kpi-grid">
        <div class="trace-kpi-card"><div class="trace-kpi-label">总耗时</div><div class="trace-kpi-value">${esc(fmtDuration(t.durationMs))}</div></div>
        <div class="trace-kpi-card"><div class="trace-kpi-label">LLM 调用轮次</div><div class="trace-kpi-value">${Number(t.llmCount || 0)}</div></div>
        <div class="trace-kpi-card"><div class="trace-kpi-label">工具调用次数</div><div class="trace-kpi-value">${Number(t.toolCallCount || 0)}</div></div>
        <div class="trace-kpi-card"><div class="trace-kpi-label">总 Token</div><div class="trace-kpi-value">${Number(tokens.totalTokens || 0)}</div></div>
        <div class="trace-kpi-card"><div class="trace-kpi-label">缓存命中 Token</div><div class="trace-kpi-value">${Number(tokens.cachedTokens || 0)}</div></div>
      </div>

      ${t.durationMs ? waterfallHtml(t) : ''}

      <div class="trace-card">
        <div class="trace-card-title">入站消息（${esc(t.channelLabel || '')}${t.userName ? ` · ${esc(t.userName)}` : ''}${t.userId ? ` (${esc(t.userId)})` : ''}）</div>
        <pre class="trace-pre">${esc(t.input?.text || '（无文本内容）')}</pre>
        ${Number(t.input?.imageCount || 0) ? `<div class="trace-step-meta">附带图片数量：${Number(t.input.imageCount)} 张（后续跟进轮不再重复携带图片）</div>` : ''}
      </div>

      ${contextHtml(t.context)}

      <div class="trace-card">
        <div class="trace-card-title">执行时间线（${steps.length} 个步骤）</div>
        <div class="trace-steps">
          ${steps.length
            ? steps.map((step, idx) => stepHtml(step, t.startedAtMs, idx === lastIdx)).join('')
            : '<div class="trace-meta-text">暂无步骤记录（Trace 正在准备首轮请求）。</div>'}
        </div>
      </div>

      ${deliveryHtml(t)}

      ${state.showRawJson ? `<details class="trace-details trace-json-dump" open><summary>原始 JSON</summary><pre class="trace-pre" style="max-height:520px">${esc(JSON.stringify(t, null, 2))}</pre></details>` : ''}
    `;
  }

  function buildSummaryText(t) {
    if (!t) return '';
    const lines = [
      '=== AI 对话 Trace 排障摘要 ===',
      `Trace ID: ${t.id}`,
      `来源: ${t.source === 'live' ? '实时完整链路' : '历史用量记录'} | 状态: ${t.status}`,
      `时间: ${t.startedAt} | 总耗时: ${fmtDuration(t.durationMs)}`,
      `会话: ${t.sessionId || '-'} | 渠道: ${t.channelLabel || t.channel || '-'} | 用户: ${t.userName || '-'}(${t.userId || '-'})`,
      `模型: ${t.model || '-'} | 轮次: ${t.llmCount || 0} | 工具调用: ${t.toolCallCount || 0}`,
      `Token: 输入 ${t.tokens?.promptTokens || 0} / 输出 ${t.tokens?.completionTokens || 0} / 缓存命中 ${t.tokens?.cachedTokens || 0} / 合计 ${t.tokens?.totalTokens || 0}`,
      `入站内容: ${String(t.input?.text || '').slice(0, 500)}`,
    ];
    if (t.context) {
      const ctxParts = (t.context.sections || []).map(s => `${s.label}:${s.chars}字`);
      lines.push(`上下文构成: 历史 ${t.context.historyCount || 0} 条, 人设 ${t.context.persona?.baseChars || 0}字, ${ctxParts.join(', ') || '无附加段'}, 工具 ${(t.context.availableToolNames || []).length} 个`);
    }
    lines.push('--- 执行步骤 ---');
    (t.steps || []).forEach((s, i) => {
      if (s.kind === 'tool') {
        lines.push(`#${i + 1} [工具] ${s.name} [${s.status}] ${fmtDuration(s.durationMs)}${s.skipReason ? ' 跳过:' + s.skipReason : ''}${s.error ? ' 错误:' + s.error : ''}`);
        lines.push(`   入参: ${String(s.argsText || '').slice(0, 400)}`);
        lines.push(`   返回: ${String(s.resultText || '').slice(0, 500)}`);
      } else {
        lines.push(`#${i + 1} [LLM:${s.phase}] ${s.model} [${s.status}] ${fmtDuration(s.durationMs)} tok=${s.usage?.totalTokens || 0}`);
        if (s.error) lines.push(`   错误: ${s.error}`);
        if (s.content) lines.push(`   输出: ${String(s.content).slice(0, 400)}`);
        if (s.toolCallRequests?.length) lines.push(`   请求工具: ${s.toolCallRequests.map(r => r.name).join(', ')}`);
      }
    });
    lines.push('--- 最终输出 ---');
    if (t.output?.failureReason) lines.push(`失败原因: ${t.output.failureReason}`);
    lines.push(String(t.output?.text || t.delivery?.sentSegments?.join('\n') || '（无文本）').slice(0, 1500));
    return lines.join('\n');
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  async function loadDetail(id, options = {}) {
    if (!id) return;
    state.selectedId = id;
    const cached = options.force ? null : state.detailCache.get(id);
    if (cached) {
      state.detail = cached;
      renderDetail();
    } else {
      state.loadingDetail = true;
      renderDetail();
    }
    try {
      const fetchJson = getFetchJson();
      const data = await fetchJson(`/api/trace-center/detail?id=${encodeURIComponent(id)}`);
      if (data && data.success !== false && data.trace) {
        if (state.selectedId !== id) return;
        state.detail = data.trace;
        if (data.trace.status !== 'running') state.detailCache.set(id, data.trace);
      }
    } catch (error) {
      if (state.selectedId === id) {
        toast(`加载详情失败：${error?.message || error}`);
      }
    } finally {
      state.loadingDetail = false;
      renderList();
      renderDetail();
    }
  }

  async function loadList(options = {}) {
    if (state.loadingList) return;
    state.loadingList = true;
    try {
      const fetchJson = getFetchJson();
      const params = new URLSearchParams();
      const query = ($('trace-query')?.value || '').trim();
      const status = $('trace-status')?.value || '';
      const source = $('trace-source')?.value || '';
      if (query) params.set('query', query);
      if (status) params.set('status', status);
      if (source) params.set('source', source);
      params.set('limit', '100');
      const data = await fetchJson(`/api/trace-center?${params.toString()}`);
      if (data && data.success !== false) {
        state.items = Array.isArray(data.items) ? data.items : [];
        state.total = Number(data.total || 0);
        state.allCount = Number(data.allCount || 0);
        state.stats = data.stats || state.stats;
        renderStats();
        renderList();

        if (!options.silentSelect) {
          if (!state.selectedId) {
            const first = state.items[0];
            if (first) loadDetail(first.id);
          } else {
            const selectedSummary = state.items.find(i => i.id === state.selectedId);
            const detailInDom = state.detail && state.detail.id === state.selectedId;
            if (selectedSummary && selectedSummary.status === 'running') {
              loadDetail(state.selectedId, { force: true });
            } else if (!detailInDom) {
              loadDetail(state.selectedId);
            }
          }
        }
      }
    } catch (error) {
      toast(`刷新失败：${error?.message || error}`);
    } finally {
      state.loadingList = false;
    }
  }

  async function clearTraces() {
    if (state.stats.live === 0) {
      toast('当前没有内存中的实时 Trace 记录');
      return;
    }
    const ok = await window.webConsoleConfirm(
      '确认清空内存中保存的实时 Trace 记录吗？磁盘上的历史用量日志不会受影响。',
      { title: '清空实时 Trace 记录', confirmText: '确认清空' },
    );
    if (!ok) return;
    try {
      const postJson = getPostJson();
      await postJson('/api/trace-center/clear', { confirmed: true });
      state.detailCache.clear();
      if (state.detail?.source === 'live') {
        state.detail = null;
        state.selectedId = '';
      }
      toast('已清空内存 Trace 记录');
      await loadList();
    } catch (error) {
      window.webConsoleAlert(`清空失败：${error?.message || error}`, { title: '清空失败' });
    }
  }

  function syncAutoTimer() {
    const enabled = $('trace-auto-refresh')?.checked !== false;
    if (state.autoTimer) {
      clearInterval(state.autoTimer);
      state.autoTimer = null;
    }
    if (enabled) {
      state.autoTimer = setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        loadList({ silentSelect: false });
      }, 5000);
    }
  }

  function bind() {
    $('trace-list')?.addEventListener('click', event => {
      const btn = event.target.closest?.('[data-trace-id]');
      if (!btn) return;
      const id = btn.getAttribute('data-trace-id');
      if (id) loadDetail(id);
    });
    $('trace-detail-body')?.addEventListener('click', async event => {
      const btn = event.target.closest?.('[data-trace-action]');
      if (!btn || !state.detail) return;
      const action = btn.getAttribute('data-trace-action');
      if (action === 'toggle-json') {
        state.showRawJson = !state.showRawJson;
        renderDetail();
      } else if (action === 'copy-summary') {
        const ok = await copyText(buildSummaryText(state.detail));
        toast(ok ? '已复制排障摘要，可直接粘贴发给别人' : '复制失败，请使用「原始 JSON」手动复制');
      }
    });
    $('trace-refresh-btn')?.addEventListener('click', () => {
      if (state.selectedId) loadDetail(state.selectedId, { force: true });
      loadList({ silentSelect: true });
    });
    $('trace-clear-btn')?.addEventListener('click', () => clearTraces().catch(() => {}));
    $('trace-search-btn')?.addEventListener('click', () => loadList());
    $('trace-status')?.addEventListener('change', () => loadList());
    $('trace-source')?.addEventListener('change', () => loadList());
    $('trace-query')?.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        loadList();
      }
    });
    $('trace-auto-refresh')?.addEventListener('change', syncAutoTimer);
  }

  async function init() {
    bind();
    syncAutoTimer();
    try {
      const auth = await fetch('/api/auth/status', { credentials: 'same-origin' }).then(r => r.json());
      const clearBtn = $('trace-clear-btn');
      if (clearBtn && auth?.readOnly) {
        clearBtn.disabled = true;
        clearBtn.title = '只读模式下不可清空';
      }
    } catch {}
    await loadList();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => init().catch(() => {}));
  } else {
    init().catch(() => {});
  }
})();
