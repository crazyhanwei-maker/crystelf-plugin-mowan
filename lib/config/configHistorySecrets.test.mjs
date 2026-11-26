import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const configDir = await mkdtemp(path.join(os.tmpdir(), 'crystelf-config-history-'));
const historyFile = path.join(configDir, 'config-history.jsonl');
after(() => rm(configDir, { recursive: true, force: true }));

// 路径模块加载时会读取默认配置，测试仅提供合成数据。
const defaultConfigFile = fileURLToPath(new URL('../../config/config.json', import.meta.url));
const readFileSync = fs.readFileSync;
const defaultConfigMock = mock.method(fs, 'readFileSync', (file, ...args) => (
  file === defaultConfigFile ? '{}' : readFileSync(file, ...args)
));
const configuredDataDir = process.env.CRYSTELF_DATA_DIR;
process.env.CRYSTELF_DATA_DIR = configDir;
const {
  default: configControl,
  CONFIG_HISTORY_CREDENTIAL_CONFLICT,
  containsMaskedConfigSecret,
  maskConfigHistoryEntry,
  maskConfigSecretSnapshot,
  restoreMaskedConfigSecrets,
  restoreMaskedConfigSecretsWithConflicts,
  isSensitiveConfigKeySegment,
} = await import('./configControl.js').finally(() => {
  defaultConfigMock.mock.restore();
  if (configuredDataDir === undefined) delete process.env.CRYSTELF_DATA_DIR;
  else process.env.CRYSTELF_DATA_DIR = configuredDataDir;
});

test('配置历史快照脱敏 API Key/Token，保留非敏感值与空值', () => {
  const entry = {
    id: 'history-1',
    files: {
      coreConfig: {
        beforeExists: true,
        afterExists: true,
        before: {
          tools: {
            search: {
              apiMode: 'deepseek',
              deepseek: { baseUrl: 'https://api.example.com', apiKey: 'sk-history-plain' },
            },
            agentWorkbench: {
              modelProviders: [
                { name: 'provider-a', baseApi: 'https://a.example.com', apiKey: 'sk-provider-a' },
              ],
              notifyWebhookToken: 'token-plain',
              emptySecret: '',
            },
          },
        },
        after: {
          tools: {
            search: {
              apiMode: 'default',
              deepseek: { baseUrl: 'https://api.example.com', apiKey: 'sk-history-plain' },
            },
          },
        },
      },
    },
    changes: [
      { key: 'coreConfig.tools.search.deepseek.apiKey', before: 'sk-history-plain', after: 'sk-history-plain' },
      { key: 'coreConfig.tools.agentWorkbench.modelProviders.0.apiKey', before: 'sk-provider-a', after: 'sk-provider-a' },
      { key: 'coreConfig.tools.search.apiMode', before: 'deepseek', after: 'default' },
    ],
  };

  const masked = maskConfigHistoryEntry(entry);
  const serialized = JSON.stringify(masked);
  assert.equal(serialized.includes('sk-history-plain'), false);
  assert.equal(serialized.includes('sk-provider-a'), false);
  assert.equal(serialized.includes('token-plain'), false);
  assert.equal(masked.files.coreConfig.before.tools.search.deepseek.apiKey, '******');
  assert.equal(masked.files.coreConfig.before.tools.agentWorkbench.modelProviders[0].apiKey, '******');
  assert.equal(masked.files.coreConfig.before.tools.agentWorkbench.notifyWebhookToken, '******');
  assert.equal(masked.files.coreConfig.before.tools.agentWorkbench.emptySecret, '');
  assert.equal(masked.files.coreConfig.before.tools.search.deepseek.baseUrl, 'https://api.example.com');
  assert.equal(masked.changes[0].before, '******');
  assert.equal(masked.changes[1].after, '******');
  assert.equal(masked.changes[2].before, 'deepseek');
  assert.equal(masked.changes[2].after, 'default');
});

