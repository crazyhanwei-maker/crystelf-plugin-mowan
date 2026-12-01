import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScheduledBackupConsole, runBackupMaintenance } from './scheduledBackupConsole.js';
import { createAgentRestoreStorage, getAgentBackupPaths, validateAgentBackup } from './agentBackupStorage.js';

const silentLogger = { info: () => {}, warn: () => {}, mark: () => {} };

function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-scheduled-backup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, 'config');
  const backupDir = path.join(configDir, 'backups');
  const agentDataDir = path.join(root, 'data');
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}');
  const api = createScheduledBackupConsole({ configDir, backupDir, agentDataDir, logger: silentLogger, ...options });
  return { api, root, configDir, backupDir, agentDataDir };
}

test('concurrent triggers use distinct names and ignore incomplete entries during retention', async t => {
  const { api, backupDir } = setup(t, { getRetentionCount: () => 2 });
  fs.mkdirSync(path.join(backupDir, '.config-backup-staging-interrupted'), { recursive: true });
  const partial = path.join(backupDir, 'config-backup-legacy-partial');
  fs.mkdirSync(path.join(partial, 'agent-data'), { recursive: true });
  fs.writeFileSync(path.join(partial, 'config.json'), '{}');
  fs.writeFileSync(path.join(partial, 'agent-data', 'agent-workbench-sessions.json'), '[{"id":"task-missing","messagesStored":true}]');
  fs.writeFileSync(path.join(backupDir, 'config-backup-plain-file'), '{}');
  const malformed = path.join(backupDir, 'config-backup-malformed-config');
  fs.mkdirSync(malformed);
  fs.writeFileSync(path.join(malformed, 'config.json'), '{"broken":');
  const results = await Promise.all([api.runBackup(), api.runBackup(), api.runBackup()]);
  assert.ok(results.every(item => item.success));
  assert.equal(new Set(results.map(item => item.name)).size, 3);
  const backups = api.listBackups();
  assert.deepEqual(new Set(backups.map(item => item.name)), new Set([...results.slice(1).map(item => item.name), path.basename(partial)]));
  assert.equal(backups.find(item => item.name === path.basename(partial)).agentDataDamaged, true);
  assert.equal(fs.existsSync(partial), true);
  assert.throws(() => api.resolveAgentDataBackup('config-backup-legacy-partial'), { code: 'AGENT_BACKUP_DATA_INVALID' });
});

test('restore resolution rejects linked backup directories and Linked Agent stores', async t => {
  const { api, root, backupDir } = setup(t);
  const external = path.join(root, 'external');
  const agentDir = path.join(external, 'agent-data');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(external, 'config.json'), '{}');
  fs.writeFileSync(path.join(agentDir, 'agent-workbench-sessions.json'), '[]');
  fs.symlinkSync(external, path.join(backupDir, 'config-backup-link'), 'junction');
  const agentLink = path.join(backupDir, 'config-backup-agent-link');
  fs.mkdirSync(agentLink);
  fs.writeFileSync(path.join(agentLink, 'config.json'), '{}');
  fs.symlinkSync(agentDir, path.join(agentLink, 'agent-data'), 'junction');
  const backups = api.listBackups();
  assert.deepEqual(backups.map(item => item.name), ['config-backup-agent-link']);
  assert.equal(backups[0].hasAgentData, false);
  assert.equal(backups[0].agentDataDamaged, true);
  assert.throws(() => api.resolveAgentDataBackup('config-backup-link'), { code: 'AGENT_BACKUP_DATA_MISSING' });
  assert.throws(() => api.resolveAgentDataBackup('config-backup-agent-link'), { code: 'AGENT_BACKUP_DATA_INVALID' });
});

test('an Agent copy failure publishes nothing and preserves the last complete backup', async t => {
  let fail = false;
  const { api, backupDir } = setup(t, {
    getRetentionCount: () => 1,
    snapshotAgentData: target => {
      if (!fail) return { included: false };
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'agent-workbench-sessions.json'), '[]');
      throw new Error('fixture copy failure');
    },
  });
  const initial = await api.runBackup();
  fail = true;
  const result = await api.runBackup();
  assert.equal(result.success, false);
  assert.equal(result.partial, true);
  assert.match(result.error, /fixture copy failure/);
  assert.deepEqual(fs.readdirSync(backupDir).filter(name => name.startsWith('config-backup-')), [initial.name]);
  assert.deepEqual(api.listBackups().map(item => item.name), [initial.name]);
});

