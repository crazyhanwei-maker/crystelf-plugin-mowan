import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveImageRuntimeConfig } from '../ai/imageRuntimeConfig.js';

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
const syntheticDefaults = path.join(configDir, 'defaults');
await mkdir(syntheticDefaults);
await Promise.all(['config.json', 'ai.json', 'imageMonitor.json', 'coreConfig.json'].map(file => (
  writeFile(path.join(syntheticDefaults, file), '{}', 'utf8')
)));
const { default: fixturePath } = await import('../../constants/path.js');
fixturePath.defaultConfigPath = syntheticDefaults;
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

test('嵌套敏感凭据继承最近地址作用域，地址变化时冲突', () => {
  const current = {
    baseApi: 'https://main.new.example.test/v1',
    request: {
      url: 'https://api.new.example.test/v1',
      headers: { Authorization: 'Bearer synthetic-real-token' },
      query: { apiKey: 'synthetic-real-query-key' },
    },
    imageConfig: { baseApi: '', apiKey: 'synthetic-real-image-key' },
  };
  const snapshot = {
    baseApi: 'https://main.old.example.test/v1',
    request: {
      url: 'https://api.old.example.test/v1',
      headers: { Authorization: '******' },
      query: { apiKey: '******' },
    },
    imageConfig: { baseApi: '', apiKey: '******' },
  };
  const moved = restoreMaskedConfigSecretsWithConflicts(snapshot, current);
  assert.equal(moved.value.request.headers.Authorization, undefined);
  assert.equal(moved.value.request.query.apiKey, undefined);
  assert.equal(moved.value.imageConfig.apiKey, undefined);
  assert.deepEqual(moved.conflicts.map(item => item.path).sort(), [
    'imageConfig.apiKey',
    'request.headers.Authorization',
    'request.query.apiKey',
  ]);

  // 地址未变化时全部按原结构恢复。
  const maskedCurrent = maskConfigSecretSnapshot(current);
  const same = restoreMaskedConfigSecretsWithConflicts(maskedCurrent, current);
  assert.deepEqual(same.value, current);
  assert.equal(same.conflicts.length, 0);
});

test('嵌套 username 容器继承请求地址作用域', () => {
  const current = {
    request: {
      url: 'https://api.new.example.test/v1',
      auth: { username: { user: 'alice', pass: 'hunter2' } },
    },
  };
  const snapshot = {
    request: {
      url: 'https://api.old.example.test/v1',
      auth: { username: { user: '******', pass: '******' } },
    },
  };
  const result = restoreMaskedConfigSecretsWithConflicts(snapshot, current);
  assert.equal(result.value.request.auth.username, undefined);
  assert.deepEqual(result.conflicts.map(item => item.path).sort(), [
    'request.auth.username.pass',
    'request.auth.username.user',
  ]);
});

test('pass/pwd/signing/encryption/auth key 后缀脱敏且不误伤普通词', () => {
  for (const key of ['DB_PASS', 'MYSQL_PWD', 'SIGNING_KEY', 'encryptionKey', 'AUTH_KEY', 'dbPassphrase']) {
    assert.equal(isSensitiveConfigKeySegment(key), true, key);
  }
  for (const key of ['compass', 'passed', 'bypass', 'path']) {
    assert.equal(isSensitiveConfigKeySegment(key), false, key);
  }
  const masked = maskConfigSecretSnapshot({
    DB_PASS: 'synthetic-db-pass',
    MYSQL_PWD: 'synthetic-mysql-pwd',
    SIGNING_KEY: 'synthetic-signing-key',
    encryptionKey: 'synthetic-encryption-key',
    compass: 'keep-compass',
    passed: 'keep-passed',
  });
  assert.equal(masked.DB_PASS, '******');
  assert.equal(masked.MYSQL_PWD, '******');
  assert.equal(masked.SIGNING_KEY, '******');
  assert.equal(masked.encryptionKey, '******');
  assert.equal(masked.compass, 'keep-compass');
  assert.equal(masked.passed, 'keep-passed');
  assert.doesNotMatch(JSON.stringify(masked), /synthetic-(?:db-pass|mysql-pwd|signing-key|encryption-key)/);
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

test('仅在地址一致时沿用当前密钥，同时保留明确提供的明文和旧快照空值兼容', () => {
  const baseApi = 'https://provider.example.test/v1';
  for (const apiKey of ['******', '', ' ', null, [], {}, 'synthetic-old-key', undefined]) {
    const restored = restoreMaskedConfigSecrets({ baseApi, apiKey, model: 'previous' }, {
      baseApi, apiKey: 'synthetic-current-key', model: 'current',
    });
    assert.deepEqual(restored, { baseApi, apiKey: apiKey === 'synthetic-old-key' ? apiKey : 'synthetic-current-key', model: 'previous' });
  }
  // 地址为空（两侧都没有非空地址）视为未变化，fresh install 时允许沿用当前凭据。
  for (const address of ['', undefined]) {
    const { value } = restoreMaskedConfigSecretsWithConflicts({ baseApi: address, apiKey: '******' }, {
      baseApi: address, apiKey: 'synthetic-current-key',
    });
    assert.equal(value.apiKey, 'synthetic-current-key', String(address));
  }
  // 非法但非空的地址无法确认凭据仍发往同一处：当前有真实凭据时必须冲突，不能静默丢弃。
  for (const address of ['not-a-url', 'https:///provider.example.test', 'mailto:provider@example.test']) {
    const { value, conflicts } = restoreMaskedConfigSecretsWithConflicts({ baseApi: address, apiKey: '******' }, {
      baseApi: address, apiKey: 'synthetic-current-key',
    });
    assert.equal(value.apiKey, undefined, String(address));
    assert.equal(conflicts.length, 1, String(address));
    assert.equal(conflicts[0].path, 'apiKey');
  }
  for (const address of ['http://provider.example.test/v1', 'https://provider.example.test/v2', 'https://provider.example.test/v1?route=other']) {
    assert.deepEqual(restoreMaskedConfigSecrets({ baseApi: address, apiKey: '' }, {
      baseApi, apiKey: 'synthetic-current-key',
    }), { baseApi: address, apiKey: '' });
  }
  // 同一个 apiKey 也用于 markdownApiUrl/状态地址：次要地址变化必须冲突，不能把当前密钥发到新端点。
  const apiUrl = 'https://search.example.test/search';
  const markdownChanged = restoreMaskedConfigSecretsWithConflicts({
    apiUrl,
    markdownStatusUrl: 'https://old.example.test/status',
    apiKey: '******',
  }, {
    apiUrl,
    markdownStatusUrl: 'https://search.example.test/status',
    apiKey: 'synthetic-current-key',
  });
  assert.equal(markdownChanged.value.apiKey, undefined);
  assert.equal(markdownChanged.conflicts.length, 1);
  assert.equal(markdownChanged.conflicts[0].path, 'apiKey');

  // 所有非空地址都未变化（含 markdownApiUrl）时才允许复用当前密钥。
  assert.deepEqual(restoreMaskedConfigSecrets({
    apiUrl,
    markdownApiUrl: 'https://search.example.test/markdown',
    markdownStatusUrl: 'https://search.example.test/status',
    apiKey: '******',
  }, {
    apiUrl,
    markdownApiUrl: 'https://search.example.test/markdown/',
    markdownStatusUrl: 'https://search.example.test/status',
    apiKey: 'synthetic-current-key',
  }), {
    apiUrl,
    markdownApiUrl: 'https://search.example.test/markdown',
    markdownStatusUrl: 'https://search.example.test/status',
    apiKey: 'synthetic-current-key',
  });
});

test('imageConfig 备用 jimeng 地址变化时不复用 apiKey', () => {
  const current = {
    imageConfig: {
      imageMode: 'openai',
      fallbackApi: {
        enabled: true,
        imageMode: 'jimeng',
        jimengApiUrl: 'https://new-jm.example.test',
        apiKey: 'synthetic-current-key',
      },
    },
  };
  const snapshot = {
    imageConfig: {
      imageMode: 'openai',
      fallbackApi: {
        enabled: true,
        imageMode: 'jimeng',
        jimengApiUrl: 'https://old-jm.example.test',
        apiKey: '******',
      },
    },
  };
  const { value, conflicts } = restoreMaskedConfigSecretsWithConflicts(snapshot, current);
  assert.equal(value.imageConfig.fallbackApi.apiKey, undefined);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].path, 'imageConfig.fallbackApi.apiKey');

  // 地址归一化后一致（尾斜杠差异）时仍然复用；快照里的非敏感地址按快照原样恢复。
  snapshot.imageConfig.fallbackApi.jimengApiUrl = 'https://new-jm.example.test/';
  const same = restoreMaskedConfigSecretsWithConflicts(snapshot, current);
  assert.equal(same.value.imageConfig.fallbackApi.apiKey, 'synthetic-current-key');
  assert.equal(same.value.imageConfig.fallbackApi.jimengApiUrl, 'https://new-jm.example.test/');
  assert.equal(same.conflicts.length, 0);
});

test('地址比较归一化尾部斜杠与默认端口', () => {
  const current = { baseApi: 'https://provider.example.test/v1', apiKey: 'synthetic-current-key' };
  for (const baseApi of ['https://provider.example.test/v1/', 'https://provider.example.test:443/v1', 'https://provider.example.test/v1//']) {
    const { value, conflicts, omitted } = restoreMaskedConfigSecretsWithConflicts(
      { baseApi, apiKey: '******' },
      current,
    );
    assert.equal(value.apiKey, 'synthetic-current-key', baseApi);
    assert.equal(conflicts.length, 0, baseApi);
    assert.equal(omitted.length, 0, baseApi);
  }
});

test('掩码凭据无法复用时：当前有值则冲突，当前无值则记录 omitted 且不写掩码', () => {
  const conflicting = restoreMaskedConfigSecretsWithConflicts(
    { baseApi: 'https://old.example.test/v1', apiKey: '******' },
    { baseApi: 'https://new.example.test/v1', apiKey: 'synthetic-current-key' },
  );
  assert.equal(conflicting.value.apiKey, undefined);
  assert.equal(conflicting.conflicts.length, 1);
  assert.equal(conflicting.conflicts[0].code, CONFIG_HISTORY_CREDENTIAL_CONFLICT);
  assert.equal(conflicting.conflicts[0].path, 'apiKey');
  assert.equal(conflicting.omitted.length, 0);

  const freshInstall = restoreMaskedConfigSecretsWithConflicts(
    { baseApi: 'https://old.example.test/v1', apiKey: '******' },
    { baseApi: 'https://new.example.test/v1' },
  );
  assert.equal(freshInstall.value.apiKey, undefined);
  assert.equal(freshInstall.conflicts.length, 0);
  assert.equal(freshInstall.omitted.length, 1);
  assert.equal(freshInstall.omitted[0].path, 'apiKey');
  assert.equal(JSON.stringify(freshInstall).includes('******'), false);
});

test('free 仅在默认免费地址上下文视为占位符，自定义端点仍按真实凭据冲突', () => {
  // 默认免费地址：free 是占位值，地址变化时省略而不是 409。
  const moved = restoreMaskedConfigSecretsWithConflicts(
    { baseApi: 'https://old.example.test/v1', apiKey: '******' },
    { baseApi: 'https://freechatapi.example.test/v1', apiKey: ' free ' },
  );
  assert.equal(moved.value.apiKey, undefined);
  assert.equal(moved.conflicts.length, 0);
  assert.equal(moved.omitted.length, 1);
  assert.equal(moved.omitted[0].path, 'apiKey');

  // 自定义端点上的 free 是用户真实密钥，地址变化必须冲突，不能静默删除。
  const customMoved = restoreMaskedConfigSecretsWithConflicts(
    { baseApi: 'https://old.example.test/v1', apiKey: '******' },
    { baseApi: 'https://custom.example.test/v1', apiKey: 'free' },
  );
  assert.equal(customMoved.value.apiKey, undefined);
  assert.equal(customMoved.conflicts.length, 1);
  assert.equal(customMoved.conflicts[0].path, 'apiKey');

  // 地址不变时自定义端点的 free 仍可复用。
  const unchanged = restoreMaskedConfigSecretsWithConflicts(
    { baseApi: 'https://custom.example.test/v1', apiKey: '******' },
    { baseApi: 'https://custom.example.test/v1', apiKey: 'free' },
  );
  assert.equal(unchanged.value.apiKey, 'free');
  assert.equal(unchanged.conflicts.length, 0);
});

test('带凭据 URL 的掩码无法匹配时：当前有真实 URL 凭据则冲突，否则 omitted', () => {
  const original = 'https://user:pass@old.example.test/api?token=synthetic-token';
  const maskedUrl = maskConfigSecretSnapshot({ url: original }).url;
  const moved = restoreMaskedConfigSecretsWithConflicts(
    { url: maskedUrl },
    { url: 'https://new-user:new-pass@new.example.test/api?token=synthetic-new-token' },
  );
  assert.equal(moved.value.url, undefined);
  assert.equal(moved.conflicts.length, 1);
  assert.equal(moved.conflicts[0].path, 'url');

  const noCurrent = restoreMaskedConfigSecretsWithConflicts(
    { url: maskedUrl },
    { url: 'https://public.example.test/api' },
  );
  assert.equal(noCurrent.value.url, undefined);
  assert.equal(noCurrent.conflicts.length, 0);
  assert.equal(noCurrent.omitted.length, 1);
  assert.match(noCurrent.omitted[0].message, /无法与当前值匹配/);
});

