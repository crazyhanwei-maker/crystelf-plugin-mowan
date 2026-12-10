import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBridgeTexts, renderBridgeText, pickResultText, pickBridgeProgress, listBridgeWorkspaces } from './agentChatBridge.js';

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

// ── 进度推送：两个后端字段不同，桥必须都读 ──────────────────────────────
test('pickBridgeProgress：OpenCode 走 liveSteps，key 随步骤变化', () => {
  const first = pickBridgeProgress({
    status: 'running',
    liveSteps: [{ messageId: 'm1', content: '先看目录结构' }],
  });
  assert.deepEqual(first, { key: 'm1:1', text: '先看目录结构' });

  const second = pickBridgeProgress({
    status: 'running',
    liveSteps: [
      { messageId: 'm1', content: '先看目录结构' },
      { messageId: 'm2', content: '\n  正在改 agentChatBridge.js  \n第二行不该被推' },
    ],
  });
  assert.equal(second.key, 'm2:2');
  assert.equal(second.text, '正在改 agentChatBridge.js', '只取第一行，避免群里刷屏');
});

test('pickBridgeProgress：ZCode 没有 liveSteps，必须从 liveStatus 取进度', () => {
  const progress = pickBridgeProgress({
    status: 'running',
    liveSteps: [],
    liveStatus: '正在执行命令：npm test（第 4 步）',
    liveToolCount: 4,
    outputSegments: [],
  });
  assert.ok(progress, 'ZCode 任务必须能取到进度（回归：只读 liveSteps 时永远为空）');
  assert.equal(progress.text, '正在执行命令：npm test（第 4 步）');
  assert.equal(progress.key, 'zcode:4:0');
});

test('pickBridgeProgress：ZCode 同一工具步的"开始/完成"只推一次', () => {
  const started = pickBridgeProgress({ status: 'running', liveStatus: '读取文件：a.js（第 2 步）', liveToolCount: 2 });
  const finished = pickBridgeProgress({ status: 'running', liveStatus: '已完成：Read · 12ms（第 2 步）', liveToolCount: 2 });
  assert.equal(started.key, finished.key, '同一步的两条状态必须共用 key，靠去重只推一次');
  assert.notEqual(started.text, finished.text);
});

test('pickBridgeProgress：ZCode 无工具步时回退正文段，仍无内容返回 null', () => {
  const bySegment = pickBridgeProgress({
    status: 'running',
    liveToolCount: 0,
    outputSegments: ['第一段结论', '第二段结论'],
  });
  assert.equal(bySegment.text, '第二段结论');
  assert.equal(bySegment.key, 'zcode:0:2');
  assert.equal(pickBridgeProgress({ status: 'running', liveToolCount: 0, outputSegments: [] }), null);
});

test('pickBridgeProgress：终态任务不推 ZCode 进度（结论正文不能当进度发）', () => {
  assert.equal(
    pickBridgeProgress({
      status: 'success',
      liveStatus: '已完成：Read（第 3 步）',
      outputText: '这是最终结论正文',
      liveToolCount: 3,
    }),
    null,
    '终态只走结论推送，否则结论前会多一条"进度"',
  );
});

test('pickBridgeProgress：liveSteps 优先于 ZCode 字段，缺内容时返回 null', () => {
  assert.equal(pickBridgeProgress({ status: 'running', liveSteps: [{ messageId: 'm1', content: '   ' }] }), null);
  const mixed = pickBridgeProgress({
    status: 'running',
    liveSteps: [{ messageId: 'm1', content: 'OpenCode 步骤' }],
    liveStatus: 'ZCode 状态',
  });
  assert.equal(mixed.text, 'OpenCode 步骤', '有 liveSteps 时不看 ZCode 字段');
});