test('回滚恢复历史非敏感值，地址变化时不沿用当前密钥', () => {
  const snapshot = {
    tools: {
      search: {
        apiMode: 'deepseek',
        deepseek: { baseUrl: 'https://old.example.com', apiKey: '******' },
      },
      agentWorkbench: {
        modelProviders: [{ name: 'provider-a', baseApi: 'https://old-a.example.com', apiKey: '******' }],
      },
    },
  };
  const current = {
    tools: {
      search: { apiMode: 'default', deepseek: { baseUrl: 'https://new.example.com', apiKey: 'sk-current' } },
      agentWorkbench: {
        modelProviders: [{ name: 'provider-a', baseApi: 'https://new-a.example.com', apiKey: 'sk-current-a' }],
      },
    },
  };

  const restored = restoreMaskedConfigSecrets(snapshot, current);
  assert.equal(restored.tools.search.apiMode, 'deepseek');
  assert.equal(restored.tools.search.deepseek.baseUrl, 'https://old.example.com');
  assert.equal(Object.hasOwn(restored.tools.search.deepseek, 'apiKey'), false);
  assert.equal(Object.hasOwn(restored.tools.agentWorkbench.modelProviders[0], 'apiKey'), false);
  assert.equal(restored.tools.agentWorkbench.modelProviders[0].baseApi, 'https://old-a.example.com');
});

test('哨兵敏感键没有当前值时直接丢弃，不把 ****** 写回配置', () => {
  const restored = restoreMaskedConfigSecrets({
    ai: { apiKey: '******', baseApi: 'https://old.example.com' },
  }, { ai: { baseApi: 'https://new.example.com' } });
  assert.equal(Object.prototype.hasOwnProperty.call(restored.ai, 'apiKey'), false);
  assert.equal(restored.ai.baseApi, 'https://old.example.com');
});

test('敏感键识别覆盖常见命名，且不会误伤 token 数量字段', () => {
  for (const key of [
    'apiKey', 'api_key', 'accessToken', 'refresh-token', 'password', 'clientSecret', 'privateKey',
    'authorization', 'smtpUser', 'smtpPass', 'username', 'apiKeys', 'tokens', 'secrets',
    'passwords', 'secretKey', 'secretId', 'accessKeyId',
  ]) {
    assert.equal(isSensitiveConfigKeySegment(key), true, key);
  }
  for (const key of ['baseApi', 'model', 'name', 'timeout', 'maxTokens', 'maxOutputTokens', 'dailyTokenLimit', 'userProfile', 'userAgent']) {
    assert.equal(isSensitiveConfigKeySegment(key), false, key);
  }
  assert.equal(maskConfigSecretSnapshot({ apiKey: 'x' }).apiKey, '******');
});

test('当前密钥只保留到未变的有效地址，兼容旧快照空值和明文', () => {
  const baseApi = 'https://provider.example.test/v1';
  for (const apiKey of ['******', '', ' ', null, [], {}, 'synthetic-old-key', undefined]) {
    const restored = restoreMaskedConfigSecrets({ baseApi, apiKey, model: 'previous' }, {
      baseApi, apiKey: 'synthetic-current-key', model: 'current',
    });
    assert.deepEqual(restored, { baseApi, apiKey: 'synthetic-current-key', model: 'previous' });
  }
  for (const address of ['', 'not-a-url', 'https:///provider.example.test', 'mailto:provider@example.test', undefined]) {
    const { apiKey } = restoreMaskedConfigSecrets({ baseApi: address, apiKey: '******' }, {
      baseApi: address, apiKey: 'synthetic-current-key',
    });
    assert.equal(apiKey, undefined, String(address));
  }
  for (const address of ['http://provider.example.test/v1', 'https://provider.example.test/v2', 'https://provider.example.test/v1?route=other']) {
    assert.deepEqual(restoreMaskedConfigSecrets({ baseApi: address, apiKey: '' }, {
      baseApi, apiKey: 'synthetic-current-key',
    }), { baseApi: address, apiKey: '' });
  }
  const apiUrl = 'https://search.example.test/search';
  assert.deepEqual(restoreMaskedConfigSecrets({ apiUrl, markdownStatusUrl: 'https://old.example.test/status', apiKey: '******' }, {
    apiUrl, markdownStatusUrl: 'https://search.example.test/status', apiKey: 'synthetic-current-key',
  }), { apiUrl, markdownStatusUrl: 'https://old.example.test/status' });
});