test('裸地址掩码与当前同地址真实凭据可复用，不误报冲突', () => {
  const currentUrl = 'api.example.test/v1?token=synthetic-current-token';
  const maskedUrl = maskConfigSecretSnapshot({ url: currentUrl }).url;
  assert.match(maskedUrl, /\*\*\*\*\*\*/);
  assert.doesNotMatch(maskedUrl, /synthetic-current-token/);
  const same = restoreMaskedConfigSecretsWithConflicts({ url: maskedUrl }, { url: currentUrl });
  assert.deepEqual(same.value, { url: currentUrl });
  assert.equal(same.conflicts.length, 0);
  assert.equal(same.omitted.length, 0);

  // 地址本身变化（host/path）时当前有真实 URL 凭据，必须冲突。
  const moved = restoreMaskedConfigSecretsWithConflicts(
    { url: maskedUrl },
    { url: 'api.example.test/v2?token=synthetic-current-token' },
  );
  assert.equal(moved.value.url, undefined);
  assert.equal(moved.conflicts.length, 1);
});

test('快照缺失的备用图像密钥只在绑定地址一致时保留', () => {
  const current = {
    imageConfig: {
      fallbackApi: {
        enabled: true,
        baseApi: 'https://new-fallback.example.test/v1',
        apiKey: 'synthetic-current-key',
      },
    },
  };
  const movedSnapshot = {
    imageConfig: {
      fallbackApi: { enabled: true, baseApi: 'https://old-fallback.example.test/v1' },
    },
  };
  const moved = restoreMaskedConfigSecretsWithConflicts(movedSnapshot, current);
  assert.deepEqual(moved.conflicts.map(item => item.path), ['imageConfig.fallbackApi.apiKey']);
  assert.equal(moved.value.imageConfig.fallbackApi.apiKey, undefined);
  assert.equal(moved.value.imageConfig.fallbackApi.baseApi, 'https://old-fallback.example.test/v1');

  const unchangedSnapshot = {
    imageConfig: {
      fallbackApi: {
        enabled: true,
        baseApi: 'https://new-fallback.example.test/v1/',
      },
    },
  };
  const unchanged = restoreMaskedConfigSecretsWithConflicts(unchangedSnapshot, current);
  assert.equal(unchanged.conflicts.length, 0);
  assert.equal(unchanged.value.imageConfig.fallbackApi.apiKey, 'synthetic-current-key');
});

test('整个父对象缺失时只重建可安全绑定的凭据叶子', () => {
  const current = {
    other: { keep: true },
    imageConfig: {
      baseApi: 'https://images.example.test/v1',
      enabled: true,
      apiKey: 'synthetic-current-image-key',
      fallbackApi: {
        enabled: true,
        baseApi: 'https://fallback.example.test/v1',
        apiKey: 'synthetic-current-fallback-key',
      },
    },
    zcodeMcpServers: JSON.stringify({ mcpServers: { github: { env: { GITHUB_TOKEN: 'synthetic-current-mcp-token' } } } }),
  };
  const { value, conflicts } = restoreMaskedConfigSecretsWithConflicts({ other: { keep: true } }, current);
  assert.deepEqual(conflicts.map(item => item.path), ['imageConfig.apiKey', 'imageConfig.fallbackApi.apiKey']);
  assert.deepEqual(value, {
    other: { keep: true },
    zcodeMcpServers: current.zcodeMcpServers,
  });

  // 当前值为空：保留空值，不报冲突。
  const emptyCurrent = restoreMaskedConfigSecretsWithConflicts({}, { apiKey: '' });
  assert.deepEqual(emptyCurrent.value, { apiKey: '' });
  assert.equal(emptyCurrent.conflicts.length, 0);

  // 完全没有凭据的普通对象按快照删除。
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts({}, { nested: { enabled: true, note: 'x' } }).value, {});

  // 含凭据的数组按整体保留，避免压缩元素后密钥与错误身份/地址重新绑定。
  const arrayCurrent = {
    providers: [
      { name: 'alpha', baseApi: 'https://a.example.test', apiKey: 'synthetic-a-key' },
      { name: 'beta', baseApi: 'https://b.example.test', apiKey: 'synthetic-b-key' },
    ],
  };
  assert.deepEqual(restoreMaskedConfigSecrets({}, arrayCurrent), arrayCurrent);
});

test('父对象存在但缺 apiKey 时保留当前凭据，掩码值按 imageMode 单边缺失规则处理', () => {
  const current = {
    imageConfig: {
      imageMode: 'openai',
      baseApi: 'https://images.example.test/v1',
      apiKey: 'synthetic-current-image-key',
      fallbackApi: { enabled: true, baseApi: 'https://fb.example.test/v1', apiKey: 'synthetic-fallback-key' },
    },
  };
  // 旧快照没有 imageMode，但实际地址未变：允许复用当前密钥。
  const legacySnapshot = {
    imageConfig: {
      baseApi: 'https://images.example.test/v1',
      apiKey: '******',
      fallbackApi: { enabled: true, baseApi: 'https://fb.example.test/v1', apiKey: '******' },
    },
  };
  const legacy = restoreMaskedConfigSecretsWithConflicts(legacySnapshot, current);
  assert.equal(legacy.conflicts.length, 0);
  assert.equal(legacy.value.imageConfig.apiKey, 'synthetic-current-image-key');
  assert.equal(legacy.value.imageConfig.fallbackApi.apiKey, 'synthetic-fallback-key');

  // 地址变化时旧快照仍不能复用当前密钥。
  const moved = restoreMaskedConfigSecretsWithConflicts(
    { imageConfig: { ...legacySnapshot.imageConfig, baseApi: 'https://old-images.example.test/v1' } },
    current,
  );
  assert.equal(moved.value.imageConfig.apiKey, undefined);
  assert.equal(moved.conflicts.length, 1);
  assert.equal(moved.conflicts[0].path, 'imageConfig.apiKey');
});

test('sdWebUI 空 baseApi 时 username/password 按父级回退地址复用', () => {
  const current = {
    baseApi: 'https://fallback.example.test/v1',
    html: 'https://html.example.test',
    imageConfig: {
      baseApi: 'https://fallback.example.test/v1',
      imageMode: 'sd-webui',
      sdWebUi: { baseApi: '', username: 'synthetic-user', password: 'synthetic-pass' },
    },
  };
  const masked = maskConfigSecretSnapshot(current);
  const same = restoreMaskedConfigSecretsWithConflicts(masked, current);
  assert.deepEqual(same.value, current);
  assert.equal(same.conflicts.length, 0);

  const movedParent = {
    ...current,
    imageConfig: { ...current.imageConfig, baseApi: 'https://moved.example.test/v1' },
  };
  const moved = restoreMaskedConfigSecretsWithConflicts(masked, movedParent);
  assert.equal(moved.value.imageConfig.sdWebUi.username, undefined);
  assert.equal(moved.value.imageConfig.sdWebUi.password, undefined);
  assert.equal(moved.conflicts.length, 2);
  assert.deepEqual(moved.conflicts.map(item => item.path).sort(), [
    'imageConfig.sdWebUi.password',
    'imageConfig.sdWebUi.username',
  ]);

  // 父级回退地址也为空：两侧都没有任何非空地址，视为未变化。
  const emptyParent = {
    ...current,
    baseApi: '',
    imageConfig: { ...current.imageConfig, baseApi: '', sdWebUi: { ...current.imageConfig.sdWebUi } },
  };
  const emptyMasked = maskConfigSecretSnapshot(emptyParent);
  const emptyRestored = restoreMaskedConfigSecretsWithConflicts(emptyMasked, emptyParent);
  assert.deepEqual(emptyRestored.value, emptyParent);
  assert.equal(emptyRestored.conflicts.length, 0);
});

test('非敏感文本恰好是 ****** 时原样允许，敏感位置的未替换掩码仍拒绝', () => {
  const literal = { prompt: '******', fallbackReply: '******', nested: { note: '******' } };
  assert.equal(containsMaskedConfigSecret(literal), false);
  assert.deepEqual(restoreMaskedConfigSecrets(literal, {}), literal);
  assert.deepEqual(
    restoreMaskedConfigSecretsWithConflicts({ ...literal, apiKey: '******' }, { apiKey: 'synthetic-current-key' }).value,
    { ...literal, apiKey: 'synthetic-current-key' },
  );
  assert.equal(containsMaskedConfigSecret({ apiKey: '******' }), true);
  assert.equal(containsMaskedConfigSecret({ zcodeMcpServers: JSON.stringify({ env: { GITHUB_TOKEN: '******' } }) }), true);
  // JSON 字符串内的普通文本 ****** 仍按普通文本处理。
  assert.equal(containsMaskedConfigSecret({ zcodeMcpServers: JSON.stringify({ note: '******' }) }), false);
  // 非凭据 username schema 的字面 ****** 不算未替换哨兵；凭据容器里的才算。
  assert.equal(containsMaskedConfigSecret({ username: { type: '******', description: '说明' } }), false);
  assert.equal(containsMaskedConfigSecret({ username: { user: '******', pass: '******' } }), true);
});

test('结构化 username 容器递归脱敏并保持结构可恢复', () => {
  const current = {
    imageConfig: {
      sdWebUi: {
        baseApi: 'https://sd.example.test',
        username: { username: 'synthetic-user', password: 'synthetic-pass', note: 'keep' },
        password: 'synthetic-pass',
      },
    },
  };
  const masked = maskConfigSecretSnapshot(current);
  assert.equal(typeof masked.imageConfig.sdWebUi.username, 'object');
  // username 容器内所有标量叶子都按凭据处理，即使键名是 note 也不能保留明文。
  assert.deepEqual(masked.imageConfig.sdWebUi.username, {
    username: '******',
    password: '******',
    note: '******',
  });
  const serialized = JSON.stringify(masked);
  assert.equal(serialized.includes('synthetic-user'), false);
  assert.equal(serialized.includes('synthetic-pass'), false);
  assert.equal(serialized.includes('keep'), false);
  assert.deepEqual(restoreMaskedConfigSecrets(masked, current), current);

  // 非敏感键名 user/pass 也必须脱敏，且能按位置恢复。
  const shortKeyCurrent = {
    imageConfig: { sdWebUi: { baseApi: 'https://sd.example.test', username: { user: 'alice', pass: 'hunter2' } } },
  };
  const shortKeyMasked = maskConfigSecretSnapshot(shortKeyCurrent);
  assert.deepEqual(shortKeyMasked.imageConfig.sdWebUi.username, { user: '******', pass: '******' });
  assert.doesNotMatch(JSON.stringify(shortKeyMasked), /alice|hunter2/);
  assert.deepEqual(restoreMaskedConfigSecrets(shortKeyMasked, shortKeyCurrent), shortKeyCurrent);

  // JSON Schema 里的 username={type,description} 不是凭据容器，普通标量必须保留且可完整恢复。
  const schemaValue = { type: 'string', description: 'Minecraft 玩家用户名' };
  const schemaMasked = maskConfigSecretSnapshot({ username: schemaValue });
  assert.deepEqual(schemaMasked.username, schemaValue);
  const schemaRestored = restoreMaskedConfigSecretsWithConflicts(schemaMasked, {});
  assert.deepEqual(schemaRestored.value.username, schemaValue);
  assert.equal(schemaRestored.conflicts.length, 0);
  assert.equal(schemaRestored.omitted.length, 0);
  // 嵌套在非凭据对象里的数组仍按数组规则处理，普通对象元素递归判定。
  assert.deepEqual(maskConfigSecretSnapshot({
    username: { schema: { type: 'array', items: [{ type: 'string' }] } },
  }).username, {
    schema: { type: 'array', items: [{ type: 'string' }] },
  });

  // 数组混合：无凭据对象保留 schema，标量叶子与凭据对象脱敏；恢复后结构与长度不变。
  const mixedCurrent = {
    username: [
      { type: 'string', description: '账号名' },
      'synthetic-scalar-secret',
      { user: 'alice', pass: 'hunter2' },
    ],
  };
  const mixedMasked = maskConfigSecretSnapshot(mixedCurrent);
  assert.deepEqual(mixedMasked.username[0], { type: 'string', description: '账号名' });
  assert.equal(mixedMasked.username[1], '******');
  assert.deepEqual(mixedMasked.username[2], { user: '******', pass: '******' });
  assert.equal(mixedMasked.username.length, mixedCurrent.username.length);
  const mixedRestored = restoreMaskedConfigSecretsWithConflicts(mixedMasked, mixedCurrent);
  assert.deepEqual(mixedRestored.value, mixedCurrent);
  assert.equal(mixedRestored.conflicts.length, 0);

  // 数组/JSON 对象字符串同样保留结构并按结构恢复，不能把明文漏进历史。
  const containerCurrent = {
    imageConfig: {
      sdWebUi: {
        baseApi: 'https://sd.example.test',
        username: ['synthetic-array-user', 'synthetic-array-pass'],
        password: JSON.stringify({ username: 'synthetic-json-user', password: 'synthetic-json-pass' }),
      },
    },
  };
  const containerMasked = maskConfigSecretSnapshot(containerCurrent);
  assert.deepEqual(containerMasked.imageConfig.sdWebUi.username, ['******', '******']);
  assert.equal(typeof containerMasked.imageConfig.sdWebUi.password, 'string');
  assert.doesNotMatch(containerMasked.imageConfig.sdWebUi.password, /synthetic-json-(?:user|pass)/);
  assert.doesNotMatch(JSON.stringify(containerMasked), /synthetic-(?:array|json)-(?:user|pass)/);
  assert.deepEqual(restoreMaskedConfigSecrets(containerMasked, containerCurrent), containerCurrent);
});

