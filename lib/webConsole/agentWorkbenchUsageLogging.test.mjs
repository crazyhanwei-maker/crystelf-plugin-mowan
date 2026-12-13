import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUsage,
  openCodeUsageMessageKey,
  collectUnreportedOpenCodeUsageMessages,
} from './agentWorkbenchConsole.js';

// OpenCode 用量从「按任务聚合」改成「按每次模型请求逐条」记账。
// 这里锁住最容易出错的四件事：角色过滤、去重键稳定性、跨轮回读不重复、无用量不记账。

test('去重键：优先用上游消息 ID', () => {
  assert.equal(openCodeUsageMessageKey({ info: { id: 'msg_abc123' } }), 'id:msg_abc123');
  assert.equal(openCodeUsageMessageKey({ info: { messageID: 'msg_xyz' } }), 'id:msg_xyz');
  assert.equal(openCodeUsageMessageKey({ messageID: 'msg_top' }), 'id:msg_top');
});

test('去重键：同一条消息跨多次回读必须算出同一个键', () => {
  const message = {
    info: { id: 'msg_same', role: 'assistant', time: { created: 1700000000 } },
    usage: { input: 100, output: 20 },
  };
  assert.equal(openCodeUsageMessageKey(message), openCodeUsageMessageKey(JSON.parse(JSON.stringify(message))));
});

test('去重键：缺 ID 时用「创建时间 + token 数」兜底，仍保持稳定', () => {
  const message = { info: { role: 'assistant', time: { created: 1700000000 } }, usage: { input: 10, output: 5 } };
  const key = openCodeUsageMessageKey(message);
  assert.ok(key.startsWith('syn:'), `应走合成键，实际 ${key}`);
  assert.equal(key, openCodeUsageMessageKey({ ...message }));
});

test('去重键：既无 ID 又无时间与用量时返回空串（调用方跳过，不记账）', () => {
  assert.equal(openCodeUsageMessageKey({ info: { role: 'assistant' } }), '');
  assert.equal(openCodeUsageMessageKey({}), '');
});

test('逐条收集：只取助手消息，用户/工具消息不记', () => {
  const fresh = collectUnreportedOpenCodeUsageMessages([
    { info: { id: 'msg_u', role: 'user' }, usage: { input: 50, output: 0 } },
    { info: { id: 'msg_a1', role: 'assistant' }, usage: { input: 100, output: 20 } },
    { info: { id: 'msg_tool', role: 'tool' }, usage: { input: 10, output: 1 } },
    { info: { id: 'msg_a2', role: 'assistant' }, usage: { input: 200, output: 40 } },
  ]);
  assert.deepEqual(fresh.map(item => item.key), ['id:msg_a1', 'id:msg_a2']);
  assert.equal(fresh[0].usage.input, 100);
  assert.equal(fresh[1].usage.output, 40);
});

test('逐条收集：已记过的消息不重复返回（续聊回读同一批历史）', () => {
  const messages = [
    { info: { id: 'msg_1', role: 'assistant' }, usage: { input: 100, output: 20 } },
    { info: { id: 'msg_2', role: 'assistant' }, usage: { input: 200, output: 40 } },
  ];
  const logged = new Set(['id:msg_1']);
  const fresh = collectUnreportedOpenCodeUsageMessages(messages, logged);
  assert.deepEqual(fresh.map(item => item.key), ['id:msg_2'], '只应返回未记账的那条');
  // 第二次用同一批消息 + 已记账集合：必须为空
  const again = collectUnreportedOpenCodeUsageMessages(messages, new Set(['id:msg_1', 'id:msg_2']));
  assert.deepEqual(again, []);
});

test('逐条收集：无 token 产出的助手消息不记账', () => {
  const fresh = collectUnreportedOpenCodeUsageMessages([
    { info: { id: 'msg_empty', role: 'assistant' }, usage: { input: 0, output: 0 } },
    { info: { id: 'msg_ok', role: 'assistant' }, usage: { input: 1, output: 1 } },
  ]);
  assert.deepEqual(fresh.map(item => item.key), ['id:msg_ok']);
});

test('逐条收集：同批消息内重复 ID 只记一次', () => {
  const fresh = collectUnreportedOpenCodeUsageMessages([
    { info: { id: 'msg_dup', role: 'assistant' }, usage: { input: 10, output: 5 } },
    { info: { id: 'msg_dup', role: 'assistant' }, usage: { input: 10, output: 5 } },
  ]);
  assert.equal(fresh.length, 1, '同一 ID 出现两次只能记一条');
});

test('逐条收集：空输入与非法输入不抛错', () => {
  assert.deepEqual(collectUnreportedOpenCodeUsageMessages([]), []);
  assert.deepEqual(collectUnreportedOpenCodeUsageMessages(null), []);
  assert.deepEqual(collectUnreportedOpenCodeUsageMessages(undefined), []);
  assert.deepEqual(collectUnreportedOpenCodeUsageMessages('not-array'), []);
});

test('逐条收集：缓存分项并入 input（与聚合口径一致）', () => {
  const fresh = collectUnreportedOpenCodeUsageMessages([
    {
      info: { id: 'msg_cache', role: 'assistant' },
      usage: { input: 100, output: 20, cache: { read: 500, write: 30 } },
    },
  ]);
  assert.equal(fresh.length, 1);
  // normalizeUsage 会把 cache.read/write 并回 input，保证逐条与聚合口径不打架
  assert.equal(fresh[0].usage.input, 100 + 500 + 30);
  assert.equal(fresh[0].usage.cacheRead, 500);
});

test('逐条口径合计应等于聚合口径（不因拆分而漏记或多记）', () => {
  const messages = [
    { info: { id: 'msg_a', role: 'assistant' }, usage: { input: 100, output: 20 } },
    { info: { id: 'msg_b', role: 'assistant' }, usage: { input: 200, output: 40 } },
    { info: { id: 'msg_c', role: 'assistant' }, usage: { input: 300, output: 60 } },
  ];
  const fresh = collectUnreportedOpenCodeUsageMessages(messages);
  const perRequest = fresh.reduce((sum, item) => ({
    input: sum.input + item.usage.input,
    output: sum.output + item.usage.output,
  }), { input: 0, output: 0 });
  const aggregate = messages.reduce((sum, message) => {
    const usage = normalizeUsage(message.usage);
    return { input: sum.input + usage.input, output: sum.output + usage.output };
  }, { input: 0, output: 0 });
  assert.deepEqual(perRequest, aggregate, '逐条合计必须与聚合一致，否则总额会漂移');
});
