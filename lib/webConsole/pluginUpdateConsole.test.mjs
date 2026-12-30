import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPluginUpdateConsole } from './pluginUpdateConsole.js';

const SILENT_LOGGER = { info: () => {}, warn: () => {}, error: () => {}, mark: () => {} };

function git(cwd, args = []) {
  return execFileSync('git', [
    '-c', 'user.name=Crystelf Test',
    '-c', 'user.email=crystelf-test@example.com',
    '-c', 'commit.gpgsign=false',
    ...args,
  ], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeFile(root, rel, content) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function readFile(root, rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function setupFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-plugin-update-'));
  const remoteDir = path.join(tmp, 'remote.git');
  git(tmp, ['init', '--bare', 'remote.git']);
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  git(work, ['init', '-b', 'dev']);
  git(work, ['config', 'core.autocrlf', 'false']);
  writeFile(work, 'index.js', "console.log('v1');\n");
  writeFile(work, 'lib/webConsole/public/a.css', 'body{color:black}\n');
  writeFile(work, 'package.json', `${JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }, null, 2)}\n`);
  writeFile(work, 'README.md', '# fixture\n');
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'initial v1']);
  git(work, ['remote', 'add', 'origin', remoteDir]);
  git(work, ['push', '-u', 'origin', 'dev']);

  const upstream = path.join(tmp, 'upstream');
  git(tmp, ['clone', '-b', 'dev', remoteDir, 'upstream']);
  git(upstream, ['config', 'core.autocrlf', 'false']);
  return { tmp, remoteDir, work, upstream };
}

function advanceRemote(fixture, changes, message = 'remote change') {
  const { upstream } = fixture;
  for (const [rel, content] of Object.entries(changes)) {
    if (content === null) {
      fs.rmSync(path.join(upstream, rel), { force: true });
    } else {
      writeFile(upstream, rel, content);
    }
  }
  git(upstream, ['add', '-A']);
  git(upstream, ['commit', '-m', message]);
  git(upstream, ['push', 'origin', 'dev']);
  return git(upstream, ['rev-parse', 'HEAD']);
}

function makeConsole(fixture, extra = {}) {
  return createPluginUpdateConsole({
    pluginRoot: fixture.work,
    backupRoot: path.join(fixture.tmp, 'backups'),
    stateFile: path.join(fixture.tmp, 'state.json'),
    logger: SILENT_LOGGER,
    remoteCheckCacheTtlMs: 0,
    ...extra,
  });
}

async function waitForJob(console, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const payload = console.getPluginUpdateTaskPayload();
    if (payload?.job && payload.job.status !== 'running') return payload.job;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('等待更新任务超时');
}