test('结构化 username 容器受地址绑定约束，地址变化不得复用当前凭据', () => {
  // sdWebUI 自身 baseApi 为空时，父级 imageConfig.baseApi 变化必须冲突。
  const sdCurrent = {
    imageConfig: {
      baseApi: 'https://new-fallback.example.test/v1',
      imageMode: 'sd-webui',
      sdWebUi: { baseApi: '', username: { user: 'alice', pass: 'hunter2' } },
    },
  };
  const sdMasked = maskConfigSecretSnapshot(sdCurrent);
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts(sdMasked, sdCurrent).value, sdCurrent);
  const sdMoved = {
    ...sdCurrent,
    imageConfig: { ...sdCurrent.imageConfig, baseApi: 'https://old-fallback.example.test/v1' },
  };
  const sdResult = restoreMaskedConfigSecretsWithConflicts(sdMasked, sdMoved);
  assert.equal(sdResult.value.imageConfig.sdWebUi.username, undefined);
  assert.deepEqual(sdResult.conflicts.map(item => item.path).sort(), [
    'imageConfig.sdWebUi.username.pass',
    'imageConfig.sdWebUi.username.user',
  ]);

  // 普通对象自身 baseApi 变化同样冲突。
  const objCurrent = { baseApi: 'https://new.example.test/v1', username: { user: 'alice', pass: 'hunter2' } };
  const objMasked = maskConfigSecretSnapshot(objCurrent);
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts(objMasked, objCurrent).value, objCurrent);
  const objMoved = { ...objCurrent, baseApi: 'https://old.example.test/v1' };
  const objResult = restoreMaskedConfigSecretsWithConflicts(objMasked, objMoved);
  assert.equal(objResult.value.username, undefined);
  assert.equal(objResult.conflicts.length, 2);

  // 数组/JSON 容器同样受父级地址约束：地址变化时整组凭据不可复用。
  const arrayCurrent = { baseApi: 'https://new.example.test/v1', username: ['alice', 'hunter2'] };
  const arrayMasked = maskConfigSecretSnapshot(arrayCurrent);
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts(arrayMasked, arrayCurrent).value, arrayCurrent);
  const arrayMoved = { ...arrayCurrent, baseApi: 'https://old.example.test/v1' };
  const arrayResult = restoreMaskedConfigSecretsWithConflicts(arrayMasked, arrayMoved);
  assert.equal(arrayResult.value.username, undefined);
  assert.ok(arrayResult.conflicts.length >= 1);
  assert.match(arrayResult.conflicts[0].path, /^username\.\d+$/);

  const jsonCurrent = {
    baseApi: 'https://new.example.test/v1',
    username: JSON.stringify({ user: 'alice', pass: 'hunter2' }),
  };
  const jsonMasked = maskConfigSecretSnapshot(jsonCurrent);
  assert.equal(typeof jsonMasked.username, 'string');
  assert.doesNotMatch(jsonMasked.username, /alice|hunter2/);
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts(jsonMasked, jsonCurrent).value, jsonCurrent);
  const jsonMoved = { ...jsonCurrent, baseApi: 'https://old.example.test/v1' };
  const jsonResult = restoreMaskedConfigSecretsWithConflicts(jsonMasked, jsonMoved);
  assert.equal(jsonResult.value.username, undefined);
  assert.equal(jsonResult.conflicts.length, 2);
});

test('非凭据 username schema 中的字面 ****** 原样保留', () => {
  const current = { username: { type: '******', description: '字面量不是掩码' } };
  const masked = maskConfigSecretSnapshot(current);
  assert.deepEqual(masked, current);
  const restored = restoreMaskedConfigSecretsWithConflicts(masked, {});
  assert.deepEqual(restored.value, current);
  assert.equal(restored.conflicts.length, 0);
  assert.equal(restored.omitted.length, 0);

  // 父级地址变化也不会把 schema 里的字面 ****** 当凭据处理。
  const moved = restoreMaskedConfigSecretsWithConflicts(
    { baseApi: 'https://old.example.test/v1', username: { type: '******', description: '说明' } },
    { baseApi: 'https://new.example.test/v1' },
  );
  assert.deepEqual(moved.value.username, { type: '******', description: '说明' });
  assert.equal(moved.conflicts.length, 0);
  assert.equal(moved.omitted.length, 0);
});

test('username 容器数组有任何元素无法恢复时整体省略，不缩短数组造成错位', () => {
  const masked = {
    imageConfig: {
      sdWebUi: {
        baseApi: 'https://sd.example.test',
        username: { accounts: ['******', '******'] },
      },
    },
  };
  const { value, conflicts, omitted } = restoreMaskedConfigSecretsWithConflicts(masked, {
    imageConfig: {
      sdWebUi: {
        baseApi: 'https://sd.example.test',
        username: { accounts: ['synthetic-first'] },
      },
    },
  });
  assert.equal(value.imageConfig.sdWebUi.username, undefined);
  assert.equal(conflicts.length, 0);
  assert.equal(omitted.length, 1);
  assert.equal(omitted[0].path, 'imageConfig.sdWebUi.username.accounts');
  assert.match(omitted[0].message, /整个数组/);
  assert.equal(JSON.stringify(value).includes('******'), false);
});

test('无协议头裸地址中的 userinfo 与敏感查询参数也会脱敏，普通文本不受影响', () => {
  const snapshot = {
    withQuery: 'api.example.com/v1?token=synthetic-token&q=public',
    withSign: 'cdn.example.com/media?sign=synthetic-sign&cookie=synthetic-cookie',
    withUserInfo: 'synthetic-user:synthetic-pass@api.example.test/path',
    withIpv4: '192.168.1.10:7860/api?token=synthetic-ipv4',
    withLocalhost: 'localhost:3000?key=synthetic-localhost',
    withIpv6: '[::1]:8080?sign=synthetic-ipv6',
    withSingleLabel: 'intranet:8080/api?token=synthetic-single',
    plainHost: 'api.example.com/v1',
    plainWord: 'hello/world',
    sentence: '请访问 api.example.com/v1?token=synthetic-token 获取结果',
    prompt: 'user@host/path 只是示例文本',
  };
  const masked = maskConfigSecretSnapshot(snapshot);
  assert.doesNotMatch(masked.withQuery, /synthetic-token/);
  assert.match(masked.withQuery, /q=public/);
  assert.doesNotMatch(masked.withSign, /synthetic-(?:sign|cookie)/);
  assert.doesNotMatch(masked.withUserInfo, /synthetic-(?:user|pass)/);
  assert.doesNotMatch(masked.withIpv4, /synthetic-ipv4/);
  assert.doesNotMatch(masked.withLocalhost, /synthetic-localhost/);
  assert.doesNotMatch(masked.withIpv6, /synthetic-ipv6/);
  assert.doesNotMatch(masked.withSingleLabel, /synthetic-single/);
  assert.equal(masked.plainHost, snapshot.plainHost);
  assert.equal(masked.plainWord, snapshot.plainWord);
  assert.equal(masked.sentence, snapshot.sentence);
  assert.equal(masked.prompt, snapshot.prompt);
  assert.equal(containsMaskedConfigSecret(masked), true);
});