test('进程重启后当天已有备份时 warmup 不再补做', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-scheduled-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'config');
  const backupDir = path.join(configDir, 'backups');
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}');
  const options = { configDir, backupDir, logger: silentLogger };
  const first = createScheduledBackupConsole(options);
  const initial = await first.runBackup();
  assert.equal(initial.success, true);
  assert.equal(fs.existsSync(path.join(backupDir, '.scheduled-backup-state.json')), true);
  // 模拟进程重启：新的 instance 内存里没有 lastScheduledRunAt，只能靠持久化调度状态判断。
  const restarted = createScheduledBackupConsole(options);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  restarted.start();
  t.mock.timers.tick(30_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(restarted.listBackups().map(item => item.name), [initial.name]);
  await restarted.stop();
});

test('manual 备份不写调度状态，当天 scheduled warmup 仍会执行', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-scheduled-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'config');
  const backupDir = path.join(configDir, 'backups');
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}');
  const options = { configDir, backupDir, logger: silentLogger };
  const first = createScheduledBackupConsole(options);
  const manual = await first.runBackup({ trigger: 'manual' });
  assert.equal(manual.success, true);
  assert.ok(manual.name.endsWith('-manual'));
  assert.equal(fs.existsSync(path.join(backupDir, '.scheduled-backup-state.json')), false);
  const restarted = createScheduledBackupConsole(options);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  restarted.start();
  t.mock.timers.tick(30_000);
  await restarted.stop();
  const names = restarted.listBackups().map(item => item.name);
  assert.equal(names.length, 2, 'manual 备份不应阻止当天 scheduled 备份');
  assert.ok(names.includes(manual.name));
  assert.ok(names.some(name => name.endsWith('-scheduled')));
});

test('调度状态损坏时回退按备份名判断当天已有 scheduled 备份', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-scheduled-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'config');
  const backupDir = path.join(configDir, 'backups');
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}');
  const options = { configDir, backupDir, logger: silentLogger };
  const first = createScheduledBackupConsole(options);
  const initial = await first.runBackup();
  assert.equal(initial.success, true);
  assert.ok(initial.name.endsWith('-scheduled'));
  // 模拟状态文件损坏：仍应通过 -scheduled 后缀识别当天已有定时备份，避免重复。
  fs.writeFileSync(path.join(backupDir, '.scheduled-backup-state.json'), '{"broken":');
  const restarted = createScheduledBackupConsole(options);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  restarted.start();
  t.mock.timers.tick(30_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(restarted.listBackups().map(item => item.name), [initial.name]);
  await restarted.stop();
});

test('定时备份失败不写调度状态，后续仍会重试', async t => {
  let fail = true;
  const { api, backupDir } = setup(t, {
    snapshotAgentData: () => {
      if (fail) throw new Error('fixture scheduled failure');
      return { included: false };
    },
  });
  const failed = await api.runBackup({ trigger: 'scheduled' });
  assert.equal(failed.success, false);
  assert.equal(fs.existsSync(path.join(backupDir, '.scheduled-backup-state.json')), false);
  fail = false;
  const retried = await api.runBackup({ trigger: 'scheduled' });
  assert.equal(retried.success, true);
  assert.equal(fs.existsSync(path.join(backupDir, '.scheduled-backup-state.json')), true);
});

test('同 mtime 的备份按名称时间戳倒序轮转，保留最新名字', async t => {
  const { api, backupDir } = setup(t, { getRetentionCount: () => 2 });
  fs.mkdirSync(backupDir, { recursive: true });
  const sameMtime = new Date(Date.now() - 3_600_000);
  const names = [
    'config-backup-2026-01-01-120000-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'config-backup-2026-01-02-120000-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'config-backup-2026-01-03-120000-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  ];
  for (const name of names) {
    const target = path.join(backupDir, name);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'config.json'), '{}');
    fs.utimesSync(target, sameMtime, sameMtime);
  }
  const result = await api.runBackup();
  assert.equal(result.success, true);
  const remaining = api.listBackups().map(item => item.name);
  assert.deepEqual(new Set(remaining), new Set([result.name, names[2]]));
  assert.equal(fs.existsSync(path.join(backupDir, names[0])), false);
  assert.equal(fs.existsSync(path.join(backupDir, names[1])), false);
});

