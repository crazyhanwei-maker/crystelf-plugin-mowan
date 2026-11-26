import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConfigBackupConsole } from './configBackupConsole.js';

function createHarness(initialConfigs = {}) {
  const state = {
    configs: JSON.parse(JSON.stringify(initialConfigs)),
    saved: null,
  };
  const consoleApi = createConfigBackupConsole({
    getAllConfigs: () => state.configs,
    setMultipleConfigs: async (files) => {
      state.saved = files;
    },
    configRoot: 'synthetic-config-root',
  });
  return { state, consoleApi };
}

test('配置备份导出脱敏 smtp、sdWebUI、JSON 字符串和 URL 凭据', () => {
  const mcp = JSON.stringify({
    mcpServers: {
      github: {
        command: 'npx',
        env: { GITHUB_TOKEN: 'synthetic-github-token' },
        url: 'https://synthetic-user:synthetic-pass@mcp.example.test/sse?token=synthetic-query#/x?sessdata=synthetic-sessdata',
      },
    },
  });
  const { consoleApi } = createHarness({
    config: {
      smtpHost: 'mail.example.test',
      smtpUser: 'synthetic-smtp-user',
      smtpPass: 'synthetic-smtp-pass',
      webConsolePort: 27891,
      webConsoleToken: 'synthetic-console-token',
    },
    ai: {
      baseApi: 'https://main.example.test/v1',
      apiKey: 'synthetic-chat-key',
      zcodeMcpServers: mcp,
      imageConfig: {
        imageMode: 'sd-webui',
        sdWebUi: { baseApi: 'https://sd.example.test', username: 'synthetic-sd-user', password: 'synthetic-sd-pass' },
      },
    },
  });

  const backup = consoleApi.buildBackupPayload();
  const serialized = JSON.stringify(backup);
  for (const secret of [
    'synthetic-smtp-user', 'synthetic-smtp-pass', 'synthetic-console-token', 'synthetic-chat-key',
    'synthetic-github-token', 'synthetic-query', 'synthetic-sessdata', 'synthetic-user', 'synthetic-pass',
    'synthetic-sd-user', 'synthetic-sd-pass',
  ]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(backup.files.config.webConsolePort, 27891);
  assert.equal(backup.files.ai.baseApi, 'https://main.example.test/v1');
  assert.equal(backup.files.ai.imageConfig.sdWebUi.baseApi, 'https://sd.example.test');
  assert.equal(JSON.parse(backup.files.ai.zcodeMcpServers).mcpServers.github.command, 'npx');
});

test('配置备份恢复预览不泄露当前值和备份中的凭据', () => {
  const { consoleApi } = createHarness({
    config: { smtpUser: 'synthetic-current-user', smtpPass: 'synthetic-current-pass' },
    ai: { zcodeMcpServers: JSON.stringify({ env: { GITHUB_TOKEN: 'synthetic-current-token' } }) },
  });
  const preview = consoleApi.buildRestorePreviewPayload({
    files: {
      config: { smtpUser: 'synthetic-old-user', smtpPass: 'synthetic-old-pass', webConsolePort: 3000 },
      ai: { zcodeMcpServers: JSON.stringify({ env: { GITHUB_TOKEN: 'synthetic-old-token' } }) },
    },
  });
  const serialized = JSON.stringify(preview);
  for (const secret of [
    'synthetic-current-user', 'synthetic-current-pass', 'synthetic-old-user', 'synthetic-old-pass',
    'synthetic-current-token', 'synthetic-old-token',
  ]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test('配置备份恢复缺当前值时省略字段，绝不写回掩码', async () => {
  const { state, consoleApi } = createHarness({
    config: { webConsolePort: 27891 },
    ai: { baseApi: 'https://main.example.test/v1', apiKey: 'synthetic-current-key' },
  });
  await consoleApi.restoreBackupPayload({
    files: {
      config: { webConsolePort: 3000, smtpUser: '******', smtpPass: '******' },
      ai: { baseApi: 'https://main.example.test/v1', apiKey: '******' },
    },
  });
  assert.deepEqual(state.saved, {
    config: { webConsolePort: 3000 },
    ai: { baseApi: 'https://main.example.test/v1', apiKey: 'synthetic-current-key' },
  });
  assert.equal(JSON.stringify(state.saved).includes('******'), false);
});

test('配置备份恢复结构化 JSON 字符串时复用同结构的当前值', async () => {
  const currentMcp = JSON.stringify({ mcpServers: { github: { env: { GITHUB_TOKEN: 'synthetic-current-token' } } } });
  const { state, consoleApi } = createHarness({ coreConfig: { zcodeMcpServers: currentMcp } });
  await consoleApi.restoreBackupPayload({
    files: {
      coreConfig: {
        zcodeMcpServers: JSON.stringify({ mcpServers: { github: { env: { GITHUB_TOKEN: '******' } } } }),
      },
    },
  });
  assert.equal(state.saved.coreConfig.zcodeMcpServers, currentMcp);
  assert.equal(JSON.stringify(state.saved).includes('******'), false);
});

test('配置备份恢复遇到无法安全匹配的结构化凭据时整体拒绝', async () => {
  const { state, consoleApi } = createHarness({
    coreConfig: { zcodeMcpServers: JSON.stringify({ mcpServers: { github: { env: { GITHUB_TOKEN: 'synthetic-current-token' }, url: 'https://new.example.test' } } }) },
  });
  await assert.rejects(
    consoleApi.restoreBackupPayload({
      files: {
        coreConfig: {
          zcodeMcpServers: JSON.stringify({ mcpServers: { github: { env: { GITHUB_TOKEN: '******' }, url: 'https://old.example.test' } } }),
        },
      },
    }),
    (error) => {
      assert.equal(error.code, 'CONFIG_BACKUP_CREDENTIAL_CONFLICT');
      return true;
    },
  );
  assert.equal(state.saved, null);
});
