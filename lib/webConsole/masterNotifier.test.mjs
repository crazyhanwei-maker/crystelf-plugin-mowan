import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMasterNotifier } from './masterNotifier.js';

// 注意：TRSS 的 Bot.pickUser / bot.bots[uin].pickUser 是同步返回好友对象，好友对象上的 sendMsg 才是异步
function makeFakeBotClient(uin, state) {
  return {
    uin: Array.isArray(uin) ? uin[0] : uin,
    pickUser(target) {
      return {
        async sendMsg(msg) {
          if (state.failSend) throw new Error(`mock send fail for ${target}`);
          state.sent.push({ fromBot: String(uin), to: String(target), msg });
        },
      };
    },
  };
}

test('下掉主人后立即生效：下一次通知不再发给被移除的人（不缓存旧主人列表）', async () => {
  const state = { sent: [], failSend: false };
  const prevBot = globalThis.Bot;
  const client = makeFakeBotClient('100001', state);
  globalThis.Bot = {
    uin: ['100001'],
    pickUser: id => client.pickUser(id),
  };
  try {
    // 可变的主人列表：第一次包含前主人 11111，随后被移除
    let liveIds = ['11111', '22222'];
    const notifier = createMasterNotifier({
      logger: { warn() {} },
      loadMasterIds: async () => liveIds,
    });
    assert.equal(await notifier.notifyMasters('第一条通知'), 'sent');
    assert.deepEqual(state.sent.map(s => s.to).sort(), ['11111', '22222']);

    // 用户下掉了 11111（在锅巴主人列表里删掉）
    liveIds = ['22222'];
    state.sent.length = 0;
    assert.equal(await notifier.notifyMasters('第二条通知'), 'sent');
    assert.deepEqual(state.sent.map(s => s.to), ['22222']);
  } finally {
    globalThis.Bot = prevBot;
  }
});

test('队列里的旧通知重试时也读最新主人列表：换主人后不会发给前主人', async () => {
  const state = { sent: [], failSend: true };
  const prevBot = globalThis.Bot;
  const client = makeFakeBotClient('100001', state);
  globalThis.Bot = {
    uin: '100001',
    pickUser: id => client.pickUser(id),
  };
  try {
    let liveIds = ['11111'];
    const notifier = createMasterNotifier({
      logger: { warn() {} },
      loadMasterIds: async () => liveIds,
    });
    // Bot 发送失败 → 进入队列等待 15s 重试
    assert.equal(await notifier.notifyMasters('第一条'), 'queued');
    assert.equal(state.sent.length, 0);

    // 重试前 11111 被下掉、换成了 22222；恢复发送后再触发一次通知（内部会重试整队）
    liveIds = ['22222'];
    state.failSend = false;
    assert.equal(await notifier.notifyMasters('第二条'), 'sent');
    assert.ok(state.sent.length >= 2);
    assert.ok(state.sent.every(s => s.to === '22222'), `旧主人不应再收到：${JSON.stringify(state.sent)}`);
  } finally {
    globalThis.Bot = prevBot;
  }
});

test('仅任务发起人模式：发起人已不是主人时直接丢弃不发送、不留重试定时器', async () => {
  const state = { sent: [], failSend: false };
  const prevBot = globalThis.Bot;
  const client = makeFakeBotClient('100001', state);
  globalThis.Bot = {
    uin: ['100001'],
    pickUser: id => client.pickUser(id),
  };
  try {
    const notifier = createMasterNotifier({
      logger: { warn() {} },
      loadMasterIds: async () => ['22222'],
    });
    const result = await notifier.notifyMasters('发起人通知', { recipientId: '11111' });
    assert.equal(result, 'sent'); // 队列已移除（noMasters 丢弃），不会再重试
    assert.equal(state.sent.length, 0);
  } finally {
    globalThis.Bot = prevBot;
  }
});

test('多 Bot 场景：各 bot 只通知自己的主人、从各自会话发出，同一人不重复收', async () => {
  const stateA = { sent: [], failSend: false };
  const stateB = { sent: [], failSend: false };
  const botA = makeFakeBotClient('100001', stateA);
  const botB = makeFakeBotClient('100002', stateB);
  const prevBot = globalThis.Bot;
  globalThis.Bot = {
    uin: ['100001', '100002'],
    pickUser: () => { throw new Error('不应走默认 bot 兜底'); },
    bots: { '100001': botA, '100002': botB },
  };
  try {
    const byBot = {
      '100001': ['11111'],
      '100002': ['11111', '33333'],
    };
    const notifier = createMasterNotifier({
      logger: { warn() {} },
      loadMasterIds: async botUin => byBot[botUin] || [],
    });
    assert.equal(await notifier.notifyMasters('多bot通知'), 'sent');
    assert.deepEqual(stateA.sent.map(s => s.to), ['11111']);
    assert.deepEqual(stateB.sent.map(s => s.to), ['33333']);
  } finally {
    globalThis.Bot = prevBot;
  }
});