test('rotation preserves the valid backup quota and leaves unknown or unreadable entries alone', async t => {
  const { api, backupDir, configDir } = setup(t, { getRetentionCount: () => 2 });
  const old = 'config-backup-2026-01-01-120000-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const kept = 'config-backup-2026-01-02-120000-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const badShard = 'config-backup-2026-01-03-120000-cccccccc-cccc-4ccc-8ccc-cccccccccccc-scheduled';
  const badConfig = 'config-backup-2026-01-04-120000-dddddddd-dddd-4ddd-8ddd-dddddddddddd-manual';
  const unreadable = 'config-backup-2026-01-05-120000-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee-manual';
  const linked = 'config-backup-2026-01-06-120000-ffffffff-ffff-4fff-8fff-ffffffffffff-manual';
  const unknown = 'config-backup-export';
  const userDirectory = 'config-backup-legacy-partial';
  for (const name of [old, kept, badShard, badConfig, unreadable, unknown, userDirectory]) {
    const dir = path.join(backupDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), [badConfig, userDirectory].includes(name) ? '{' : '{}');
  }
  fs.symlinkSync(path.join(backupDir, unknown), path.join(backupDir, linked), 'junction');
  const agent = getAgentBackupPaths(path.join(backupDir, badShard, 'agent-data'));
  fs.mkdirSync(agent.messages, { recursive: true });
  fs.writeFileSync(agent.sessions, '[{"id":"sample","messagesStored":true}]');
  fs.writeFileSync(path.join(agent.messages, 'sample.json'), '{');
  assert.ok(api.listBackups().some(item => item.name === badShard), 'the lightweight listing does not parse shards');
  assert.throws(() => api.resolveAgentDataBackup(badShard), { code: 'AGENT_BACKUP_DATA_INVALID' });

  const config = path.join(configDir, 'config.json');
  fs.writeFileSync(config, '{');
  assert.equal((await api.runBackup({ trigger: 'manual' })).success, false);
  for (const name of [old, kept, badShard, badConfig]) assert.ok(fs.existsSync(path.join(backupDir, name)));
  fs.writeFileSync(config, '{}');

  const read = fs.readFileSync;
  const unavailable = path.join(backupDir, unreadable, 'config.json');
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === unavailable) throw Object.assign(new Error('fixture temporary read failure'), { code: 'EBUSY' });
    return read(file, ...args);
  });
  const result = await api.runBackup({ trigger: 'manual' });
  assert.equal(result.success, true);
  assert.equal(result.removed, 2);
  assert.deepEqual(new Set(fs.readdirSync(backupDir)), new Set([result.name, kept, badShard, unreadable, linked, unknown, userDirectory]));
  assert.equal(fs.readFileSync(path.join(backupDir, badShard, 'config.json'), 'utf8'), '{}');
  assert.throws(() => api.resolveAgentDataBackup(badShard), { code: 'AGENT_BACKUP_DATA_INVALID' });
});

