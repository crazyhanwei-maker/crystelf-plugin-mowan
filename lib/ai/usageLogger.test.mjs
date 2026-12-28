import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUsageLogEntry, buildDailyUsageSummary } from './usageLogger.js';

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