test('不同图像地址不继承聊天密钥，顶层聊天密钥保留且不误报冲突', () => {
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
  assert.equal(conflicts.length, 0);
  assert.equal(resolveImageRuntimeConfig(restored).primary.apiKey, '');

  const sameAddressCurrent = { baseApi, apiKey: 'synthetic-current-key', imageConfig: { imageMode: 'openai', baseApi: '', apiKey: '' } };
  const sameAddress = restoreMaskedConfigSecretsWithConflicts(maskConfigSecretSnapshot(sameAddressCurrent), sameAddressCurrent);
  assert.deepEqual(sameAddress, { value: sameAddressCurrent, conflicts: [], omitted: [] });
  assert.equal(resolveImageRuntimeConfig(sameAddress.value).primary.apiKey, 'synthetic-current-key');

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
  assert.deepEqual(restoreMaskedConfigSecrets(snapshot, current), snapshot);
  for (const options of [{ smtpHost: 'other.example.test' }, { smtpPort: 587 }, { smtpSecure: false }, { smtpHost: 'https://mail.example.test' }]) {
    const restored = restoreMaskedConfigSecrets(maskConfigSecretSnapshot(snapshot), { ...current, ...options });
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
  assert.deepEqual(restored, { urls: [original, 'https://keep.example.test/api'] });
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

test('回滚到不同图像地址不会继承当前聊天密钥，顶层密钥保留', async () => {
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
  await configControl.rollbackHistory('image-conflict-history');
  const restored = configControl.get('syntheticAiImage');
  assert.equal(restored.apiKey, 'synthetic-current-key');
  assert.equal(restored.imageConfig.baseApi, 'https://old-images.example.test/v1');
  assert.equal(resolveImageRuntimeConfig(restored).primary.apiKey, '');
  assert.deepEqual(JSON.parse(await readFile(path.join(configDir, 'syntheticAiImage.json'), 'utf8')), restored);
  assert.equal((await readHistory()).at(-1).action, 'config_history_rollback');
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

test('非敏感文本恰好是 ****** 时历史回滚不再永久失败', async () => {
  await configControl.set('syntheticLiteralPrompt', { prompt: '******', enabled: true }, { recordHistory: false });
  await writeHistory([{
    id: 'literal-mask-history',
    files: {
      syntheticLiteralPrompt: { beforeExists: true, before: { prompt: '******', enabled: false } },
    },
    changes: [],
  }]);
  const result = await configControl.rollbackHistory('literal-mask-history');
  assert.deepEqual(result.restoredKeys, ['syntheticLiteralPrompt']);
  assert.deepEqual(configControl.get('syntheticLiteralPrompt'), { prompt: '******', enabled: false });
});

test('非凭据 username schema 字面 ****** 通过回滚最终校验', async () => {
  await configControl.set('syntheticSchemaLiteral', {
    username: { type: '******', description: '当前说明' },
  }, { recordHistory: false });
  await writeHistory([{
    id: 'schema-literal-history',
    files: {
      syntheticSchemaLiteral: {
        beforeExists: true,
        before: { username: { type: '******', description: '历史说明' } },
      },
    },
    changes: [],
  }]);
  await configControl.rollbackHistory('schema-literal-history');
  assert.deepEqual(configControl.get('syntheticSchemaLiteral'), {
    username: { type: '******', description: '历史说明' },
  });
});

test('配置历史写入失败不阻断配置保存/回滚，并在响应标记 persisted:false', async () => {
  await writeHistory([{
    id: 'history-write-failure',
    files: { syntheticHistoryFailure: { beforeExists: true, before: { enabled: false } } },
    changes: [],
  }]);
  const originalWriteFile = fs.promises.writeFile;
  const writeMock = mock.method(fs.promises, 'writeFile', async (file, ...args) => {
    if (String(file).includes('config-history.jsonl')) {
      throw new Error('synthetic config history disk failure');
    }
    return originalWriteFile.call(fs.promises, file, ...args);
  });
  try {
    const config = { enabled: true, apiKey: 'synthetic-current-key' };
    const result = await configControl.set('syntheticHistoryFailure', config);
    assert.equal(result.historyPersisted, false);
    assert.match(result.historyWarning, /synthetic config history disk failure/);
    assert.deepEqual(configControl.get('syntheticHistoryFailure'), config);
    assert.deepEqual(
      JSON.parse(await readFile(path.join(configDir, 'syntheticHistoryFailure.json'), 'utf8')),
      config,
    );

    // 回滚同样不能在历史写失败时回滚已写入的配置，但响应必须说明历史未持久化。
    const rollbackResult = await configControl.rollbackHistory('history-write-failure');
    assert.equal(rollbackResult.historyPersisted, false);
    assert.match(rollbackResult.historyWarning, /synthetic config history disk failure/);
    // 旧快照缺少敏感键时仍保留当前凭据，与既有回滚语义一致。
    assert.deepEqual(configControl.get('syntheticHistoryFailure'), {
      enabled: false,
      apiKey: 'synthetic-current-key',
    });
  } finally {
    writeMock.mock.restore();
  }
});

test('headers/query/args 容器按结构脱敏并在同地址下恢复', () => {
  const current = {
    request: {
      url: 'https://api.example.test/v1',
      headers: {
        'X-Key': 'synthetic-header-key',
        Authorization: 'Bearer synthetic-header-token',
        Accept: 'application/json',
      },
      query: { key: 'synthetic-query-key', page: '2' },
      args: ['--token', 'synthetic-arg-token', '--password=synthetic-arg-password', '--verbose'],
    },
    arrayContainer: {
      url: 'https://api.example.test/v1',
      headers: [
        { name: 'X-Key', value: 'synthetic-header-array-key' },
        { name: 'Accept', value: 'application/json' },
      ],
      query: [{ name: 'key', value: 'synthetic-query-array-key' }],
    },
  };
  const masked = maskConfigSecretSnapshot(current);
  const serialized = JSON.stringify(masked);
  for (const secret of [
    'synthetic-header-key', 'synthetic-header-token', 'synthetic-header-array-key',
    'synthetic-query-key', 'synthetic-query-array-key', 'synthetic-arg-token', 'synthetic-arg-password',
  ]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(masked.request.headers.Accept, 'application/json');
  assert.deepEqual(masked.request.args, ['--token', '******', '--password=******', '--verbose']);
  const restored = restoreMaskedConfigSecretsWithConflicts(masked, current);
  assert.deepEqual(restored.value, current);
  assert.equal(restored.conflicts.length, 0);
  assert.equal(restored.omitted.length, 0);

  // 容器内凭据同样绑定最近地址；地址变化时不得复用当前值。
  const moved = {
    ...current,
    request: { ...current.request, url: 'https://other.example.test/v1' },
  };
  const movedResult = restoreMaskedConfigSecretsWithConflicts(masked, moved);
  assert.ok(movedResult.conflicts.length >= 1);
  assert.equal(movedResult.conflicts.every(item => item.code === CONFIG_HISTORY_CREDENTIAL_CONFLICT), true);
  assert.equal(JSON.stringify(movedResult.value.request || {}).includes('synthetic-'), false);
});

test('MCP args 中 -H/--header 的 Authorization 头脱敏且保留头名', () => {
  const mcp = JSON.stringify({
    mcpServers: {
      github: {
        command: 'npx',
        url: 'https://mcp.example.test/sse',
        args: [
          '--header', 'Authorization: Bearer synthetic-bearer-token',
          '-H=Proxy-Authorization: Basic synthetic-proxy-auth',
          '--header=X-Api-Key: synthetic-x-api-key',
          '-h', 'Api-Key: synthetic-api-key',
          '--verbose',
          '--header', 'Accept: application/json',
        ],
      },
    },
  });
  const masked = maskConfigSecretSnapshot({ zcodeMcpServers: mcp });
  const serialized = JSON.stringify(masked);
  for (const secret of [
    'synthetic-bearer-token', 'synthetic-proxy-auth', 'synthetic-x-api-key', 'synthetic-api-key',
  ]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  const maskedMcp = JSON.parse(masked.zcodeMcpServers);
  assert.deepEqual(maskedMcp.mcpServers.github.args, [
    '--header', 'Authorization: ******',
    '-H=Proxy-Authorization: ******',
    '--header=X-Api-Key: ******',
    '-h', 'Api-Key: ******',
    '--verbose',
    '--header', 'Accept: application/json',
  ]);
  assert.equal(containsMaskedConfigSecret(masked), true);
  // 重复脱敏幂等，历史读取不会把结构越洗越少。
  assert.deepEqual(maskConfigSecretSnapshot(masked), masked);
  // 同地址恢复完整 header；非敏感 Accept 头保持原样。
  const restored = restoreMaskedConfigSecretsWithConflicts(masked, { zcodeMcpServers: mcp });
  assert.equal(restored.value.zcodeMcpServers, mcp);
  assert.equal(restored.conflicts.length, 0);
  assert.equal(restored.omitted.length, 0);

  // 地址变化时命令行头凭据不能复用，必须冲突而不是静默丢失。
  const movedMcp = JSON.stringify({
    mcpServers: {
      github: {
        ...JSON.parse(mcp).mcpServers.github,
        url: 'https://other.example.test/sse',
      },
    },
  });
  const moved = restoreMaskedConfigSecretsWithConflicts(masked, { zcodeMcpServers: movedMcp });
  assert.equal(moved.value.zcodeMcpServers, undefined);
  assert.ok(moved.conflicts.length >= 1);
  assert.equal(JSON.stringify(moved.value).includes('synthetic-'), false);
});

test('MCP args Authorization 头在历史落盘与回滚中不出现明文', async () => {
  const buildMcp = token => JSON.stringify({
    mcpServers: {
      github: {
        url: 'https://mcp.example.test/sse',
        args: ['--header', `Authorization: Bearer ${token}`],
      },
    },
  });
  await configControl.set('syntheticMcpHeaderHistory', { zcodeMcpServers: buildMcp('synthetic-history-token-1') }, { recordHistory: false });
  await configControl.set('syntheticMcpHeaderHistory', { zcodeMcpServers: buildMcp('synthetic-history-token-2') });
  const rawHistory = await readFile(historyFile, 'utf8');
  assert.doesNotMatch(rawHistory, /synthetic-history-token-[12]/);
  assert.match(rawHistory, /Authorization: \*\*\*\*\*\*/);
  const entry = (await readHistory()).find(item => item.files?.syntheticMcpHeaderHistory);
  assert.ok(entry);
  assert.match(JSON.stringify(entry), /Authorization: \*\*\*\*\*\*/);
  assert.equal(JSON.stringify(maskConfigHistoryEntry(entry)), JSON.stringify(entry));

  await configControl.rollbackHistory(entry.id);
  const restored = configControl.get('syntheticMcpHeaderHistory').zcodeMcpServers;
  assert.equal(restored, buildMcp('synthetic-history-token-2'));
  assert.equal(restored.includes('******'), false);
});

test('敏感键对象数组保留 name 身份并可按身份/位置恢复当前值', () => {
  const current = {
    providerKeys: {
      apiKeys: [
        { name: 'openai', value: 'synthetic-openai-key' },
        { name: 'anthropic', value: 'synthetic-anthropic-key' },
      ],
    },
  };
  const masked = maskConfigSecretSnapshot(current);
  assert.doesNotMatch(JSON.stringify(masked), /synthetic-(?:openai|anthropic)-key/);
  assert.deepEqual(masked.providerKeys.apiKeys, [
    { name: 'openai', value: '******' },
    { name: 'anthropic', value: '******' },
  ]);
  assert.equal(containsMaskedConfigSecret(masked), true);
  assert.equal(JSON.stringify(maskConfigSecretSnapshot(masked)), JSON.stringify(masked));

  const restored = restoreMaskedConfigSecretsWithConflicts(masked, current);
  assert.deepEqual(restored.value, current);
  assert.equal(restored.conflicts.length, 0);
  assert.equal(restored.omitted.length, 0);

  // 顺序变化仍按 name 身份匹配：结果保持快照顺序，但每个身份的密钥不会错配。
  const reordered = {
    providerKeys: {
      apiKeys: [
        { name: 'anthropic', value: 'synthetic-anthropic-key' },
        { name: 'openai', value: 'synthetic-openai-key' },
      ],
    },
  };
  const reorderedRestored = restoreMaskedConfigSecrets(masked, reordered);
  assert.deepEqual(reorderedRestored, current);
  assert.equal(reorderedRestored.providerKeys.apiKeys[0].value, 'synthetic-openai-key');
  assert.equal(reorderedRestored.providerKeys.apiKeys[1].value, 'synthetic-anthropic-key');

  // 备份中没有的身份：明确 omitted，绝不写回哨兵。
  const missing = restoreMaskedConfigSecretsWithConflicts(masked, {
    providerKeys: { apiKeys: [{ name: 'openai', value: 'synthetic-openai-key' }] },
  });
  assert.equal(JSON.stringify(missing.value).includes('******'), false);
  assert.equal(missing.omitted.some(item => /providerKeys\.apiKeys\.1/.test(item.path)), true);

  // 敏感键下的标量数组仍按位置复用当前值。
  assert.deepEqual(
    restoreMaskedConfigSecrets({ tokens: ['******', '******'] }, { tokens: ['synthetic-first', 'synthetic-second'] }),
    { tokens: ['synthetic-first', 'synthetic-second'] },
  );

  // 旧历史把整个对象数组折叠成 ['******']：不能静默丢，必须明确冲突。
  const folded = restoreMaskedConfigSecretsWithConflicts({ providerKeys: { apiKeys: ['******'] } }, current);
  assert.equal(folded.conflicts.length, 1);
  assert.match(folded.conflicts[0].path, /providerKeys\.apiKeys\.0/);
});

test('username value/loginName 等自定义键也整体脱敏，部分恢复不写半截对象', () => {
  const current = { username: { value: 'synthetic-user-name', loginName: 'synthetic-login-name' } };
  const masked = maskConfigSecretSnapshot(current);
  assert.deepEqual(masked.username, { value: '******', loginName: '******' });
  assert.equal(JSON.stringify(masked).includes('synthetic-user-name'), false);
  assert.deepEqual(restoreMaskedConfigSecrets(masked, current), current);

  // 当前只存在部分字段时整体省略，不能写出 { value: '...' } 这样的半截结构。
  const partial = restoreMaskedConfigSecretsWithConflicts(masked, { username: { value: 'synthetic-user-name' } });
  assert.equal(partial.value.username, undefined);
  assert.equal(partial.conflicts.length, 0);
  assert.equal(partial.omitted.some(item => item.path === 'username.loginName'), true);
});

test('{{username}} 与 Bearer {{token}} 模板不是真实凭据，不冲突也不省略', () => {
  const templateConfig = {
    baseApi: 'https://api.example.test/v1',
    username: '{{username}}',
    apiKey: 'Bearer {{token}}',
    nested: { password: '{{password}}', authorization: 'Bearer {{apiKey}}' },
  };
  const masked = maskConfigSecretSnapshot(templateConfig);
  assert.deepEqual(masked, templateConfig);
  assert.equal(containsMaskedConfigSecret(masked), false);

  const moved = { ...templateConfig, baseApi: 'https://other.example.test/v1' };
  const restored = restoreMaskedConfigSecretsWithConflicts(masked, moved);
  // 回滚恢复的是快照值（旧地址）；关键是模板凭据不被当成真实密钥触发冲突/省略。
  assert.deepEqual(restored.value, templateConfig);
  assert.equal(restored.conflicts.length, 0);
  assert.equal(restored.omitted.length, 0);

  // URL userinfo/query 中的模板占位也不能被替换成哨兵。
  const templateUrl = 'https://api.example.test/v1?token={{token}}&q=public';
  assert.equal(maskConfigSecretSnapshot({ url: templateUrl }).url, templateUrl);
  const templateUserInfo = 'https://{{username}}:{{password}}@api.example.test/v1';
  assert.equal(maskConfigSecretSnapshot({ url: templateUserInfo }).url, templateUserInfo);
});

test('下划线主机、末尾点域名、IPv6 zone 与邮箱/普通字段的地址识别', () => {
  const snapshot = {
    underscore: 'api_test.example.com/v1?token=synthetic-underscore',
    trailingDot: 'https://api.example.com./v1?token=synthetic-trailing-dot',
    ipv6ZoneBare: '[fe80::1%eth0]:8080/path?token=synthetic-zone-bare',
    ipv6ZoneUrl: 'https://[fe80::1%25eth0]/api?token=synthetic-zone-url',
    email: 'user@example.com',
    normalUser: { id: 7, name: 'alice', session: 'persistent' },
  };
  const masked = maskConfigSecretSnapshot(snapshot);
  assert.equal(JSON.stringify(masked).includes('synthetic-underscore'), false);
  assert.equal(JSON.stringify(masked).includes('synthetic-trailing-dot'), false);
  assert.equal(JSON.stringify(masked).includes('synthetic-zone-bare'), false);
  assert.equal(JSON.stringify(masked).includes('synthetic-zone-url'), false);
  assert.match(masked.ipv6ZoneBare, /\[fe80::1%eth0\]:8080\/path/);
  assert.match(masked.ipv6ZoneUrl, /\[fe80::1%25eth0\]/);
  assert.equal(masked.email, snapshot.email);
  assert.deepEqual(masked.normalUser, snapshot.normalUser);
  // 非结构化容器字段不能被当成凭据容器整体脱敏。
  const plainFields = { query: 'query { viewer { id } }', header: 'X-Demo', session: 'persistent' };
  assert.deepEqual(maskConfigSecretSnapshot(plainFields), plainFields);
});

test('URL 查询参数顺序不同不算地址变化，邮箱不会当 userinfo', () => {
  const current = { url: 'https://api.example.test/v1?q=public&token=synthetic-current-token' };
  const masked = maskConfigSecretSnapshot({ url: 'https://api.example.test/v1?token=******&q=public' });
  const same = restoreMaskedConfigSecretsWithConflicts(masked, current);
  assert.deepEqual(same.value, current);
  assert.equal(same.conflicts.length, 0);
  assert.equal(same.omitted.length, 0);

  const maskedEmail = maskConfigSecretSnapshot({ email: 'user@example.com' });
  assert.equal(maskedEmail.email, 'user@example.com');
  assert.equal(maskConfigSecretSnapshot({ prompt: 'user@host/path 只是示例' }).prompt, 'user@host/path 只是示例');
});

test('畸形 URL 整体脱敏后不写回地址字段，敏感键 JSON Schema 不折叠', () => {
  const masked = maskConfigSecretSnapshot({ baseApi: 'https://synthetic-user:synthetic-pass@[broken]' });
  assert.equal(masked.baseApi.includes('synthetic-'), false);
  const wholeMasked = restoreMaskedConfigSecretsWithConflicts({ baseApi: '******' }, { baseApi: 'https://api.example.test/v1' });
  assert.equal(wholeMasked.value.baseApi, undefined);
  assert.equal(wholeMasked.omitted[0].path, 'baseApi');
  assert.match(wholeMasked.omitted[0].message, /地址/);

  const schema = { apiKey: { type: 'string', description: '******' } };
  assert.deepEqual(maskConfigSecretSnapshot(schema), schema);
  assert.equal(containsMaskedConfigSecret(schema), false);
  const typeOnlySchema = { apiKey: { type: 'string' } };
  assert.deepEqual(maskConfigSecretSnapshot(typeOnlySchema), typeOnlySchema);
  // {type:'Bearer', token:'...'} 不是 JSON Schema，仍按凭据对象整体脱敏。
  assert.equal(maskConfigSecretSnapshot({ authorization: { type: 'Bearer', token: 'synthetic-token' } }).authorization, '******');
});

test('无分隔符大写凭据键识别且不误伤普通词', () => {
  for (const key of ['DBPASS', 'MYSQLPWD', 'PASSCODE', 'WIFIPASS', 'DB_PASSWORD']) {
    assert.equal(isSensitiveConfigKeySegment(key), true, key);
  }
  for (const key of ['compass', 'COMPASS', 'passed', 'PASSED', 'bypass']) {
    assert.equal(isSensitiveConfigKeySegment(key), false, key);
  }
  const masked = maskConfigSecretSnapshot({ DBPASS: 'synthetic-db', MYSQLPWD: 'synthetic-mysql', PASSCODE: 'synthetic-code', compass: 'keep' });
  assert.equal(masked.DBPASS, '******');
  assert.equal(masked.MYSQLPWD, '******');
  assert.equal(masked.PASSCODE, '******');
  assert.equal(masked.compass, 'keep');
});

test('多文件写入失败时回滚已写文件，历史只在成功后追加', async () => {
  const writeHistoryFile = path.join(configDir, 'config-history.jsonl');
  const beforeHistory = await readFile(writeHistoryFile, 'utf8').catch(() => '');
  await configControl.setMultiple({
    syntheticAtomicA: { v: 1 },
    syntheticAtomicB: { v: 1 },
  }, { recordHistory: false });
  const atomicAPath = path.join(configDir, 'syntheticAtomicA.json');
  const atomicBPath = path.join(configDir, 'syntheticAtomicB.json');
  const originalOpen = fs.promises.open;
  const openMock = mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await originalOpen.call(fs.promises, file, ...args);
    if (!String(file).includes('syntheticAtomicB.json')) return handle;
    return {
      writeFile: async (data, ...writeArgs) => {
        if (String(data).includes('"v": 2')) throw new Error('synthetic atomic write failure');
        return handle.writeFile(data, ...writeArgs);
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  });
  try {
    await assert.rejects(
      configControl.setMultiple({ syntheticAtomicA: { v: 2 }, syntheticAtomicB: { v: 2 } }),
      (error) => {
        assert.match(error.message, /synthetic atomic write failure/);
        assert.equal(error.rolledBack, true);
        assert.match(error.message, /已恢复配置文件/);
        return true;
      },
    );
  } finally {
    openMock.mock.restore();
  }
  assert.deepEqual(configControl.get('syntheticAtomicA'), { v: 1 });
  assert.deepEqual(configControl.get('syntheticAtomicB'), { v: 1 });
  assert.deepEqual(JSON.parse(await readFile(atomicAPath, 'utf8')), { v: 1 });
  assert.deepEqual(JSON.parse(await readFile(atomicBPath, 'utf8')), { v: 1 });
  assert.equal((await readFile(writeHistoryFile, 'utf8').catch(() => '')), beforeHistory);
  assert.equal((await readdir(configDir)).some(file => file.endsWith('.tmp')), false);
});

test('单文件写入失败不截断原文件、不更新缓存也不追加历史', async () => {
  await configControl.set('syntheticSetAtomic', { v: 1, note: 'keep' }, { recordHistory: false });
  const filePath = path.join(configDir, 'syntheticSetAtomic.json');
  const historyBefore = await readFile(historyFile, 'utf8').catch(() => '');
  const originalOpen = fs.promises.open;
  const openMock = mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await originalOpen.call(fs.promises, file, ...args);
    if (!String(file).includes('syntheticSetAtomic.json')) return handle;
    return {
      writeFile: async (data, ...writeArgs) => {
        if (String(data).includes('"v": 2')) throw new Error('synthetic single write failure');
        return handle.writeFile(data, ...writeArgs);
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  });
  try {
    await assert.rejects(configControl.set('syntheticSetAtomic', { v: 2 }), /synthetic single write failure/);
  } finally {
    openMock.mock.restore();
  }
  assert.deepEqual(configControl.get('syntheticSetAtomic'), { v: 1, note: 'keep' });
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), { v: 1, note: 'keep' });
  assert.equal(await readFile(historyFile, 'utf8').catch(() => ''), historyBefore);
  assert.equal((await readdir(configDir)).some(file => file.includes('syntheticSetAtomic.json') && file.endsWith('.tmp')), false);
});

test('历史回滚缺敏感键且绑定未变时保留当前值，非敏感新增字段按快照删除', async () => {
  const current = {
    baseApi: 'https://new.example.test/v1',
    apiKey: 'synthetic-current-key',
    addedLater: true,
  };
  await configControl.set('syntheticMissingSecretRollback', current, { recordHistory: false });
  await writeHistory([{
    id: 'missing-secret-history',
    files: {
      syntheticMissingSecretRollback: {
        beforeExists: true,
        before: { baseApi: 'https://new.example.test/v1' },
      },
    },
    changes: [],
  }]);
  const result = await configControl.rollbackHistory('missing-secret-history');
  assert.equal(result.credentialOmitted.length, 0);
  assert.deepEqual(configControl.get('syntheticMissingSecretRollback'), {
    baseApi: 'https://new.example.test/v1',
    apiKey: 'synthetic-current-key',
  });
  assert.deepEqual(
    JSON.parse(await readFile(path.join(configDir, 'syntheticMissingSecretRollback.json'), 'utf8')),
    { baseApi: 'https://new.example.test/v1', apiKey: 'synthetic-current-key' },
  );
});

async function waitForConfigValue(key, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(configControl.get(key))) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

test('配置热更新目录监听在原子 rename 替换文件后仍生效', async () => {
  await configControl.init();
  try {
    const watchPath = path.join(configDir, 'syntheticWatchedConfig.json');
    await writeFile(watchPath, JSON.stringify({ v: 1 }), 'utf8');
    assert.equal(await waitForConfigValue('syntheticWatchedConfig', value => value?.v === 1), true);

    // 原子写会用 rename 替换 inode：目录级监听必须继续收到后续变更。
    await configControl.set('syntheticWatchedConfig', { v: 2 }, { recordHistory: false });
    assert.deepEqual(configControl.get('syntheticWatchedConfig'), { v: 2 });
    await writeFile(watchPath, JSON.stringify({ v: 3 }), 'utf8');
    assert.equal(await waitForConfigValue('syntheticWatchedConfig', value => value?.v === 3), true);
  } finally {
    configControl.closeWatchers();
  }
});

test('历史回滚多文件写入失败时恢复已改文件，缓存保持一致', async () => {
  await configControl.setMultiple({
    syntheticRollbackAtomicA: { v: 1 },
    syntheticRollbackAtomicB: { v: 1 },
  }, { recordHistory: false });
  const aPath = path.join(configDir, 'syntheticRollbackAtomicA.json');
  const bPath = path.join(configDir, 'syntheticRollbackAtomicB.json');
  await writeHistory([{
    id: 'atomic-rollback-history',
    files: {
      syntheticRollbackAtomicA: { beforeExists: true, before: { v: 0 } },
      syntheticRollbackAtomicB: { beforeExists: true, before: { v: 0 } },
    },
    changes: [],
  }]);
  const originalOpen = fs.promises.open;
  const openMock = mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await originalOpen.call(fs.promises, file, ...args);
    if (!String(file).includes('syntheticRollbackAtomicB.json')) return handle;
    return {
      writeFile: async (data, ...writeArgs) => {
        if (String(data).includes('"v": 0')) throw new Error('synthetic rollback atomic failure');
        return handle.writeFile(data, ...writeArgs);
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  });
  try {
    await assert.rejects(
      configControl.rollbackHistory('atomic-rollback-history'),
      (error) => {
        assert.match(error.message, /synthetic rollback atomic failure/);
        assert.equal(error.rolledBack, true);
        assert.match(error.message, /已恢复配置文件/);
        return true;
      },
    );
  } finally {
    openMock.mock.restore();
  }
  assert.deepEqual(configControl.get('syntheticRollbackAtomicA'), { v: 1 });
  assert.deepEqual(configControl.get('syntheticRollbackAtomicB'), { v: 1 });
  assert.deepEqual(JSON.parse(await readFile(aPath, 'utf8')), { v: 1 });
  assert.deepEqual(JSON.parse(await readFile(bPath, 'utf8')), { v: 1 });
});

test('凭据键优先于 JSON Schema 识别，伪 Schema 数据叶子逐叶脱敏且可恢复', () => {
  // {type:'basic', username, password} 是凭据对象，不能因为含 type 键就整体跳过脱敏。
  const basicCredential = { type: 'basic', username: 'synthetic-basic-user', password: 'synthetic-basic-pass' };
  const nested = {
    auth: basicCredential,
    username: { type: 'basic', user: 'synthetic-custom-user', pass: 'synthetic-custom-pass' },
  };
  const masked = maskConfigSecretSnapshot(nested);
  for (const secret of [
    'synthetic-basic-user', 'synthetic-basic-pass',
    'synthetic-custom-user', 'synthetic-custom-pass',
  ]) {
    assert.equal(JSON.stringify(masked).includes(secret), false, secret);
  }
  assert.equal(containsMaskedConfigSecret(masked), true);
  // 历史读取会对已脱敏快照再次脱敏：必须幂等，否则结构会一次比一次丢失。
  assert.deepEqual(maskConfigSecretSnapshot(masked), masked);
  assert.deepEqual(restoreMaskedConfigSecrets(masked, nested), nested);

  // 敏感键下的 {type:'string', value:'secret'} 表面像 Schema，实际是凭据对象。
  const pseudoSchema = { apiKey: { type: 'string', value: 'synthetic-pseudo-schema-secret' } };
  const maskedPseudoSchema = maskConfigSecretSnapshot(pseudoSchema);
  assert.equal(JSON.stringify(maskedPseudoSchema).includes('synthetic-pseudo-schema-secret'), false);
  assert.deepEqual(maskedPseudoSchema.apiKey, { type: '******', value: '******' });
  assert.deepEqual(maskConfigSecretSnapshot(maskedPseudoSchema), maskedPseudoSchema);
  assert.equal(containsMaskedConfigSecret(maskedPseudoSchema), true);
  assert.deepEqual(restoreMaskedConfigSecrets(maskedPseudoSchema, pseudoSchema), pseudoSchema);

  // JSON 字符串里的同类结构同样不能出现明文。
  const mcp = JSON.stringify({
    auth: { type: 'basic', username: 'synthetic-mcp-user', password: 'synthetic-mcp-pass' },
    username: { type: 'basic', user: 'synthetic-mcp-custom-user', pass: 'synthetic-mcp-custom-pass' },
  });
  const maskedMcp = maskConfigSecretSnapshot({ zcodeMcpServers: mcp });
  assert.doesNotMatch(JSON.stringify(maskedMcp), /synthetic-mcp-/);
  assert.deepEqual(restoreMaskedConfigSecrets(maskedMcp, { zcodeMcpServers: mcp }), { zcodeMcpServers: mcp });

  // 纯 Schema 描述对象（无数据叶子）仍按 Schema 处理，不误判为凭据。
  const schemaOnly = { type: 'string', description: 'Minecraft 玩家用户名' };
  assert.deepEqual(maskConfigSecretSnapshot({ username: schemaOnly }).username, schemaOnly);
});

test('imageConfig apiKey 按 imageMode 绑定实际端点，模式切换绝不复用当前密钥', () => {
  const base = { baseApi: 'https://main.example.test/v1', apiKey: 'synthetic-main-key' };
  const addresses = {
    baseApi: 'https://images.example.test/v1',
    jimengApiUrl: 'https://jimeng.example.test',
  };
  const current = { ...base, imageConfig: { imageMode: 'openai', ...addresses, apiKey: 'synthetic-image-key' } };
  const snapshot = { ...base, apiKey: '******', imageConfig: { imageMode: 'jimeng', ...addresses, apiKey: '******' } };

  // 地址完全相同但模式 openai → jimeng 切换：密钥会发往另一个端点，必须冲突。
  const switched = restoreMaskedConfigSecretsWithConflicts(snapshot, current);
  assert.equal(switched.value.imageConfig.apiKey, undefined);
  assert.deepEqual(switched.conflicts.map(item => item.path), ['imageConfig.apiKey']);
  assert.equal(switched.omitted.length, 0);

  // 模式与选中地址都一致时才复用。
  const sameMode = restoreMaskedConfigSecretsWithConflicts(
    { ...snapshot, imageConfig: { ...snapshot.imageConfig, imageMode: 'openai' } },
    current,
  );
  assert.equal(sameMode.value.imageConfig.apiKey, 'synthetic-image-key');
  assert.equal(sameMode.conflicts.length, 0);

  // openai 模式下未使用的 jimengApiUrl 变化不应阻断回滚（作用域按模式收窄）。
  const unrelatedAddress = restoreMaskedConfigSecretsWithConflicts(
    { ...snapshot, imageConfig: { ...snapshot.imageConfig, imageMode: 'openai', jimengApiUrl: 'https://jimeng-old.example.test' } },
    current,
  );
  assert.equal(unrelatedAddress.value.imageConfig.apiKey, 'synthetic-image-key');
  assert.equal(unrelatedAddress.conflicts.length, 0);

  // 当前没有可复用密钥时记录 omitted，也不能把哨兵写回。
  const emptyCurrent = { ...base, imageConfig: { imageMode: 'jimeng', ...addresses, apiKey: ' ' } };
  const omittedResult = restoreMaskedConfigSecretsWithConflicts(snapshot, emptyCurrent);
  assert.equal(omittedResult.value.imageConfig.apiKey, undefined);
  assert.equal(omittedResult.conflicts.length, 0);
  assert.deepEqual(omittedResult.omitted.map(item => item.path), ['imageConfig.apiKey']);

  // fallbackApi 按自己的 imageMode 绑定端点。
  const fallbackCurrent = {
    ...base,
    imageConfig: {
      imageMode: 'openai',
      ...addresses,
      fallbackApi: { enabled: true, imageMode: 'jimeng', jimengApiUrl: 'https://jimeng-fallback.example.test', apiKey: 'synthetic-fallback-key' },
    },
  };
  const fallbackSnapshot = {
    ...base,
    apiKey: '******',
    imageConfig: {
      imageMode: 'openai',
      ...addresses,
      fallbackApi: { enabled: true, imageMode: 'openai', jimengApiUrl: 'https://jimeng-fallback.example.test', apiKey: '******' },
    },
  };
  const fallbackSwitched = restoreMaskedConfigSecretsWithConflicts(fallbackSnapshot, fallbackCurrent);
  assert.equal(fallbackSwitched.value.imageConfig.fallbackApi.apiKey, undefined);
  assert.deepEqual(fallbackSwitched.conflicts.map(item => item.path), ['imageConfig.fallbackApi.apiKey']);

  // 模式一致（jimeng）且 jimengApiUrl 未变：复用 fallback 当前密钥。
  const fallbackSame = restoreMaskedConfigSecretsWithConflicts(
    {
      ...fallbackSnapshot,
      imageConfig: {
        ...fallbackSnapshot.imageConfig,
        fallbackApi: { ...fallbackSnapshot.imageConfig.fallbackApi, imageMode: 'jimeng' },
      },
    },
    fallbackCurrent,
  );
  assert.equal(fallbackSame.value.imageConfig.fallbackApi.apiKey, 'synthetic-fallback-key');
  assert.equal(fallbackSame.conflicts.length, 0);
});

test('畸形地址回退脱敏覆盖 dbPassword/passwd/passphrase/signingKey 等敏感键', () => {
  const url = 'https://[fe80::1%25eth0]/api?dbPassword=synthetic-db&passwd=synthetic-passwd'
    + '&passphrase=synthetic-passphrase&MYSQL_PWD=synthetic-mysql&DB_PASS=synthetic-db-pass'
    + '&signingKey=synthetic-signing&encryptionKey=synthetic-encryption&authKey=synthetic-auth&q=public';
  const masked = maskConfigSecretSnapshot({ url });
  for (const secret of [
    'synthetic-db', 'synthetic-passwd', 'synthetic-passphrase', 'synthetic-mysql',
    'synthetic-db-pass', 'synthetic-signing', 'synthetic-encryption', 'synthetic-auth',
  ]) {
    assert.equal(masked.url.includes(secret), false, secret);
  }
  assert.match(masked.url, /q=public/);
  assert.match(masked.url, /\[fe80::1%25eth0\]/);
  assert.equal(containsMaskedConfigSecret(masked), true);
  assert.equal(maskConfigSecretSnapshot(masked).url, masked.url);

  // 裸 IPv6 zone 与百分号编码键名同样按大小写不敏感识别。
  const bare = '[fe80::1%eth0]:8080/path?dbPassword=synthetic-bare-db&api%5fkey=synthetic-bare-key&page=2';
  const maskedBare = maskConfigSecretSnapshot({ url: bare }).url;
  assert.doesNotMatch(maskedBare, /synthetic-bare-(?:db|key)/);
  assert.match(maskedBare, /page=2/);
  assert.match(maskedBare, /\[fe80::1%eth0\]:8080\/path/);
});

test('模板用户名与真实密码：保留用户名、密码替换为哨兵且恢复不静默丢密码', () => {
  const original = 'https://{{user}}:synthetic-real-pass@host.example.test/api?q=public';
  const masked = maskConfigSecretSnapshot({ url: original }).url;
  assert.doesNotMatch(masked, /synthetic-real-pass/);
  // 模板用户名保留（URL 序列化会百分号编码），否则恢复无法确认地址仍需密码。
  assert.match(masked, /%7B%7Buser%7D%7D:/);
  assert.equal(containsMaskedConfigSecret({ url: masked }), true);

  // 同地址恢复完整 URL（含真实密码）。
  assert.deepEqual(restoreMaskedConfigSecrets({ url: masked }, { url: original }), { url: original });

  // 当前地址已丢失密码：必须冲突/省略并保留当前值，绝不能把无密码地址静默写回。
  const missingPassword = restoreMaskedConfigSecretsWithConflicts(
    { url: masked },
    { url: 'https://{{user}}@host.example.test/api?q=public' },
  );
  assert.equal(missingPassword.value.url, undefined);
  assert.equal(missingPassword.conflicts.length + missingPassword.omitted.length, 1);

  // 畸形地址（IPv6 zone）走文本回退时同样保留模板用户名并掩码真实密码。
  const malformed = 'https://{{user}}:synthetic-real-pass@[fe80::1%25eth0]/api';
  const maskedMalformed = maskConfigSecretSnapshot({ url: malformed }).url;
  assert.doesNotMatch(maskedMalformed, /synthetic-real-pass/);
  assert.match(maskedMalformed, /{{user}}/);
  assert.match(maskedMalformed, /\[fe80::1%25eth0\]/);
});

test('敏感键下纯 Schema 的字面掩码原样保留，口令类小写键正确脱敏', () => {
  // 先识别 Schema 再判断掩码：字面 ****** 不是未替换哨兵，不能整段丢弃。
  const schema = { apiKey: { type: 'string', description: '******' } };
  assert.deepEqual(maskConfigSecretSnapshot(schema), schema);
  const restored = restoreMaskedConfigSecretsWithConflicts(schema, {});
  assert.deepEqual(restored.value, schema);
  assert.equal(restored.conflicts.length, 0);
  assert.equal(restored.omitted.length, 0);

  for (const key of ['passcode', 'dbPasscode', 'loginPasscode', 'pinCode', 'secretCode', 'dbPassword', 'passphrase']) {
    assert.equal(isSensitiveConfigKeySegment(key), true, key);
  }
  for (const key of ['zipCode', 'statusCode', 'postcode', 'barcode', 'qrcode', 'countryCode']) {
    assert.equal(isSensitiveConfigKeySegment(key), false, key);
  }
  const masked = maskConfigSecretSnapshot({
    passcode: 'synthetic-passcode',
    dbPasscode: 'synthetic-db-passcode',
    loginPasscode: 'synthetic-login-passcode',
    pinCode: 'synthetic-pin',
    secretCode: 'synthetic-secret-code',
    zipCode: 'keep-zip',
  });
  assert.doesNotMatch(JSON.stringify(masked), /synthetic-(?:passcode|db-passcode|login-passcode|pin|secret-code)/);
  assert.equal(masked.zipCode, 'keep-zip');
});

test('配置历史的凭据对象与伪 Schema 落盘无明文，且再次脱敏保持稳定', async () => {
  const config = {
    auth: { type: 'basic', username: 'synthetic-history-basic-user', password: 'synthetic-history-basic-pass' },
    username: { type: 'basic', user: 'synthetic-history-custom-user', pass: 'synthetic-history-custom-pass' },
    apiKey: { type: 'string', value: 'synthetic-history-pseudo-schema' },
    zcodeMcpServers: JSON.stringify({
      auth: { type: 'basic', username: 'synthetic-history-mcp-user', password: 'synthetic-history-mcp-pass' },
    }),
  };
  await configControl.set('syntheticCredentialObjectHistory', config);
  const rawHistory = await readFile(historyFile, 'utf8');
  assert.doesNotMatch(rawHistory, /synthetic-history-(?:basic|custom|mcp)-(?:user|pass)/);
  assert.doesNotMatch(rawHistory, /synthetic-history-pseudo-schema/);
  const entry = (await readHistory()).find(item => item.files?.syntheticCredentialObjectHistory);
  assert.ok(entry);
  assert.match(JSON.stringify(entry), /\*\*\*\*\*\*/);
  // 历史读取会脱敏回写：已脱敏条目再次脱敏后的落盘内容必须完全一致。
  assert.equal(JSON.stringify(maskConfigHistoryEntry(entry)), JSON.stringify(entry));
});

test('配置名按已知规范名大小写不敏感映射，动态名称保留且同批冲突报错', async () => {
  await configControl.set('AI', { apiKey: 'synthetic-canonical-key', baseApi: 'https://ai.example.test/v1' }, { recordHistory: false });
  assert.deepEqual(configControl.get('ai'), { apiKey: 'synthetic-canonical-key', baseApi: 'https://ai.example.test/v1' });
  assert.deepEqual(configControl.get('AI'), configControl.get('ai'));
  assert.deepEqual(
    JSON.parse(await readFile(path.join(configDir, 'ai.json'), 'utf8')),
    { apiKey: 'synthetic-canonical-key', baseApi: 'https://ai.example.test/v1' },
  );

  // 已知 camelCase 配置名保留权威拼写，不被改成全小写。
  await configControl.set('IMAGEMONITOR', { enabled: true }, { recordHistory: false });
  assert.deepEqual(configControl.get('imageMonitor'), { enabled: true });
  assert.deepEqual(JSON.parse(await readFile(path.join(configDir, 'imageMonitor.json'), 'utf8')), { enabled: true });
  await configControl.set('CORECONFIG', { usageControl: { enabled: false } }, { recordHistory: false });
  assert.deepEqual(configControl.get('coreConfig'), { usageControl: { enabled: false } });
  assert.equal((await readdir(configDir)).includes('coreConfig.json'), true);
  assert.equal((await readdir(configDir)).includes('imagemonitor.json'), false);
  assert.equal((await readdir(configDir)).includes('AI.json'), false);

  // 动态配置名（help-diy/featureToggleBackup）保留原样且大小写不敏感命中同一缓存键。
  await configControl.set('featureToggleBackup', { enabled: false }, { recordHistory: false });
  await configControl.set('help-diy', { items: [] }, { recordHistory: false });
  assert.deepEqual(configControl.get('FEATURETOGGLEBACKUP'), { enabled: false });
  assert.deepEqual(configControl.get('HELP-DIY'), { items: [] });
  assert.equal((await readdir(configDir)).includes('featureToggleBackup.json'), true);

  // 同一批里 AI/ai 会写同一个 Windows 文件：整体拒绝且不改动已有配置。
  await assert.rejects(
    configControl.setMultiple({ imageMonitor: { enabled: false }, IMAGEMONITOR: { enabled: false } }),
    /配置名大小写冲突/,
  );
  // 先 trim 再比较：' ai' 与 'ai' 归一化后也会写同一个文件，必须在写盘前拒绝。
  await assert.rejects(
    configControl.setMultiple({ ' ai': { enabled: true }, ai: { enabled: false } }),
    /配置名大小写冲突/,
  );
  assert.deepEqual(configControl.get('imageMonitor'), { enabled: true });
  assert.deepEqual(JSON.parse(await readFile(path.join(configDir, 'imageMonitor.json'), 'utf8')), { enabled: true });

  // 非法名称仍然拒绝。
  await assert.rejects(configControl.set('__proto__', {}), /非法配置文件名/);
});

test('回滚遇到 imageMode 切换时整体拒绝，文件与缓存保持不变', async () => {
  const current = {
    baseApi: 'https://main.example.test/v1',
    apiKey: 'synthetic-main-key',
    imageConfig: {
      imageMode: 'openai',
      baseApi: 'https://images.example.test/v1',
      jimengApiUrl: 'https://jimeng.example.test',
      apiKey: 'synthetic-image-key',
    },
  };
  await configControl.set('syntheticImageModeRollback', current, { recordHistory: false });
  await writeHistory([{
    id: 'image-mode-switch-history',
    files: {
      syntheticImageModeRollback: {
        beforeExists: true,
        before: {
          baseApi: 'https://main.example.test/v1',
          apiKey: '******',
          imageConfig: {
            imageMode: 'jimeng',
            baseApi: 'https://images.example.test/v1',
            jimengApiUrl: 'https://jimeng.example.test',
            apiKey: '******',
          },
        },
      },
    },
    changes: [],
  }]);
  const historyBefore = await readFile(historyFile, 'utf8');
  await assert.rejects(configControl.rollbackHistory('image-mode-switch-history'), error => {
    assert.equal(error.code, CONFIG_HISTORY_CREDENTIAL_CONFLICT);
    assert.equal(
      error.conflicts.some(item => item.path.endsWith('imageConfig.apiKey')),
      true,
      JSON.stringify(error.conflicts),
    );
    return true;
  });
  assert.equal(await readFile(historyFile, 'utf8'), historyBefore);
  assert.deepEqual(configControl.get('syntheticImageModeRollback'), current);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(configDir, 'syntheticImageModeRollback.json'), 'utf8')),
    current,
  );
});

test('普通键下的凭据描述对象 auth:{type,value} 在快照、JSON 字符串与恢复中都不出现明文', () => {
  const config = {
    server: { auth: { type: 'Bearer', value: 'synthetic-descriptor-secret' } },
    zcodeMcpServers: JSON.stringify({
      mcpServers: { demo: { auth: { type: 'Bearer', value: 'synthetic-json-descriptor-secret' } } },
    }),
  };
  const masked = maskConfigSecretSnapshot(config);
  assert.doesNotMatch(JSON.stringify(masked), /synthetic-(?:json-)?descriptor-secret/);
  assert.deepEqual(masked.server.auth, { type: '******', value: '******' });
  const maskedMcp = JSON.parse(masked.zcodeMcpServers);
  assert.deepEqual(maskedMcp.mcpServers.demo.auth, { type: '******', value: '******' });
  assert.equal(containsMaskedConfigSecret(masked), true);
  assert.equal(containsMaskedConfigSecret({ server: { auth: { type: '******', value: '******' } } }), true);
  // 历史读取会再次脱敏已落盘快照：必须幂等，不能把描述对象折叠或重新漏出明文。
  assert.deepEqual(maskConfigSecretSnapshot(masked), masked);

  // 同结构的当前描述对象按叶复用，不写回掩码。
  const current = {
    server: { auth: { type: 'Bearer', value: 'synthetic-current-descriptor' } },
    zcodeMcpServers: JSON.stringify({
      mcpServers: { demo: { auth: { type: 'Bearer', value: 'synthetic-current-json-descriptor' } } },
    }),
  };
  const restored = restoreMaskedConfigSecretsWithConflicts(masked, current);
  assert.deepEqual(restored.value.server.auth, { type: 'Bearer', value: 'synthetic-current-descriptor' });
  assert.equal(restored.value.zcodeMcpServers, current.zcodeMcpServers);
  assert.equal(restored.conflicts.length, 0);
  assert.equal(restored.omitted.length, 0);

  // 当前没有可复用凭据：整体省略描述对象，绝不把 ****** 写回。
  const noCurrent = restoreMaskedConfigSecretsWithConflicts(masked, {});
  assert.equal(JSON.stringify(noCurrent.value).includes('******'), false);
  assert.equal(noCurrent.conflicts.length, 0);
  assert.ok(noCurrent.omitted.length > 0);

  // 顶层 auth 配置（groups 等普通字段，没有直接数据叶子）保持原递归，不被误伤。
  const authConfig = { auth: { enabled: true, groups: [{ id: 1, name: 'group-a' }] } };
  assert.deepEqual(maskConfigSecretSnapshot(authConfig), authConfig);
  assert.deepEqual(restoreMaskedConfigSecrets(maskConfigSecretSnapshot(authConfig), authConfig), authConfig);
});

test('配置历史落盘与变更预览对 auth 描述对象不出现明文', async () => {
  const config = {
    zcodeMcpServers: JSON.stringify({
      mcpServers: { demo: { auth: { type: 'Bearer', value: 'synthetic-history-descriptor' } } },
    }),
  };
  await configControl.set('syntheticDescriptorHistory', config);
  const rawHistory = await readFile(historyFile, 'utf8');
  assert.doesNotMatch(rawHistory, /synthetic-history-descriptor/);
  const entry = (await readHistory()).find(item => item.files?.syntheticDescriptorHistory);
  assert.ok(entry);
  assert.match(JSON.stringify(entry), /\*\*\*\*\*\*/);
  assert.equal(JSON.stringify(maskConfigHistoryEntry(entry)), JSON.stringify(entry));

  // 直接对象字段的扁平变更路径（auth.value）也必须脱敏，备份/历史预览不能泄露。
  const preview = maskConfigHistoryEntry({
    files: {
      syntheticDescriptorPreview: {
        beforeExists: true,
        before: { auth: { type: 'Bearer', value: 'synthetic-preview-descriptor' } },
      },
    },
    changes: [{
      key: 'syntheticDescriptorPreview.auth.value',
      before: 'synthetic-preview-descriptor',
      after: 'synthetic-preview-descriptor',
    }],
  });
  assert.doesNotMatch(JSON.stringify(preview), /synthetic-preview-descriptor/);
  assert.equal(preview.files.syntheticDescriptorPreview.before.auth.value, '******');
  assert.equal(preview.changes[0].before, '******');
});


test('缺省凭据使用与掩码凭据相同的绑定，并且冲突信息不含地址或值', () => {
  const old = 'https://old.example.test/service';
  const now = 'https://current.example.test/service';
  const cases = [
    [{ baseApi: old }, { baseApi: now, apiKey: 'synthetic-ai' }, 'apiKey'],
    [{ underlyingAI: { apiEndpoint: old } }, { underlyingAI: { apiEndpoint: now, apiKey: 'synthetic-underlying' } }, 'underlyingAI.apiKey'],
    [{ underlyingAiBase: old }, { underlyingAiBase: now, apiKey: 'synthetic-underlying-base' }, 'apiKey'],
    [{ deepseek: { baseUrl: old } }, { deepseek: { baseUrl: now, apiKey: 'synthetic-deepseek' } }, 'deepseek.apiKey'],
    [{ service: { uri: old, env: {} } }, { service: { uri: now, env: { SERVICE_TOKEN: 'synthetic-env' } } }, 'service.env.SERVICE_TOKEN'],
    [{ smtpHost: 'smtp.example.test', smtpPort: 587 }, { smtpHost: 'smtp.example.test', smtpPort: 465, smtpPass: 'synthetic-smtp' }, 'smtpPass'],
    [{ endpoint: old, headers: {} }, { endpoint: now, headers: { 'X-Acme-Auth': 'synthetic-header' } }, 'headers.X-Acme-Auth'],
    [{ service: { destinationEndpoint: old, query: { q: 'public' } } }, { service: { destinationEndpoint: now, query: { vendorSignature: 'synthetic-query' } } }, 'service.query.vendorSignature'],
    [{ endpoint: old, auth: { type: 'Bearer' } }, { endpoint: now, auth: { type: 'Bearer', value: 'synthetic-auth' } }, 'auth.value'],
    [{ serviceJson: JSON.stringify({ uri: old, env: {} }) }, { serviceJson: JSON.stringify({ uri: now, env: { SERVICE_TOKEN: 'synthetic-json' } }) }, 'serviceJson.env.SERVICE_TOKEN'],
  ];
  for (const [incoming, current, expectedPath] of cases) {
    const restored = restoreMaskedConfigSecretsWithConflicts(incoming, current);
    assert.deepEqual(restored.conflicts.map(item => item.path), [expectedPath]);
    assert.doesNotMatch(JSON.stringify(restored), /synthetic-|current\.example\.test/);
  }
  const unchanged = restoreMaskedConfigSecretsWithConflicts(
    { endpoint: now, headers: { Accept: 'application/json' }, auth: { type: 'Bearer' } },
    { endpoint: now, headers: { 'X-Acme-Auth': 'synthetic-header' }, auth: { type: 'Bearer', value: 'synthetic-auth' } },
  );
  assert.deepEqual(unchanged, {
    value: { endpoint: now, headers: { Accept: 'application/json', 'X-Acme-Auth': 'synthetic-header' }, auth: { type: 'Bearer', value: 'synthetic-auth' } },
    conflicts: [], omitted: [],
  });
});

test('显式提供的凭据及混合掩码按各自位置恢复', () => {
  const endpoint = 'https://provider.example.test/service';
  const incoming = {
    endpoint,
    apiKey: 'synthetic-incoming-key',
    headers: { 'X-Acme-Auth': 'synthetic-incoming-header', 'X-Acme-Signature': '******' },
    auth: { type: 'Bearer', value: 'synthetic-incoming-auth' },
    transportJson: JSON.stringify({ endpoint, apiKey: 'synthetic-incoming-json', password: '******' }),
    url: `${endpoint}?signature=synthetic-incoming-signature&token=******`,
  };
  const current = {
    endpoint,
    apiKey: 'synthetic-current-key',
    headers: { 'X-Acme-Auth': 'synthetic-current-header', 'x-acme-signature': 'synthetic-current-signature' },
    auth: { type: 'Bearer', value: 'synthetic-current-auth' },
    transportJson: JSON.stringify({ endpoint, apiKey: 'synthetic-current-json', password: 'synthetic-current-pass' }),
    url: `${endpoint}?signature=synthetic-current-signature&token=synthetic-current-url-token`,
  };
  const restored = restoreMaskedConfigSecretsWithConflicts(incoming, current);
  assert.deepEqual(restored, {
    value: {
      ...incoming,
      headers: { ...incoming.headers, 'X-Acme-Signature': 'synthetic-current-signature' },
      transportJson: JSON.stringify({ endpoint, apiKey: 'synthetic-incoming-json', password: 'synthetic-current-pass' }),
      url: `${endpoint}?signature=synthetic-incoming-signature&token=synthetic-current-url-token`,
    },
    conflicts: [], omitted: [],
  });
});

test('凭据 URL 列表按两侧唯一有效地址匹配，拒绝重复和有歧义的路由', () => {
  const one = 'https://one.example.test/api?route=one&token=synthetic-first';
  const two = 'https://two.example.test/api?token=synthetic-second&route=two';
  const incoming = maskConfigSecretSnapshot({ urls: [two, one] });
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts(incoming, { urls: [one, two] }), {
    value: { urls: [two, one] }, conflicts: [], omitted: [],
  });
  for (const [saved, now] of [
    [incoming, { urls: [one, one.replace('synthetic-first', 'synthetic-duplicate'), two] }],
    [maskConfigSecretSnapshot({ urls: [one, one] }), { urls: [one] }],
    [maskConfigSecretSnapshot({ urls: [one + '&route=last'] }), { urls: [one + '&route=last'] }],
    [maskConfigSecretSnapshot({ urls: [one.replace('https:', '')] }), { urls: [one] }],
  ]) {
    const result = restoreMaskedConfigSecretsWithConflicts(saved, now);
    assert.ok(result.conflicts.length);
    assert.equal(containsMaskedConfigSecret(result.value), false);
    assert.doesNotMatch(JSON.stringify(result.conflicts), /synthetic-|example\.test/);
  }
  const omitted = restoreMaskedConfigSecretsWithConflicts(incoming, { urls: ['https://public.example.test'] });
  assert.deepEqual(omitted.value, { urls: [] });
  assert.equal(omitted.conflicts.length, 0);
  assert.equal(omitted.omitted.length, 2);
});

test('自定义请求头与查询凭据在对象、条目、参数和 URL 中脱敏并可恢复', () => {
  const original = {
    endpoint: 'https://service.example.test/endpoint',
    headers: { 'X-Acme-Auth': 'synthetic-header', 'X-App-Signature-V2': 'synthetic-header-signature', Accept: 'application/json' },
    query: [{ name: 'vendorSignature', value: 'synthetic-query' }, { name: 'authMode', value: 'public' }],
    args: ['--header', 'X-Client-Signature: synthetic-arg', 'X-Acme-Auth: synthetic-line'],
    url: 'https://service.example.test/path?vendorSignature=synthetic-url&authMode=public#vendor-auth=synthetic-fragment',
  };
  const masked = maskConfigSecretSnapshot(original);
  assert.doesNotMatch(JSON.stringify(masked), /synthetic-/);
  assert.equal(masked.headers.Accept, 'application/json');
  assert.equal(masked.query[1].value, 'public');
  assert.match(masked.url, /authMode=public/);
  assert.deepEqual(maskConfigSecretSnapshot(masked), masked);
  assert.equal(containsMaskedConfigSecret(masked), true);
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts(masked, original), { value: original, conflicts: [], omitted: [] });
});