test('备份维护队列串行执行，恢复操作不会与备份轮转交错', async t => {
  let releaseSnapshot;
  let markSnapshotEntered;
  const snapshotEntered = new Promise(resolve => { markSnapshotEntered = resolve; });
  const { api } = setup(t, {
    snapshotAgentData: () => {
      markSnapshotEntered();
      return new Promise(resolve => { releaseSnapshot = resolve; });
    },
  });
  const backup = api.runBackup();
  await snapshotEntered;
  let restoreRan = false;
  const restore = runBackupMaintenance(async () => { restoreRan = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(restoreRan, false, '备份仍持有维护队列时恢复不得开始');
  releaseSnapshot({ included: false });
  await backup;
  await restore;
  assert.equal(restoreRan, true);
});

test('恢复启动只清理超过 10 分钟的 safety staging', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-safety-stage-'));
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const paths = getAgentBackupPaths(dataDir);
    fs.writeFileSync(paths.sessions, '[]');
    const fresh = path.join(dataDir, '.agent-workbench-safety-AbC123');
    const stale = path.join(dataDir, '.agent-workbench-safety-ZyX987');
    fs.mkdirSync(fresh);
    fs.mkdirSync(stale);
    const old = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    const storage = createAgentRestoreStorage(paths, silentLogger);
    assert.equal(storage.recover(), false);
    assert.equal(fs.existsSync(fresh), true, '并发新建的 staging 不能被删除');
    assert.equal(fs.existsSync(stale), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('恢复前安全副本只保留最近 5 份，删除更旧副本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-safety-rotation-'));
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const paths = getAgentBackupPaths(dataDir);
    fs.writeFileSync(paths.sessions, '[{"id":"task-1"}]');
    const storage = createAgentRestoreStorage(paths, silentLogger);
    const saved = [];
    for (let index = 0; index < 6; index += 1) {
      const dir = storage.saveSafetyCopy();
      // 明确拉开旧副本的 mtime，避免创建过快导致顺序不确定。
      const time = new Date(Date.now() - (60 - index) * 1000);
      fs.utimesSync(dir, time, time);
      saved.push(dir);
    }
    const latest = storage.saveSafetyCopy();
    const remaining = fs.readdirSync(dataDir)
      .filter(name => name.startsWith('agent-workbench-pre-restore-'));
    assert.equal(remaining.length, 5);
    assert.equal(fs.existsSync(saved[0]), false);
    assert.equal(fs.existsSync(saved[1]), false);
    for (const dir of saved.slice(2)) assert.equal(fs.existsSync(dir), true);
    assert.equal(fs.existsSync(latest), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('自定义 safetyDir 不参与默认安全副本轮转', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-safety-custom-'));
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const paths = getAgentBackupPaths(dataDir);
    fs.writeFileSync(paths.sessions, '[{"id":"task-1"}]');
    const storage = createAgentRestoreStorage(paths, silentLogger);
    const customParent = path.join(root, 'custom-safety');
    fs.mkdirSync(customParent);
    const existing = [];
    for (let index = 0; index < 6; index += 1) {
      const dir = path.join(customParent, `agent-workbench-pre-restore-keep-${index}`);
      fs.mkdirSync(dir);
      existing.push(dir);
    }
    const saved = storage.saveSafetyCopy(path.join(customParent, 'custom-safety-copy'));
    assert.equal(fs.existsSync(saved), true);
    for (const dir of existing) assert.equal(fs.existsSync(dir), true, '自定义目录中的副本不能被轮转删除');
    assert.equal(fs.readdirSync(customParent).length, 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollback 逐 key 容错：单个存储失败仍回滚其他存储并聚合报告', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-rollback-partial-'));
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const paths = getAgentBackupPaths(dataDir);
    fs.writeFileSync(paths.sessions, '[{"id":"live-task"}]');
    fs.writeFileSync(paths.archive, '[]');
    fs.writeFileSync(paths.echo, '["live-model"]');
    const source = path.join(root, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'agent-workbench-sessions.json'), '[{"id":"backup-task"}]');
    fs.writeFileSync(path.join(source, 'agent-workbench-archived.json'), '[{"id":"archived-task"}]');
    const inspected = validateAgentBackup(source);
    const storage = createAgentRestoreStorage(paths, silentLogger);
    storage.begin(source, inspected);
    // 制造 archive 无法回滚的场景：undo 和当前安装版本都不存在。
    const active = path.join(dataDir, '.agent-workbench-restore');
    fs.rmSync(path.join(active, 'undo', 'agent-workbench-archived.json'));
    fs.rmSync(paths.archive);
    const error = (() => {
      try {
        storage.rollback();
        return null;
      } catch (rollbackError) {
        return rollbackError;
      }
    })();
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /回滚未完成/);
    assert.match(error.message, /无法自动修复/);
    assert.match(error.message, /需人工按恢复日志处理/);
    assert.equal(error.errors.length, 1);
    assert.match(error.errors[0].message, /agent-workbench-archived/);
    // 其他 key 仍回滚到恢复前状态，恢复日志保留供人工处理。
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.sessions, 'utf8')), [{ id: 'live-task' }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.echo, 'utf8')), ['live-model']);
    assert.equal(fs.existsSync(active), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop cancels warmup and waits for a manual backup to release ownership', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let resumeSnapshot;
  let reachedSnapshot;
  let acquired = 0;
  let released = 0;
  const started = new Promise(resolve => { reachedSnapshot = resolve; });
  const { api } = setup(t, {
    // stop 的等待上限要大于本次 tick，避免把"正常等待完成"变成超时路径。
    stopWaitMs: 7_200_000,
    acquireOwnership: () => {
      acquired++;
      return () => { released++; };
    },
    snapshotAgentData: () => {
      reachedSnapshot();
      return new Promise(resolve => { resumeSnapshot = resolve; });
    },
  });
  api.start();
  const manual = api.runBackup({ trigger: 'manual' });
  await started;
  let stopped = false;
  let stopResult;
  const stop = api.stop().then(value => { stopResult = value; stopped = true; });
  t.mock.timers.tick(3_600_000);
  assert.equal(stopped, false);
  assert.equal((await api.runBackup()).success, false);
  resumeSnapshot({ included: false });
  assert.equal((await manual).success, true);
  await stop;
  assert.equal(stopResult, false);
  assert.equal(acquired, 1);
  assert.equal(released, 1);
});

