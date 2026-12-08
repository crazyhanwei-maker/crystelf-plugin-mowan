import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBridgeTexts, renderBridgeText, pickResultText, listBridgeWorkspaces } from './agentChatBridge.js';

test('默认文案齐全且单行键不含换行', () => {
  const texts = normalizeBridgeTexts();
  assert.deepEqual(
    Object.keys(texts).sort(),
    ['ackAttachment', 'ackSubmitted', 'progressPrefix', 'resultFailHead', 'resultOkHead'],
  );
  assert.ok(texts.ackSubmitted.includes('\n'), '回执默认应支持多行');
  assert.ok(!texts.resultOkHead.includes('\n'));
  assert.ok(!texts.resultFailHead.includes('\n'));
  assert.ok(!texts.progressPrefix.includes('\n'));
  assert.ok(texts.ackAttachment.includes('{n}'), '附件行默认应带 {n} 占位符');
});

test('空值/非字符串/超长一律回退默认', () => {
  const texts = normalizeBridgeTexts({
    ackSubmitted: '   ',
    resultOkHead: 42,
    progressPrefix: null,
    resultFailHead: '长'.repeat(41),
    ackAttachment: 'x'.repeat(81),
  });
  const defaults = normalizeBridgeTexts();
  for (const key of Object.keys(defaults)) {
    assert.equal(texts[key], defaults[key], `${key} 应回退默认`);
  }
});

test('合法自定义保留：换行归一为 \\n，单行键折叠换行', () => {
  const texts = normalizeBridgeTexts({
    ackSubmitted: '行一\r\n行二\r行三',
    resultOkHead: 'A\nB',
    progressPrefix: '🔧 动态',
  });
  assert.equal(texts.ackSubmitted, '行一\n行二\n行三');
  assert.equal(texts.resultOkHead, 'A B');
  assert.equal(texts.progressPrefix, '🔧 动态');
});

test('长度上限内保留，刚好到限不回退', () => {
  const texts = normalizeBridgeTexts({
    progressPrefix: '⚙ 最近动态',
    ackSubmitted: '好'.repeat(400),
  });
  assert.equal(texts.progressPrefix, '⚙ 最近动态');
  assert.equal(texts.ackSubmitted, '好'.repeat(400));
});

test('renderBridgeText 占位符渲染与缺省行为', () => {
  assert.equal(renderBridgeText('📎 {n} 张图片也会一起带上', { n: 2 }), '📎 2 张图片也会一起带上');
  // 没提供变量的占位符原样保留，不报错
  assert.equal(renderBridgeText('📎 {n} 张'), '📎 {n} 张');
  // 文本没有占位符时变量不影响输出
  assert.equal(renderBridgeText('没有占位符', { n: 3 }), '没有占位符');
  assert.equal(renderBridgeText(null, { n: 3 }), '');
});

test('pickResultText：多轮只取最后一轮', () => {
  const task = {
    messages: [
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: '第二轮' },
      { role: 'assistant', content: 'B1' },
    ],
  };
  assert.equal(pickResultText(task), 'B1');
});

test('pickResultText：最后一轮用户消息内容为空也作为边界，不回退到上一轮', () => {
  const task = {
    messages: [
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: '上一轮结论' },
      { role: 'user', content: '', attachments: [{ name: 'a.png' }] },
      { role: 'assistant', content: '本轮结论' },
    ],
  };
  assert.equal(pickResultText(task), '本轮结论');
});

test('pickResultText：没有任何用户消息时回退本轮 outputText，绝不拼接历史', () => {
  const task = {
    messages: [
      { role: 'assistant', content: '上一轮结论' },
      { role: 'assistant', content: '本轮结论' },
    ],
    outputText: '本轮 outputText',
  };
  assert.equal(pickResultText(task), '本轮 outputText');
});

test('pickResultText：迟到同步的旧轮次消息（createdAt 早于本轮 startedAt）被过滤', () => {
  const task = {
    startedAt: '2026-12-07T10:00:00.000Z',
    messages: [
      { role: 'user', content: '本轮', createdAt: '2026-12-07T10:00:00.000Z' },
      { role: 'assistant', content: '旧轮次迟到同步', createdAt: '2026-12-07T09:00:00.000Z' },
      { role: 'assistant', content: '本轮结论', createdAt: '2026-12-07T10:01:00.000Z' },
    ],
  };
  assert.equal(pickResultText(task), '本轮结论');
});

test('pickResultText：时间戳缺失时保守保留，多条仍用分隔线拼接', () => {
  const task = {
    startedAt: '2026-12-07T10:00:00.000Z',
    messages: [
      { role: 'user', content: '本轮' },
      { role: 'assistant', content: '正文' },
      { role: 'assistant', content: '收尾' },
    ],
  };
  assert.equal(pickResultText(task), '正文\n\n———\n\n收尾');
});

test('listBridgeWorkspaces：字段完整、不抛错、id 不重复', () => {
  const list = listBridgeWorkspaces();
  // 无 Yunzai 环境时 plugins/yunzai 可能因目录不存在被过滤，所以不写死数量；
  // 重点是结构正确、至少能返回当前插件工作区，且任何环境都不抛错。
  assert.ok(Array.isArray(list));
  assert.ok(list.length >= 1, `至少应有当前插件工作区，实际 ${list.length}`);
  for (const item of list) {
    assert.ok(typeof item.id === 'string' && item.id, 'id 必须是非空字符串');
    assert.ok(typeof item.label === 'string' && item.label, 'label 必须是非空字符串');
    assert.ok(typeof item.path === 'string', 'path 必须是字符串');
    assert.equal(typeof item.writable, 'boolean', 'writable 必须是布尔值');
    assert.equal(typeof item.custom, 'boolean', 'custom 必须是布尔值');
  }
  const ids = list.map((item) => item.id);
  assert.ok(ids.includes('plugin'), '应包含 plugin 工作区');
  assert.equal(new Set(ids).size, ids.length, '工作区 id 不应重复');
});