test('rename 重试失败时保留原文件、缓存及历史', async () => {
  const key = 'syntheticRenameRetry';
  const target = path.join(configDir, `${key}.json`);
  await configControl.set(key, { v: 1 }, { recordHistory: false });
  const original = await readFile(target, 'utf8');
  const beforeHistory = await readFile(historyFile, 'utf8');
  const rename = fs.promises.rename;
  let attempts = 0;
  const renameMock = mock.method(fs.promises, 'rename', async (source, destination) => {
    if (destination !== target) return rename(source, destination);
    attempts += 1;
    assert.equal(await readFile(target, 'utf8'), original);
    throw Object.assign(new Error('synthetic rename failure'), { code: 'EPERM' });
  });
  try {
    await assert.rejects(configControl.set(key, { v: 2 }), /synthetic rename failure/);
    assert.equal(attempts, 2);
    assert.equal(await readFile(target, 'utf8'), original);
    assert.deepEqual(configControl.get(key), { v: 1 });
    assert.equal(await readFile(historyFile, 'utf8'), beforeHistory);
    assert.equal((await readdir(configDir)).some(file => file.startsWith(`${key}.json.`)), false);
  } finally {
    renameMock.mock.restore();
  }
});

test('部分补偿失败时准确报告结果，并从磁盘同步恢复成功和失败的缓存', async () => {
  const updated = 'syntheticCompensateFailed';
  const restored = 'syntheticCompensateRestored';
  const failed = 'syntheticBatchFailed';
  await configControl.setMultiple({ [updated]: { v: 1 }, [restored]: { v: 1 }, [failed]: { v: 1 } }, { recordHistory: false });
  const preWriteContent = '{"v":3}\n';
  const restoredPath = path.join(configDir, `${restored}.json`);
  await writeFile(restoredPath, preWriteContent, 'utf8');
  const beforeHistory = await readFile(historyFile, 'utf8');
  const rename = fs.promises.rename;
  let updatedWrites = 0;
  const renameMock = mock.method(fs.promises, 'rename', async (source, destination) => {
    if (destination === path.join(configDir, `${failed}.json`)
      || (destination === path.join(configDir, `${updated}.json`) && ++updatedWrites > 1)) {
      throw new Error('synthetic compensation test failure');
    }
    return rename(source, destination);
  });
  try {
    await assert.rejects(configControl.setMultiple({ [updated]: { v: 2 }, [restored]: { v: 2 }, [failed]: { v: 2 } }), (error) => {
      assert.equal(error.rolledBack, false);
      assert.deepEqual(error.rollbackFailedKeys, [updated]);
      assert.deepEqual(error.rolledBackKeys, [restored]);
      return true;
    });
    assert.deepEqual(configControl.get(updated), { v: 2 });
    assert.deepEqual(configControl.get(restored), { v: 3 });
    assert.deepEqual(configControl.get(failed), { v: 1 });
    assert.equal(await readFile(restoredPath, 'utf8'), preWriteContent);
    assert.equal(await readFile(historyFile, 'utf8'), beforeHistory);
  } finally {
    renameMock.mock.restore();
  }
});