test('stop 等待 inFlight 有上限：超时后保持 stopping，备份结束后自动复位', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let resumeSnapshot;
  let reachedSnapshot;
  let snapshotCalls = 0;
  const started = new Promise(resolve => { reachedSnapshot = resolve; });
  const { api } = setup(t, {
    stopWaitMs: 500,
    snapshotAgentData: () => {
      snapshotCalls += 1;
      // 只阻塞第一次备份；超时复位后的手动备份必须能正常完成。
      if (snapshotCalls > 1) return { included: false };
      reachedSnapshot();
      return new Promise(resolve => { resumeSnapshot = resolve; });
    },
  });
  api.start();
  const manual = api.runBackup({ trigger: 'manual' });
  await started;
  let stopResult;
  const stop = api.stop().then(value => { stopResult = value; });
  t.mock.timers.tick(500);
  await stop;
  assert.equal(stopResult, true, '超时 stop 应返回 true 而不是一直挂起');
  // 超时后仍禁止新的备份，直到旧 inFlight 真正结束。
  const rejected = await api.runBackup({ trigger: 'qq-command' });
  assert.equal(rejected.success, false);
  assert.match(rejected.error, /正在停止/);
  resumeSnapshot({ included: false });
  await manual;
  await new Promise(resolve => setImmediate(resolve));
  // 旧备份结束后 stopping 自动复位，聊天入口恢复可用。
  const after = await api.runBackup({ trigger: 'qq-command' });
  assert.equal(after.success, true, after.error || '超时后应恢复手动备份');
});

test('定时备份同时快照 Agent 任务库/消息，并能定位恢复目录', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-scheduled-backup-'));
  const configDir = path.join(dir, 'config');
  const backupDir = path.join(configDir, 'backups');
  const agentDataDir = path.join(dir, 'data');
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.json'), '{"webConsole":true}\n', 'utf8');
    fs.mkdirSync(path.join(agentDataDir, 'agent-workbench-messages'), { recursive: true });
    fs.writeFileSync(path.join(agentDataDir, 'agent-workbench-sessions.json'), '[{"id":"task-1"}]\n', 'utf8');
    fs.writeFileSync(path.join(agentDataDir, 'agent-workbench-archived.json'), '[]\n', 'utf8');
    fs.writeFileSync(path.join(agentDataDir, 'agent-workbench-messages', 'task-1.json'), '[]\n', 'utf8');

    const console = createScheduledBackupConsole({
      configDir,
      backupDir,
      agentDataDir,
      logger: silentLogger,
      getRetentionCount: () => 2,
    });
    const result = await console.runBackup({ trigger: 'test' });
    assert.equal(result.success, true);
    assert.equal(result.agentData.included, true);
    assert.equal(result.agentData.fileCount, 3);

    const backups = console.listBackups();
    assert.equal(backups.length, 1);
    assert.equal(backups[0].hasAgentData, true);
    assert.equal(backups[0].agentFileCount, 3);

    const resolved = console.resolveAgentDataBackup(backups[0].name);
    assert.equal(fs.existsSync(path.join(resolved.agentDataDir, 'agent-workbench-sessions.json')), true);
    assert.equal(fs.existsSync(path.join(resolved.agentDataDir, 'agent-workbench-messages', 'task-1.json')), true);

    assert.throws(() => console.resolveAgentDataBackup('../../etc'), error => error.code === 'AGENT_BACKUP_NAME_INVALID');
    assert.throws(() => console.resolveAgentDataBackup('config-backup-missing'), error => error.code === 'AGENT_BACKUP_DATA_MISSING');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('备份列表使用轻量摘要：忽略杂项、拒绝空分片，恢复仍严格校验', async t => {
  const { api, backupDir } = setup(t);
  const valid = path.join(backupDir, 'config-backup-valid-junk');
  const messages = path.join(valid, 'agent-data', 'agent-workbench-messages');
  fs.mkdirSync(messages, { recursive: true });
  fs.writeFileSync(path.join(valid, 'config.json'), '{}');
  fs.writeFileSync(path.join(valid, 'agent-data', 'agent-workbench-sessions.json'), '[{"id":"task-1","messagesStored":true}]');
  fs.writeFileSync(path.join(messages, 'task-1.json'), '[{"role":"user"}]');
  fs.writeFileSync(path.join(messages, '.DS_Store'), 'junk');
  fs.writeFileSync(path.join(messages, 'Thumbs.db'), 'junk');
  fs.writeFileSync(path.join(messages, 'desktop.ini'), 'junk');
  fs.writeFileSync(path.join(messages, 'readme.txt'), 'not a shard');
  const listed = api.listBackups();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'config-backup-valid-junk');
  assert.equal(listed[0].hasAgentData, true);
  assert.equal(listed[0].agentFileCount, 2);
  assert.ok(api.resolveAgentDataBackup('config-backup-valid-junk').agentDataDir);

  const emptyShard = path.join(backupDir, 'config-backup-empty-shard');
  fs.mkdirSync(path.join(emptyShard, 'agent-data', 'agent-workbench-messages'), { recursive: true });
  fs.writeFileSync(path.join(emptyShard, 'config.json'), '{}');
  fs.writeFileSync(path.join(emptyShard, 'agent-data', 'agent-workbench-sessions.json'), '[{"id":"task-1","messagesStored":true}]');
  fs.writeFileSync(path.join(emptyShard, 'agent-data', 'agent-workbench-messages', 'task-1.json'), '');
  const emptyRow = api.listBackups().find(item => item.name === 'config-backup-empty-shard');
  assert.equal(emptyRow.hasAgentData, false);
  assert.equal(emptyRow.agentDataDamaged, true);
  assert.throws(() => api.resolveAgentDataBackup('config-backup-empty-shard'), { code: 'AGENT_BACKUP_DATA_INVALID' });

  const unknownJson = path.join(backupDir, 'config-backup-unknown-json');
  fs.mkdirSync(path.join(unknownJson, 'agent-data', 'agent-workbench-messages'), { recursive: true });
  fs.writeFileSync(path.join(unknownJson, 'config.json'), '{}');
  fs.writeFileSync(path.join(unknownJson, 'agent-data', 'agent-workbench-sessions.json'), '[]');
  fs.writeFileSync(path.join(unknownJson, 'agent-data', 'agent-workbench-messages', 'bad.name.json'), '[]');
  const unknownRow = api.listBackups().find(item => item.name === 'config-backup-unknown-json');
  assert.equal(unknownRow.hasAgentData, false);
  assert.equal(unknownRow.agentDataDamaged, true);
  assert.throws(() => api.resolveAgentDataBackup('config-backup-unknown-json'), { code: 'AGENT_BACKUP_DATA_INVALID' });
});

