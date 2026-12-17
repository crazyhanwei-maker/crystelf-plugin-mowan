import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPrivateLoopGuard,
  extractEventPlainText,
  isEchoOfAssistantHistory,
  normalizeEchoText,
} from './privateLoopGuard.js';

function makeClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => { current += ms; },
  };
}

function privateEvent(overrides = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    self_id: '2292379750',
    user_id: '2191922983',
    message_id: 'gqYXJwAAOUJU3DPdayMoBQA=',
    message: [{ type: 'text', text: '你好' }],
    ...overrides,
  };
}

// ---- 文本归一化与提取 ----

test('normalizeEchoText: 折叠空白并去掉 CQ 码', () => {
  assert.equal(normalizeEchoText('  私聊 AI\n 暂不可用。 '), '私聊 AI 暂不可用。');
  assert.equal(normalizeEchoText('[CQ:at,qq=1]  hi'), 'hi');
});

test('extractEventPlainText: 优先取 message 段，其次取 msg', () => {
  assert.equal(extractEventPlainText({ message: [{ type: 'text', text: '你好' }] }), '你好');
  assert.equal(extractEventPlainText({ msg: '你好' }), '你好');
  assert.equal(extractEventPlainText({}), '');
});

test('extractEventPlainText: 去掉 [昵称,id,seq]私聊说: 前缀', () => {
  const e = { msg: '[天青色瞪眼鱼,id:2191922983,seq:abc]私聊说:私聊 AI 暂不可用。' };
  assert.equal(extractEventPlainText(e), '私聊 AI 暂不可用。');
});

// ---- 回送识别 ----

test('isEchoedBotReply: 命中本进程刚发出的文案', () => {
  const guard = createPrivateLoopGuard();
  guard.rememberBotReply('2191922983', '私聊 AI 暂不可用。');
  const e = privateEvent({
    msg: '[天青色瞪眼鱼,id:2191922983,seq:abc]私聊说:私聊 AI 暂不可用。',
    message: undefined,
  });
  assert.equal(guard.isEchoedBotReply(e), true);
});

test('isEchoedBotReply: 真实用户输入不误判', () => {
  const guard = createPrivateLoopGuard();
  guard.rememberBotReply('2191922983', '私聊 AI 暂不可用。');
  assert.equal(guard.isEchoedBotReply(privateEvent()), false);
  assert.equal(guard.isEchoedBotReply(privateEvent({ message: [{ type: 'text', text: '私聊 AI 暂不可用' }] })), false);
});

test('isEchoedBotReply: 其他用户不受影响', () => {
  const guard = createPrivateLoopGuard();
  guard.rememberBotReply('2191922983', '私聊 AI 暂不可用。');
  const e = privateEvent({
    user_id: '10001',
    message: [{ type: 'text', text: '私聊 AI 暂不可用。' }],
  });
  assert.equal(guard.isEchoedBotReply(e), false);
});

test('isEchoedBotReply: 超过窗口后不再命中', () => {
  const clock = makeClock();
  const guard = createPrivateLoopGuard({ now: clock.now, echoWindowMs: 60_000 });
  guard.rememberBotReply('2191922983', '私聊 AI 暂不可用。');
  const e = privateEvent({ message: [{ type: 'text', text: '私聊 AI 暂不可用。' }] });
  assert.equal(guard.isEchoedBotReply(e), true);
  clock.advance(60_001);
  assert.equal(guard.isEchoedBotReply(e), false);
});

test('rememberBotReply: 空用户或空文案不记录', () => {
  const guard = createPrivateLoopGuard();
  assert.equal(guard.rememberBotReply('', 'x'), false);
  assert.equal(guard.rememberBotReply('1', '   '), false);
  assert.deepEqual(guard.getStats().echoEntries, 0);
});

test('rememberBotReply: 同一文案重复记录不增长条目', () => {
  const guard = createPrivateLoopGuard();
  guard.rememberBotReply('1', '同一句');
  guard.rememberBotReply('1', '同一句');
  assert.equal(guard.getStats().echoEntries, 1);
});

test('rememberBotReply: 条目数受上限约束', () => {
  const guard = createPrivateLoopGuard({ echoMaxEntries: 3 });
  for (let i = 0; i < 10; i += 1) guard.rememberBotReply('1', `文案${i}`);
  assert.equal(guard.getStats().echoEntries, 3);
});

// ---- 消息 ID 去重 ----

test('claimPrivateMessage: 同一消息 ID 窗口内只放行一次', () => {
  const guard = createPrivateLoopGuard();
  const e = privateEvent();
  assert.equal(guard.claimPrivateMessage(e), true);
  assert.equal(guard.claimPrivateMessage(e), false);
});

test('claimPrivateMessage: 不同消息 ID 各自放行', () => {
  const guard = createPrivateLoopGuard();
  assert.equal(guard.claimPrivateMessage(privateEvent({ message_id: 'a' })), true);
  assert.equal(guard.claimPrivateMessage(privateEvent({ message_id: 'b' })), true);
});

test('claimPrivateMessage: 不同 bot 互不影响', () => {
  const guard = createPrivateLoopGuard();
  assert.equal(guard.claimPrivateMessage(privateEvent({ self_id: '1' })), true);
  assert.equal(guard.claimPrivateMessage(privateEvent({ self_id: '2' })), true);
});