test('版本检查概览：读取分支/HEAD/脏文件/远端，并识别远端有新提交', async () => {
  const fixture = setupFixture();
  try {
    writeFile(fixture.work, 'index.js', "console.log('local edit');\n");
    writeFile(fixture.work, 'lib/webConsole/public/a.css', 'body{color:blue}\n');
    writeFile(fixture.work, 'notes.txt', 'keep me\n');
    const remoteHead = advanceRemote(fixture, {
      'index.js': "console.log('v2');\n",
      'lib/webConsole/public/b.css': 'body{background:white}\n',
    }, 'second remote commit');

    const con = makeConsole(fixture);
    const overview = await con.buildOverviewPayload({ refresh: true });
    assert.equal(overview.success, true);
    assert.equal(overview.isGitRepo, true);
    assert.equal(overview.local.branch, 'dev');
    assert.equal(overview.local.version, '1.0.0');
    assert.equal(overview.local.dirty.trackedCount, 2);
    assert.equal(overview.local.dirty.untrackedCount, 1);
    assert.equal(overview.remotes.length, 1);
    assert.equal(overview.remotes[0].name, 'origin');
    assert.equal(overview.remotes[0].reachable, true);
    assert.equal(overview.remotes[0].remoteCommit, remoteHead);
    assert.equal(overview.remotes[0].relation, 'remote_newer');
    assert.equal(overview.restart.mode, 'manual');
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('安全更新：冲突本地改动先备份后还原，非冲突改动保留，ff-only 成功', async () => {
  const fixture = setupFixture();
  try {
    const initialHead = git(fixture.work, ['rev-parse', 'HEAD']);
    writeFile(fixture.work, 'index.js', "console.log('local edit');\n");
    writeFile(fixture.work, 'lib/webConsole/public/a.css', 'body{color:blue}\n');
    writeFile(fixture.work, 'notes.txt', 'keep me\n');
    writeFile(fixture.work, 'lib/webConsole/public/b.css', 'body{color:red}\n');
    const remoteHead = advanceRemote(fixture, {
      'index.js': "console.log('v2');\n",
      'lib/webConsole/public/b.css': 'body{background:white}\n',
    }, 'second remote commit');

    const con = makeConsole(fixture);
    const preview = await con.previewUpdatePayload({ remote: 'origin' });
    assert.equal(preview.success, true);
    assert.equal(preview.state, 'behind');
    assert.equal(preview.canApply, true);
    assert.equal(preview.commits.length, 1);
    assert.equal(preview.commits[0].subject, 'second remote commit');
    assert.equal(preview.requiresRestart, true);
    assert.equal(preview.requiresDependencyInstall, false);
    assert.equal(preview.requiresBackup, true);
    assert.deepEqual(preview.collisions.tracked.map(i => i.path), ['index.js']);
    assert.deepEqual(preview.collisions.untracked, ['lib/webConsole/public/b.css']);
    assert.ok(preview.warnings.some(w => w.includes('备份')));

    await assert.rejects(
      () => con.applyPluginUpdatePayload({ remote: 'origin' }),
      error => error.statusCode === 428 && error.code === 'UPDATE_CONFIRMATION_REQUIRED',
    );

    const accepted = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(accepted.success, true);
    assert.equal(accepted.accepted, true);
    const job = await waitForJob(con);
    assert.equal(job.status, 'success', JSON.stringify(job));
    assert.equal(job.result.updated, true);
    assert.equal(job.result.fromHash, initialHead);
    assert.equal(job.result.toHash, remoteHead);
    assert.equal(job.result.requiresRestart, true);
    assert.equal(job.result.requiresDependencyInstall, false);
    assert.ok(job.result.backupDir);
    assert.equal(fs.existsSync(path.join(job.result.backupDir, 'backup-manifest.json')), true);
    assert.equal(fs.existsSync(path.join(job.result.backupDir, 'tracked-changes.patch')), true);

    // 冲突 tracked 文件备份了本地改动；冲突 untracked 文件被移到备份目录
    assert.equal(readFile(job.result.backupDir, 'tracked/index.js'), "console.log('local edit');\n");
    assert.equal(readFile(job.result.backupDir, 'untracked/lib/webConsole/public/b.css'), 'body{color:red}\n');

    // 工作区：远端修改已落地；非冲突本地改动保留；冲突 untracked 被替换为远端内容
    assert.equal(readFile(fixture.work, 'index.js'), "console.log('v2');\n");
    assert.equal(readFile(fixture.work, 'lib/webConsole/public/b.css'), 'body{background:white}\n');
    assert.equal(readFile(fixture.work, 'lib/webConsole/public/a.css'), 'body{color:blue}\n');
    assert.equal(readFile(fixture.work, 'notes.txt'), 'keep me\n');

    const statusAfter = git(fixture.work, ['status', '--porcelain=v1', '--untracked-files=all']);
    assert.ok(statusAfter.includes('M lib/webConsole/public/a.css'), `status=${JSON.stringify(statusAfter)}`);
    assert.ok(statusAfter.includes('?? notes.txt'), `status=${JSON.stringify(statusAfter)}`);
    assert.ok(!statusAfter.includes('index.js'), `status=${JSON.stringify(statusAfter)}`);
    assert.ok(!statusAfter.includes('b.css'), `status=${JSON.stringify(statusAfter)}`);

    const overviewAfter = await con.buildOverviewPayload({ refresh: true });
    assert.equal(overviewAfter.local.head, remoteHead);
    assert.equal(overviewAfter.remotes[0].relation, 'up_to_date');

    const previewAgain = await con.previewUpdatePayload({ remote: 'origin' });
    assert.equal(previewAgain.state, 'up_to_date');
    assert.equal(previewAgain.canApply, false);

    const acceptedAgain = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(acceptedAgain.accepted, true);
    const jobAgain = await waitForJob(con);
    assert.equal(jobAgain.status, 'success');
    assert.equal(jobAgain.result.updated, false);
    assert.equal(jobAgain.result.alreadyUpToDate, true);
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('仅前端静态资源变更时无需重启；依赖清单变更会提示安装依赖', async () => {
  const fixture = setupFixture();
  try {
    advanceRemote(fixture, {
      'lib/webConsole/public/theme.css': '.theme{color:green}\n',
      'GIT.md': '## v2\n',
    }, 'static only');
    const con = makeConsole(fixture);
    const preview = await con.previewUpdatePayload({ remote: 'origin' });
    assert.equal(preview.state, 'behind');
    assert.equal(preview.requiresRestart, false);
    assert.equal(preview.requiresDependencyInstall, false);
    assert.equal(preview.requiresBackup, false);
    assert.equal(preview.collisions.all.length, 0);

    const accepted = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(accepted.accepted, true);
    const job = await waitForJob(con);
    assert.equal(job.status, 'success', JSON.stringify(job));
    assert.equal(job.result.requiresRestart, false);
    assert.equal(job.result.backupDir, '');
    assert.equal(readFile(fixture.work, 'lib/webConsole/public/theme.css'), '.theme{color:green}\n');

    advanceRemote(fixture, {
      'package.json': `${JSON.stringify({ name: 'fixture', version: '2.0.0', dependencies: {} }, null, 2)}\n`,
    }, 'manifest change');
    const previewManifest = await con.previewUpdatePayload({ remote: 'origin' });
    assert.equal(previewManifest.requiresDependencyInstall, true);
    assert.equal(previewManifest.requiresRestart, true);
    assert.equal(previewManifest.manifestChanged, true);
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('本地领先与分叉时拒绝 ff-only 安全更新', async () => {
  const fixture = setupFixture();
  try {
    writeFile(fixture.work, 'local.js', 'export const local = true;\n');
    git(fixture.work, ['add', '.']);
    git(fixture.work, ['commit', '-m', 'local commit']);
    const localHead = git(fixture.work, ['rev-parse', 'HEAD']);
    const con = makeConsole(fixture);

    const aheadPreview = await con.previewUpdatePayload({ remote: 'origin' });
    assert.equal(aheadPreview.state, 'local_ahead');
    assert.equal(aheadPreview.canApply, false);
    const aheadAccepted = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(aheadAccepted.accepted, true);
    const aheadJob = await waitForJob(con);
    assert.equal(aheadJob.status, 'failed');
    assert.equal(aheadJob.code, 'LOCAL_AHEAD');
    assert.equal(git(fixture.work, ['rev-parse', 'HEAD']), localHead);

    advanceRemote(fixture, { 'README.md': '# remote diverged\n' }, 'remote diverged');
    const divergedPreview = await con.previewUpdatePayload({ remote: 'origin' });
    assert.equal(divergedPreview.state, 'diverged');
    assert.equal(divergedPreview.canApply, false);
    const divergedAccepted = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(divergedAccepted.accepted, true);
    const divergedJob = await waitForJob(con);
    assert.equal(divergedJob.status, 'failed');
    assert.equal(divergedJob.code, 'DIVERGED');
    assert.equal(git(fixture.work, ['rev-parse', 'HEAD']), localHead);
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('重启接口仅对 pm2 托管环境生效，非 pm2 明确拒绝', async () => {
  const fixture = setupFixture();
  try {
    const manual = makeConsole(fixture, { isPm2Managed: false });
    await assert.rejects(
      async () => manual.restartWebConsolePayload({}),
      error => error.statusCode === 428 && error.code === 'RESTART_CONFIRMATION_REQUIRED',
    );
    await assert.rejects(
      async () => manual.restartWebConsolePayload({ confirmed: true }),
      error => error.statusCode === 409 && error.code === 'MANUAL_RESTART_REQUIRED',
    );

    let captured = null;
    const pm2Console = makeConsole(fixture, {
      isPm2Managed: true,
      stateFile: path.join(fixture.tmp, 'state-pm2.json'),
      scheduleExit: (fn, delayMs) => {
        captured = { fn, delayMs };
      },
    });
    const payload = pm2Console.restartWebConsolePayload({ confirmed: true });
    assert.equal(payload.success, true);
    assert.equal(payload.scheduled, true);
    assert.equal(payload.restartMode, 'pm2');
    assert.equal(payload.exitDelayMs, 2500);
    assert.equal(captured.delayMs, 2500);
    assert.equal(typeof captured.fn, 'function');
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('非 Git 目录与进程重启中断任务的状态处理', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-plugin-update-plain-'));
  try {
    const con = createPluginUpdateConsole({
      pluginRoot: tmp,
      backupRoot: path.join(tmp, 'backups'),
      stateFile: path.join(tmp, 'state.json'),
      logger: SILENT_LOGGER,
    });
    const overview = await con.buildOverviewPayload();
    assert.equal(overview.isGitRepo, false);
    assert.equal(overview.remotes.length, 0);
    assert.ok(overview.error.includes('Git'));
    await assert.rejects(
      () => con.previewUpdatePayload({ remote: 'origin' }),
      error => error.code === 'NOT_GIT_REPO' && error.statusCode === 409,
    );
    await assert.rejects(
      () => con.applyPluginUpdatePayload({ confirmed: true }),
      error => error.code === 'NOT_GIT_REPO' && error.statusCode === 409,
    );

    const stateFile = path.join(tmp, 'interrupted-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({
      updatedAt: new Date().toISOString(),
      job: {
        id: 'vu-interrupted',
        status: 'running',
        stage: 'fetch',
        createdAt: new Date().toISOString(),
        events: [],
      },
    }, null, 2));
    const restarted = createPluginUpdateConsole({
      pluginRoot: tmp,
      backupRoot: path.join(tmp, 'backups'),
      stateFile,
      logger: SILENT_LOGGER,
    });
    const task = restarted.getPluginUpdateTaskPayload();
    assert.equal(task.job.id, 'vu-interrupted');
    assert.equal(task.job.status, 'failed');
    assert.equal(task.job.code, 'PROCESS_RESTARTED');
    assert.equal(task.job.stage, 'interrupted');
    assert.ok(task.job.error.includes('重启'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('更新备份中心：预览恢复冲突改动、恢复安全副本、保留策略与过期清理', async () => {
  const fixture = setupFixture();
  try {
    writeFile(fixture.work, 'index.js', "console.log('local edit');\n");
    writeFile(fixture.work, 'lib/webConsole/public/b.css', 'body{color:red}\n');
    advanceRemote(fixture, {
      'index.js': "console.log('v2');\n",
      'lib/webConsole/public/b.css': 'body{background:white}\n',
    }, 'remote update for backup center');
    const scheduledBackups = [{
      name: 'config-backup-20261230-010203-scheduled',
      time: Date.now(),
      sizeBytes: 1234,
      hasAgentData: true,
      agentFileCount: 3,
      agentBytes: 456,
    }];
    const con = makeConsole(fixture, { listScheduledBackups: () => scheduledBackups });
    const accepted = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(accepted.accepted, true);
    const job = await waitForJob(con);
    assert.equal(job.status, 'success', JSON.stringify(job));
    const backupDir = job.result.backupDir;
    assert.ok(backupDir);
    const backupId = path.basename(backupDir);

    const center = con.buildBackupCenterPayload();
    assert.equal(center.success, true);
    assert.equal(center.settings.retentionDays, 30);
    assert.equal(center.summary.count, 1);
    assert.equal(center.summary.expiredCount, 0);
    assert.equal(center.updateBackups[0].id, backupId);
    assert.equal(center.updateBackups[0].validManifest, true);
    assert.equal(center.updateBackups[0].trackedCount, 1);
    assert.equal(center.updateBackups[0].untrackedCount, 1);
    assert.equal(center.updateBackups[0].patchSaved, true);
    assert.equal(center.scheduledSummary.count, 1);
    assert.equal(center.scheduledSummary.agentCount, 1);
    assert.equal(center.scheduledBackups[0].hasAgentData, true);

    await assert.rejects(
      () => con.previewBackupRestorePayload({ id: '../evil' }),
      error => error.statusCode === 400 && error.code === 'BACKUP_ID_INVALID',
    );

    const preview = await con.previewBackupRestorePayload({ id: backupId });
    assert.equal(preview.success, true);
    assert.equal(preview.items.length, 2);
    const byPath = new Map(preview.items.map(item => [item.path, item]));
    assert.equal(byPath.get('index.js').action, 'overwrite');
    assert.equal(byPath.get('index.js').classification, 'overwrite_clean_head');
    assert.equal(byPath.get('index.js').requiresOverwriteConfirm, false);
    const cssItem = byPath.get('lib/webConsole/public/b.css');
    assert.equal(cssItem.type, 'untracked');
    assert.equal(cssItem.action, 'overwrite');
    assert.equal(cssItem.requiresOverwriteConfirm, true);
    assert.equal(preview.summary.requiresOverwriteConfirm, true);
    assert.equal(preview.summary.requiresDeleteConfirm, false);

    await assert.rejects(
      () => con.restoreBackupPayload({ id: backupId }),
      error => error.statusCode === 428 && error.code === 'BACKUP_RESTORE_CONFIRMATION_REQUIRED',
    );
    await assert.rejects(
      () => con.restoreBackupPayload({ id: backupId, confirmed: true }),
      error => error.statusCode === 409 && error.code === 'BACKUP_OVERWRITE_CONFIRMATION_REQUIRED',
    );

    const restored = await con.restoreBackupPayload({ id: backupId, confirmed: true, allowOverwrite: true });
    assert.equal(restored.success, true);
    assert.equal(restored.overwritten.length, 2);
    assert.equal(restored.created.length, 0);
    assert.equal(readFile(fixture.work, 'index.js'), "console.log('local edit');\n");
    assert.equal(readFile(fixture.work, 'lib/webConsole/public/b.css'), 'body{color:red}\n');
    // 备份本身保留可重复使用
    assert.equal(readFile(backupDir, 'tracked/index.js'), "console.log('local edit');\n");
    assert.equal(readFile(backupDir, 'untracked/lib/webConsole/public/b.css'), 'body{color:red}\n');
    // 恢复前已把更新后的当前文件安全备份
    assert.ok(restored.safetyBackupDir);
    assert.equal(readFile(restored.safetyBackupDir, 'files/index.js'), "console.log('v2');\n");
    assert.equal(readFile(restored.safetyBackupDir, 'files/lib/webConsole/public/b.css'), 'body{background:white}\n');
    assert.equal(fs.existsSync(path.join(backupDir, 'restore-history.json')), true);

    const afterRestore = await con.previewBackupRestorePayload({ id: backupId });
    assert.equal(afterRestore.summary.skipCount, 2);
    assert.equal(afterRestore.summary.overwriteCount, 0);
    assert.equal(afterRestore.summary.requiresOverwriteConfirm, false);
    const secondRestore = await con.restoreBackupPayload({ id: backupId, confirmed: true });
    assert.equal(secondRestore.success, true);
    assert.equal(secondRestore.restored.length, 0);
    assert.equal(secondRestore.skipped.length, 2);

    // 只读局部选择预览
    const subset = await con.previewBackupRestorePayload({ id: backupId, paths: ['tracked:index.js'] });
    assert.equal(subset.filtered, true);
    assert.equal(subset.items.length, 1);
    assert.equal(subset.items[0].path, 'index.js');

    // 保留策略持久化与校验
    assert.throws(
      () => con.updateBackupSettingsPayload({ retentionDays: 0 }),
      error => error.statusCode === 400 && error.code === 'BACKUP_RETENTION_INVALID',
    );
    const saved = con.updateBackupSettingsPayload({ retentionDays: 15 });
    assert.equal(saved.success, true);
    assert.equal(saved.settings.retentionDays, 15);
    const reloaded = makeConsole(fixture, { listScheduledBackups: () => scheduledBackups });
    assert.equal(reloaded.buildBackupCenterPayload().settings.retentionDays, 15);

    // 将 manifest 时间改成 40 天前，验证过期标记与清理
    const manifestFile = path.join(backupDir, 'backup-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.createdAt = new Date(Date.now() - 40 * 86400000).toISOString();
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');
    const expiredCenter = reloaded.buildBackupCenterPayload();
    assert.equal(expiredCenter.summary.expiredCount, 1);
    assert.equal(expiredCenter.updateBackups[0].expired, true);

    await assert.rejects(
      () => reloaded.cleanupBackupsPayload({}),
      error => error.statusCode === 428 && error.code === 'BACKUP_CLEANUP_CONFIRMATION_REQUIRED',
    );
    const cleaned = await reloaded.cleanupBackupsPayload({ confirmed: true });
    assert.equal(cleaned.success, true);
    assert.equal(cleaned.retentionDays, 15);
    assert.equal(cleaned.deleted.length, 1);
    assert.equal(cleaned.deleted[0].id, backupId);
    assert.equal(fs.existsSync(backupDir), false);
    assert.equal(reloaded.buildBackupCenterPayload().summary.count, 0);
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('恢复备份：还原本地删除的文件必须显式允许删除当前文件', async () => {
  const fixture = setupFixture();
  try {
    fs.rmSync(path.join(fixture.work, 'index.js'));
    advanceRemote(fixture, { 'index.js': "console.log('remote v2');\n" }, 'remote updates deleted file');
    const con = makeConsole(fixture);
    const accepted = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(accepted.accepted, true);
    const job = await waitForJob(con);
    assert.equal(job.status, 'success', JSON.stringify(job));
    const backupId = path.basename(job.result.backupDir);
    const preview = await con.previewBackupRestorePayload({ id: backupId });
    assert.equal(preview.items.length, 1);
    assert.equal(preview.items[0].existedBeforeUpdate, false);
    assert.equal(preview.items[0].action, 'delete');
    assert.equal(preview.summary.requiresDeleteConfirm, true);
    assert.equal(preview.summary.deleteCount, 1);

    await assert.rejects(
      () => con.restoreBackupPayload({ id: backupId, confirmed: true }),
      error => error.statusCode === 409 && error.code === 'BACKUP_DELETE_CONFIRMATION_REQUIRED',
    );
    const restored = await con.restoreBackupPayload({ id: backupId, confirmed: true, allowDelete: true });
    assert.equal(restored.success, true);
    assert.deepEqual(restored.deleted, ['index.js']);
    assert.equal(fs.existsSync(path.join(fixture.work, 'index.js')), false);
    assert.equal(readFile(restored.safetyBackupDir, 'files/index.js'), "console.log('remote v2');\n");
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});

test('更新任务历史与完成/失败/中断通知：发送 QQ+微信桥、最新版本跳过通知', async () => {
  const fixture = setupFixture();
  try {
    const qqCalls = [];
    const wechatCalls = [];
    const notifyMasters = async (message, opts = {}) => {
      qqCalls.push({ message, opts });
      return 'sent';
    };
    const notifyWechatBridge = async (message, opts = {}) => {
      wechatCalls.push({ message, opts });
      return { ok: true, sent: 1 };
    };
    advanceRemote(fixture, { 'index.js': "console.log('notify v2');\n" }, 'notify update');
    const con = makeConsole(fixture, { notifyMasters, notifyWechatBridge });
    const accepted = await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    assert.equal(accepted.accepted, true);
    const taskAfterIdle = await con.waitForPluginUpdateIdle();
    const job = taskAfterIdle.job;
    assert.equal(job.status, 'success', JSON.stringify(job));
    assert.equal(job.result.requiresRestart, true);
    assert.equal(job.notification.status, 'sent');
    assert.equal(job.notification.channels.qq, 'sent');
    assert.equal(job.notification.channels.wechat.ok, true);
    assert.equal(qqCalls.length, 1);
    assert.equal(wechatCalls.length, 1);
    assert.ok(qqCalls[0].message.includes('魔丸插件更新完成 · 需重启'));
    assert.ok(qqCalls[0].message.includes('origin / dev'));
    assert.ok(qqCalls[0].message.includes('→'));
    assert.equal(qqCalls[0].opts.label, '插件版本更新');
    assert.equal(wechatCalls[0].message, qqCalls[0].message);

    // 已是最新：完成但跳过通知
    qqCalls.length = 0;
    wechatCalls.length = 0;
    await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    const latestTask = await con.waitForPluginUpdateIdle();
    assert.equal(latestTask.job.status, 'success');
    assert.equal(latestTask.job.result.alreadyUpToDate, true);
    assert.equal(latestTask.job.notification.status, 'skipped');
    assert.equal(latestTask.job.notification.reason, 'already_up_to_date');
    assert.equal(qqCalls.length, 0);
    assert.equal(wechatCalls.length, 0);

    // 本地领先导致更新失败：发送失败通知并保留任务历史
    writeFile(fixture.work, 'local-only.txt', 'local ahead\n');
    git(fixture.work, ['add', '.']);
    git(fixture.work, ['commit', '-m', 'local ahead commit']);
    await con.applyPluginUpdatePayload({ remote: 'origin', confirmed: true });
    const failedTask = await con.waitForPluginUpdateIdle();
    assert.equal(failedTask.job.status, 'failed');
    assert.equal(failedTask.job.code, 'LOCAL_AHEAD');
    assert.equal(failedTask.job.notification.status, 'sent');
    assert.equal(qqCalls.length, 1);
    assert.ok(qqCalls[0].message.includes('魔丸插件更新失败'));
    assert.ok(qqCalls[0].message.includes('LOCAL_AHEAD'));
    assert.equal(qqCalls[0].opts.persist, false);
    const history = con.listPluginUpdateTasks({ limit: 5 });
    assert.equal(history.length, 3);
    assert.equal(history[0].id, failedTask.job.id);
    assert.equal(history[0].status, 'failed');
    assert.equal(con.getPluginUpdateTaskPayload().job.id, failedTask.job.id);

    // 进程重启中断的持久化任务：启动时标记中断并持久化通知
    qqCalls.length = 0;
    const stateFile = path.join(fixture.tmp, 'interrupted-notify-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({
      updatedAt: new Date().toISOString(),
      job: {
        id: 'vu-interrupted-notify',
        status: 'running',
        stage: 'fetch',
        branch: 'dev',
        remote: { name: 'origin' },
        createdAt: new Date().toISOString(),
        createdAtMs: Date.now(),
        events: [],
      },
    }, null, 2));
    const restarted = makeConsole(fixture, { stateFile, notifyMasters, notifyWechatBridge });
    const restartedTask = await restarted.waitForPluginUpdateIdle();
    assert.equal(restartedTask.job.id, 'vu-interrupted-notify');
    assert.equal(restartedTask.job.status, 'failed');
    assert.equal(restartedTask.job.notification.status, 'sent');
    assert.equal(qqCalls.length, 1);
    assert.ok(qqCalls[0].message.includes('魔丸插件更新中断'));
    assert.equal(qqCalls[0].opts.persist, true);
  } finally {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  }
});