test('顶层聊天密钥不因图像地址变化被删除，但会报告凭据冲突', () => {
  const baseApi = 'https://main.example.test/v1';
  const imageBaseApi = 'https://images.example.test/v1';
  const current = { baseApi, apiKey: 'synthetic-current-key', imageConfig: { imageMode: 'openai', baseApi: imageBaseApi, apiKey: '' } };
  const snapshot = { ...current, apiKey: '******' };
  assert.deepEqual(restoreMaskedConfigSecrets(snapshot, current), current);

  const conflicting = { ...snapshot, imageConfig: { ...current.imageConfig, baseApi: 'https://old.example.test/v1' } };
  const restored = restoreMaskedConfigSecrets(conflicting, current);
  assert.equal(restored.apiKey, 'synthetic-current-key');
  assert.equal(restored.imageConfig.baseApi, 'https://old.example.test/v1');
  const { conflicts } = restoreMaskedConfigSecretsWithConflicts(conflicting, current);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].code, CONFIG_HISTORY_CREDENTIAL_CONFLICT);

  // jimeng 使用 imageConfig.apiKey，sd-webui 使用 Basic 认证，都不继承顶层聊天密钥，不应误报。
  const jimengCurrent = { baseApi, apiKey: 'synthetic-current-key', imageConfig: { imageMode: 'jimeng', jimengApiUrl: 'https://jm.example.test', apiKey: '' } };
  const jimengSnapshot = { ...jimengCurrent, apiKey: '******', imageConfig: { ...jimengCurrent.imageConfig, jimengApiUrl: 'https://old-jm.example.test' } };
  const jimengRestored = restoreMaskedConfigSecretsWithConflicts(jimengSnapshot, jimengCurrent);
  assert.equal(jimengRestored.conflicts.length, 0);
  assert.equal(jimengRestored.value.apiKey, 'synthetic-current-key');

  const sdCurrent = { baseApi, apiKey: 'synthetic-current-key', imageConfig: { imageMode: 'sd-webui', baseApi: 'https://sd.example.test', username: 'synthetic-user', password: 'synthetic-pass', apiKey: '' } };
  const sdSnapshot = maskConfigSecretSnapshot(sdCurrent);
  const sdRestored = restoreMaskedConfigSecretsWithConflicts(sdSnapshot, sdCurrent);
  assert.equal(sdRestored.conflicts.length, 0);
  assert.deepEqual(sdRestored.value, sdCurrent);
});

test('数组只按两侧唯一的稳定身份匹配，地址相同也不能按位置或猜测配对', () => {
  const baseApi = 'https://providers.example.test/v1';
  const providers = [
    { name: 'alpha', baseApi, apiKey: 'synthetic-alpha' },
    { name: 'beta', baseApi, apiKey: 'synthetic-beta' },
    { id: 12, name: 'renamed', baseApi, apiKey: 'synthetic-id' },
    { name: 'duplicated', baseApi, apiKey: 'synthetic-duplicate-first' },
    { name: 'duplicated', baseApi, apiKey: 'synthetic-duplicate-second' },
    { name: 'repeated-in-history', baseApi, apiKey: 'synthetic-repeated' },
    { baseApi, apiKey: 'synthetic-anonymous' },
  ];
  const snapshot = [
    { name: 'beta', baseApi, apiKey: '' },
    { name: 'alpha', baseApi, apiKey: '******' },
    { id: 12, name: 'original', baseApi, apiKey: null },
    { name: 'duplicated', baseApi, apiKey: '******' },
    { name: 'repeated-in-history', baseApi, apiKey: '' },
    { name: 'repeated-in-history', baseApi, apiKey: '******' },
    { baseApi, apiKey: '******' },
    { name: 'removed', baseApi, apiKey: '******' },
  ];
  assert.deepEqual(restoreMaskedConfigSecrets(snapshot, providers).map(item => item.apiKey), [
    'synthetic-beta', 'synthetic-alpha', 'synthetic-id', undefined, '', undefined, undefined, undefined,
  ]);
});

