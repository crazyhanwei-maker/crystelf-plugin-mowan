import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExpressionLearner } from './expressionLearner.js';

globalThis.logger = globalThis.logger || {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function createFakeDb({ messages = [], expressions = [] } = {}) {
  const store = { expressions: expressions.map(item => ({ ...item })), messages };
  return {
    store,
    getMessages: (sessionId, limit = 30) => store.messages.slice(-limit),
    getExpressions: (sessionId, limit = 50) => store.expressions.slice(0, limit),
    getExpressionCount: (sessionId) => store.expressions.length,
    saveExpression: (expr) => { store.expressions.push({ ...expr }); },
    deleteOldestExpressions: () => {},
    deleteExpressionsByExample: (sessionId, text) => {
      const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
      const before = store.expressions.length;
      store.expressions = store.expressions.filter(
        item => normalize(item.example) !== normalize(text)
      );
      return before - store.expressions.length;
    },
  };
}

function createLearner(db, { enabled = true } = {}) {
  let calls = 0;
  const ai = {
    generateText: async () => {
      calls += 1;
      return '{"expressions": []}';
    },
  };
  const learner = new ExpressionLearner(ai, { expression: { enabled, sampleSize: 8 } }, db);
  return { learner, getCalls: () => calls };
}

// ---- onMessage 过滤 ----

test('onMessage: 正常用户消息进入待学习批次', async () => {
  const db = createFakeDb();
  const { learner } = createLearner(db);
  await learner.onMessage('private:1', { role: 'user', content: '今天天气真不错', userId: '1' });
  assert.equal(learner.pendingMessages.get('private:1').length, 1);
});

test('onMessage: 与 assistant 历史一致的消息被拒绝（回送事件）', async () => {
  const db = createFakeDb({
    messages: [{ role: 'assistant', content: '私聊 AI 暂不可用。' }],
  });
  const { learner } = createLearner(db);
  await learner.onMessage('private:1', { role: 'user', content: '私聊 AI 暂不可用。', userId: '1' });
  assert.equal(learner.pendingMessages.get('private:1'), undefined);
});

test('onMessage: 排版差异不影响识别', async () => {
  const db = createFakeDb({
    messages: [{ role: 'assistant', content: '私聊 AI 暂不可用。' }],
  });
  const { learner } = createLearner(db);
  await learner.onMessage('private:1', { role: 'user', content: '  私聊 AI\n暂不可用。 ', userId: '1' });
  assert.equal(learner.pendingMessages.get('private:1'), undefined);
});

test('onMessage: 显式 fromBot 标记被拒绝', async () => {
  const db = createFakeDb();
  const { learner } = createLearner(db);
  await learner.onMessage('private:1', { role: 'user', content: '任意文案', userId: '1', fromBot: true });
  assert.equal(learner.pendingMessages.get('private:1'), undefined);
});

test('onMessage: user 记录不触发拒绝（只比对 assistant）', async () => {
  const db = createFakeDb({
    messages: [{ role: 'user', content: '今天天气真不错' }],
  });
  const { learner } = createLearner(db);
  await learner.onMessage('private:1', { role: 'user', content: '今天天气真不错', userId: '1' });
  assert.equal(learner.pendingMessages.get('private:1').length, 1);
});

test('onMessage: 关闭开关时不收集', async () => {
  const db = createFakeDb();
  const { learner } = createLearner(db, { enabled: false });
  await learner.onMessage('private:1', { role: 'user', content: '今天天气真不错', userId: '1' });
  assert.equal(learner.pendingMessages.get('private:1'), undefined);
});

// ---- 回归：批量回送不再触发学习请求 ----

test('回归: 30 条回送文案不会触发任何模型请求', async () => {
  const db = createFakeDb({
    messages: [{ role: 'assistant', content: '私聊 AI 暂不可用。' }],
  });
  const { learner, getCalls } = createLearner(db);
  for (let i = 0; i < 30; i += 1) {
    await learner.onMessage('private:1', {
      role: 'user',
      content: '私聊 AI 暂不可用。',
      userId: '1',
    });
  }
  assert.equal(getCalls(), 0, '回送文案不应触发表达学习请求');
  assert.equal(db.store.expressions.length, 0);
});

// ---- getExpressionContext 过滤污染 ----

test('getExpressionContext: 过滤 example 等于 assistant 历史的条目', () => {
  const db = createFakeDb({
    messages: [{ role: 'assistant', content: '私聊 AI 暂不可用。' }],
    expressions: [
      { situation: '遇到功能报错时', style: '简短', example: '私聊 AI 暂不可用。' },
      { situation: '调侃对方时', style: '自称本小姐', example: '本小姐今天也很忙' },
    ],
  });
  const { learner } = createLearner(db);
  const context = learner.getExpressionContext('private:1');
  assert.ok(!context.includes('私聊 AI 暂不可用。'), '污染条目不应被注入');
  assert.ok(context.includes('本小姐今天也很忙'), '正常条目应保留');
});

test('getExpressionContext: 全部被污染时不注入该段落', () => {
  const db = createFakeDb({
    messages: [{ role: 'assistant', content: '私聊 AI 暂不可用。' }],
    expressions: [
      { situation: '遇到功能报错时', style: '简短', example: '私聊 AI 暂不可用。' },
    ],
  });
  const { learner } = createLearner(db);
  assert.equal(learner.getExpressionContext('private:1'), '');
});

test('getExpressionContext: 无历史时原样注入', () => {
  const db = createFakeDb({
    expressions: [{ situation: '打招呼', style: '轻松', example: '早啊' }],
  });
  const { learner } = createLearner(db);
  const context = learner.getExpressionContext('private:1');
  assert.ok(context.includes('早啊'));
});

// ---- 清理历史污染 ----

test('purgeBotOwnExpressions: 删除与 assistant 历史一致的条目', () => {
  const db = createFakeDb({
    messages: [
      { role: 'assistant', content: '私聊 AI 暂不可用。' },
      { role: 'assistant', content: '你好呀' },
    ],
    expressions: [
      { situation: '报错时', style: '简短', example: '私聊 AI 暂不可用。' },
      { situation: '打招呼', style: '轻松', example: '早啊' },
    ],
  });
  const { learner } = createLearner(db);
  const removed = learner.purgeBotOwnExpressions('private:1');
  assert.equal(removed, 1);
  assert.equal(db.store.expressions.length, 1);
  assert.equal(db.store.expressions[0].example, '早啊');
});
