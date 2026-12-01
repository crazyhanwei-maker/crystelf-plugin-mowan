import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildZipArchive, extractZipArchive, FILE_ARCHIVE_DEFAULT_LIMITS } from './fileArchive.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

const TEST_CRC32_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value;
  }
  return table;
})();

function testCrc32(buffer) {
  let value = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    value = TEST_CRC32_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ -1) >>> 0;
}

// 手工构造 stored ZIP：用于制造 buildZipArchive 不会产生的畸形条目组合。
function writeStoredZip(archivePath, entries) {
  const chunks = [];
  const centralBlocks = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data);
    const crc = testCrc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    chunks.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralBlocks.push(central);
    offset += local.length + data.length;
  }
  const centralOffset = offset;
  const central = Buffer.concat(centralBlocks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  fs.writeFileSync(archivePath, Buffer.concat([...chunks, central, eocd]));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

// 定位第一个“文件”条目的本地文件头和中央目录项，按需篡改声明大小。
// 目录条目的尺寸在解压时被忽略，必须跳过，否则测试打不到真正的内容条目。
function patchFirstEntrySizes(archivePath, { compressedSize, uncompressedSize } = {}) {
  const buffer = fs.readFileSync(archivePath);
  const eocdOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdOffset >= 0, '应存在目录结束标记');
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(buffer.readUInt32LE(centralOffset), 0x02014b50, '中央目录项签名应正确');
    const nameLength = buffer.readUInt16LE(centralOffset + 28);
    const extraLength = buffer.readUInt16LE(centralOffset + 30);
    const commentLength = buffer.readUInt16LE(centralOffset + 32);
    const localOffset = buffer.readUInt32LE(centralOffset + 42);
    const name = buffer.subarray(centralOffset + 46, centralOffset + 46 + nameLength).toString('utf8');
    if (!name.endsWith('/')) {
      assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, '本地文件头签名应正确');
      if (typeof compressedSize === 'number') {
        buffer.writeUInt32LE(compressedSize, localOffset + 18);
        buffer.writeUInt32LE(compressedSize, centralOffset + 20);
      }
      if (typeof uncompressedSize === 'number') {
        buffer.writeUInt32LE(uncompressedSize, localOffset + 22);
        buffer.writeUInt32LE(uncompressedSize, centralOffset + 24);
      }
      fs.writeFileSync(archivePath, buffer);
      return;
    }
    centralOffset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error('归档中没有文件条目');
}

test('buildZipArchive/extractZipArchive 往返保留文件和目录', () => {
  const root = makeTempDir('crystelf-zip-roundtrip');
  const sourceDir = path.join(root, 'source');
  const nestedDir = path.join(sourceDir, 'nested');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'archive.zip');
  writeFile(path.join(sourceDir, 'hello.txt'), 'hello world');
  writeFile(path.join(nestedDir, 'zero.bin'), Buffer.alloc(64 * 1024));
  fs.mkdirSync(outputDir, { recursive: true });

  const built = buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
    shouldSkipSegment: () => false,
  });
  assert.equal(built.fileCount, 2);
  assert.equal(built.dirCount, 2);

  const extracted = extractZipArchive({ archivePath, outputDir });
  assert.equal(extracted.fileCount, 2);
  assert.equal(fs.readFileSync(path.join(outputDir, 'source', 'hello.txt'), 'utf8'), 'hello world');
  assert.equal(fs.statSync(path.join(outputDir, 'source', 'nested', 'zero.bin')).size, 64 * 1024);
});

test('buildZipArchive 不覆盖已存在的输出文件', () => {
  const root = makeTempDir('crystelf-zip-no-overwrite');
  const sourceDir = path.join(root, 'source');
  const archivePath = path.join(root, 'archive.zip');
  writeFile(path.join(sourceDir, 'a.txt'), 'a');
  writeFile(archivePath, 'existing');

  assert.throws(
    () => buildZipArchive({
      sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
      outputPath: archivePath,
    }),
    error => error?.code === 'EEXIST',
  );
  assert.equal(fs.readFileSync(archivePath, 'utf8'), 'existing');
});

