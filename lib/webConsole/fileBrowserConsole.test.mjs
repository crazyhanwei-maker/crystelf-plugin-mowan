import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileBrowserConsole } from './fileBrowserConsole.js';

function createFixture(t, extraOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-file-browser-'));
  const docsDir = path.join(root, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const consoleApi = createFileBrowserConsole({
    rootDir: root,
    // 临时目录本身可能位于名为 Temp 的父目录下，这里只关闭默认黑名单，
    // 上传文件名仍由 isUnsafeNewEntryName 独立校验。
    blockedNames: new Set(),
    ...extraOptions,
  });
  return { root, docsDir, consoleApi };
}

test('upload rejects path separators, control chars and Windows device names', t => {
  const { docsDir, consoleApi } = createFixture(t);
  for (const name of ['../escape.txt', 'nested/escape.txt', 'bad\u0000name.txt', 'trailing.']) {
    assert.throws(
      () => consoleApi.uploadFile({ dir: docsDir, name, data: Buffer.from('x') }),
      error => error?.code === 'FILE_BROWSER_UPLOAD_NAME_INVALID',
      name,
    );
  }
  if (process.platform === 'win32') {
    for (const name of ['CON', 'NUL.txt', 'aux.log', 'bad:name.txt']) {
      assert.throws(
        () => consoleApi.uploadFile({ dir: docsDir, name, data: Buffer.from('x') }),
        error => error?.code === 'FILE_BROWSER_UPLOAD_NAME_INVALID',
        name,
      );
    }
  }
});

test('create, upload and save never overwrite by accident and leave no temp files', t => {
  const { docsDir, consoleApi } = createFixture(t);
  const notePath = path.join(docsDir, 'note.txt');

  const created = consoleApi.createFile({ path: notePath, content: 'first' });
  assert.equal(created.file.content === undefined, true);
  assert.throws(
    () => consoleApi.createFile({ path: notePath, content: 'second' }),
    error => error?.code === 'FILE_BROWSER_TARGET_EXISTS',
  );

  const uploaded = consoleApi.uploadFile({ dir: docsDir, name: 'upload.txt', data: Buffer.from('upload') });
  assert.equal(uploaded.file.size, 6);
  assert.throws(
    () => consoleApi.uploadFile({ dir: docsDir, name: 'upload.txt', data: Buffer.from('again') }),
    error => error?.code === 'FILE_BROWSER_TARGET_EXISTS',
  );

  const saved = consoleApi.writeFile({ path: notePath, content: 'updated' });
  assert.equal(saved.file.size, 7);
  assert.equal(fs.readFileSync(notePath, 'utf8'), 'updated');
  assert.deepEqual(
    fs.readdirSync(docsDir).filter(name => name.endsWith('.tmp')),
    [],
    '原子写入失败或成功后都不得留下临时文件',
  );
  assert.deepEqual(
    fs.readdirSync(docsDir).filter(name => name.endsWith('.lock')),
    [],
    '保存锁必须在成功或失败后释放',
  );
});

test('create and rename reject Windows reserved target names', { skip: process.platform !== 'win32' }, t => {
  const { docsDir, consoleApi } = createFixture(t);
  consoleApi.createFile({ path: path.join(docsDir, 'source.txt'), content: 'source' });

  assert.throws(
    () => consoleApi.createFile({ path: path.join(docsDir, 'CON.txt'), content: 'x' }),
    error => error?.code === 'FILE_BROWSER_TARGET_NAME_INVALID',
  );
  assert.throws(
    () => consoleApi.createDirectory({ path: path.join(docsDir, 'NUL') }),
    error => error?.code === 'FILE_BROWSER_TARGET_NAME_INVALID',
  );
  assert.throws(
    () => consoleApi.renameNode({
      sourcePath: path.join(docsDir, 'source.txt'),
      targetPath: path.join(docsDir, 'aux.txt'),
    }),
    error => error?.code === 'FILE_BROWSER_TARGET_NAME_INVALID',
  );
});

test('write conflict does not read a changed file larger than the compare limit', t => {
  const { docsDir, consoleApi } = createFixture(t);
  const logPath = path.join(docsDir, 'large.log');
  fs.writeFileSync(logPath, 'x'.repeat(3 * 1024 * 1024), 'utf8');
  const staleMtimeMs = fs.statSync(logPath).mtimeMs - 10_000;

  assert.throws(
    () => consoleApi.writeFile({
      path: logPath,
      content: 'replacement',
      expectedMtimeMs: staleMtimeMs,
    }),
    error => error?.code === 'FILE_BROWSER_WRITE_CONFLICT'
      && error?.details?.conflict?.truncated === true,
  );
  assert.equal(fs.readFileSync(logPath, 'utf8').length, 3 * 1024 * 1024);
});

test('rename refuses to overwrite an existing target', t => {  const { docsDir, consoleApi } = createFixture(t);
  const sourcePath = path.join(docsDir, 'a.txt');
  const existingPath = path.join(docsDir, 'b.txt');
  const targetPath = path.join(docsDir, 'c.txt');
  consoleApi.createFile({ path: sourcePath, content: 'a' });
  consoleApi.createFile({ path: existingPath, content: 'b' });

  assert.throws(
    () => consoleApi.renameNode({ sourcePath, targetPath: existingPath }),
    error => error?.code === 'FILE_BROWSER_TARGET_EXISTS',
  );
  assert.equal(fs.readFileSync(sourcePath, 'utf8'), 'a');
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'b');

  const renamed = consoleApi.renameNode({ sourcePath, targetPath });
  assert.equal(renamed.node.path.endsWith('/docs/c.txt'), true);
  assert.equal(fs.existsSync(sourcePath), false);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), 'a');
});

