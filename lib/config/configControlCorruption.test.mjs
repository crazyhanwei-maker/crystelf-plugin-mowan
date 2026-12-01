import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-config-corruption-'));
const defaultsDir = path.join(dataDir, 'defaults');
fs.mkdirSync(defaultsDir);
fs.writeFileSync(path.join(defaultsDir, 'config.json'), JSON.stringify({
  webConsolePort: 27891,
  webConsoleReadOnly: false,
}), 'utf8');
const previousDataDir = process.env.CRYSTELF_DATA_DIR;
process.env.CRYSTELF_DATA_DIR = dataDir;

const { default: Path } = await import('../../constants/path.js');
Path.defaultConfigPath = defaultsDir;
const { default: ConfigControl } = await import('./configControl.js');
after(() => {
  ConfigControl.closeWatchers();
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.CRYSTELF_DATA_DIR;
  else process.env.CRYSTELF_DATA_DIR = previousDataDir;
});

test('损坏的运行配置会先备份，再按默认值恢复且不再静默覆盖', async () => {
  const configFile = path.join(dataDir, 'config.json');
  fs.writeFileSync(configFile, '{"webConsolePort":', 'utf8');

  await ConfigControl.init();

  const backups = fs.readdirSync(dataDir).filter(name => name.startsWith('config.json.corrupt-'));
  assert.equal(backups.length, 1, '损坏文件必须留下 .corrupt 备份');
  assert.equal(fs.readFileSync(path.join(dataDir, backups[0]), 'utf8'), '{"webConsolePort":');
  assert.equal(ConfigControl.get('config').webConsolePort, 27891);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).webConsolePort, 27891);
});

test('缓存缺键时 set(undefined) 仍会删除磁盘上的同名配置', async () => {
  ConfigControl.closeWatchers();
  const orphanFile = path.join(dataDir, 'orphan.json');
  fs.writeFileSync(orphanFile, '{"synthetic":true}', 'utf8');

  const result = await ConfigControl.set('orphan', undefined);

  assert.equal(result.success, true);
  assert.equal(fs.existsSync(orphanFile), false);
});

test('读取失败且无法备份的配置进入只读保护，后续写入被拒绝', async () => {
  ConfigControl.closeWatchers();
  const configFile = path.join(dataDir, 'config.json');
  fs.rmSync(configFile, { force: true });
  fs.mkdirSync(configFile);

  await ConfigControl.init();
  assert.equal(fs.existsSync(configFile), true);
  assert.equal(fs.lstatSync(configFile).isDirectory(), true);

  await assert.rejects(
    () => ConfigControl.set('config', { webConsolePort: 27892 }),
    error => error?.code === 'CONFIG_FILE_PROTECTED',
  );
  // 保护必须同时覆盖删除：受保护文件是最后的可恢复副本，不能被
  // set(key, undefined) 之类的删除路径 unlink 掉。
  await assert.rejects(
    () => ConfigControl.set('config', undefined),
    error => error?.code === 'CONFIG_FILE_PROTECTED',
  );
  assert.equal(fs.lstatSync(configFile).isDirectory(), true);
});
