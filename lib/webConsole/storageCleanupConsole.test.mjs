import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStorageCleanupConsole, STORAGE_CLEANUP_ACTIVE_WINDOW_MINUTES } from './storageCleanupConsole.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-07T00:00:00.000Z');

async function makeFixture() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'crystelf-storage-cleanup-'));
  const debugDir = path.join(root, 'debug');
  const tempDir = path.join(root, 'temp');
  await fsp.mkdir(debugDir, { recursive: true });
  await fsp.mkdir(path.join(tempDir, 'html'), { recursive: true });
  const console_ = createStorageCleanupConsole({
    pluginRoot: root,
    debugDir,
    tempDir,
    now: () => NOW,
  });
  return { root, debugDir, tempDir, console: console_ };
}

async function writeAged(file, content, ageMs) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  const when = new Date(NOW - ageMs);
  await fsp.utimes(file, when, when);
}

test('概览：统计文件数、占用与最早时间，目录不存在时标记 exists=false', async () => {
  const { root, debugDir, tempDir, console: cleanup } = await makeFixture();
  try {
    await writeAged(path.join(debugDir, 'affinity.log'), 'x'.repeat(100), 30 * DAY_MS);
    await writeAged(path.join(debugDir, 'tts.log'), 'y'.repeat(50), 2 * DAY_MS);
    await writeAged(path.join(debugDir, 'notes.txt'), 'ignored', 30 * DAY_MS);
    await writeAged(path.join(tempDir, 'html', 'report.png'), 'z'.repeat(200), 5 * DAY_MS);
    await writeAged(path.join(tempDir, 'old.log'), 'l'.repeat(50), 1 * DAY_MS);
    await writeAged(path.join(tempDir, 'keep-me.png'), 'k'.repeat(999), 30 * DAY_MS);

    const overview = await cleanup.buildOverview();
    const debug = overview.categories.find(item => item.id === 'debug-logs');
    const temp = overview.categories.find(item => item.id === 'temp-files');
    assert.equal(debug.exists, true);
    assert.equal(debug.fileCount, 2, '只统计 *.log');
    assert.equal(debug.totalBytes, 150);
    assert.equal(debug.eligibleCount, 1, '默认保留 7 天，只有 30 天前的文件到期');
    assert.equal(temp.fileCount, 2, '只统计 temp/html/** 与顶层 *.log，keep-me.png 不计');
    assert.equal(temp.totalBytes, 250);
    assert.equal(temp.eligibleCount, 1, '默认保留 3 天，5 天前的 report.png 到期');
    assert.equal(temp.eligibleBytes, 200);
    assert.equal(overview.activeWindowMinutes, STORAGE_CLEANUP_ACTIVE_WINDOW_MINUTES);

    const missing = createStorageCleanupConsole({ pluginRoot: root, debugDir: path.join(root, 'nope'), tempDir: path.join(root, 'nope2') });
    const missingOverview = await missing.buildOverview();
    assert.equal(missingOverview.categories[0].exists, false);
    assert.equal(missingOverview.categories[0].fileCount, 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('预览：只列超过保留期的文件，活跃与保留期内分别计数，且不改动任何文件', async () => {
  const { root, tempDir, console: cleanup } = await makeFixture();
  try {
    const oldFile = path.join(tempDir, 'html', 'old.png');
    const keptFile = path.join(tempDir, 'html', 'fresh.png');
    const activeFile = path.join(tempDir, 'html', 'active.png');
    const devFile = path.join(tempDir, 'dev.py');
    await writeAged(oldFile, 'old', 10 * DAY_MS);
    await writeAged(keptFile, 'fresh', 1 * DAY_MS);
    await writeAged(activeFile, 'active', 2 * 60 * 1000);
    await writeAged(devFile, 'print(1)', 30 * DAY_MS);

    const preview = await cleanup.previewCleanup({ category: 'temp-files', retentionDays: 3 });
    assert.equal(preview.candidateCount, 1);
    assert.equal(preview.files[0].relativePath.replace(/\\/g, '/'), 'html/old.png');
    assert.equal(preview.totalBytes, 3);
    assert.equal(preview.kept.tooNew, 1);
    assert.equal(preview.skipped.active, 1, '最近 10 分钟内修改的文件视为活跃');
    assert.equal(await fsp.readFile(oldFile, 'utf8'), 'old', '预览不得删除或改动文件');
    assert.equal(await fsp.readFile(activeFile, 'utf8'), 'active');
    assert.equal(await fsp.readFile(devFile, 'utf8'), 'print(1)', '白名单外的文件不参与');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('执行：临时文件删除过期文件（含子目录），保留未到期与活跃文件', async () => {
  const { root, tempDir, console: cleanup } = await makeFixture();
  try {
    const oldFile = path.join(tempDir, 'html', 'old.html');
    const keptFile = path.join(tempDir, 'html', 'kept.png');
    const activeFile = path.join(tempDir, 'html', 'active.png');
    await writeAged(oldFile, 'old-html', 10 * DAY_MS);
    await writeAged(keptFile, 'keep', 1 * DAY_MS);
    await writeAged(activeFile, 'active', 60 * 1000);

    const summary = await cleanup.applyCleanup({ category: 'temp-files', retentionDays: 3, confirm: true });
    assert.equal(summary.processed, 1);
    assert.equal(summary.freedBytes, 8);
    assert.deepEqual(summary.failures, []);
    await assert.rejects(() => fsp.access(oldFile), '过期文件应被删除');
    assert.equal(await fsp.readFile(keptFile, 'utf8'), 'keep');
    assert.equal(await fsp.readFile(activeFile, 'utf8'), 'active');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('范围白名单：temp 下非 html/、非顶层 .log 的文件永不进入候选', async () => {
  const { root, tempDir, console: cleanup } = await makeFixture();
  try {
    const devFile = path.join(tempDir, 'dev.py');
    const packageFile = path.join(tempDir, 'package', 'cli.mjs');
    const shotFile = path.join(tempDir, 'screenshots', 'a.png');
    const logFile = path.join(tempDir, 'top.log');
    await writeAged(devFile, 'print(1)', 30 * DAY_MS);
    await writeAged(packageFile, 'cli', 30 * DAY_MS);
    await writeAged(shotFile, 'png', 30 * DAY_MS);
    await writeAged(logFile, 'log', 30 * DAY_MS);

    const preview = await cleanup.previewCleanup({ category: 'temp-files', retentionDays: 3 });
    assert.equal(preview.candidateCount, 1, '只有顶层 *.log 在范围内');
    assert.equal(preview.files[0].relativePath, 'top.log');

    await cleanup.applyCleanup({ category: 'temp-files', retentionDays: 3, confirm: true });
    assert.equal(await fsp.readFile(devFile, 'utf8'), 'print(1)');
    assert.equal(await fsp.readFile(packageFile, 'utf8'), 'cli');
    assert.equal(await fsp.readFile(shotFile, 'utf8'), 'png');
    await assert.rejects(() => fsp.access(logFile), '范围内的顶层日志应被删除');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('执行：调试日志用截断而不是删除，文件保留、占用归零', async () => {
  const { root, debugDir, console: cleanup } = await makeFixture();
  try {
    const logFile = path.join(debugDir, 'affinity.log');
    await writeAged(logFile, 'x'.repeat(500), 30 * DAY_MS);

    const summary = await cleanup.applyCleanup({ category: 'debug-logs', retentionDays: 7, confirm: true });
    assert.equal(summary.action, 'truncate');
    assert.equal(summary.processed, 1);
    assert.equal(summary.freedBytes, 500);
    const stat = await fsp.stat(logFile);
    assert.equal(stat.size, 0, '文件应被截断为 0 字节');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('符号链接一律跳过，目标文件不受影响', async t => {
  const { root, tempDir, console: cleanup } = await makeFixture();
  try {
    const targetDir = path.join(root, 'outside-dir');
    const target = path.join(targetDir, 'outside.txt');
    await writeAged(target, 'do-not-touch', 30 * DAY_MS);
    const link = path.join(tempDir, 'html', 'linked-dir');
    try {
      // Windows 上文件符号链接需要特权，目录 junction 不需要；POSIX 用 dir
      await fsp.symlink(targetDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`当前环境无法创建链接：${error.code || error.message}`);
      return;
    }

    const preview = await cleanup.previewCleanup({ category: 'temp-files', retentionDays: 3 });
    assert.equal(preview.skipped.symlink, 1);
    assert.equal(preview.candidateCount, 0, '不得跟随链接进入根目录外');

    await cleanup.applyCleanup({ category: 'temp-files', retentionDays: 3, confirm: true });
    assert.equal(await fsp.readFile(target, 'utf8'), 'do-not-touch', '符号链接指向的目标不得被处理');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('越界文件拒绝处理：realpath 落在根目录外的候选不删除', async () => {
  const { root, tempDir } = await makeFixture();
  try {
    const inside = path.join(tempDir, 'html', 'escape.png');
    await writeAged(inside, 'escape-me', 30 * DAY_MS);
    const elsewhere = path.join(os.tmpdir(), 'crystelf-elsewhere.txt');
    await fsp.writeFile(elsewhere, 'elsewhere');
    const cleanup = createStorageCleanupConsole({
      pluginRoot: root,
      debugDir: path.join(root, 'debug'),
      tempDir,
      now: () => NOW,
      fsp: {
        ...fsp,
        realpath: async target => (String(target).includes('escape.png') ? elsewhere : fsp.realpath(target)),
      },
    });

    const preview = await cleanup.previewCleanup({ category: 'temp-files', retentionDays: 3 });
    assert.equal(preview.skipped.outsideRoot, 1);
    assert.equal(preview.candidateCount, 0);

    await cleanup.applyCleanup({ category: 'temp-files', retentionDays: 3, confirm: true });
    assert.equal(await fsp.readFile(inside, 'utf8'), 'escape-me');
    assert.equal(await fsp.readFile(elsewhere, 'utf8'), 'elsewhere');
    await fsp.rm(elsewhere, { force: true });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('单个文件失败不影响其余文件，失败原因逐条返回', async () => {
  const { root, tempDir } = await makeFixture();
  try {
    await writeAged(path.join(tempDir, 'html', 'boom.png'), 'boom', 30 * DAY_MS);
    await writeAged(path.join(tempDir, 'html', 'ok.png'), 'ok', 30 * DAY_MS);
    const cleanup = createStorageCleanupConsole({
      pluginRoot: root,
      debugDir: path.join(root, 'debug'),
      tempDir,
      now: () => NOW,
      fsp: {
        ...fsp,
        unlink: async target => {
          if (String(target).includes('boom.png')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
          return fsp.unlink(target);
        },
      },
    });

    const summary = await cleanup.applyCleanup({ category: 'temp-files', retentionDays: 3, confirm: true });
    assert.equal(summary.processed, 1);
    assert.equal(summary.failures.length, 1);
    assert.equal(summary.failures[0].relativePath.replace(/\\/g, '/'), 'html/boom.png');
    assert.equal(summary.failures[0].reason, 'EACCES');
    await assert.rejects(() => fsp.access(path.join(tempDir, 'html', 'ok.png')));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('参数校验：未知类别、越界保留期、未确认都直接拒绝', async () => {
  const { root, console: cleanup } = await makeFixture();
  try {
    await assert.rejects(
      () => cleanup.previewCleanup({ category: '../../etc' }),
      error => error.statusCode === 400 && error.code === 'STORAGE_CLEANUP_UNKNOWN_CATEGORY',
    );
    await assert.rejects(
      () => cleanup.previewCleanup({ category: 'temp-files', retentionDays: 0 }),
      error => error.code === 'STORAGE_CLEANUP_BAD_RETENTION',
    );
    await assert.rejects(
      () => cleanup.previewCleanup({ category: 'temp-files', retentionDays: 1.5 }),
      error => error.code === 'STORAGE_CLEANUP_BAD_RETENTION',
    );
    await assert.rejects(
      () => cleanup.applyCleanup({ category: 'temp-files', retentionDays: 3 }),
      error => error.statusCode === 400 && error.code === 'STORAGE_CLEANUP_NOT_CONFIRMED',
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