test('SMTP 账号和密码同时脱敏，仅保留同一有效服务器、端口和 TLS 模式的当前值', () => {
  const snapshot = { smtpHost: 'mail.example.test', smtpPort: 465, smtpUser: 'synthetic-old-user', smtpPass: 'synthetic-old-pass' };
  const current = { ...snapshot, smtpUser: 'synthetic-current-user', smtpPass: 'synthetic-current-pass' };
  assert.deepEqual(maskConfigSecretSnapshot(snapshot), { ...snapshot, smtpUser: '******', smtpPass: '******' });
  assert.deepEqual(restoreMaskedConfigSecrets(snapshot, current), current);
  for (const options of [{ smtpHost: 'other.example.test' }, { smtpPort: 587 }, { smtpSecure: false }, { smtpHost: 'https://mail.example.test' }]) {
    const restored = restoreMaskedConfigSecrets(snapshot, { ...current, ...options });
    assert.deepEqual(restored, { smtpHost: snapshot.smtpHost, smtpPort: snapshot.smtpPort });
  }
});

test('sdWebUI 用户名和密码按地址复用，地址变化时不回填当前凭据', () => {
  const baseApi = 'https://sd.example.test';
  const current = { imageMode: 'sd-webui', sdWebUi: { baseApi, username: 'synthetic-user', password: 'synthetic-pass' } };
  const masked = maskConfigSecretSnapshot(current);
  assert.deepEqual(masked.sdWebUi, { baseApi, username: '******', password: '******' });
  assert.deepEqual(restoreMaskedConfigSecrets(masked, current), current);

  const moved = { ...current, sdWebUi: { ...current.sdWebUi, baseApi: 'https://new-sd.example.test' } };
  assert.deepEqual(restoreMaskedConfigSecrets(masked, moved), {
    imageMode: 'sd-webui',
    sdWebUi: { baseApi },
  });
});

test('回滚始终保留当前控制台口令，不受端口、地址或旧快照缺省影响', () => {
  const current = {
    enabled: true,
    webConsoleHost: '0.0.0.0',
    webConsolePort: 3000,
    webConsolePublicUrl: 'https://new-console.example.test',
    webConsoleToken: 'synthetic-current-token',
  };
  const snapshot = {
    enabled: false,
    webConsoleHost: '127.0.0.1',
    webConsolePort: 27891,
    webConsolePublicUrl: 'https://old-console.example.test',
    webConsoleToken: '******',
  };
  assert.deepEqual(restoreMaskedConfigSecrets(snapshot, current), {
    ...snapshot,
    webConsoleToken: 'synthetic-current-token',
  });
  const legacySnapshot = { ...snapshot };
  delete legacySnapshot.webConsoleToken;
  assert.equal(restoreMaskedConfigSecrets(legacySnapshot, current).webConsoleToken, 'synthetic-current-token');
  assert.equal(
    restoreMaskedConfigSecrets({ ...snapshot, webConsoleToken: 'synthetic-old-token' }, current).webConsoleToken,
    'synthetic-current-token',
  );
});