test('extractZipArchive 拒绝声明大小被改小的 deflate 炸弹', () => {
  const root = makeTempDir('crystelf-zip-bomb');
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'bomb.zip');
  // 高度可压缩的大文件：声明大小被改成 10 时，旧实现会解压出完整 4MB。
  writeFile(path.join(sourceDir, 'bomb.bin'), Buffer.alloc(4 * 1024 * 1024));
  fs.mkdirSync(outputDir, { recursive: true });
  buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
  });
  patchFirstEntrySizes(archivePath, { uncompressedSize: 10 });

  const extracted = extractZipArchive({
    archivePath,
    outputDir,
    limits: { maxExtractTotalBytes: 512 * 1024 * 1024 },
  });

  assert.equal(extracted.fileCount, 0);
  assert.equal(fs.existsSync(path.join(outputDir, 'source', 'bomb.bin')), false);
  assert.ok(extracted.skipped.some(item => /声明/.test(item.reason)), '应报告声明大小不符');
});

test('extractZipArchive 拒绝存储模式下实际数据大于声明大小', () => {
  const root = makeTempDir('crystelf-zip-stored-bomb');
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'stored.zip');
  // 不可压缩内容确保使用 stored 模式（method=0）。
  writeFile(path.join(sourceDir, 'random.bin'), randomBytes(4096));
  fs.mkdirSync(outputDir, { recursive: true });
  buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
  });
  patchFirstEntrySizes(archivePath, { uncompressedSize: 10 });

  const extracted = extractZipArchive({
    archivePath,
    outputDir,
    limits: { maxExtractTotalBytes: 512 * 1024 * 1024 },
  });

  assert.equal(extracted.fileCount, 0);
  assert.equal(fs.existsSync(path.join(outputDir, 'source', 'random.bin')), false);
});

test('buildZipArchive 在输出超过 maxArchiveBytes 时删除半成品', () => {
  const root = makeTempDir('crystelf-zip-output-limit');
  const sourceDir = path.join(root, 'source');
  const archivePath = path.join(root, 'too-large.zip');
  writeFile(path.join(sourceDir, 'payload.bin'), randomBytes(4096));

  assert.throws(
    () => buildZipArchive({
      sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
      outputPath: archivePath,
      limits: { maxArchiveBytes: 128, maxSourceFileBytes: 1024 * 1024, maxSourceTotalBytes: 1024 * 1024 },
    }),
    error => error?.code === 'FILE_ARCHIVE_OUTPUT_TOO_LARGE',
  );
  assert.equal(fs.existsSync(archivePath), false, '超限失败后不得留下半成品');
});

test('extractZipArchive 不跟随解压目录内的父目录符号链接', t => {
  const root = makeTempDir('crystelf-zip-symlink-parent');
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const outsideDir = path.join(root, 'outside');
  const archivePath = path.join(root, 'archive.zip');
  writeFile(path.join(sourceDir, 'pwn.txt'), 'synthetic');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  try {
    fs.symlinkSync(outsideDir, path.join(outputDir, 'source'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.diagnostic(`当前环境无法创建目录符号链接，跳过断言：${error.message}`);
    return;
  }
  buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
  });

  const extracted = extractZipArchive({ archivePath, outputDir });
  assert.equal(extracted.fileCount, 0);
  assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false, '不得写到符号链接目标');
  assert.ok(extracted.skipped.some(item => /符号链接/.test(item.reason)));
});

test('extractZipArchive 在条目数超限时直接拒绝', () => {
  const root = makeTempDir('crystelf-zip-entry-limit');
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'many.zip');
  writeFile(path.join(sourceDir, 'a.txt'), 'a');
  writeFile(path.join(sourceDir, 'b.txt'), 'b');
  fs.mkdirSync(outputDir, { recursive: true });
  buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
  });

  assert.throws(
    () => extractZipArchive({ archivePath, outputDir, limits: { maxEntries: 1 } }),
    error => /条目数超出上限/.test(error.message),
  );
});

test('extractZipArchive 跳过已存在的目标文件而不覆盖', () => {
  const root = makeTempDir('crystelf-zip-existing');
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'archive.zip');
  writeFile(path.join(sourceDir, 'keep.txt'), 'new-content');
  fs.mkdirSync(outputDir, { recursive: true });
  writeFile(path.join(outputDir, 'source', 'keep.txt'), 'old-content');
  buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
  });

  const extracted = extractZipArchive({ archivePath, outputDir });
  assert.equal(extracted.fileCount, 0);
  assert.equal(fs.readFileSync(path.join(outputDir, 'source', 'keep.txt'), 'utf8'), 'old-content');
  assert.ok(extracted.skipped.some(item => /已存在/.test(item.reason)));
});