test('清理崩溃残留，并在发布前 fsync 失败时保留旧备份且不暴露半备份', async t => {
  const { api, backupDir } = setup(t, { getRetentionCount: () => 1 });
  fs.mkdirSync(path.join(backupDir, '.config-backup-staging-crashed'), { recursive: true });
  fs.writeFileSync(path.join(backupDir, '.config-backup-staging-crashed', 'config.json'), '{}');
  fs.mkdirSync(path.join(backupDir, '.config-backup-retired-crashed'), { recursive: true });
  const initial = await api.runBackup();
  assert.equal(initial.success, true);
  assert.deepEqual(fs.readdirSync(backupDir).filter(name => name.startsWith('config-backup-')), [initial.name]);

  const fsync = t.mock.method(fs, 'fsyncSync', () => {
    throw new Error('fixture fsync failure');
  });
  try {
    const result = await api.runBackup();
    assert.equal(result.success, false);
    assert.match(result.error, /fixture fsync failure/);
  } finally {
    fsync.mock.restore();
  }
  assert.deepEqual(fs.readdirSync(backupDir).filter(name => name.startsWith('config-backup-')), [initial.name]);
  assert.deepEqual(api.listBackups().map(item => item.name), [initial.name]);
  assert.equal(fs.existsSync(path.join(backupDir, '.config-backup-staging-crashed')), false);
});

test('scheduled backup writes exactly the captured config bytes before collecting Agent data', async t => {
  const raw = Buffer.from('{\n  "fixture": "captured-bytes"\n}\n');
  const events = [];
  const { api, configDir, backupDir } = setup(t, {
    readConfigSnapshot: async dir => {
      events.push(['snapshot', dir]);
      fs.writeFileSync(path.join(dir, 'config.json'), '{"fixture":"later-config-write"}');
      return [{ name: 'config.json', contents: raw }];
    },
    snapshotAgentData: () => { events.push(['agent']); return { included: false }; },
  });
  const result = await api.runBackup({ trigger: 'manual' });
  assert.equal(result.success, true);
  assert.equal(result.totalBytes, raw.length);
  assert.deepEqual(events, [['snapshot', configDir], ['agent']]);
  assert.deepEqual(fs.readFileSync(path.join(backupDir, result.name, 'config.json')), raw);
});