test('JSON 字符串配置中的凭据递归脱敏，并能从同结构的当前配置恢复', () => {
  const mcp = JSON.stringify({
    mcpServers: {
      github: {
        command: 'npx',
        env: { GITHUB_TOKEN: 'synthetic-github-token' },
        url: 'https://synthetic-user:synthetic-pass@mcp.example.test/sse?token=synthetic-query#/x?sessdata=synthetic-sessdata',
      },
    },
  });
  const masked = maskConfigSecretSnapshot({ zcodeMcpServers: mcp, note: 'plain' });
  assert.equal(isSensitiveConfigKeySegment('zcodeMcpServers'), false);
  for (const secret of ['synthetic-github-token', 'synthetic-query', 'synthetic-sessdata', 'synthetic-user', 'synthetic-pass']) {
    assert.equal(JSON.stringify(masked).includes(secret), false, secret);
  }
  const maskedMcp = JSON.parse(masked.zcodeMcpServers);
  assert.equal(maskedMcp.mcpServers.github.command, 'npx');
  assert.equal(maskedMcp.mcpServers.github.env.GITHUB_TOKEN, '******');
  assert.equal(containsMaskedConfigSecret(masked), true);

  const currentMcp = JSON.stringify({
    ...JSON.parse(mcp),
    mcpServers: {
      github: {
        ...JSON.parse(mcp).mcpServers.github,
        env: { GITHUB_TOKEN: 'synthetic-current-github-token' },
      },
    },
  });
  const restored = restoreMaskedConfigSecrets(masked, { zcodeMcpServers: currentMcp, note: 'current' });
  assert.equal(restored.zcodeMcpServers, currentMcp);
  assert.equal(containsMaskedConfigSecret(restored), false);

  // 结构与当前值不一致时按冲突处理并省略字段，绝不把掩码写回配置。
  const { value, conflicts } = restoreMaskedConfigSecretsWithConflicts(masked, {
    zcodeMcpServers: JSON.stringify({ mcpServers: { github: { command: 'npx', env: { GITHUB_TOKEN: 'synthetic-current' }, url: 'https://other.example.test/sse' } } }),
  });
  assert.equal(value.zcodeMcpServers, undefined);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].code, CONFIG_HISTORY_CREDENTIAL_CONFLICT);
});

test('带凭据 URL 的数组回滚过滤无法恢复的元素，绝不写入 null', () => {
  const original = 'https://synthetic-user:synthetic-pass@music.example.test/api?token=synthetic-token';
  const maskedUrl = maskConfigSecretSnapshot({ urls: [original] }).urls[0];
  assert.equal(containsMaskedConfigSecret(maskedUrl), true);
  const restored = restoreMaskedConfigSecrets(
    { urls: [maskedUrl, 'https://keep.example.test/api'] },
    { urls: [original] },
  );
  assert.deepEqual(restored, { urls: ['https://keep.example.test/api'] });
  assert.equal(JSON.stringify(restored).includes('null'), false);

  const changed = restoreMaskedConfigSecrets(
    { urls: [maskedUrl, 'https://keep.example.test/api'] },
    { urls: [original.replace('/api?', '/v2?')] },
  );
  assert.deepEqual(changed, { urls: ['https://keep.example.test/api'] });
});

test('URL 查询与片段中的 sign/cookie/SESSDATA 等常见凭据也会脱敏', () => {
  const url = 'https://query.example.test/path?sign=synthetic-sign&cookie=synthetic-cookie&SESSDATA=synthetic-sessdata&q=public#/home?ticket=synthetic-ticket';
  const masked = maskConfigSecretSnapshot({ url });
  assert.doesNotMatch(masked.url, /synthetic-(?:sign|cookie|sessdata|ticket)/);
  assert.match(masked.url, /q=public/);
});

test('快照和嵌套变更预览都脱敏 URL 用户信息、查询凭证和片段凭证', () => {
  const url = 'https://synthetic-user:synthetic-password@provider.example.test/v1?q=public&api%5fkey=synthetic-query#/settings?access_token=synthetic-fragment';
  const snapshot = { links: [{ url }], malformedUrl: 'https://synthetic-invalid@[broken]' };
  const entry = maskConfigHistoryEntry({
    files: { synthetic: { beforeExists: true, before: snapshot } },
    changes: [{ key: 'synthetic.links', before: [{ url }], after: [url] }],
  });
  assert.match(JSON.stringify(entry), /q=public/);
  assert.doesNotMatch(JSON.stringify(entry), /synthetic-(?:user|password|query|fragment|invalid)/);
  assert.deepEqual(maskConfigHistoryEntry(entry), entry);
  const maskedUrl = entry.files.synthetic.before.links[0].url;
  assert.equal(new URL(maskedUrl).hostname, 'provider.example.test');
  assert.deepEqual(restoreMaskedConfigSecrets({ url: maskedUrl }, { url }), { url });
  assert.deepEqual(restoreMaskedConfigSecrets({ url: maskedUrl }, { url: url.replace('/v1?', '/v2?') }), {});
  assert.deepEqual(restoreMaskedConfigSecrets({ url: maskedUrl }, { url: maskedUrl }), {});
});

