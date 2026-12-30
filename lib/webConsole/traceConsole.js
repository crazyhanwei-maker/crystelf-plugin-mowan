// AI 对话 Trace 查询聚合层：
// - 实时数据：lib/ai/aiTraceStore.js 的内存环形缓冲（完整链路：上下文分项、多轮 LLM、工具入参结果、投递记录）；
// - 历史数据：<cwd>/data/crystelf/debug/ai-usage.log 的尾部窗口（仅 LLM 调用级记录，用于重启后/首次打开就有历史可看）。
// 两者统一成同一份 trace 结构，前端只维护一套渲染逻辑。

import fs from 'fs';
import path from 'path';
import { sharedAiTraceStore } from '../ai/aiTraceStore.js';
import { isUsageLogEntry } from '../ai/usageLogger.js';
import { createLogFileUtils } from './logFileUtils.js';

const HISTORY_TAIL_CHARS = 800 * 1024;
const HISTORY_MAX_ITEMS = 150;
const DEFAULT_LIST_LIMIT = 60;
const MAX_LIST_LIMIT = 200;

function fallbackHttpError(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(String(message || 'Internal Server Error'));
  error.statusCode = Math.min(599, Math.max(400, Number(statusCode || 500)));
  if (code) error.code = String(code);
  return error;
}

