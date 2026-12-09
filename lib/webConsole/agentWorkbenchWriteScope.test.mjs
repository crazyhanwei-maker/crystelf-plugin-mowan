import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeAgentWorkbenchConfig, getAgentWorkspaceOptions } from './agentWorkbenchConsole.js';

function makeDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 自定义工作区写入授权：后端按工作区 id 白名单校验，这里锁住归一化行为，
// 防止「自定义项永远只读」或「未知 id 能凭空拿到写入权限」两种回归。
test('自定义工作区写入授权：按 id 保留，目录仍存在时才有效', () => {
  const dir = makeDir('crystelf-write-scope-');
  try {
    const id = `custom-${path.basename(dir).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
    const config = normalizeAgentWorkbenchConfig({
      customWorkspaces: [{ id, name: '我的项目', directory: dir }],
      writableWorkspaces: { plugin: true, plugins: false, yunzai: false, [id]: true },
    });

    assert.ok(config.customWorkspaces.some(item => item.id === id), '自定义工作区应保留');
    assert.equal(config.writableWorkspaces[id], true, '已授权的自定义 id 应保留');
    assert.equal(config.writableWorkspaces.plugin, true);
    assert.equal(config.writableWorkspaces.plugins, false);
    assert.equal(config.writableWorkspaces.yunzai, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自定义工作区默认只读：未勾选时授权必须为 false', () => {
  const dir = makeDir('crystelf-write-scope-default-');
  try {
    const config = normalizeAgentWorkbenchConfig({
      customWorkspaces: [{ name: '文档库', directory: dir }],
    });
    const custom = config.customWorkspaces[0];
    assert.ok(custom?.id, '应生成稳定 id');
    assert.equal(config.writableWorkspaces[custom.id], false, '未授权必须为 false，不能缺省成 true');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('未知 id 的写入授权被丢弃：手改配置不能给不存在的目录开权限', () => {
  const config = normalizeAgentWorkbenchConfig({
    customWorkspaces: [],
    writableWorkspaces: { plugin: true, 'custom-deadbeef': true, '../../etc': true },
  });
  assert.deepEqual(
    Object.keys(config.writableWorkspaces).sort(),
    ['plugin', 'plugins', 'yunzai'],
    '没有对应工作区的授权键必须被清掉',
  );
  assert.equal(config.writableWorkspaces['custom-deadbeef'], undefined);
  assert.equal(config.writableWorkspaces['../../etc'], undefined);
});

test('工作区被删除后旧授权自动失效：目录不存在即不出现在列表', () => {
  const dir = makeDir('crystelf-write-scope-gone-');
  const id = `custom-${path.basename(dir).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  fs.rmSync(dir, { recursive: true, force: true });
  const config = normalizeAgentWorkbenchConfig({
    customWorkspaces: [{ id, name: '已删除', directory: dir }],
    writableWorkspaces: { [id]: true },
  });
  assert.equal(config.customWorkspaces.length, 0, '目录不存在的工作区应被过滤');
  assert.equal(config.writableWorkspaces[id], undefined, '对应授权必须一并失效');
});

test('自定义工作区写入授权能被工作区列表消费：选项里的 id 与授权键一致', () => {
  const dir = makeDir('crystelf-write-scope-options-');
  try {
    const config = normalizeAgentWorkbenchConfig({
      customWorkspaces: [{ name: '我的项目', directory: dir }],
      writableWorkspaces: {},
    });
    const custom = config.customWorkspaces[0];
    const options = getAgentWorkspaceOptions({ customWorkspaces: config.customWorkspaces });
    const option = options.find(item => item.id === custom.id);
    assert.ok(option, '工作区选项应包含该自定义项');
    assert.equal(option.custom, true);
    assert.equal(
      Object.prototype.hasOwnProperty.call(config.writableWorkspaces, option.id),
      true,
      '授权表必须覆盖每个自定义工作区 id，门禁查表才不会漏',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('内置三项授权语义不变：plugin 默认开，plugins/yunzai 默认关', () => {
  const empty = normalizeAgentWorkbenchConfig({});
  assert.equal(empty.writableWorkspaces.plugin, true, 'plugin 缺省应为 true（历史语义）');
  assert.equal(empty.writableWorkspaces.plugins, false);
  assert.equal(empty.writableWorkspaces.yunzai, false);

  const explicit = normalizeAgentWorkbenchConfig({
    writableWorkspaces: { plugin: false, plugins: true, yunzai: true },
  });
  assert.equal(explicit.writableWorkspaces.plugin, false);
  assert.equal(explicit.writableWorkspaces.plugins, true);
  assert.equal(explicit.writableWorkspaces.yunzai, true);
});