function writeHistory(entries) {
  return writeFile(historyFile, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
}

async function readHistory() {
  return (await readFile(historyFile, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
}

test('无效的后续目标拒绝整个回滚，运行配置和缓存都不变', async () => {
  const original = { enabled: true };
  await configControl.setMultiple({ syntheticFirst: original, syntheticKeep: original }, { recordHistory: false });
  const firstPath = path.join(configDir, 'syntheticFirst.json');
  const keepPath = path.join(configDir, 'syntheticKeep.json');
  for (const invalidTarget of [null, { beforeExists: true }, { beforeExists: 'false' }]) {
    await writeHistory([{
      id: 'invalid-history',
      files: {
        syntheticFirst: { beforeExists: true, before: { enabled: false, apiKey: 'synthetic-legacy-key' } },
        syntheticKeep: { beforeExists: false },
        syntheticInvalid: invalidTarget,
      },
      changes: [],
    }]);
    const historyBefore = await readFile(historyFile, 'utf8');
    await assert.rejects(configControl.rollbackHistory('invalid-history'), /配置历史快照无效/);
    assert.equal(await readFile(historyFile, 'utf8'), historyBefore);
    assert.deepEqual(configControl.get('syntheticFirst'), original);
    assert.deepEqual(configControl.get('syntheticKeep'), original);
    assert.deepEqual(JSON.parse(await readFile(firstPath, 'utf8')), original);
    assert.deepEqual(JSON.parse(await readFile(keepPath, 'utf8')), original);
    assert.equal((await readHistory()).length, 1);
  }
  await writeHistory([{
    id: 'valid-history',
    files: {
      syntheticFirst: { beforeExists: true, before: { enabled: false } },
      syntheticKeep: { beforeExists: false },
    },
    changes: [],
  }]);
  const result = await configControl.rollbackHistory('valid-history');
  assert.deepEqual(result.restoredKeys, ['syntheticFirst', 'syntheticKeep']);
  assert.deepEqual(configControl.get('syntheticFirst'), { enabled: false });
  await assert.rejects(readFile(keepPath, 'utf8'), { code: 'ENOENT' });
  assert.equal((await readHistory()).at(-1).action, 'config_history_rollback');
});

test('回滚会导致当前聊天密钥被图像接口继承到旧地址时，写盘前整体拒绝', async () => {
  const current = {
    baseApi: 'https://main.example.test/v1',
    apiKey: 'synthetic-current-key',
    imageConfig: { imageMode: 'openai', baseApi: 'https://new-images.example.test/v1', apiKey: '' },
  };
  await configControl.set('syntheticAiImage', current, { recordHistory: false });
  await writeHistory([{
    id: 'image-conflict-history',
    files: {
      syntheticAiImage: {
        beforeExists: true,
        before: {
          baseApi: 'https://main.example.test/v1',
          apiKey: '******',
          imageConfig: { imageMode: 'openai', baseApi: 'https://old-images.example.test/v1', apiKey: '' },
        },
      },
    },
    changes: [],
  }]);
  const historyBefore = await readFile(historyFile, 'utf8');
  await assert.rejects(configControl.rollbackHistory('image-conflict-history'), error => {
    assert.equal(error.code, CONFIG_HISTORY_CREDENTIAL_CONFLICT);
    assert.match(error.message, /凭据冲突/);
    return true;
  });
  assert.equal(await readFile(historyFile, 'utf8'), historyBefore);
  assert.deepEqual(configControl.get('syntheticAiImage'), current);
  assert.deepEqual(JSON.parse(await readFile(path.join(configDir, 'syntheticAiImage.json'), 'utf8')), current);
});

test('回滚修改控制台端口时仍保留当前登录口令，缺失 token 的旧快照也不清空', async () => {
  const current = {
    enabled: true,
    webConsoleHost: '0.0.0.0',
    webConsolePort: 27892,
    webConsolePublicUrl: 'https://new-console.example.test',
    webConsoleToken: 'synthetic-current-token',
  };
  await configControl.set('syntheticConsole', current, { recordHistory: false });
  const before = {
    enabled: false,
    webConsoleHost: '0.0.0.0',
    webConsolePort: 27891,
    webConsolePublicUrl: 'https://old-console.example.test',
  };
  await writeHistory([{
    id: 'console-token-history',
    files: { syntheticConsole: { beforeExists: true, before: { ...before, webConsoleToken: '******' } } },
    changes: [],
  }]);
  await configControl.rollbackHistory('console-token-history');
  assert.deepEqual(configControl.get('syntheticConsole'), { ...before, webConsoleToken: 'synthetic-current-token' });

  await configControl.set('syntheticConsole', current, { recordHistory: false });
  await writeHistory([{
    id: 'console-legacy-token-history',
    files: { syntheticConsole: { beforeExists: true, before } },
    changes: [],
  }]);
  await configControl.rollbackHistory('console-legacy-token-history');
  assert.deepEqual(configControl.get('syntheticConsole'), { ...before, webConsoleToken: 'synthetic-current-token' });
});

test('配置历史落盘时结构化 JSON 字符串与变更预览都不出现明文', async () => {
  const mcp = JSON.stringify({
    mcpServers: {
      github: {
        env: { GITHUB_TOKEN: 'synthetic-json-history-token' },
        url: 'https://synthetic-json-user:synthetic-json-pass@mcp.example.test/sse',
      },
    },
  });
  await configControl.set('syntheticJsonSecrets', { zcodeMcpServers: mcp, version: 1 });
  const rawHistory = await readFile(historyFile, 'utf8');
  assert.doesNotMatch(rawHistory, /synthetic-json-(?:history-token|user|pass)/);
  const entry = (await readHistory()).find(item => item.files?.syntheticJsonSecrets);
  assert.ok(entry);
  assert.match(JSON.stringify(entry), /\*\*\*\*\*\*/);
  assert.doesNotMatch(JSON.stringify(entry.changes), /synthetic-json-history-token/);
});

test('并发读取、旧历史脱敏回写和追加保留全部记录，回滚仍可追加', async () => {
  const baseApi = 'https://provider.example.test/v1';
  await configControl.set('syntheticProvider', { baseApi, apiKey: 'synthetic-current-key', batch: 0 }, { recordHistory: false });
  await writeHistory([{
    id: 'legacy-history',
    files: { syntheticProvider: { beforeExists: true, before: { baseApi, apiKey: 'synthetic-old-key', batch: -1 } } },
    changes: [{ key: 'syntheticProvider.apiKey', before: 'synthetic-old-key' }],
  }]);
  const writes = Array.from({ length: 16 }, (_, index) => index + 1);
  const pending = writes.flatMap(batch => [
    configControl.getHistory(),
    configControl.set('syntheticProvider', { baseApi, apiKey: 'synthetic-current-key', batch }),
  ]);
  const [{ historyEntry }] = await Promise.all([configControl.rollbackHistory('legacy-history'), ...pending]);
  assert.equal(historyEntry.action, 'config_history_rollback');
  const restored = JSON.parse(await readFile(path.join(configDir, 'syntheticProvider.json'), 'utf8'));
  assert.deepEqual(restored, { baseApi, apiKey: 'synthetic-current-key', batch: -1 });
  const entries = await readHistory();
  assert.equal(entries.length, writes.length + 2);
  assert.deepEqual(entries.slice(1, -1).map(entry => entry.files.syntheticProvider.after.batch), writes);
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length);
  assert.doesNotMatch(JSON.stringify(entries), /synthetic-(?:old|current)-key/);
  assert.equal((await readdir(configDir)).includes('config-history.jsonl.tmp'), false);
});
