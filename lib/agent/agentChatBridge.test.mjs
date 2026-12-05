import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBridgeTexts, renderBridgeText } from './agentChatBridge.js';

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