test('目录监听清除已删除配置，且在存在大小写变体时读取规范文件', async () => {
  await configControl.init();
  try {
    const key = 'syntheticWatchCanonical';
    const canonical = path.join(configDir, `${key}.json`);
    const variant = path.join(configDir, `${key.toUpperCase()}.JSON`);
    await configControl.set(key, { v: 1 }, { recordHistory: false });
    await writeFile(variant, '{"v":2}', { encoding: 'utf8', flag: 'wx' }).catch(error => {
      if (error?.code !== 'EEXIST') throw error;
    });
    if ((await readdir(configDir)).includes(path.basename(variant))) {
      await configControl.reload();
      assert.deepEqual(configControl.get(key), { v: 1 });
      await writeFile(variant, '{"v":3}', 'utf8');
      await rm(variant);
    }
    await rm(canonical);
    assert.equal(await waitForConfigValue(key, value => value === undefined), true);
  } finally {
    configControl.closeWatchers();
  }
});


test('请求条目自己的地址约束缺省凭据，且持久化历史和预览中的凭据全部脱敏', async () => {
  const current = {
    query: [{ name: 'vendorSign', endpoint: 'https://query.example.test/v1', value: 'synthetic-query-entry' }],
    headers: { 'X-Project-Auth': 'synthetic-header-history' },
    url: 'https://query.example.test/v1?vendorSignature=synthetic-url-history',
  };
  const incoming = { query: [{ name: 'vendorSign', endpoint: 'https://query.example.test/v2' }] };
  const moved = restoreMaskedConfigSecretsWithConflicts(incoming, { query: current.query });
  assert.deepEqual(moved.conflicts.map(item => item.path), ['query.0.value']);
  assert.equal(moved.value.query[0].value, undefined);
  const key = 'syntheticRequestHistory';
  await configControl.set(key, current);
  const history = await readFile(historyFile, 'utf8');
  assert.doesNotMatch(history, /synthetic-(?:query-entry|header-history|url-history)/);
  const [entry] = await configControl.getHistory({ limit: 1 });
  assert.deepEqual(entry.files[key].after, maskConfigSecretSnapshot(current));
  assert.ok(entry.changes.some(change => change.key === `${key}.headers.X-Project-Auth` && change.after === '******'));
});

