import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createImageMonitorConsole } from './imageMonitorConsole.js';

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-image-monitor-console-'));
  const imageMonitorDir = path.join(root, 'image-monitor');
  fs.mkdirSync(imageMonitorDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    imageMonitorDir,
    reviewLogFile: path.join(imageMonitorDir, 'review-log.jsonl'),
    memeIndexFile: path.join(imageMonitorDir, 'meme-index.jsonl'),
    memeDir: path.join(imageMonitorDir, 'memes'),
  };
}

test('cleanup rewrites JSONL atomically and leaves the old file intact on failure', t => {
  const store = createFixture(t);
  fs.writeFileSync(store.reviewLogFile, [
    JSON.stringify({ isMeme: false, hash: 'a' }),
    JSON.stringify({ isMeme: false, hash: 'b' }),
  ].join('\n') + '\n');
  const before = fs.readFileSync(store.reviewLogFile, 'utf8');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({}),
  });
  const realRename = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.resolve(String(to)) === path.resolve(store.reviewLogFile)) {
      throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' });
    }
    return realRename.call(fs, from, to);
  });
  try {
    assert.throws(() => consoleApi.cleanupNonMemePayload(), /fixture rename failure/);
    assert.equal(fs.readFileSync(store.reviewLogFile, 'utf8'), before);
    assert.deepEqual(
      fs.readdirSync(store.imageMonitorDir).filter(name => name.includes('.tmp')),
      [],
      '失败后不得留下临时文件',
    );
  } finally {
    rename.mock.restore();
  }
});

test('cleanup refuses to delete a file reached through a directory symlink', t => {
  const store = createFixture(t);
  const outsideDir = path.join(store.root, 'outside');
  fs.mkdirSync(outsideDir);
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideFile, 'synthetic outside data');
  fs.mkdirSync(store.memeDir, { recursive: true });
  const linkPath = path.join(store.memeDir, 'escape');
  try {
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.diagnostic(`当前环境无法创建目录符号链接，跳过 symlink 断言：${error.message}`);
    return;
  }
  fs.writeFileSync(store.memeIndexFile, JSON.stringify({
    hash: 'synthetic-hash',
    character: 'blocked',
    emotion: 'happy',
    filePath: path.join(linkPath, 'secret.txt'),
    relativeDir: 'blocked/happy',
    fileName: 'secret.txt',
  }) + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({ saveMemeCharacters: 'allowed' }),
  });
  const result = consoleApi.cleanupUnmatchedMemePayload();
  assert.equal(result.deletedFiles, 0);
  assert.equal(result.skippedFiles, 1);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'synthetic outside data');
});

test('cleanup keeps image files when the log rewrite fails first', t => {
  const store = createFixture(t);
  fs.mkdirSync(store.memeDir, { recursive: true });
  const imageFile = path.join(store.memeDir, 'keep.png');
  fs.writeFileSync(imageFile, 'synthetic image bytes');
  fs.writeFileSync(store.memeIndexFile, JSON.stringify({
    hash: 'synthetic-hash',
    character: 'blocked',
    emotion: 'happy',
    filePath: imageFile,
  }) + '\n');
  const before = fs.readFileSync(store.memeIndexFile, 'utf8');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({ saveMemeCharacters: ['keep'] }),
  });
  const realRename = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.resolve(String(to)) === path.resolve(store.memeIndexFile)) {
      throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' });
    }
    return realRename.call(fs, from, to);
  });
  try {
    assert.throws(() => consoleApi.cleanupUnmatchedMemePayload(), /fixture rename failure/);
    assert.equal(fs.existsSync(imageFile), true, '日志提交失败时不得先删图片');
    assert.equal(fs.readFileSync(store.memeIndexFile, 'utf8'), before);
  } finally {
    rename.mock.restore();
  }
});


test('cleanup keeps a pending deletion journal and retries failed files', t => {
  const store = createFixture(t);
  fs.mkdirSync(store.memeDir, { recursive: true });
  const imageFile = path.join(store.memeDir, 'retry.png');
  fs.writeFileSync(imageFile, 'synthetic image bytes');
  fs.writeFileSync(store.memeIndexFile, JSON.stringify({
    hash: 'synthetic-hash',
    character: 'blocked',
    emotion: 'happy',
    filePath: imageFile,
  }) + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({ saveMemeCharacters: ['keep'] }),
  });
  const realUnlink = fs.unlinkSync;
  const unlink = t.mock.method(fs, 'unlinkSync', target => {
    if (path.resolve(String(target)) === path.resolve(imageFile)) {
      throw Object.assign(new Error('fixture unlink failure'), { code: 'EACCES' });
    }
    return realUnlink.call(fs, target);
  });
  try {
    consoleApi.cleanupUnmatchedMemePayload();
    assert.equal(fs.existsSync(imageFile), true);
    const journalPath = path.join(store.imageMonitorDir, '.cleanup-pending.json');
    assert.equal(fs.existsSync(journalPath), true, '删除失败必须留下待删清单');

    unlink.mock.restore();
    consoleApi.cleanupUnmatchedMemePayload();
    assert.equal(fs.existsSync(imageFile), false, '下一次清理必须重试删除');
    assert.equal(fs.existsSync(journalPath), false, '重试成功后必须清掉待删清单');
  } finally {
    try { unlink.mock.restore(); } catch { /* already restored */ }
  }
});