test('an unconfirmed publish preserves the previous backup and does not advance the scheduler', async t => {
  let fail = false;
  const { api, backupDir } = setup(t, {
    getRetentionCount: () => 1,
    syncDirectory: dir => {
      if (dir === backupDir && fail) throw new Error('fixture publish directory sync failure');
    },
  });
  const initial = await api.runBackup({ trigger: 'manual' });
  assert.equal(initial.success, true);
  fail = true;
  const result = await api.runBackup({ trigger: 'scheduled' });
  assert.equal(result.success, false);
  assert.match(result.error, /fixture publish directory sync failure/);
  assert.ok(fs.existsSync(path.join(backupDir, initial.name, 'config.json')));
  assert.equal(fs.existsSync(path.join(backupDir, '.scheduled-backup-state.json')), false);
  assert.equal(api.listBackups().length, 2);
  assert.equal(fs.readdirSync(backupDir).some(name => name.startsWith('.config-backup-retired-')), false);
});

test('a retirement sync error preserves complete old data across a failed subsequent publication', async t => {
  let syncFailure = '';
  const { api, backupDir, configDir } = setup(t, {
    getRetentionCount: () => 1,
    syncDirectory: dir => {
      if (dir !== backupDir || !syncFailure) return;
      if (syncFailure === 'publish' || fs.readdirSync(dir).some(name => name.startsWith('.config-backup-retired-'))) {
        throw new Error(`fixture ${syncFailure} sync failure`);
      }
    },
  });
  const oldContents = '{"fixture":"old-backup"}';
  fs.writeFileSync(path.join(configDir, 'config.json'), oldContents);
  assert.equal((await api.runBackup({ trigger: 'manual' })).success, true);
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}');
  syncFailure = 'retire';
  const published = await api.runBackup({ trigger: 'manual' });
  assert.equal(published.success, true);
  assert.equal(published.removed, 0);
  const retired = fs.readdirSync(backupDir).find(name => name.startsWith('.config-backup-retired-'));
  assert.ok(retired);
  const saved = path.join(backupDir, retired, 'config.json');
  assert.equal(fs.readFileSync(saved, 'utf8'), oldContents);
  syncFailure = 'publish';
  assert.equal((await api.runBackup({ trigger: 'manual' })).success, false);
  assert.equal(fs.readFileSync(saved, 'utf8'), oldContents);
  syncFailure = '';
  assert.equal((await api.runBackup({ trigger: 'manual' })).success, true);
  assert.equal(fs.existsSync(path.join(backupDir, retired)), false);
});

test('跨午夜备份的调度状态使用备份开始日期而不是完成日期', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(Date.parse('2026-01-01T23:59:59'));
  let resumeSnapshot;
  let reached;
  const started = new Promise(resolve => { reached = resolve; });
  const { api, backupDir } = setup(t, {
    snapshotAgentData: () => {
      reached();
      return new Promise(resolve => { resumeSnapshot = resolve; });
    },
  });
  const backup = api.runBackup({ trigger: 'scheduled' });
  await started;
  // 备份在午夜前开始、午夜后完成：状态仍应记录备份名中的开始日期。
  t.mock.timers.setTime(Date.parse('2026-01-02T00:00:05'));
  resumeSnapshot({ included: false });
  const result = await backup;
  assert.equal(result.success, true);
  assert.match(result.name, /^config-backup-2026-01-01-235959-/);
  const state = JSON.parse(fs.readFileSync(path.join(backupDir, '.scheduled-backup-state.json'), 'utf8'));
  assert.equal(state.lastBackupDay, '2026-01-01');
});

function setupAgentRestore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-agent-restore-durability-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const source = path.join(root, 'source');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(source);
  const paths = getAgentBackupPaths(dataDir);
  fs.writeFileSync(paths.sessions, '[{"id":"live-task"}]');
  fs.writeFileSync(getAgentBackupPaths(source).sessions, '[{"id":"backup-task"}]');
  const active = path.join(dataDir, '.agent-workbench-restore');
  return { dataDir, source, paths, active, undoSessions: path.join(active, 'undo', path.basename(paths.sessions)) };
}

