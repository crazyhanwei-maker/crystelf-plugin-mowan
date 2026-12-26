import { test } from 'node:test';
import assert from 'node:assert/strict';
import Group from './group.js';

// 群 poke / 踢人适配层：OneBot（sendApi）与 icqq/oicq（无 sendApi 的原生 SDK 方法）两条链路。

function captureLogger(t) {
  const warnings = [];
  const original = globalThis.logger;
  globalThis.logger = { warn: (...args) => warnings.push(args.join(' ')), info: () => {}, error: () => {} };
  t.after(() => { globalThis.logger = original; });
  return warnings;
}

test('groupPoke：OneBot 有 sendApi 时优先走 sendApi，不触碰原生方法', async () => {
  const calls = [];
  const bot = {
    sendApi: async (api, params) => { calls.push(['sendApi', api, params]); return { status: 'ok' }; },
    sendGroupPoke: async () => { calls.push(['native']); return true; },
  };
  const result = await Group.groupPoke({ bot }, 222, 111);
  assert.deepEqual(result, { status: 'ok' });
  assert.deepEqual(calls, [['sendApi', 'group_poke', { group_id: 111, user_id: 222 }]]);
});

test('groupPoke：icqq 无 sendApi 时走 bot.sendGroupPoke 且 ID 转为数字', async t => {
  const warns = captureLogger(t);
  const calls = [];
  const bot = {
    sendGroupPoke: async (gid, uid) => { calls.push([gid, uid, typeof gid]); return true; },
  };
  const result = await Group.groupPoke({ bot, self_id: 1, user_id: 2 }, '222', '111');
  assert.equal(result, true);
  assert.deepEqual(calls, [[111, 222, 'number']]);
  assert.equal(warns.length, 0, 'icqq 原生 poke 成功不应产生警告');
});

test('groupPoke：sendGroupPoke 抛错时继续兜底 group.pokeMember', async t => {
  captureLogger(t);
  const calls = [];
  const bot = {
    sendGroupPoke: async () => { throw new Error('风控拦截'); },
  };
  const e = {
    bot,
    group_id: 111,
    group: {
      pokeMember: async uid => { calls.push(uid); return true; },
    },
  };
  const result = await Group.groupPoke(e, 222, 111);
  assert.equal(result, true);
  assert.deepEqual(calls, [222]);
});

test('groupPoke：仅 member.poke 可用时同样能戳成功', async t => {
  captureLogger(t);
  const calls = [];
  const e = {
    bot: {
      pickMember: (gid, uid) => ({
        poke: async () => { calls.push([gid, uid]); return true; },
      }),
    },
  };
  const result = await Group.groupPoke(e, 222, 111);
  assert.equal(result, true);
  assert.deepEqual(calls, [[111, 222]]);
});

test('groupPoke：穿透 Yunzai 包装层（bot.client 持有 icqq 原生客户端）', async t => {
  captureLogger(t);
  const calls = [];
  const wrapper = { client: { sendGroupPoke: async (gid, uid) => { calls.push([gid, uid]); return true; } } };
  const result = await Group.groupPoke({ bot: wrapper }, 222, 111);
  assert.equal(result, true);
  assert.deepEqual(calls, [[111, 222]]);
});

test('groupPoke：全部方式失败返回 false 并打一次带原因的警告，不抛异常', async t => {
  const warns = captureLogger(t);
  const result = await Group.groupPoke({ bot: {} }, 222, 111);
  assert.equal(result, false);
  assert.equal(warns.length, 1);
  assert.ok(warns[0].includes('群戳一戳失败'));
});

test('groupKick：OneBot 有 sendApi 时走 sendApi 并原样传 reject_add_request', async () => {
  const calls = [];
  const bot = {
    sendApi: async (api, params) => { calls.push([api, params]); return true; },
  };
  const result = await Group.groupKick({ bot }, 222, 111, true);
  assert.equal(result, true);
  assert.deepEqual(calls, [['set_group_kick', { user_id: 222, group_id: 111, reject_add_request: true }]]);
});

test('groupKick：icqq 无 sendApi 时走 setGroupKick 传布尔 reject', async t => {
  captureLogger(t);
  const calls = [];
  const bot = {
    setGroupKick: async (gid, uid, reject) => { calls.push([gid, uid, reject]); return true; },
  };
  const result = await Group.groupKick({ bot }, '222', '111', false);
  assert.equal(result, true);
  assert.deepEqual(calls, [[111, 222, false]]);
});

test('groupKick：setGroupKick 不可用时兜底 group.kickMember', async t => {
  captureLogger(t);
  const calls = [];
  const e = {
    bot: {},
    group_id: 111,
    group: {
      kickMember: async (uid, block) => { calls.push([uid, block]); return true; },
    },
  };
  const result = await Group.groupKick(e, 222, 111, true);
  assert.equal(result, true);
  assert.deepEqual(calls, [[222, true]]);
});

test('groupKick：sendApi 抛错且原生方法返回 false 时最终抛错（不静默误报已踢）', async t => {
  captureLogger(t);
  const e = {
    bot: {
      sendApi: async () => { throw new Error('Adapter disconnected'); },
      kickMember: undefined,
    },
    group: { kickMember: async () => false },
  };
  await assert.rejects(() => Group.groupKick(e, 222, 111, false), /踢人失败/);
});

test('groupKick：原生兜底失败后抛出的错误信息包含各通道失败原因', async t => {
  captureLogger(t);
  const e = { bot: {}, group: { kickMember: async () => { throw new Error('权限不足'); } } };
  await assert.rejects(() => Group.groupKick(e, 222, 111, false), /权限不足/);
});