test('claimPrivateMessage: 缺 ID 或 ID 为 0 不去重', () => {
  const guard = createPrivateLoopGuard();
  const noId = privateEvent({ message_id: undefined });
  const zeroId = privateEvent({ message_id: '0' });
  assert.equal(guard.claimPrivateMessage(noId), true);
  assert.equal(guard.claimPrivateMessage(noId), true);
  assert.equal(guard.claimPrivateMessage(zeroId), true);
  assert.equal(guard.claimPrivateMessage(zeroId), true);
});

test('claimPrivateMessage: 窗口过期后重新放行', () => {
  const clock = makeClock();
  const guard = createPrivateLoopGuard({ now: clock.now, dedupeWindowMs: 1000 });
  const e = privateEvent();
  assert.equal(guard.claimPrivateMessage(e), true);
  assert.equal(guard.claimPrivateMessage(e), false);
  clock.advance(1001);
  assert.equal(guard.claimPrivateMessage(e), true);
});

// ---- 处理中互斥 ----

test('beginPrivateTurn: 同一会话并发只放行一个', () => {
  const guard = createPrivateLoopGuard();
  assert.equal(guard.beginPrivateTurn('private:1'), true);
  assert.equal(guard.beginPrivateTurn('private:1'), false);
  assert.equal(guard.isPrivateTurnActive('private:1'), true);
  guard.endPrivateTurn('private:1');
  assert.equal(guard.beginPrivateTurn('private:1'), true);
});

test('beginPrivateTurn: 不同会话互不影响', () => {
  const guard = createPrivateLoopGuard();
  assert.equal(guard.beginPrivateTurn('private:1'), true);
  assert.equal(guard.beginPrivateTurn('private:2'), true);
});

test('beginPrivateTurn: 空会话 ID 直接放行', () => {
  const guard = createPrivateLoopGuard();
  assert.equal(guard.beginPrivateTurn(''), true);
  assert.equal(guard.beginPrivateTurn(''), true);
});

// ---- 自循环回归：黑名单文案回送 ----

test('isEchoOfAssistantHistory: 命中会话里的 assistant 记录（重启后兜底）', () => {
  const history = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '私聊 AI 暂不可用。' },
  ];
  assert.equal(isEchoOfAssistantHistory(history, '私聊 AI 暂不可用。'), true);
  assert.equal(isEchoOfAssistantHistory(history, '  私聊 AI\n暂不可用。 '), true);
});

test('isEchoOfAssistantHistory: 真实用户输入与 user 记录都不误判', () => {
  const history = [
    { role: 'user', content: '私聊 AI 暂不可用。' },
    { role: 'assistant', content: '你好呀' },
  ];
  assert.equal(isEchoOfAssistantHistory(history, '你好呀'), true);
  assert.equal(isEchoOfAssistantHistory(history, '今天天气不错'), false);
  assert.equal(isEchoOfAssistantHistory([], '私聊 AI 暂不可用。'), false);
  assert.equal(isEchoOfAssistantHistory(history, ''), false);
  assert.equal(isEchoOfAssistantHistory(undefined, 'x'), false);
});

test('isEchoOfAssistantHistory: 只比对最近几条 assistant，避免误伤正常重复短句', () => {
  const history = [
    { role: 'assistant', content: '好的' },
    { role: 'user', content: 'a' },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: 'b' },
    { role: 'assistant', content: '在的' },
    { role: 'user', content: 'c' },
    { role: 'assistant', content: '明白' },
  ];
  // 「好的」是较早的回复，不在最近 3 条内，用户正常重复不应被丢弃
  assert.equal(isEchoOfAssistantHistory(history, '好的', 3), false);
  // 最近 3 条内的文案仍然识别为回送
  assert.equal(isEchoOfAssistantHistory(history, '明白', 3), true);
  assert.equal(isEchoOfAssistantHistory(history, '在的', 3), true);
  // 默认窗口同样是最近 3 条（不传参数不应放宽到全部，避免误伤）
  assert.equal(isEchoOfAssistantHistory(history, '好的'), false);
  assert.equal(isEchoOfAssistantHistory(history, '明白'), true);
});

test('回归: 黑名单回复文案被回送时不再形成循环', () => {
  const guard = createPrivateLoopGuard();
  const userId = '2191922983';
  // 1. 机器人发出黑名单文案（该分支本身不调用 LLM）
  guard.rememberBotReply(userId, '私聊 AI 暂不可用。');

  // 2. 适配器把这条文案回送成新的私聊事件
  const echoed = privateEvent({
    message: undefined,
    msg: `[天青色瞪眼鱼,id:${userId},seq:gqYXJwAAOUJU3DPdayMoBQA=]私聊说:私聊 AI 暂不可用。`,
  });

  // 3. 防护必须在进入主对话之前拦住它
  assert.equal(guard.isEchoedBotReply(echoed), true);
  assert.equal(guard.isEchoedBotReply(echoed), true, '重复回送同样被拦住');
});

test('reset / clearUser: 清理状态', () => {
  const guard = createPrivateLoopGuard();
  guard.rememberBotReply('1', 'x');
  guard.claimPrivateMessage(privateEvent());
  guard.beginPrivateTurn('private:1');
  guard.clearUser('1');
  assert.equal(guard.getStats().echoUsers, 0);
  guard.reset();
  assert.deepEqual(guard.getStats(), { echoUsers: 0, echoEntries: 0, claimedMessages: 0, activeTurns: 0 });
});
