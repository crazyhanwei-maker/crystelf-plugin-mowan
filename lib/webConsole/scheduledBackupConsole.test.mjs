import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScheduledBackupConsole } from './scheduledBackupConsole.js';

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
  assert.deepEqual(new Set(api.listBackups().map(item => item.name)), new Set(results.slice(1).map(item => item.name)));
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
  assert.deepEqual(api.listBackups(), []);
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
  assert.deepEqual(fs.readdirSync(backupDir), [initial.name]);
  assert.deepEqual(api.listBackups().map(item => item.name), [initial.name]);
});

test('stop cancels warmup and waits for a manual backup to release ownership', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let resumeSnapshot;
  let reachedSnapshot;
  let acquired = 0;
  let released = 0;
  const started = new Promise(resolve => { reachedSnapshot = resolve; });
  const { api } = setup(t, {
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
  const stop = api.stop().then(() => { stopped = true; });
  t.mock.timers.tick(3_600_000);
  assert.equal(stopped, false);
  assert.equal((await api.runBackup()).success, false);
  resumeSnapshot({ included: false });
  assert.equal((await manual).success, true);
  await stop;
  assert.equal(acquired, 1);
  assert.equal(released, 1);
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
  assert.deepEqual(api.listBackups().map(item => item.name), ['config-backup-valid-junk']);
  assert.throws(() => api.resolveAgentDataBackup('config-backup-empty-shard'), { code: 'AGENT_BACKUP_DATA_INVALID' });

  const unknownJson = path.join(backupDir, 'config-backup-unknown-json');
  fs.mkdirSync(path.join(unknownJson, 'agent-data', 'agent-workbench-messages'), { recursive: true });
  fs.writeFileSync(path.join(unknownJson, 'config.json'), '{}');
  fs.writeFileSync(path.join(unknownJson, 'agent-data', 'agent-workbench-sessions.json'), '[]');
  fs.writeFileSync(path.join(unknownJson, 'agent-data', 'agent-workbench-messages', 'bad.name.json'), '[]');
  assert.deepEqual(api.listBackups().map(item => item.name), ['config-backup-valid-junk']);
  assert.throws(() => api.resolveAgentDataBackup('config-backup-unknown-json'), { code: 'AGENT_BACKUP_DATA_INVALID' });
});

test('清理崩溃残留，并在发布前 fsync 失败时保留旧备份且不暴露半备份', async t => {
  const { api, backupDir } = setup(t, { getRetentionCount: () => 1 });
  fs.mkdirSync(path.join(backupDir, '.config-backup-staging-crashed'), { recursive: true });
  fs.writeFileSync(path.join(backupDir, '.config-backup-staging-crashed', 'config.json'), '{}');
  fs.mkdirSync(path.join(backupDir, '.config-backup-retired-crashed'), { recursive: true });
  const initial = await api.runBackup();
  assert.equal(initial.success, true);
  assert.deepEqual(fs.readdirSync(backupDir), [initial.name]);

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
  assert.deepEqual(fs.readdirSync(backupDir), [initial.name]);
  assert.deepEqual(api.listBackups().map(item => item.name), [initial.name]);
  assert.equal(fs.existsSync(path.join(backupDir, '.config-backup-staging-crashed')), false);
});