test('history previews classify each side using its own complete snapshot', async () => {
  const key = 'syntheticContextualHistory';
  const before = { headers: [{ name: 'X-Project-Auth', value: 'synthetic-history-value', note: 'first' }] };
  const after = { headers: [{ name: 'Accept', value: 'application/json', note: 'second' }] };
  const previewKey = `${key}.headers.0.value`;
  await configControl.set(key, before, { recordHistory: false });
  const saved = await configControl.set(key, after);
  const persisted = (await readHistory()).find(entry => entry.id === saved.historyEntry.id);
  assert.deepEqual(persisted.changes.find(change => change.key === previewKey), {
    file: key, key: previewKey, type: 'modified', before: '******', after: 'application/json',
  });

  await writeHistory([{
    id: 'legacy-contextual',
    files: { [key]: { beforeExists: true, afterExists: true, before, after } },
    changes: [{ key: previewKey, before: before.headers[0].value, after: after.headers[0].value }],
  }]);
  const [legacy] = await configControl.getHistory({ limit: 1 });
  assert.deepEqual(legacy.changes[0], { key: previewKey, before: '******', after: 'application/json' });
  assert.doesNotMatch(await readFile(historyFile, 'utf8'), /synthetic-history-value/);
  assert.deepEqual(maskConfigHistoryEntry(legacy), legacy);
});