test('cleanup without new entries keeps an existing pending journal', t => {
  const store = createFixture(t);
  const journalPath = path.join(store.imageMonitorDir, '.cleanup-pending.json');
  const pendingFile = path.join(store.memeDir, 'pending.png');
  fs.mkdirSync(store.memeDir, { recursive: true });
  fs.writeFileSync(pendingFile, 'pending');
  fs.writeFileSync(journalPath, JSON.stringify({ paths: [pendingFile] }), 'utf8');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({}),
  });
  const realUnlink = fs.unlinkSync;
  const unlink = t.mock.method(fs, 'unlinkSync', target => {
    if (path.resolve(String(target)) === path.resolve(pendingFile)) {
      throw Object.assign(new Error('fixture unlink failure'), { code: 'EACCES' });
    }
    return realUnlink.call(fs, target);
  });
  try {
    // 没有可清理记录时也不能覆盖/删除已有的待删清单。
    consoleApi.cleanupNonMemePayload();
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(fs.existsSync(pendingFile), true);
  } finally {
    unlink.mock.restore();
  }
});

test('stable entryId survives cleanup rewrites and detail lookup', t => {
  const store = createFixture(t);
  fs.writeFileSync(store.reviewLogFile, [
    JSON.stringify({ entryId: 'stable-id', isMeme: true, hash: 'a' }),
    JSON.stringify({ entryId: 'removed-id', isMeme: false, hash: 'b' }),
  ].join('\n') + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({}),
  });
  consoleApi.cleanupNonMemePayload();
  const payload = consoleApi.buildLogPayload({ type: 'review' });
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].id, 'stable-id');
  assert.equal(consoleApi.findLogEntry('review', 'stable-id').id, 'stable-id');
});

test('cleanup rewrites the full log instead of the bounded display window', t => {
  const store = createFixture(t);
  const entries = Array.from({ length: 20001 }, (_, index) => ({
    entryId: `entry-${index}`,
    isMeme: index !== 20000,
    hash: `hash-${index}`,
  }));
  fs.writeFileSync(store.reviewLogFile, `${entries.map(item => JSON.stringify(item)).join('\n')}\n`);
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({}),
  });
  const result = consoleApi.cleanupNonMemePayload();
  assert.equal(result.scannedReviewRecords, entries.length, '必须完整扫描整份日志');
  const kept = fs.readFileSync(store.reviewLogFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(kept.length, 20000);
  assert.equal(kept[0].entryId, 'entry-0', '不得丢失读取窗口之外的旧记录');
});

test('cleanup keeps a review image still referenced by a surviving record', t => {
  const store = createFixture(t);
  const reviewDir = path.join(store.imageMonitorDir, 'reviews', '2024-01-01', 'group');
  fs.mkdirSync(reviewDir, { recursive: true });
  const imageFile = path.join(reviewDir, 'shared.png');
  fs.writeFileSync(imageFile, 'synthetic image bytes');
  fs.writeFileSync(store.reviewLogFile, [
    JSON.stringify({ entryId: 'non-meme', hash: 'shared', isMeme: false, reviewFilePath: imageFile }),
    JSON.stringify({ entryId: 'meme', hash: 'shared', isMeme: true, reviewFilePath: imageFile }),
  ].join('\n') + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({}),
  });
  const result = consoleApi.cleanupNonMemePayload();
  assert.equal(result.deletedFiles, 0);
  assert.equal(fs.existsSync(imageFile), true, '保留记录仍引用的图片不得删除');
  assert.equal(result.skippedFiles >= 1, true);
  const remaining = fs.readFileSync(store.reviewLogFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(remaining.map(item => item.entryId), ['meme']);
});

test('cleanup treats Windows paths case-insensitively when preserving shared images', { skip: process.platform !== 'win32' }, t => {
  const store = createFixture(t);
  const reviewDir = path.join(store.imageMonitorDir, 'reviews', '2024-01-01', 'group');
  fs.mkdirSync(reviewDir, { recursive: true });
  const imageFile = path.join(reviewDir, 'shared.png');
  fs.writeFileSync(imageFile, 'synthetic image bytes');
  const differentlyCasedPath = path.join(reviewDir, 'SHARED.PNG');
  fs.writeFileSync(store.reviewLogFile, [
    JSON.stringify({ entryId: 'non-meme', hash: 'shared', isMeme: false, reviewFilePath: differentlyCasedPath }),
    JSON.stringify({ entryId: 'meme', hash: 'shared', isMeme: true, reviewFilePath: imageFile }),
  ].join('\n') + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({}),
  });
  const result = consoleApi.cleanupNonMemePayload();
  assert.equal(result.deletedFiles, 0);
  assert.equal(fs.existsSync(imageFile), true, '同一文件的不同大小写引用也必须视为同一个文件');
});

