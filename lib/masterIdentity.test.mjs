import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMasterIds,
  getLiveMasterIdsForBot,
  getAllLiveMasterIds,
  isEmailableMasterQq,
  resolveEventIsMaster,
} from './masterIdentity.js';

test('normalizeMasterIds：去空白、去重、字符串归一化，支持单值与数组', () => {
  assert.deepEqual(normalizeMasterIds([42, '42', ' 43 ', null, undefined, '']), ['42', '43']);
  assert.deepEqual(normalizeMasterIds('42'), ['42']);
  assert.deepEqual(normalizeMasterIds([]), []);
  assert.deepEqual(normalizeMasterIds(undefined), []);
});

test('getLiveMasterIdsForBot：配置了 master 映射时只认该 bot 的主人，不认全局 masterQQ 残留', () => {
  const cfg = {
    masterQQ: ['1271558001', '1420354365'],
    master: {
      2165438506: ['1420354365'],
      2292379750: ['1271558001'],
      stdin: ['stdin'],
    },
  };
  // 场景复现：对方仍在 masterQQ，但已从 bot 2165438506 的 master 映射里移除
  assert.deepEqual(getLiveMasterIdsForBot(cfg, '2165438506'), ['1420354365']);
  assert.equal(getLiveMasterIdsForBot(cfg, 2165438506).includes('1271558001'), false);
  assert.deepEqual(getLiveMasterIdsForBot(cfg, '2292379750'), ['1271558001']);
  // master 映射存在但该 bot 没有专属条目：按框架口径（e.isMaster=false）返回空，不拿 masterQQ 兜底
  assert.deepEqual(getLiveMasterIdsForBot(cfg, '3865232018'), []);
});

test('getLiveMasterIdsForBot：完全没配 master 映射的老配置回退 masterQQ，并实时响应配置变化', () => {
  let liveCfg = { masterQQ: ['10001', '10002'], master: {} };
  const cfgProxy = {
    get master() { return liveCfg.master; },
    get masterQQ() { return liveCfg.masterQQ; },
  };
  assert.deepEqual(getLiveMasterIdsForBot(cfgProxy, '100001'), ['10001', '10002']);
  liveCfg = { masterQQ: ['10002'], master: {} };
  assert.deepEqual(getLiveMasterIdsForBot(cfgProxy, '100001'), ['10002']);
});

test('getAllLiveMasterIds：多 bot 取各 bot 主人并集且去重，空映射回退 masterQQ', () => {
  const cfg = { masterQQ: ['1', '2'], master: { 100: ['10', '20'], 200: ['20', '30'] } };
  assert.deepEqual(getAllLiveMasterIds(cfg), ['10', '20', '30']);
  assert.deepEqual(getAllLiveMasterIds({ masterQQ: ['5'] }), ['5']);
});

test('resolveEventIsMaster：框架 isMaster=false 优先，绝不回落 master 或 masterQQ', () => {
  const cfg = { masterQQ: ['42'], master: { 100: ['42'] } };
  assert.equal(resolveEventIsMaster({ isMaster: false, user_id: 42, self_id: 100 }, cfg), false);
  assert.equal(resolveEventIsMaster({ isMaster: true, user_id: 99, self_id: 100 }, cfg), true);
  // 未填 isMaster 的合成事件：按 self_id 对应主人映射实时兜底
  assert.equal(resolveEventIsMaster({ user_id: '42', self_id: '100' }, cfg), true);
  assert.equal(resolveEventIsMaster({ user_id: '43', self_id: '100' }, cfg), false);
  assert.equal(resolveEventIsMaster({ user_id: '42', self_id: '200' }, cfg), false);
  assert.equal(resolveEventIsMaster({}, null), false);
});

test('isEmailableMasterQq：过滤 stdin 与非 QQ 号伪账号', () => {
  assert.equal(isEmailableMasterQq('1271558001'), true);
  assert.equal(isEmailableMasterQq('stdin'), false);
  assert.equal(isEmailableMasterQq('0'), false);
  assert.equal(isEmailableMasterQq('abc'), false);
});