test('directory rename reserves the target exclusively and never merges into an existing directory', t => {
  const { docsDir, consoleApi } = createFixture(t);
  const sourcePath = path.join(docsDir, 'source-dir');
  const existingPath = path.join(docsDir, 'target-dir');
  const targetPath = path.join(docsDir, 'new-dir');
  consoleApi.createDirectory({ path: sourcePath });
  consoleApi.createDirectory({ path: existingPath });
  consoleApi.createFile({ path: path.join(sourcePath, 'inside.txt'), content: 'x' });

  assert.throws(
    () => consoleApi.renameNode({ sourcePath, targetPath: existingPath }),
    error => error?.code === 'FILE_BROWSER_TARGET_EXISTS',
  );
  assert.equal(fs.existsSync(sourcePath), true);
  assert.equal(fs.existsSync(path.join(existingPath, 'inside.txt')), false);

  const renamed = consoleApi.renameNode({ sourcePath, targetPath });
  assert.equal(renamed.node.type, 'directory');
  assert.equal(fs.existsSync(targetPath), true);
  assert.equal(fs.readFileSync(path.join(targetPath, 'inside.txt'), 'utf8'), 'x');
  assert.equal(fs.existsSync(sourcePath), false);
});

test('directory tree scanning has a total budget for blocked entries', t => {
  const { docsDir, consoleApi } = createFixture(t, { maxDirectoryScanEntries: 5 });
  for (let index = 0; index < 12; index += 1) {
    fs.writeFileSync(path.join(docsDir, `.hidden-${index}`), 'x');
  }
  fs.writeFileSync(path.join(docsDir, 'visible.txt'), 'x');

  const tree = consoleApi.buildTreePayload(docsDir);
  assert.equal(tree.truncated, true);
  assert.ok(tree.scannedEntries <= 6, `扫描条目数应受预算限制，实际 ${tree.scannedEntries}`);
});