function clip(value = '', max = 4000) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}...(已截断 ${text.length} 字符)` : text;
}

function channelFromEntry(entry = {}) {
  const sid = String(entry.session_id || '');
  if (entry.group_id || sid.startsWith('group:')) return 'group';
  if (entry.user_id || sid.startsWith('private:')) return 'private';
  return 'unknown';
}

function channelLabel(channel = '') {
  if (channel === 'group') return '群聊';
  if (channel === 'private') return '私聊';
  return '未知';
}

function usageEntryStatus(entry = {}) {
  if (entry.stage === 'error' || entry.stage === 'empty_response' || entry.error) return 'error';
  if (entry.stage === 'success' || entry.stage === 'complete') return 'success';
  return 'success';
}

function normalizeHistoryEntry(entry = {}, index = 0) {
  const startedAtMs = (() => {
    const t = Date.parse(String(entry.time || ''));
    return Number.isFinite(t) ? t : 0;
  })();
  const promptText = String(entry.prompt_full || entry.prompt_preview || '');
  const responseText = String(entry.response_full || entry.response_preview || '');
  const error = String(entry.error || '');
  const errorCategoryLabel = String(entry.error_category_label || '');
  const status = usageEntryStatus(entry);
  const tokens = {
    promptTokens: Math.max(0, Number(entry.prompt_tokens) || 0),
    completionTokens: Math.max(0, Number(entry.completion_tokens) || 0),
    totalTokens: Math.max(0, Number(entry.total_tokens) || 0),
    cachedTokens: Math.max(0, Number(entry.cached_tokens) || 0),
  };
  const durationMs = Math.max(0, Number(entry.elapsed_ms) || 0);
  const channel = channelFromEntry(entry);
  const id = `usage::${String(entry.time || index)}::${index}`;
  const sessionId = String(entry.session_id || '');
  const groupId = entry.group_id ? String(entry.group_id) : '';
  const userId = entry.user_id ? String(entry.user_id) : '';

  const detail = {
    id,
    source: 'history',
    sessionId,
    channel,
    channelLabel: channelLabel(channel),
    groupId,
    userId,
    userName: '',
    model: String(entry.model || ''),
    provider: String(entry.provider || ''),
    apiRole: String(entry.api_role || ''),
    scene: String(entry.scene || ''),
    startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : '',
    startedAtMs,
    finishedAtMs: startedAtMs && durationMs ? startedAtMs + durationMs : startedAtMs,
    durationMs: durationMs || null,
    status,
    input: { text: clip(promptText, 4000), userName: '', imageCount: 0 },
    context: null,
    llmCount: 1,
    toolCallCount: 0,
    tokens,
    llmDurationMs: durationMs,
    toolDurationMs: 0,
    errorCount: status === 'error' ? 1 : 0,
    warningCount: 0,
    steps: [{
      seq: 1,
      kind: 'llm',
      phase: 'history',
      iteration: 0,
      startedAtMs,
      durationMs,
      model: String(entry.model || ''),
      multimodal: String(entry.api_type || '') === 'multimodal',
      promptChars: promptText.length,
      systemPrompt: '',
      messageCount: Math.max(0, Number(entry.message_count) || 0),
      toolCount: Math.max(0, Number(entry.tool_count) || 0),
      status,
      error: error || (entry.stage === 'empty_response' ? '模型返回空内容' : ''),
      content: clip(responseText, 8000),
      reasoning: '',
      toolCallRequests: [],
      usage: tokens,
      usageRawAvailable: Boolean(entry.raw_usage),
    }],
    output: {
      text: clip(responseText, 10000),
      segments: [],
      voiceCount: 0,
      hasEmoji: false,
      failureReason: error || errorCategoryLabel,
      endedSession: false,
      deliveredToolOnly: false,
      usedFallbackPrompt: /fallback/i.test(String(entry.scene || '')),
      usedFinalToolPrompt: /final/i.test(String(entry.scene || '')),
    },
    delivery: null,
    historyMeta: {
      provider: String(entry.provider || ''),
      apiRole: String(entry.api_role || ''),
      scene: String(entry.scene || ''),
      apiType: String(entry.api_type || ''),
      errorCategoryLabel,
      estimated: entry.estimated === true,
      hasTools: entry.has_tools === true,
      rawUsageAvailable: Boolean(entry.raw_usage),
    },
  };

  const summary = {
    id,
    source: 'history',
    sessionId,
    channel,
    channelLabel: channelLabel(channel),
    groupId,
    userId,
    userName: '',
    model: detail.model,
    startedAt: detail.startedAt,
    startedAtMs,
    durationMs: detail.durationMs,
    status,
    llmCount: 1,
    toolCallCount: 0,
    tokens,
    inputPreview: clip(promptText, 160),
    outputPreview: clip(responseText || error || errorCategoryLabel, 160),
    errorPreview: clip(error || errorCategoryLabel, 160),
    errorCount: detail.errorCount,
  };
  return { detail, summary };
}

function summarizeLiveTrace(trace = {}) {
  const inputText = String(trace?.input?.text || '');
  const outputText = String(trace?.output?.text || '');
  const failureReason = String(trace?.output?.failureReason || '');
  return {
    id: trace.id,
    source: 'live',
    sessionId: trace.sessionId || '',
    channel: trace.channel || 'unknown',
    channelLabel: channelLabel(trace.channel),
    groupId: trace.groupId || '',
    userId: trace.userId || '',
    userName: trace.userName || '',
    model: trace.model || '',
    startedAt: trace.startedAt || '',
    startedAtMs: trace.startedAtMs || 0,
    durationMs: trace.durationMs ?? (trace.startedAtMs ? Math.max(0, Date.now() - trace.startedAtMs) : null),
    status: trace.status || 'running',
    llmCount: trace.llmCount || 0,
    toolCallCount: trace.toolCallCount || 0,
    tokens: trace.tokens || { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0 },
    inputPreview: clip(inputText, 160),
    outputPreview: clip(outputText || failureReason || (trace.status === 'running' ? '执行中...' : ''), 160),
    errorPreview: clip(failureReason, 160),
    errorCount: trace.errorCount || 0,
  };
}

export function createTraceConsole(options = {}) {
  const logger = options.logger || { warn: () => {} };
  const createHttpError = typeof options.createHttpError === 'function'
    ? options.createHttpError
    : fallbackHttpError;
  const store = options.store || sharedAiTraceStore;
  const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : process.cwd();
  const usageLogFile = options.usageLogFile
    || path.join(cwd, 'data', 'crystelf', 'debug', 'ai-usage.log');
  const logFileUtils = createLogFileUtils({ fs, path, logger });

  function readHistoryEntries() {
    try {
      if (!usageLogFile || !fs.existsSync(usageLogFile)) return [];
      const tail = typeof options.readTailText === 'function'
        ? options.readTailText(usageLogFile, HISTORY_TAIL_CHARS)
        : logFileUtils.readTailText(usageLogFile, HISTORY_TAIL_CHARS);
      if (!tail) return [];
      const chunks = typeof options.parseJsonObjects === 'function'
        ? options.parseJsonObjects(tail)
        : logFileUtils.parseJsonObjects(tail);
      const entries = [];
      for (const chunk of chunks) {
        try {
          const parsed = JSON.parse(chunk);
          if (!parsed || typeof parsed !== 'object') continue;
          if (!isUsageLogEntry(parsed)) continue;
          const scene = String(parsed.scene || '');
          if (!scene.startsWith('chat_engine')) continue;
          entries.push(parsed);
        } catch {
          // 跳过损坏条块
        }
      }
      return entries.slice(-HISTORY_MAX_ITEMS);
    } catch (error) {
      logger.warn?.(`[trace-console] 读取历史用量日志失败: ${error?.message || error}`);
      return [];
    }
  }

  function buildCombinedTraces() {
    const liveTraces = typeof store.listTraces === 'function' ? (store.listTraces() || []) : [];
    const liveSummaries = liveTraces.map(summarizeLiveTrace);
    const liveWindows = liveTraces.map(t => ({
      sessionId: String(t.sessionId || ''),
      from: (t.startedAtMs || 0) - 3000,
      to: (t.finishedAtMs || Date.now()) + 8000,
    }));

    const historyEntries = readHistoryEntries();
    const history = [];
    historyEntries.forEach((entry, index) => {
      const { detail, summary } = normalizeHistoryEntry(entry, index);
      // 同一会话与实时 Trace 时间窗重叠的历史条目去重（实时记录已覆盖该轮）
      const overlapped = liveWindows.some(win => (
        win.sessionId && win.sessionId === summary.sessionId
        && summary.startedAtMs >= win.from && summary.startedAtMs <= win.to
      ));
      if (!overlapped) history.push({ detail, summary });
    });
    return { liveSummaries, liveTraces, history };
  }

  function matchesQuery(item = {}, query = '') {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    const haystack = [
      item.id, item.sessionId, item.userId, item.userName, item.model,
      item.inputPreview, item.outputPreview, item.errorPreview,
    ].join(' ').toLowerCase();
    return haystack.includes(q);
  }

  function matchesStatus(item = {}, status = '') {
    const s = String(status || '').trim().toLowerCase();
    if (!s || s === 'all') return true;
    if (s === 'error') return item.status === 'error' || item.errorCount > 0;
    if (s === 'running') return item.status === 'running';
    if (s === 'success') return item.status === 'success';
    return true;
  }

  function buildTraceListPayload(filters = {}) {
    const { liveSummaries, history } = buildCombinedTraces();
    const sourceFilter = String(filters.source || '').trim().toLowerCase();
    const merged = [];
    if (sourceFilter !== 'history') merged.push(...liveSummaries);
    if (sourceFilter !== 'live') merged.push(...history.map(h => h.summary));

    const query = filters.query || filters.q || '';
    const status = filters.status || '';
    const sessionId = String(filters.sessionId || '').trim();
    const filtered = merged
      .filter(item => matchesQuery(item, query))
      .filter(item => matchesStatus(item, status))
      .filter(item => !sessionId || item.sessionId === sessionId)
      .sort((a, b) => (b.startedAtMs || 0) - (a.startedAtMs || 0));

    const limitRaw = Number(filters.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(MAX_LIST_LIMIT, Math.round(limitRaw))
      : DEFAULT_LIST_LIMIT;
    const offsetRaw = Number(filters.offset);
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.round(offsetRaw) : 0;
    const pageItems = filtered.slice(offset, offset + limit);

    return {
      success: true,
      generatedAt: new Date().toISOString(),
      total: filtered.length,
      allCount: merged.length,
      liveCount: liveSummaries.length,
      historyCount: history.length,
      limit,
      offset,
      stats: {
        live: liveSummaries.length,
        history: history.length,
        errors: merged.filter(i => i.status === 'error' || i.errorCount > 0).length,
        running: merged.filter(i => i.status === 'running').length,
      },
      items: pageItems,
    };
  }

  function buildTraceDetailPayload(id = '') {
    const target = String(id || '').trim();
    if (!target) {
      throw createHttpError(400, '缺少 Trace ID', 'TRACE_MISSING_ID');
    }
    if (target.startsWith('usage::')) {
      const { history } = buildCombinedTraces();
      const found = history.find(item => item.detail.id === target);
      if (!found) {
        throw createHttpError(404, '历史 Trace 记录不存在或已超出日志窗口', 'TRACE_NOT_FOUND');
      }
      return { success: true, trace: found.detail };
    }
    const trace = typeof store.getTrace === 'function' ? store.getTrace(target) : null;
    if (!trace) {
      throw createHttpError(404, 'Trace 记录不存在或已被淘汰（内存环形缓冲最多保留最近 150 条）', 'TRACE_NOT_FOUND');
    }
    return { success: true, trace: { ...trace, channelLabel: channelLabel(trace.channel) } };
  }

  function clearTracesPayload(body = {}) {
    const confirmed = body?.confirmed === true || body?.confirm === true;
    if (!confirmed) {
      throw createHttpError(428, '清空内存 Trace 记录需要确认', 'TRACE_CLEAR_CONFIRMATION_REQUIRED');
    }
    store.clearTraces();
    return { success: true, cleared: true, clearedAt: new Date().toISOString() };
  }

  return {
    buildTraceListPayload,
    buildTraceDetailPayload,
    clearTracesPayload,
  };
}