test('extractZipArchive 将“文件后跟同名子路径”的冲突条目作为跳过处理', () => {
  const root = makeTempDir('crystelf-zip-parent-conflict');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'conflict.zip');
  fs.mkdirSync(outputDir, { recursive: true });
  writeStoredZip(archivePath, [
    { name: 'a', data: 'file-content' },
    { name: 'a/b.txt', data: 'child-content' },
  ]);

  const extracted = extractZipArchive({ archivePath, outputDir });
  assert.equal(extracted.fileCount, 1);
  assert.equal(fs.readFileSync(path.join(outputDir, 'a'), 'utf8'), 'file-content');
  assert.equal(fs.existsSync(path.join(outputDir, 'a', 'b.txt')), false);
  assert.ok(extracted.skipped.some(item => /冲突/.test(item.reason)), '应跳过冲突条目而不是中止整个解压');
});

test('extractZipArchive 允许合法文件名中的 .. 子串，但仍拒绝 .. 路径段', () => {
  const root = makeTempDir('crystelf-zip-dotdot-name');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'names.zip');
  fs.mkdirSync(outputDir, { recursive: true });
  writeStoredZip(archivePath, [
    { name: 'release..zip', data: 'release' },
    { name: '../escape.txt', data: 'escape' },
  ]);

  const extracted = extractZipArchive({ archivePath, outputDir });
  assert.equal(extracted.fileCount, 1);
  assert.equal(fs.readFileSync(path.join(outputDir, 'release..zip'), 'utf8'), 'release');
  assert.equal(fs.existsSync(path.join(root, 'escape.txt')), false);
  assert.ok(extracted.skipped.some(item => /不安全/.test(item.reason)));
});

test('buildZipArchive 对隐藏项也执行扫描预算', () => {
  const root = makeTempDir('crystelf-zip-hidden-scan');
  const sourceDir = path.join(root, 'source');
  const archivePath = path.join(root, 'hidden.zip');
  for (let index = 0; index < 20; index += 1) {
    writeFile(path.join(sourceDir, `.hidden-${index}`), 'x');
  }
  writeFile(path.join(sourceDir, 'visible.txt'), 'visible');

  const built = buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
    limits: { maxEntries: 3, maxScanEntries: 3 },
  });
  assert.ok(
    built.skipped.some(item => /扫描条目超出上限/.test(item.reason)),
    '隐藏项必须消耗扫描预算',
  );
});

test('extractZipArchive 限制单个条目的解压大小', () => {
  const root = makeTempDir('crystelf-zip-entry-size');
  const sourceDir = path.join(root, 'source');
  const outputDir = path.join(root, 'output');
  const archivePath = path.join(root, 'archive.zip');
  writeFile(path.join(sourceDir, 'large.bin'), Buffer.alloc(2 * 1024 * 1024));
  fs.mkdirSync(outputDir, { recursive: true });
  buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
  });

  const extracted = extractZipArchive({ archivePath, outputDir, limits: { maxExtractFileBytes: 1024 } });
  assert.equal(extracted.fileCount, 0);
  assert.equal(fs.existsSync(path.join(outputDir, 'source', 'large.bin')), false);
  assert.ok(extracted.skipped.some(item => /单文件/.test(item.reason)));
});

test('默认 ZIP 上限保持输出/源内容/解压边界一致', () => {
  assert.ok(
    FILE_ARCHIVE_DEFAULT_LIMITS.maxArchiveBytes > FILE_ARCHIVE_DEFAULT_LIMITS.maxSourceTotalBytes,
    '归档上限必须包含 ZIP header 开销',
  );
  assert.ok(
    FILE_ARCHIVE_DEFAULT_LIMITS.maxExtractFileBytes <= FILE_ARCHIVE_DEFAULT_LIMITS.maxExtractTotalBytes,
    '单条目解压上限不能超过总上限',
  );
});

test('buildZipArchive 支持私有输出权限', { skip: process.platform === 'win32' }, () => {
  const root = makeTempDir('crystelf-zip-output-mode');
  const sourceDir = path.join(root, 'source');
  const archivePath = path.join(root, 'private.zip');
  writeFile(path.join(sourceDir, 'a.txt'), 'a');
  buildZipArchive({
    sources: [{ absolutePath: sourceDir, archiveName: 'source' }],
    outputPath: archivePath,
    outputMode: 0o600,
  });
  assert.equal(fs.statSync(archivePath).mode & 0o777, 0o600);
});
