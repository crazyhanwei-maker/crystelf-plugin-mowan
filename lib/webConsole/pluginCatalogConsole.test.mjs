import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPluginCatalogConsole } from './pluginCatalogConsole.js';

const indexUrl = 'https://catalog-fixture.invalid/Function-Plugin.md';

async function createCatalog(t, fetchText) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crystelf-plugin-catalog-test-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  return createPluginCatalogConsole({
    fetchText,
    indexUrl,
    catalogFile: path.join(dataDir, 'missing-plugin-catalog.json'),
    taskStoreFile: path.join(dataDir, 'plugin-install-tasks.json'),
  });
}

function assertCatalogContract(payload) {
  assert.equal(payload.success, true);
  assert.equal(Number.isNaN(Date.parse(payload.generatedAt)), false);
  assert.ok(Array.isArray(payload.categories));
  assert.ok(Array.isArray(payload.items));
  assert.equal(payload.summary.total, payload.items.length);
  assert.equal(payload.summary.categories, payload.categories.length);
  assert.deepEqual(
    [...new Set(payload.items.map(item => item.category || '未分类'))].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    payload.categories,
  );
}

test('plugin catalog only accepts allowlisted public Git repositories', async t => {
  const markdown = [
    '# 安全测试',
    '- [普通说明](https://example.com/not-a-git-repo) 不应成为插件条目',
    '- [内网仓库](http://127.0.0.1:8080/private.git) 不应成为插件条目',
    '- [明文仓库](http://gitee.com/catalog-fixture/plain-http.git) 不应成为插件条目',
    '- [合法仓库](https://gitee.com/catalog-fixture/safe-plugin.git) 允许的目录项',
  ].join('\n');
  const catalog = await createCatalog(t, async () => markdown);

  await catalog.refreshRemoteCatalog();
  const payload = catalog.buildPayload();

  assertCatalogContract(payload);
  assert.equal(payload.sourceState.remoteLoaded, true);
  assert.ok(payload.items.some(item => item.name === '合法仓库'));
  assert.ok(!payload.items.some(item => item.name === '普通说明'));
  assert.ok(!payload.items.some(item => item.name === '内网仓库'));
  assert.ok(!payload.items.some(item => item.name === '明文仓库'), 'HTTP 仓库地址必须被拒绝');
  assert.ok(!payload.items.some(item => String(item.repo).includes('127.0.0.1')));
});

test('plugin catalog falls back to built-in entries when the remote index fails', async t => {
  const catalog = await createCatalog(t, async (url) => {
    assert.equal(url, indexUrl);
    throw new Error('fake remote index unavailable');
  });

  await catalog.refreshRemoteCatalog();
  const payload = catalog.buildPayload();

  assertCatalogContract(payload);
  assert.equal(payload.sourceState.remoteLoaded, false);
  assert.equal(payload.sourceState.remoteCount, 0);
  assert.match(payload.sourceState.remoteError, /fake remote index unavailable/);
  assert.ok(payload.items.length > 0);
  assert.ok(payload.items.some(item => item.id === 'yunzai-blacklist-plugin'));
  assert.ok(payload.items.some(item => item.id === 'voicevox-plugin'));
});

test('plugin catalog merges remote entries, deduplicates repositories, and summarizes categories', async t => {
  const markdown = [
    '# 群聊分析',
    '- [远程群洞察](https://gitee.com/huifeidemangguo/group-insight.git) 远程目录中的同仓库条目',
    '- [重复远程群洞察](https://gitee.com/huifeidemangguo/group-insight.git) 不应重复出现',
    '# 娱乐互动',
    '- [远程娱乐插件](https://gitee.com/catalog-fixture/remote-fun.git) 远程新增插件',
  ].join('\n');
  const catalog = await createCatalog(t, async (url) => {
    assert.equal(url, indexUrl);
    return markdown;
  });

  await catalog.refreshRemoteCatalog();
  const payload = catalog.buildPayload();

  assertCatalogContract(payload);
  assert.equal(payload.sourceState.remoteLoaded, true);
  assert.equal(payload.sourceState.remoteCount, 3);
  assert.equal(payload.sourceState.remoteError, '');
  assert.equal(
    payload.items.filter(item => item.repo === 'https://gitee.com/huifeidemangguo/group-insight.git').length,
    1,
  );
  assert.ok(payload.items.some(item => item.name === '远程群洞察'));
  assert.ok(payload.items.some(item => item.name === '远程娱乐插件'));
  assert.ok(!payload.items.some(item => item.name === '重复远程群洞察'));
  assert.equal(payload.summary.total, payload.items.length);
  assert.equal(payload.summary.installable, payload.items.filter(item => item.installState.supported).length);
});
