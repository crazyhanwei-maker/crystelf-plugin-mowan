// 主对话 AI 链路 Trace 内存环形存储。
// 设计约束：
// 1. 纯内存，不写磁盘（避免慢 VPS 高频落盘），默认保留最近 150 条回合 Trace / 24 小时；
// 2. 所有对外方法内部自带 try/catch 兜底，绝不能因为采集失败打断正常聊天或工具调用；
// 3. 不存 toolCtx / 工具 handler 等带循环引用的运行时对象，只存可 JSON 序列化的字符串与纯数据；
// 4. 文本字段全部限长，防止超长 system prompt / 工具返回把内存撑爆。

const DEFAULT_MAX_TRACES = 150;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const CONTEXT_SECTION_LABELS = Object.freeze({
  persona: '基础人设与风格',
  personaCard: '人设卡',
  memoryContext: '长期记忆',
  knowledgeContext: '知识库',
  groupHistoryContext: '群聊原始近期记录',
  affinityContext: '好感度',
  topicContext: '话题上下文',
  expressionContext: '表达习惯',
  userProfileContext: '用户画像',
  sessionControlContext: '会话控制',
  skillContext: '已加载技能',
  replyContext: '回复目标与引用',
});

function clipText(value = '', maxChars = 6000) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(已截断，原长度 ${text.length} 字符)`;
}

function safeStringify(value = '', maxChars = 6000) {
  try {
    return clipText(JSON.stringify(value ?? null, null, 2), maxChars);
  } catch {
    return clipText(String(value ?? ''), maxChars);
  }
}

function toIdString(value = '') {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function firstNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export function normalizeUsageTokens(usage = {}) {
  const raw = usage && typeof usage === 'object' ? usage : {};
  const promptTokens = Math.max(0, Math.round(firstNumber(
    raw.prompt_tokens,
    raw.input_tokens,
    raw.promptTokens,
    raw.inputTokens,
  )));
  const completionTokens = Math.max(0, Math.round(firstNumber(
    raw.completion_tokens,
    raw.output_tokens,
    raw.completionTokens,
    raw.outputTokens,
  )));
  const totalRaw = firstNumber(raw.total_tokens, raw.totalTokens, 0);
  const totalTokens = totalRaw > 0 ? Math.round(totalRaw) : (promptTokens + completionTokens);
  const details = raw.prompt_tokens_details || raw.input_tokens_details || {};
  const cachedRaw = firstNumber(
    details.cached_tokens,
    details.cached_read_tokens,
    raw.cache_read_input_tokens,
    raw.cached_tokens,
    raw.cachedTokens,
  );
  const cachedTokens = Math.min(promptTokens, Math.max(0, Math.round(cachedRaw)));
  return { promptTokens, completionTokens, totalTokens, cachedTokens };
}

function summarizeTargetMessage(targetMessage = {}) {
  const tm = targetMessage && typeof targetMessage === 'object' ? targetMessage : {};
  return {
    text: clipText(tm.content ?? '', 4000),
    userName: clipText(tm.userName || '', 120),
    messageId: toIdString(tm.messageId ?? tm.id),
    timestamp: tm.timestamp || '',
  };
}

function buildContextSummary(promptCtx = {}, history = [], availableTools = [], meta = {}) {
  const ctx = promptCtx && typeof promptCtx === 'object' ? promptCtx : {};
  const personaBase = ctx.botPersona || ctx.persona || '';
  const personaCardText = ctx.personaCard && typeof ctx.personaCard === 'object'
    ? safeStringify(ctx.personaCard, 2000)
    : String(ctx.personaCard || '');
  const personaCardName = clipText(ctx.personaCardName || ctx.personaCard?.name || '', 80);

  const sections = [];
  for (const [key, label] of Object.entries(CONTEXT_SECTION_LABELS)) {
    if (key === 'persona' || key === 'personaCard') continue;
    const value = ctx[key];
    const text = typeof value === 'string' ? value : (value ? safeStringify(value, 1000) : '');
    const chars = String(text || '').length;
    if (chars > 0) {
      sections.push({ key, label, chars, preview: clipText(text, 300), enabled: true });
    }
  }

  return {
    historyCount: Array.isArray(history) ? history.length : 0,
    historyChars: Array.isArray(history)
      ? history.reduce((sum, item) => sum + String(item?.content || '').length, 0)
      : 0,
    maxIterations: meta.maxIterations ?? ctx.config?.maxIterations ?? 20,
    forceSearch: meta.forceSearch === true,
    toolsEnabled: meta.toolsEnabled !== false,
    availableToolNames: Array.isArray(availableTools)
      ? availableTools.map(tool => String(tool?.name || '')).filter(Boolean).slice(0, 120)
      : [],
    persona: {
      baseChars: String(personaBase || '').length,
      cardName: personaCardName,
      cardChars: personaCardText.length,
      preview: clipText([personaBase ? String(personaBase).slice(0, 200) : '', personaCardText ? String(personaCardText).slice(0, 160) : ''].filter(Boolean).join(' | '), 300),
    },
    sections,
    systemPromptChars: 0,
  };
}

export function createAiTraceStore(options = {}) {
  const maxTraces = Math.max(10, Number(options.maxTraces || DEFAULT_MAX_TRACES));
  const ttlMs = Math.max(60 * 1000, Number(options.ttlMs || DEFAULT_TTL_MS));
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const traces = new Map(); // id -> trace（Map 保持插入顺序，方便按时间淘汰最旧）
  let seqCounter = 0;

  function evictExpired() {
    const cutoff = nowFn() - ttlMs;
    for (const [id, trace] of traces) {
      const refTime = trace.finishedAtMs || trace.startedAtMs;
      if (refTime < cutoff || (traces.size > maxTraces && trace.status !== 'running')) {
        traces.delete(id);
      }
    }
    while (traces.size > maxTraces) {
      const oldestKey = traces.keys().next().value;
      traces.delete(oldestKey);
    }
  }

  function beginTrace(meta = {}) {
    try {
      evictExpired();
      const startedAtMs = nowFn();
      const id = `tr-${startedAtMs.toString(36)}-${(++seqCounter).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const sessionId = toIdString(meta.sessionId);
      const groupId = toIdString(meta.groupId);
      const channel = meta.channel === 'group' || groupId || sessionId.startsWith('group:') ? 'group' : 'private';
      const trace = {
        id,
        source: 'live',
        sessionId,
        channel,
        groupId,
        userId: toIdString(meta.userId),
        userName: clipText(meta.userName || '', 120),
        model: clipText(meta.model || '', 160),
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs,
        finishedAtMs: null,
        durationMs: null,
        status: 'running',
        errorCount: 0,
        warningCount: 0,
        input: meta.input || { text: '', userName: '', imageCount: 0 },
        context: meta.context || null,
        steps: [],
        llmCount: 0,
        toolCallCount: 0,
        tokens: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0 },
        llmDurationMs: 0,
        toolDurationMs: 0,
        output: null,
        delivery: null,
      };
      traces.set(id, trace);
      evictExpired();
      return trace;
    } catch {
      return null;
    }
  }

  function recordLlmStep(traceId, data = {}) {
    try {
      const trace = traces.get(toIdString(traceId));
      if (!trace) return null;
      const nowMs = nowFn();
      const durationMs = Math.max(0, Math.round(Number(data.durationMs) || 0));
      const tokens = normalizeUsageTokens(data.usage || {});
      const toolCallRequests = Array.isArray(data.toolCalls)
        ? data.toolCalls.map(tc => ({
          id: toIdString(tc?.id),
          name: clipText(tc?.name || '', 120),
          arguments: clipText(tc?.arguments ?? tc?.args ?? '', 2000),
        }))
        : [];
      const error = clipText(data.error || '', 1200);
      const status = error ? 'error' : (String(data.content || '').trim() || toolCallRequests.length ? 'success' : 'empty');
      const step = {
        seq: trace.steps.length + 1,
        kind: 'llm',
        phase: clipText(data.phase || 'initial', 30),
        iteration: Number.isFinite(Number(data.iteration)) ? Number(data.iteration) : 0,
        startedAtMs: nowMs - durationMs,
        durationMs,
        model: clipText(data.model || trace.model || '', 160),
        multimodal: data.multimodal === true,
        promptChars: Math.max(0, Number(data.promptChars) || 0),
        systemPrompt: clipText(data.systemPrompt || '', 12000),
        messageCount: Math.max(0, Number(data.messageCount) || 0),
        toolCount: Math.max(0, Number(data.toolCount) || 0),
        status,
        error,
        content: clipText(data.content || '', 8000),
        reasoning: clipText(data.reasoning || '', 8000),
        toolCallRequests,
        usage: tokens,
        usageRawAvailable: Boolean(data.usage && Object.keys(data.usage).length),
      };
      trace.steps.push(step);
      trace.llmCount += 1;
      trace.llmDurationMs += durationMs;
      trace.tokens.promptTokens += tokens.promptTokens;
      trace.tokens.completionTokens += tokens.completionTokens;
      trace.tokens.totalTokens += tokens.totalTokens;
      trace.tokens.cachedTokens += tokens.cachedTokens;
      if (status === 'error') trace.errorCount += 1;
      else if (status === 'empty') trace.warningCount += 1;
      if (step.model) trace.model = step.model;
      return step;
    } catch {
      return null;
    }
  }

  function recordToolStep(traceId, data = {}) {
    try {
      const trace = traces.get(toIdString(traceId));
      if (!trace) return null;
      const nowMs = nowFn();
      const durationMs = Math.max(0, Math.round(Number(data.durationMs) || 0));
      const skipped = data.skipped === true;
      const result = data.result;
      const error = clipText(data.error || result?.error || '', 1200);
      const resultSuccess = result && typeof result === 'object' && result.success === false ? false : true;
      const status = skipped ? 'skipped' : (error || !resultSuccess ? 'error' : 'success');
      const step = {
        seq: trace.steps.length + 1,
        kind: 'tool',
        iteration: Number.isFinite(Number(data.iteration)) ? Number(data.iteration) : 0,
        startedAtMs: nowMs - durationMs,
        durationMs,
        name: clipText(data.name || '', 120),
        label: clipText(data.label || data.name || '', 120),
        status,
        skipped,
        skipReason: clipText(data.skipReason || '', 500),
        argsText: safeStringify(data.args ?? {}, 5000),
        resultText: safeStringify(result ?? null, 7000),
        error: status === 'error' ? (error || '工具返回失败') : '',
      };
      trace.steps.push(step);
      trace.toolCallCount += 1;
      trace.toolDurationMs += durationMs;
      if (status === 'error') trace.errorCount += 1;
      else if (status === 'skipped') trace.warningCount += 1;
      return step;
    } catch {
      return null;
    }
  }

  function finishTrace(traceId, result = {}) {
    try {
      const trace = traces.get(toIdString(traceId));
      if (!trace) return null;
      const finishedAtMs = Number(result.finishedAtMs) || nowFn();
      trace.finishedAtMs = finishedAtMs;
      trace.durationMs = Math.max(0, finishedAtMs - trace.startedAtMs);
      const finalText = clipText(result.text ?? '', 10000);
      const failureReason = clipText(result.failureReason || '', 1500);
      const endedSession = result.endedSession === true;
      const deliveredToolOnly = result.deliveredToolOnly === true;
      const hasFailure = !finalText && !endedSession && !deliveredToolOnly && (failureReason || trace.llmCount > 0 || trace.errorCount > 0);
      trace.status = hasFailure ? 'error' : 'success';
      if (hasFailure && trace.errorCount === 0) trace.errorCount = 1;
      trace.output = {
        text: finalText,
        segments: Array.isArray(result.segments) ? result.segments.map(s => clipText(s, 3000)).slice(0, 40) : [],
        voiceCount: Math.max(0, Number(result.voiceCount) || 0),
        hasEmoji: Boolean(result.hasEmoji),
        failureReason,
        endedSession,
        deliveredToolOnly,
        usedFallbackPrompt: result.usedFallbackPrompt === true,
        usedFinalToolPrompt: result.usedFinalToolPrompt === true,
      };
      return trace;
    } catch {
      return null;
    }
  }

  function recordDelivery(traceId, info = {}) {
    try {
      const trace = traces.get(toIdString(traceId));
      if (!trace) return null;
      trace.delivery = {
        recordedAtMs: nowFn(),
        sentSegments: Array.isArray(info.sentSegments) ? info.sentSegments.map(s => clipText(s, 3000)).slice(0, 40) : [],
        hasVoice: Boolean(info.hasVoice),
        hasEmoji: Boolean(info.hasEmoji),
        failureReason: clipText(info.failureReason || '', 1000),
        totalMs: trace.startedAtMs ? Math.max(0, nowFn() - trace.startedAtMs) : null,
      };
      return trace.delivery;
    } catch {
      return null;
    }
  }

  function listTraces() {
    try {
      evictExpired();
      return Array.from(traces.values()).sort((a, b) => (b.startedAtMs || 0) - (a.startedAtMs || 0));
    } catch {
      return [];
    }
  }

  function getTrace(id = '') {
    try {
      return traces.get(toIdString(id)) || null;
    } catch {
      return null;
    }
  }

  function clearTraces() {
    try {
      traces.clear();
      return { success: true };
    } catch {
      return { success: false };
    }
  }

  return {
    beginTrace,
    recordLlmStep,
    recordToolStep,
    finishTrace,
    recordDelivery,
    listTraces,
    getTrace,
    clearTraces,
  };
}

// 进程级共享单例：chatEngine / apps/ai.js / webConsole 直接 import 使用
export const sharedAiTraceStore = createAiTraceStore();

export const aiTraceFormatters = Object.freeze({ clipText, safeStringify, summarizeTargetMessage, buildContextSummary });