test('batch download archive is created with private permissions', { skip: process.platform === 'win32' }, async t => {
  const { docsDir, consoleApi } = createFixture(t);
  consoleApi.createFile({ path: path.join(docsDir, 'private.txt'), content: 'synthetic' });

  const archive = await consoleApi.buildBatchDownloadArchive({ paths: [path.join(docsDir, 'private.txt')] });
  t.after(() => fs.rmSync(archive.absolutePath, { force: true }));
  assert.equal(fs.statSync(archive.absolutePath).mode & 0o777, 0o600);
});

test('active write lock blocks concurrent saves and a stale lock is reclaimed', t => {
  const { docsDir, consoleApi } = createFixture(t);
  const notePath = path.join(docsDir, 'locked.txt');
  consoleApi.createFile({ path: notePath, content: 'v1' });
  const lockTarget = process.platform === 'win32'
    ? path.join(fs.realpathSync.native(docsDir).toLowerCase(), 'locked.txt')
    : path.join(fs.realpathSync.native(docsDir), 'locked.txt');
  const lockName = `.crystelf-write-${createHash('sha1').update(lockTarget).digest('hex').slice(0, 12)}.lock`;
  const lockPath = path.join(docsDir, lockName);
  fs.writeFileSync(lockPath, 'other-process', 'utf8');

  assert.throws(
    () => consoleApi.writeFile({ path: notePath, content: 'v2' }),
    error => error?.code === 'FILE_BROWSER_WRITE_BUSY',
  );
  assert.equal(fs.readFileSync(notePath, 'utf8'), 'v1', '持锁期间不得覆盖文件');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'other-process', '不得删除他人持有的锁');

  const staleTime = new Date(Date.now() - 2 * 60 * 1000);
  fs.utimesSync(lockPath, staleTime, staleTime);
  const saved = consoleApi.writeFile({ path: notePath, content: 'v3' });
  assert.equal(saved.file.size, 2);
  assert.equal(fs.readFileSync(notePath, 'utf8'), 'v3');
  assert.equal(fs.existsSync(lockPath), false, '过期锁应在成功写入后清理');
});

test('filesystem root keeps a non-empty display name', t => {
  const { root, consoleApi } = createFixture(t);
  const node = consoleApi.buildNodePayload('/').node;
  assert.equal(node.name, path.basename(root) || root);
});

test('chmod cannot target the current directory or filesystem root', t => {
  const { consoleApi } = createFixture(t);
  const rootPaths = ['', '/'];
  if (process.platform === 'win32') rootPaths.push('C:/');
  for (const rootPath of rootPaths) {
    assert.throws(
      () => consoleApi.setNodeMode({ path: rootPath, mode: '700' }),
      error => error?.code === 'FILE_BROWSER_ROOT_CHMOD_FORBIDDEN',
      `root path: ${rootPath}`,
    );
  }
});

test('chmod rejects special permission bits and accepts leading-zero modes', t => {
  const { docsDir, consoleApi } = createFixture(t);
  const filePath = path.join(docsDir, 'mode.txt');
  consoleApi.createFile({ path: filePath, content: 'synthetic' });

  for (const mode of ['4755', '2755', '1777']) {
    assert.throws(
      () => consoleApi.setNodeMode({ path: filePath, mode }),
      error => error?.code === 'FILE_BROWSER_MODE_INVALID',
      mode,
    );
  }
  const result = consoleApi.setNodeMode({ path: filePath, mode: '0644' });
  assert.equal(result.success, true);
});

