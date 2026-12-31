import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUsageLogEntry, buildDailyUsageSummary, normalizeReasoningEffortField, extractReasoningTokens } from './usageLogger.js';
import { resolveAppliedReasoningEffort } from './reasoningEffort.js';

const DATE = '2026-12-28';

function usageEntry(overrides = {}) {
  return {
    time: `${DATE}T13:09:09.035+08:00`,
    stage: 'success',
    scene: 'chat_engine',
    model: 'z-ai/glm-5.3-flash',
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    ...overrides,
  };
}

function chatEntry(overrides = {}) {
  // appendChatLog 写入的对话记录：无 stage，只带 user_text/ai_text
  return {
    time: `${DATE}T13:09:09.036+08:00`,
    scene: 'chat_engine',
    model: 'z-ai/glm-5.3-flash',
    user_text: '你好',
    ai_text: '你好呀',
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    ...overrides,
  };
}

test('isUsageLogEntry：带 stage 的是用量记录，只有对话文本的是聊天记录', () => {
  assert.equal(isUsageLogEntry(usageEntry()), true);
  assert.equal(isUsageLogEntry(usageEntry({ stage: 'error' })), true);
  assert.equal(isUsageLogEntry(chatEntry()), false);
  assert.equal(isUsageLogEntry({ time: `${DATE}T00:00:00.000+08:00`, user_text: '仅提问' }), false);
  assert.equal(isUsageLogEntry({ time: `${DATE}T00:00:00.000+08:00`, ai_text: '仅回复' }), false);
  // 无 stage 也无对话字段的旧记录仍按用量记录统计
  assert.equal(isUsageLogEntry({ time: `${DATE}T00:00:00.000+08:00`, total_tokens: 10 }), true);
  assert.equal(isUsageLogEntry(null), false);
  assert.equal(isUsageLogEntry('bad'), false);
});

test('buildDailyUsageSummary：同文件混入的对话记录不重复计请求/Token/场景/模型', () => {
  const entries = [
    usageEntry(),
    chatEntry(),
    usageEntry({ stage: 'error', scene: 'chat_engine_fallback', model: 'gpt-5' }),
    chatEntry({ scene: 'chat_engine_fallback', model: 'gpt-5' }),
    usageEntry({ time: `${DATE}T13:10:00.000+08:00`, prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }),
    chatEntry({ time: `${DATE}T13:10:00.000+08:00` }),
  ];
  const summary = buildDailyUsageSummary(entries, DATE);
  assert.equal(summary.request_count, 3);
  assert.equal(summary.success_count, 2);
  assert.equal(summary.error_count, 1);
  assert.equal(summary.prompt_tokens, 250);
  assert.equal(summary.completion_tokens, 50);
  assert.equal(summary.total_tokens, 300);
  assert.equal(summary.by_scene.chat_engine.requests, 2);
  assert.equal(summary.by_scene.chat_engine.total_tokens, 180);
  assert.equal(summary.by_scene.chat_engine_fallback.requests, 1);
  assert.equal(summary.by_model['z-ai/glm-5.3-flash'].requests, 2);
  assert.equal(summary.by_model['gpt-5'].requests, 1);
});

test('buildDailyUsageSummary：成功率为 100% 而不是被对话记录拉低', () => {
  const entries = [
    usageEntry(),
    chatEntry(),
    usageEntry({ time: `${DATE}T13:09:10.000+08:00` }),
    chatEntry({ time: `${DATE}T13:09:10.000+08:00` }),
  ];
  const summary = buildDailyUsageSummary(entries, DATE);
  assert.equal(summary.request_count, 2);
  assert.equal(summary.success_count, 2);
  assert.equal(summary.error_count, 0);
  assert.equal(summary.success_count / summary.request_count, 1);
});

test('buildDailyUsageSummary：其他日期的用量与对话记录都不计入', () => {
  const summary = buildDailyUsageSummary([
    usageEntry({ time: '2026-12-27T23:59:59.000+08:00' }),
    chatEntry({ time: `${DATE}T00:00:00.001+08:00` }),
  ], DATE);
  assert.equal(summary.request_count, 0);
  assert.equal(summary.total_tokens, 0);
});

test('normalizeReasoningEffortField：默认/档位/关闭归一化，兼容自定义预算', () => {
  assert.equal(normalizeReasoningEffortField(undefined), 'auto');
  assert.equal(normalizeReasoningEffortField(''), 'auto');
  assert.equal(normalizeReasoningEffortField('enabled'), 'auto');
  assert.equal(normalizeReasoningEffortField('auto'), 'auto');
  assert.equal(normalizeReasoningEffortField('disabled'), 'off');
  assert.equal(normalizeReasoningEffortField('none'), 'off');
  assert.equal(normalizeReasoningEffortField('HIGH'), 'high');
  assert.equal(normalizeReasoningEffortField('xhigh'), 'xhigh');
  assert.equal(normalizeReasoningEffortField('8192'), '8192');
  assert.equal(normalizeReasoningEffortField('  custom-level  '), 'custom-level');
});

test('extractReasoningTokens：兼容 OpenAI completion_tokens_details 与 Anthropic thinking_tokens', () => {
  assert.equal(extractReasoningTokens({ completion_tokens_details: { reasoning_tokens: 1234 } }), 1234);
  assert.equal(extractReasoningTokens({ output_tokens_details: { thinking_tokens: 512 } }), 512);
  assert.equal(extractReasoningTokens({ reasoning_tokens: 256 }), 256);
  assert.equal(extractReasoningTokens({ prompt_tokens: 10, completion_tokens: 20 }), undefined);
  assert.equal(extractReasoningTokens(null), undefined);
});

test('resolveAppliedReasoningEffort：按协议记录实际生效档位', async () => {
  assert.equal(resolveAppliedReasoningEffort({ reasoningEffort: 'auto' }), 'auto');
  assert.equal(resolveAppliedReasoningEffort({ reasoningEffort: 'high' }), 'high');
  assert.equal(resolveAppliedReasoningEffort({ reasoningEffort: 'off' }), 'off');
  assert.equal(resolveAppliedReasoningEffort({ protocol: 'anthropic', reasoningEffort: 'high' }), '8192');
  assert.equal(resolveAppliedReasoningEffort({ protocol: 'anthropic', reasoningEffort: 'off' }), 'off');
  // GPT-5.4+ chat/completions 带工具时自动省略：不能记成 high
  assert.equal(resolveAppliedReasoningEffort({ reasoningEffort: 'high', model: 'gpt-5.4', hasTools: true }), 'auto');
  // 同档位模型不带工具 / 其它模型仍生效
  assert.equal(resolveAppliedReasoningEffort({ reasoningEffort: 'high', model: 'gpt-5.4', hasTools: false }), 'high');
  assert.equal(resolveAppliedReasoningEffort({ reasoningEffort: 'high', model: 'gpt-5.2', hasTools: true }), 'high');
});