test('unmatched meme cleanup removes legacy memeFilePath files', t => {
  const store = createFixture(t);
  fs.mkdirSync(store.memeDir, { recursive: true });
  const imageFile = path.join(store.memeDir, 'legacy.png');
  fs.writeFileSync(imageFile, 'synthetic meme bytes');
  fs.writeFileSync(store.memeIndexFile, JSON.stringify({
    hash: 'legacy-hash',
    character: 'blocked',
    emotion: 'happy',
    memeFilePath: imageFile,
  }) + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({ saveMemeCharacters: ['allowed'] }),
  });
  const result = consoleApi.cleanupUnmatchedMemePayload();
  assert.equal(result.removedMemeRecords, 1);
  assert.equal(result.deletedFiles, 1);
  assert.equal(fs.existsSync(imageFile), false);
  assert.equal(fs.existsSync(path.join(store.imageMonitorDir, '.cleanup-pending.json')), false);
});

test('unmatched meme cleanup keeps a file still referenced by a matching record', t => {
  const store = createFixture(t);
  fs.mkdirSync(store.memeDir, { recursive: true });
  const imageFile = path.join(store.memeDir, 'shared-meme.png');
  fs.writeFileSync(imageFile, 'synthetic meme bytes');
  fs.writeFileSync(store.memeIndexFile, [
    JSON.stringify({ hash: 'kept', character: 'allowed', emotion: 'happy', filePath: imageFile }),
    JSON.stringify({ hash: 'removed', character: 'blocked', emotion: 'happy', filePath: imageFile }),
  ].join('\n') + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({ saveMemeCharacters: ['allowed'] }),
  });
  const result = consoleApi.cleanupUnmatchedMemePayload();
  assert.equal(result.removedMemeRecords, 1);
  assert.equal(result.deletedFiles, 0);
  assert.equal(fs.existsSync(imageFile), true);
});

test('unmatched meme cleanup retries failed deletions despite review log references', t => {
  const store = createFixture(t);
  fs.mkdirSync(store.memeDir, { recursive: true });
  const imageFile = path.join(store.memeDir, 'retry-meme.png');
  fs.writeFileSync(imageFile, 'synthetic meme bytes');
  fs.writeFileSync(store.memeIndexFile, JSON.stringify({
    hash: 'retry-hash',
    character: 'blocked',
    emotion: 'happy',
    filePath: imageFile,
  }) + '\n');
  // 审核日志会长期保留 memeFilePath 引用；重试不能因此永远放弃删除。
  fs.writeFileSync(store.reviewLogFile, JSON.stringify({
    entryId: 'review-entry',
    hash: 'retry-hash',
    isMeme: true,
    memeFilePath: imageFile,
  }) + '\n');
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({ saveMemeCharacters: ['allowed'] }),
  });
  const realUnlink = fs.unlinkSync;
  const unlink = t.mock.method(fs, 'unlinkSync', target => {
    if (path.resolve(String(target)) === path.resolve(imageFile)) {
      throw Object.assign(new Error('fixture unlink failure'), { code: 'EACCES' });
    }
    return realUnlink.call(fs, target);
  });
  try {
    consoleApi.cleanupUnmatchedMemePayload();
    assert.equal(fs.existsSync(imageFile), true);
    assert.equal(fs.existsSync(path.join(store.imageMonitorDir, '.cleanup-pending.json')), true);
  } finally {
    unlink.mock.restore();
  }
  consoleApi.cleanupUnmatchedMemePayload();
  assert.equal(fs.existsSync(imageFile), false, '恢复后必须重试删除表情包文件');
  assert.equal(fs.existsSync(path.join(store.imageMonitorDir, '.cleanup-pending.json')), false);
});

test('cleanup fails closed when a log line is invalid', t => {
  const store = createFixture(t);
  const malformed = '{"isMeme":false,"hash":"a"}\n{not-valid-json}\n';
  fs.writeFileSync(store.reviewLogFile, malformed);
  const consoleApi = createImageMonitorConsole({
    imageMonitorDir: store.imageMonitorDir,
    reviewLogFile: store.reviewLogFile,
    memeIndexFile: store.memeIndexFile,
    memeDir: store.memeDir,
    getImageMonitorConfig: () => ({}),
  });
  assert.throws(
    () => consoleApi.cleanupNonMemePayload(),
    error => error?.code === 'IMAGE_MONITOR_CLEANUP_LOG_READ_FAILED' && error?.statusCode === 500,
  );
  assert.equal(fs.readFileSync(store.reviewLogFile, 'utf8'), malformed, '读取失败时不得覆盖原日志');
});