test('only complete credential placeholders remain visible', () => {
  const masked = maskConfigSecretSnapshot({
    apiKey: 'synthetic-prefix-{{token}}',
    auth: { value: 'Bearer {{token}} synthetic-suffix' },
    password: '  {{credentials.password}}  ',
    headers: { Authorization: 'Basic {{credential}}' },
    url: 'https://service.example.test/resource?token=synthetic-query-%7B%7Btoken%7D%7D',
  });
  assert.equal(masked.apiKey, '******');
  assert.equal(masked.auth.value, '******');
  assert.equal(masked.password, '  {{credentials.password}}  ');
  assert.equal(masked.headers.Authorization, 'Basic {{credential}}');
  assert.match(masked.url, /token=\*{6}/);
  assert.doesNotMatch(JSON.stringify(masked), /synthetic-/);
});

test('request URL credentials are restored by unique identity, including inline arguments', () => {
  const one = 'https://one.example.test/resource?token=synthetic-first';
  const two = 'https://two.example.test/resource?token=synthetic-second';
  const endpoint = 'https://request.example.test/v1';
  const incoming = maskConfigSecretSnapshot({ endpoint, args: [one, `--url=${two}`] });
  assert.doesNotMatch(JSON.stringify(incoming), /synthetic-/);
  const restored = restoreMaskedConfigSecretsWithConflicts(incoming, { endpoint, args: [`--url=${two}`, one] });
  assert.deepEqual(restored, { value: { endpoint, args: [one, `--url=${two}`] }, conflicts: [], omitted: [] });

  const moved = restoreMaskedConfigSecretsWithConflicts(incoming, {
    endpoint: 'https://request.example.test/v2', args: [one, `--url=${two}`],
  });
  assert.deepEqual(moved.conflicts.map(item => item.path), ['args.0', 'args.1']);
  assert.deepEqual(moved.value.args, []);
  assert.equal(containsMaskedConfigSecret(moved.value), false);
});

test('updateMultiple reads current disk values and queues planning, writes and snapshots together', async () => {
  const a = 'syntheticPlannerA';
  const b = 'syntheticPlannerB';
  await configControl.setMultiple({ [a]: { revision: 0 }, [b]: { revision: 0 } }, { recordHistory: false });
  await writeFile(path.join(configDir, `${a}.json`), '{"revision":1}', 'utf8');
  assert.equal(configControl.get(a).revision, 0);

  const update = configControl.updateMultiple(async latest => {
    assert.equal(latest[a].revision, 1);
    assert.equal(latest[b].revision, 0);
    latest[a].revision = 2;
    await Promise.resolve();
    return { files: { [a]: latest[a], [b]: { revision: 2 } }, result: 'planned' };
  });
  const snapshot = configControl.readRuntimeConfigSnapshot();
  const later = configControl.setMultiple({ [a]: { revision: 3 }, [b]: { revision: 3 } }, { recordHistory: false });
  const [result, files] = await Promise.all([update, snapshot, later]);
  assert.equal(result.result, 'planned');
  assert.deepEqual(result.historyEntry.files[a].before, { revision: 1 });
  for (const key of [a, b]) {
    const { contents } = files.find(file => file.name === `${key}.json`);
    assert.ok(Buffer.isBuffer(contents));
    assert.deepEqual(JSON.parse(contents.toString('utf8')), { revision: 2 });
    assert.deepEqual(configControl.get(key), { revision: 3 });
  }
  await assert.rejects(configControl.updateMultiple(() => { throw new Error('synthetic planner rejection'); }), /synthetic planner rejection/);
  assert.deepEqual(configControl.get(a), { revision: 3 });
});

test('image credentials use runtime defaults and inherited fallback destinations', () => {
  const baseApi = 'https://chat.example.test/v1';
  const current = { baseApi, apiKey: 'synthetic-chat', imageConfig: { apiKey: '', baseApi: '' } };
  const same = restoreMaskedConfigSecretsWithConflicts(maskConfigSecretSnapshot(current), current);
  assert.deepEqual(same, { value: current, conflicts: [], omitted: [] });
  const defaultTarget = restoreMaskedConfigSecretsWithConflicts({
    baseApi, apiKey: '******', imageConfig: { apiKey: '' },
  }, current);
  assert.deepEqual(defaultTarget.conflicts, []);
  assert.equal(resolveImageRuntimeConfig(defaultTarget.value).primary.apiKey, '');

  const config = { imageConfig: {
    imageMode: 'sd-webui',
    sdWebUi: { baseApi: 'https://primary.example.test', username: 'synthetic-user', password: 'synthetic-password' },
    fallbackApi: { enabled: true, imageMode: 'sd-webui', baseApi: 'https://fallback.example.test', sdWebUi: { baseApi: '' } },
  } };
  const masked = maskConfigSecretSnapshot(config);
  assert.deepEqual(restoreMaskedConfigSecretsWithConflicts(masked, config), { value: config, conflicts: [], omitted: [] });
  masked.imageConfig.fallbackApi.baseApi = 'https://different.example.test';
  const moved = restoreMaskedConfigSecretsWithConflicts(masked, config);
  assert.deepEqual(moved.conflicts.map(item => item.path), ['imageConfig.sdWebUi.username', 'imageConfig.sdWebUi.password']);
});

test('set undefined removes a runtime config file and records deletion history', async () => {
  const key = 'syntheticDelete';
  await configControl.set(key, { enabled: true });
  await configControl.set(key, undefined);
  assert.equal(configControl.get(key), undefined);
  await assert.rejects(readFile(path.join(configDir, `${key}.json`), 'utf8'), { code: 'ENOENT' });
  const snapshot = (await readHistory()).at(-1)?.files?.[key];
  assert.equal(snapshot?.beforeExists, true);
  assert.equal(snapshot?.afterExists, false);
});

test('backup snapshot uses one canonical JSON name, including mixed-case extensions', async () => {
  const source = await mkdtemp(path.join(configDir, 'synthetic-backup-'));
  await writeFile(path.join(source, 'IMAGEMONITOR.JSON'), '{"case":"variant"}', 'utf8');
  await writeFile(path.join(source, 'readme.txt'), 'ignored', 'utf8');
  assert.deepEqual(await configControl.readRuntimeConfigSnapshot(source), [
    { name: 'imageMonitor.json', contents: Buffer.from('{"case":"variant"}') },
  ]);
  await writeFile(path.join(source, 'imageMonitor.json'), '{"case":"canonical"}', 'utf8');
  assert.deepEqual(await configControl.readRuntimeConfigSnapshot(source), [
    { name: 'imageMonitor.json', contents: Buffer.from('{"case":"canonical"}') },
  ]);
});
