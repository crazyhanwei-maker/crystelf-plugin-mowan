import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAiTraceStore,
  normalizeUsageTokens,
  sharedAiTraceStore,
} from './aiTraceStore.js';
import { runChat } from './chatEngine.js';

globalThis.logger = globalThis.logger || {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  mark: () => {},
};

test('normalizeUsageTokens 兼容 OpenAI / Anthropic 字段名并封顶缓存命中', () => {
  assert.deepEqual(
    normalizeUsageTokens({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } }),
    { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedTokens: 40 },
  );
  assert.deepEqual(
    normalizeUsageTokens({ input_tokens: 30, output_tokens: 10, cache_read_input_tokens: 15 }),
    { promptTokens: 30, completionTokens: 10, totalTokens: 40, cachedTokens: 15 },
  );
  assert.equal(normalizeUsageTokens({ prompt_tokens: 10, cached_tokens: 999 }).cachedTokens, 10);
});

test('aiTraceStore 记录完整回合步骤并汇总 token/耗时', () => {
  const store = createAiTraceStore({ maxTraces: 5 });
  const trace = store.beginTrace({
    sessionId: 'group:123',
    groupId: '123',
    userId: '42',
    userName: '测试',
    model: 'm1',
    input: { text: '你好', imageCount: 0 },
    context: { sections: [{ key: 'memoryContext', label: '长期记忆', chars: 5, preview: '一段记忆' }] },
  });
  assert.ok(trace?.id.startsWith('tr-'));
  store.recordLlmStep(trace.id, {
    phase: 'initial',
    model: 'm1',
    promptChars: 500,
    systemPrompt: 'sys prompt text',
    content: '',
    toolCalls: [{ id: 'call_1', name: 'search_web', arguments: '{"query":"天气"}' }],
    usage: { prompt_tokens: 50, completion_tokens: 5 },
    durationMs: 200,
  });
  store.recordToolStep(trace.id, {
    name: 'search_web',
    args: { query: '天气' },
    result: { success: true, text: '晴' },
    durationMs: 120,
  });
  store.recordLlmStep(trace.id, {
    phase: 'tool_followup',
    iteration: 1,
    model: 'm1',
    content: '今天晴天',
    usage: { prompt_tokens: 80, completion_tokens: 10 },
    durationMs: 300,
  });
  store.finishTrace(trace.id, { text: '今天晴天', segments: ['今天晴天'] });
  store.recordDelivery(trace.id, { sentSegments: ['今天晴天'], hasVoice: false });

  const saved = store.getTrace(trace.id);
  assert.equal(saved.status, 'success');
  assert.equal(saved.steps.length, 3);
  assert.equal(saved.tokens.promptTokens, 130);
  assert.equal(saved.tokens.totalTokens, 145);
  assert.equal(saved.llmDurationMs, 500);
  assert.equal(saved.toolDurationMs, 120);
  assert.equal(saved.delivery.sentSegments[0], '今天晴天');
});

test('aiTraceStore 失败与未产出正文标记为 error，跳过工具记为 skipped', () => {
  const store = createAiTraceStore();
  const t = store.beginTrace({ sessionId: 'private:1' });
  store.recordToolStep(t.id, { name: 'search_web', args: {}, skipped: true, skipReason: '重复搜索', result: { success: false, error: '重复' } });
  store.finishTrace(t.id, { text: '', failureReason: '上游 502' });
  const saved = store.getTrace(t.id);
  assert.equal(saved.status, 'error');
  assert.equal(saved.steps[0].status, 'skipped');
  assert.equal(saved.errorCount, 1);
});

test('aiTraceStore 环形淘汰限制最大条数', () => {
  const store = createAiTraceStore({ maxTraces: 10 });
  const ids = [];
  for (let i = 0; i < 15; i += 1) {
    const t = store.beginTrace({ sessionId: `s:${i}` });
    store.finishTrace(t.id, { text: `r${i}` });
    ids.push(t.id);
  }
  assert.equal(store.listTraces().length, 10);
  assert.equal(store.getTrace(ids[0]), null);
  assert.ok(store.getTrace(ids[14]));
});

test('runChat 真实主对话链路会自动生成完整 Trace（含工具后跟进轮）且不干扰返回契约', async () => {
  sharedAiTraceStore.clearTraces();
  let callIdx = 0;
  const fakeAi = {
    async complete() {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          content: '',
          toolCalls: [{ id: 't1', name: 'trace_demo_tool', arguments: '{"topic":"天气"}' }],
          usage: { prompt_tokens: 40, completion_tokens: 5 },
        };
      }
      return {
        content: '最终回复内容',
        reasoning: '思考内容示例',
        toolCalls: [],
        usage: { prompt_tokens: 60, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 20 } },
      };
    },
  };
  const toolCtx = {
    sessionId: 'group:trace-it',
    groupId: 'trace-it',
    userId: '42',
    config: { modelType: 'fake-trace-model', maxIterations: 3, toolsEnabled: true },
    pendingImageUrls: [],
    skillManager: {
      getTools: () => new Map([[
        'trace_demo_tool',
        {
          name: 'trace_demo_tool',
          displayName: 'Trace测试工具',
          description: 'trace test',
          parameters: { type: 'object', properties: { topic: { type: 'string' } } },
          returnToAI: true,
          handler: async args => ({ success: true, text: `收到主题：${args.topic}` }),
        },
      ]]),
    },
  };
  const result = await runChat(
    fakeAi,
    toolCtx,
    [{ role: 'user', content: '历史问题' }],
    { content: '最新问题', userName: '测试者', userId: '42' },
    { memoryContext: '记忆片段：喜欢测试' },
    {
      emojiAgent: {
        processMemeResponse: async text => ({ success: false, emojiPath: null, cleanedText: text }),
        getAvailableCharacters: () => [],
        getAvailableEmotions: () => [],
      },
    },
  );
  assert.deepEqual(result.messages, ['最终回复内容']);
  assert.ok(result.traceId, 'runChat 应返回 traceId');
  const trace = sharedAiTraceStore.getTrace(result.traceId);
  assert.ok(trace);
  assert.equal(trace.status, 'success');
  assert.equal(trace.llmCount, 3);
  assert.equal(trace.tokens.cachedTokens, 40);
  assert.equal(trace.steps[0].kind, 'llm');
  assert.equal(trace.steps[1].kind, 'tool');
  assert.equal(trace.steps[1].name, 'trace_demo_tool');
  assert.ok(trace.steps[1].resultText.includes('收到主题：天气'));
  assert.equal(trace.steps[2].phase, 'tool_followup');
  assert.equal(trace.steps[3].phase, 'final');
  assert.equal(trace.output.usedFinalToolPrompt, true);
  assert.ok(trace.context.sections.some(s => s.key === 'memoryContext'));
  assert.equal(trace.input.text, '最新问题');
  assert.equal(trace.steps[0].systemPrompt.includes('记忆片段'), true);
});