test('create and copy respect an active write lock', t => {
  const { docsDir, consoleApi } = createFixture(t);
  const lockPathFor = targetPath => {
    const lockTarget = process.platform === 'win32'
      ? path.join(fs.realpathSync.native(docsDir).toLowerCase(), path.basename(targetPath).toLowerCase())
      : path.join(fs.realpathSync.native(docsDir), path.basename(targetPath));
    const lockName = `.crystelf-write-${createHash('sha1').update(lockTarget).digest('hex').slice(0, 12)}.lock`;
    return path.join(docsDir, lockName);
  };

  const createTarget = path.join(docsDir, 'create-locked.txt');
  const createLock = lockPathFor(createTarget);
  fs.writeFileSync(createLock, 'other-process', 'utf8');
  assert.throws(
    () => consoleApi.createFile({ path: createTarget, content: 'x' }),
    error => error?.code === 'FILE_BROWSER_WRITE_BUSY',
  );
  assert.equal(fs.existsSync(createTarget), false);
  fs.unlinkSync(createLock);

  const sourcePath = path.join(docsDir, 'copy-source.txt');
  consoleApi.createFile({ path: sourcePath, content: 'source' });
  const copyTarget = path.join(docsDir, 'copy-locked.txt');
  const copyLock = lockPathFor(copyTarget);
  fs.writeFileSync(copyLock, 'other-process', 'utf8');
  assert.throws(
    () => consoleApi.copyFile({ sourcePath, targetPath: copyTarget }),
    error => error?.code === 'FILE_BROWSER_WRITE_BUSY',
  );
  assert.equal(fs.existsSync(copyTarget), false);
  fs.unlinkSync(copyLock);
});

test('Windows reserved archive names fall back to a safe name', { skip: process.platform !== 'win32' }, async t => {
  const { docsDir, consoleApi } = createFixture(t);
  consoleApi.createFile({ path: path.join(docsDir, 'archive-source.txt'), content: 'synthetic' });

  const result = await consoleApi.compressPaths({
    paths: [path.join(docsDir, 'archive-source.txt')],
    name: 'CON',
  });
  assert.notEqual(result.archive.name.replace(/\.zip$/i, '').toLowerCase(), 'con');
  assert.equal(fs.existsSync(path.join(docsDir, result.archive.name)), true);
});

test('download resolver returns one verified fd for the route stream', t => {
  const { docsDir, consoleApi } = createFixture(t);
  const filePath = path.join(docsDir, 'download.txt');
  consoleApi.createFile({ path: filePath, content: 'download-content' });

  const download = consoleApi.resolveDownload(filePath);
  try {
    assert.ok(download.fd >= 0);
    assert.equal(download.size, 16);
    const buffer = Buffer.alloc(download.size);
    const bytes = fs.readSync(download.fd, buffer, 0, buffer.length, 0);
    assert.equal(bytes, 16);
    assert.equal(buffer.toString('utf8'), 'download-content');
  } finally {
    fs.closeSync(download.fd);
  }
});

test('content search is asynchronous and bounded', async t => {
  const { docsDir, consoleApi } = createFixture(t);
  consoleApi.createFile({ path: path.join(docsDir, 'notes.txt'), content: 'hello world\nsecond hello\n' });

  const pending = consoleApi.searchContent('hello', { path: docsDir });
  assert.equal(typeof pending?.then, 'function', '搜索必须是异步函数，避免阻塞事件循环');
  const result = await pending;

  assert.equal(result.success, true);
  assert.equal(result.results.length, 2);
  assert.equal(result.results.every(item => item.path.toLowerCase().endsWith('/docs/notes.txt')), true);
  assert.equal(result.budgetExhausted, false);
  assert.ok(result.scannedEntries >= 1);
});

test('compress/decompress run through the archive worker', async t => {
  const { docsDir, consoleApi } = createFixture(t);
  const sourcePath = path.join(docsDir, 'worker.txt');
  consoleApi.createFile({ path: sourcePath, content: 'worker archive' });

  const compressed = await consoleApi.compressPaths({ paths: [sourcePath] });
  assert.equal(compressed.success, true);
  assert.match(compressed.archive.name, /\.zip$/i);

  const archivePath = fs.readdirSync(docsDir).find(name => name.endsWith('.zip'));
  assert.ok(archivePath, '应生成压缩包');
  const decompressed = await consoleApi.decompressArchive({ path: path.join(docsDir, archivePath) });
  assert.equal(decompressed.success, true);
  const outputDir = path.join(docsDir, path.basename(decompressed.directory.path));
  assert.equal(fs.existsSync(path.join(outputDir, 'worker.txt')), true);
});
