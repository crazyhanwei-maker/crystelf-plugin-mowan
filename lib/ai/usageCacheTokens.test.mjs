import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractCachedInputTokens } from './usageLogger.js';

test('缓存命中：读取 OpenAI 兼容接口的 cached_read_tokens / cached_tokens', () => {
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100, prompt_tokens_details: { cached_read_tokens: 60 } }), 60);
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } }), 40);
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100, input_tokens_details: { cached_tokens: 25 } }), 25);
});

test('缓存命中：兼容 Anthropic 风格的 cache_read_input_tokens', () => {
  assert.equal(extractCachedInputTokens({ prompt_tokens: 200, cache_read_input_tokens: 150 }), 150);
  assert.equal(extractCachedInputTokens({ prompt_tokens: 200, cached_tokens: 30 }), 30);
});

test('缓存命中：缺失、非数值、负数都归零', () => {
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100 }), 0);
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100, prompt_tokens_details: {} }), 0);
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 'abc' } }), 0);
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: -5 } }), 0);
  assert.equal(extractCachedInputTokens(null), 0);
  assert.equal(extractCachedInputTokens(undefined), 0);
});

test('缓存命中：上游给的值大于 prompt_tokens 时按 prompt_tokens 封顶（未命中不能为负）', () => {
  assert.equal(extractCachedInputTokens({ prompt_tokens: 100, prompt_tokens_details: { cached_read_tokens: 500 } }), 100);
  // prompt_tokens 缺失时不封顶，保留原值
  assert.equal(extractCachedInputTokens({ prompt_tokens_details: { cached_read_tokens: 500 } }), 500);
});

test('口径：未命中 = prompt_tokens − 缓存命中', () => {
  const usage = { prompt_tokens: 12127, prompt_tokens_details: { cached_read_tokens: 9000 } };
  const cached = extractCachedInputTokens(usage);
  assert.equal(cached, 9000);
  assert.equal(usage.prompt_tokens - cached, 3127, '未命中应为 3127');
  // 命中为 0 时未命中等于 prompt_tokens
  assert.equal(38 - extractCachedInputTokens({ prompt_tokens: 38, prompt_tokens_details: { cached_read_tokens: 0 } }), 38);
});