test('failed Agent commit retirement sync leaves undo available for rollback', t => {
  const { dataDir, source, paths, active, undoSessions } = setupAgentRestore(t);
  const storage = createAgentRestoreStorage(paths, silentLogger, {
    syncDirectory: dir => {
      if (dir === dataDir && !fs.existsSync(active)
          && fs.readdirSync(dir).some(name => name.startsWith('.agent-workbench-restore-cleanup-'))) {
        throw new Error('fixture journal retirement sync failure');
      }
    },
  });
  storage.begin(source, validateAgentBackup(source));
  assert.throws(() => storage.commit(), /fixture journal retirement sync failure/);
  assert.equal(fs.readFileSync(undoSessions, 'utf8'), '[{"id":"live-task"}]');
  assert.equal(fs.readFileSync(paths.sessions, 'utf8'), '[{"id":"backup-task"}]');
  assert.equal(storage.rollback(), true);
  assert.equal(fs.readFileSync(paths.sessions, 'utf8'), '[{"id":"live-task"}]');
  assert.ok(fs.existsSync(path.join(active, 'rollback-complete')), 'a second retirement failure preserves the completed rollback journal');
});

test('Agent startup does not erase a retired journal while its parent sync still fails', t => {
  const { dataDir, source, paths, active } = setupAgentRestore(t);
  const storage = createAgentRestoreStorage(paths, silentLogger);
  storage.begin(source, validateAgentBackup(source));
  const retired = path.join(dataDir, '.agent-workbench-restore-cleanup-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  fs.renameSync(active, retired);
  let failSync = true;
  const restarted = createAgentRestoreStorage(paths, silentLogger, {
    syncDirectory: dir => {
      if (failSync && dir === dataDir) throw new Error('fixture retired journal sync failure');
    },
  });
  assert.equal(restarted.recover(), false);
  assert.equal(fs.readFileSync(path.join(retired, 'undo', path.basename(paths.sessions)), 'utf8'), '[{"id":"live-task"}]');
  failSync = false;
  assert.equal(restarted.recover(), false);
  assert.equal(fs.existsSync(retired), false);
});

test('retried Agent rollback syncs both rename directories before recording completion', t => {
  const { dataDir, source, paths, active, undoSessions } = setupAgentRestore(t);
  let failUndoSync = false;
  const undo = path.dirname(undoSessions);
  const synced = [];
  const storage = createAgentRestoreStorage(paths, silentLogger, {
    syncDirectory: dir => {
      synced.push(dir);
      if (failUndoSync && dir === undo) throw new Error('fixture undo directory sync failure');
    },
  });
  storage.begin(source, validateAgentBackup(source));
  failUndoSync = true;
  assert.throws(() => storage.rollback(), /fixture undo directory sync failure/);
  assert.equal(fs.existsSync(path.join(active, 'rollback-complete')), false);
  assert.equal(fs.readFileSync(paths.sessions, 'utf8'), '[{"id":"live-task"}]');
  assert.equal(fs.existsSync(undoSessions), false);
  failUndoSync = false;
  synced.length = 0;
  assert.equal(storage.rollback(), true);
  assert.ok(synced.indexOf(dataDir) < synced.indexOf(active));
  assert.ok(synced.includes(undo) && synced.indexOf(undo) < synced.indexOf(active));
  assert.equal(fs.existsSync(active), false);
});

test('commit 只有退役同步前失败才抛，持久退役后清理失败仅告警', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-retire-commit-'));
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const paths = getAgentBackupPaths(dataDir);
    fs.writeFileSync(paths.sessions, '[{"id":"live-task"}]');
    const source = path.join(root, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'agent-workbench-sessions.json'), '[{"id":"backup-task"}]');
    const warnings = [];
    const originalRm = fs.rmSync;
    const originalRename = fs.renameSync;
    const storage = createAgentRestoreStorage(paths, { warn: message => warnings.push(String(message)) });
    storage.begin(source, validateAgentBackup(source));
    const active = path.join(dataDir, '.agent-workbench-restore');

    // rename 成功后的清理失败：提交已完成，只能告警不能抛错。
    const rmMock = t.mock.method(fs, 'rmSync', (target, options) => {
      if (String(target).includes('.agent-workbench-restore-cleanup-')) throw new Error('cleanup boom');
      return originalRm.call(fs, target, options);
    });
    try {
      assert.doesNotThrow(() => storage.commit());
    } finally {
      rmMock.mock.restore();
    }
    assert.equal(fs.existsSync(active), false);
    assert.ok(warnings.some(message => /清理恢复临时目录失败/.test(message)));

    // rename 失败：提交点未完成，active 保留且必须抛错。
    storage.begin(source, validateAgentBackup(source));
    const renameMock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (String(to).includes('.agent-workbench-restore-cleanup-')) throw new Error('rename boom');
      return originalRename.call(fs, from, to);
    });
    try {
      assert.throws(() => storage.commit(), /rename boom/);
    } finally {
      renameMock.mock.restore();
    }
    assert.equal(fs.existsSync(active), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
