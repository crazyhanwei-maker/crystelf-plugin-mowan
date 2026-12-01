import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createConfigBackupConsole } from './configBackupConsole.js';
import { createApiSettingsConsole } from './apiSettingsConsole.js';

function createHarness(initialConfigs = {}) {
  const state = {
    configs: JSON.parse(JSON.stringify(initialConfigs)),
    saved: null,
  };
  const consoleApi = createConfigBackupConsole({
    getAllConfigs: () => state.configs,
    updateMultipleConfigs: async planner => {
      const { files, result } = await planner(structuredClone(state.configs));
      state.saved = files;
      return { result };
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
    ai: {
      zcodeMcpServers: JSON.stringify({ env: { GITHUB_TOKEN: 'synthetic-current-token' } }),
      auth: { type: 'Bearer', value: 'synthetic-current-descriptor' },
    },
  });
  const preview = consoleApi.buildRestorePreviewPayload({
    files: {
      config: { smtpUser: 'synthetic-old-user', smtpPass: 'synthetic-old-pass', webConsolePort: 3000 },
      ai: {
        zcodeMcpServers: JSON.stringify({ env: { GITHUB_TOKEN: 'synthetic-old-token' } }),
        auth: { type: 'Bearer', value: '******' },
      },
    },
  });
  const serialized = JSON.stringify(preview);
  for (const secret of [
    'synthetic-current-user', 'synthetic-current-pass', 'synthetic-old-user', 'synthetic-old-pass',
    'synthetic-current-token', 'synthetic-old-token', 'synthetic-current-descriptor',
  ]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  const descriptorRow = preview.changedKeys.find(item => item.key === 'ai.auth.value');
  assert.ok(descriptorRow);
  assert.equal(descriptorRow.sensitive, true);
  assert.equal(descriptorRow.current, '******');
});

test('配置备份恢复缺当前值时省略字段，绝不写回掩码，并报告 omitted', async () => {
  const { state, consoleApi } = createHarness({
    config: { webConsolePort: 27891 },
    ai: { baseApi: 'https://main.example.test/v1', apiKey: 'synthetic-current-key' },
  });
  const result = await consoleApi.restoreBackupPayload({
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
  assert.equal(result.omittedSecretCount, 2);
  assert.deepEqual(result.omittedSecrets.map(item => item.path).sort(), ['config.smtpPass', 'config.smtpUser']);
  assert.match(result.warnings.join(' '), /2 个凭据\/字段未恢复/);
  assert.match(result.warnings.join(' '), /请按下列原因手动处理/);
  assert.equal(result.omittedSecrets.every(item => Boolean(item.message)), true);
});

test('fresh install 时掩码凭据被省略但恢复照常完成，不产生冲突', async () => {
  const { state, consoleApi } = createHarness({
    ai: { baseApi: 'https://main.example.test/v1' },
  });
  const result = await consoleApi.restoreBackupPayload({
    files: {
      ai: { baseApi: 'https://main.example.test/v1', apiKey: '******', modelType: 'synthetic-model' },
    },
  });
  assert.deepEqual(state.saved, {
    ai: { baseApi: 'https://main.example.test/v1', modelType: 'synthetic-model' },
  });
  assert.equal(result.omittedSecretCount, 1);
  assert.equal(result.omittedSecrets[0].path, 'ai.apiKey');
  assert.match(result.warnings[0], /请按下列原因手动处理/);
  assert.match(result.omittedSecrets[0].message, /当前配置没有可沿用的凭据/);
  assert.equal(JSON.stringify(result).includes('******'), false);
});

test('恢复只对 selectedFiles 做凭据冲突检测，未勾选文件的冲突不阻断', async () => {
  const { state, consoleApi } = createHarness({
    config: { webConsolePort: 27891 },
    coreConfig: {
      zcodeMcpServers: JSON.stringify({ mcpServers: { github: { env: { GITHUB_TOKEN: 'synthetic-current-token' }, url: 'https://new.example.test' } } }),
    },
  });
  const result = await consoleApi.restoreBackupPayload({
    files: {
      config: { webConsolePort: 3000 },
      coreConfig: {
        zcodeMcpServers: JSON.stringify({ mcpServers: { github: { env: { GITHUB_TOKEN: '******' }, url: 'https://old.example.test' } } }),
      },
    },
    selectedFiles: ['config'],
  });
  assert.deepEqual(state.saved, { config: { webConsolePort: 3000 } });
  assert.deepEqual(result.restoredKeys, ['config']);
});

test('非敏感文本恰好是 ****** 时备份恢复原样保留', async () => {
  const { state, consoleApi } = createHarness({
    ai: { baseApi: 'https://main.example.test/v1', prompt: '******', fallbackReply: '******' },
  });
  await consoleApi.restoreBackupPayload({
    files: {
      ai: { baseApi: 'https://main.example.test/v1', prompt: '******', fallbackReply: '******' },
    },
  });
  assert.deepEqual(state.saved, {
    ai: { baseApi: 'https://main.example.test/v1', prompt: '******', fallbackReply: '******' },
  });
});

test('备份中缺失的当前敏感键预览为保留凭据，非敏感键明确将删除', async () => {
  const { state, consoleApi } = createHarness({
    ai: {
      baseApi: 'https://main.example.test/v1',
      apiKey: 'synthetic-current-key',
      addedLater: true,
      backupApiKey: '',
    },
    config: { webConsolePort: 27891, webConsoleToken: 'synthetic-console-token' },
  });
  const preview = consoleApi.buildRestorePreviewPayload({
    files: { ai: { baseApi: 'https://main.example.test/v1' } },
  });
  const keyRow = preview.changedKeys.find(item => item.key === 'ai.apiKey');
  assert.ok(keyRow);
  assert.equal(keyRow.type, 'deleted');
  assert.equal(keyRow.sensitive, true);
  assert.equal(keyRow.retained, true);
  assert.equal(keyRow.credentialStatus, 'reuse');
  assert.equal(preview.credentialReusedCount, 1);

  const addedRow = preview.changedKeys.find(item => item.key === 'ai.addedLater');
  assert.ok(addedRow);
  assert.equal(addedRow.type, 'deleted');
  assert.equal(addedRow.sensitive, false);
  assert.equal(addedRow.retained, false);
  const emptyRow = preview.changedKeys.find(item => item.key === 'ai.backupApiKey');
  assert.ok(emptyRow);
  assert.equal(emptyRow.type, 'deleted');
  assert.equal(emptyRow.sensitive, true);
  assert.equal(emptyRow.retained, true);
  assert.equal(emptyRow.credentialStatus, 'empty');
  assert.equal(preview.changedKeys.some(item => item.key === 'config.webConsoleToken'), false);
  assert.equal(JSON.stringify(preview).includes('synthetic-current-key'), false);
  assert.equal(JSON.stringify(preview).includes('synthetic-console-token'), false);

  await consoleApi.restoreBackupPayload({ files: { ai: { baseApi: 'https://main.example.test/v1' } } });
  assert.deepEqual(state.saved, {
    ai: { baseApi: 'https://main.example.test/v1', apiKey: 'synthetic-current-key', backupApiKey: '' },
  });
});

test('整个父对象及绑定地址在备份中缺失时，预览显示凭据冲突且禁止写入', async () => {
  const { state, consoleApi } = createHarness({
    coreConfig: {
      imageConfig: {
        baseApi: 'https://images.example.test/v1',
        enabled: true,
        apiKey: 'synthetic-current-image-key',
        fallbackApi: {
          enabled: true,
          baseApi: 'https://fallback.example.test/v1',
          apiKey: 'synthetic-fallback-key',
        },
      },
    },
  });
  const preview = consoleApi.buildRestorePreviewPayload({ files: { coreConfig: {} } });
  const sensitiveKeys = preview.changedKeys
    .filter(item => item.sensitive)
    .map(item => item.key)
    .sort();
  assert.deepEqual(sensitiveKeys, ['coreConfig.imageConfig.apiKey', 'coreConfig.imageConfig.fallbackApi.apiKey']);
  assert.equal(
    preview.changedKeys.filter(item => item.sensitive).every(item => !item.retained && item.credentialStatus === 'conflict'),
    true,
  );
  assert.equal(preview.credentialConflictCount, 2);
  assert.equal(preview.credentialReusedCount, 0);
  // 无敏感凭据的删除仍显示在快照差异里。
  for (const key of ['coreConfig.imageConfig.baseApi', 'coreConfig.imageConfig.enabled', 'coreConfig.imageConfig.fallbackApi.baseApi']) {
    const row = preview.changedKeys.find(item => item.key === key);
    assert.ok(row, key);
    assert.equal(row.type, 'deleted', key);
    assert.equal(row.sensitive, false, key);
    assert.equal(row.retained, false, key);
  }
  assert.equal(JSON.stringify(preview).includes('synthetic-current-image-key'), false);
  assert.equal(JSON.stringify(preview).includes('synthetic-fallback-key'), false);

  await assert.rejects(
    consoleApi.restoreBackupPayload({ files: { coreConfig: {} } }),
    error => error.code === 'CONFIG_BACKUP_CREDENTIAL_CONFLICT' && error.statusCode === 409,
  );
  assert.equal(state.saved, null);
});

test('配置备份导出/预览/恢复 MCP 命令行 Authorization 头不泄露', async () => {
  const mcp = JSON.stringify({
    mcpServers: {
      github: {
        command: 'npx',
        url: 'https://mcp.example.test/sse',
        args: [
          '--header', 'Authorization: Bearer synthetic-backup-bearer',
          '-H=Proxy-Authorization: Basic synthetic-backup-proxy',
          '--header=X-Api-Key: synthetic-backup-x-api-key',
          '--verbose',
        ],
      },
    },
  });
  const { state, consoleApi } = createHarness({ coreConfig: { zcodeMcpServers: mcp } });
  const backup = consoleApi.buildBackupPayload();
  const backupText = JSON.stringify(backup);
  for (const secret of ['synthetic-backup-bearer', 'synthetic-backup-proxy', 'synthetic-backup-x-api-key']) {
    assert.equal(backupText.includes(secret), false, secret);
  }
  const backupArgs = JSON.parse(backup.files.coreConfig.zcodeMcpServers).mcpServers.github.args;
  assert.deepEqual(backupArgs, [
    '--header', 'Authorization: ******',
    '-H=Proxy-Authorization: ******',
    '--header=X-Api-Key: ******',
    '--verbose',
  ]);

  const preview = consoleApi.buildRestorePreviewPayload({ files: backup.files });
  assert.equal(JSON.stringify(preview).includes('synthetic-backup-'), false);

  await consoleApi.restoreBackupPayload({ files: backup.files });
  assert.equal(state.saved.coreConfig.zcodeMcpServers, mcp);
});

test('备份缺失的含凭据数组按整体保留并在预览中提示保留', async () => {
  const providers = [
    { name: 'alpha', baseApi: 'https://a.example.test', apiKey: 'synthetic-a-key' },
    { name: 'beta', baseApi: 'https://b.example.test', apiKey: 'synthetic-b-key' },
  ];
  const { state, consoleApi } = createHarness({ coreConfig: { providers } });
  const preview = consoleApi.buildRestorePreviewPayload({ files: { coreConfig: {} } });
  const row = preview.changedKeys.find(item => item.key === 'coreConfig.providers');
  assert.ok(row);
  assert.equal(row.type, 'deleted');
  assert.equal(row.retained, true);
  assert.equal(JSON.stringify(preview).includes('synthetic-a-key'), false);
  assert.equal(JSON.stringify(preview).includes('synthetic-b-key'), false);

  await consoleApi.restoreBackupPayload({ files: { coreConfig: {} } });
  assert.deepEqual(state.saved, { coreConfig: { providers } });
});

test('恢复预览区分沿用/省略/冲突，且不返回明文', () => {
  const { consoleApi } = createHarness({
    ai: {
      baseApi: 'https://new.example.test/v1',
      apiKey: 'synthetic-current-key',
      prompt: 'synthetic-current-prompt',
    },
  });
  const reuse = consoleApi.buildRestorePreviewPayload({
    files: { ai: { baseApi: 'https://new.example.test/v1', apiKey: '******' } },
  });
  assert.equal(reuse.credentialReusedCount, 1);
  assert.equal(reuse.credentialOmittedCount, 0);
  assert.equal(reuse.credentialConflictCount, 0);
  assert.equal(reuse.changedKeys.find(item => item.key === 'ai.apiKey').credentialStatus, 'reuse');

  const moved = consoleApi.buildRestorePreviewPayload({
    files: { ai: { baseApi: 'https://old.example.test/v1', apiKey: '******' } },
  });
  assert.equal(moved.credentialConflictCount, 1);
  assert.equal(moved.credentialConflicts[0].path, 'ai.apiKey');
  assert.equal(moved.changedKeys.find(item => item.key === 'ai.apiKey').credentialStatus, 'conflict');

  const fresh = createHarness({ ai: { baseApi: 'https://new.example.test/v1' } }).consoleApi.buildRestorePreviewPayload({
    files: { ai: { baseApi: 'https://new.example.test/v1', apiKey: '******' } },
  });
  assert.equal(fresh.credentialOmittedCount, 1);
  assert.equal(fresh.credentialOmitted[0].path, 'ai.apiKey');
  assert.equal(fresh.changedKeys.find(item => item.key === 'ai.apiKey').credentialStatus, 'omitted');
  assert.equal(JSON.stringify(fresh).includes('synthetic-current-key'), false);
  assert.equal(JSON.stringify(fresh).includes('synthetic-current-prompt'), false);
});

test('预览数组父路径能匹配数组项内的凭据冲突，不再误标为沿用', () => {
  const { consoleApi } = createHarness({
    ai: {
      modelProviders: [{
        name: 'provider-a',
        baseApi: 'https://new-provider.example.test/v1',
        apiKey: 'synthetic-current-provider-key',
      }],
    },
  });
  const preview = consoleApi.buildRestorePreviewPayload({
    files: {
      ai: {
        modelProviders: [{
          name: 'provider-a',
          baseApi: 'https://old-provider.example.test/v1',
          apiKey: '******',
        }],
      },
    },
  });
  assert.equal(preview.credentialConflictCount, 1);
  assert.equal(preview.credentialConflicts[0].path, 'ai.modelProviders.0.apiKey');
  const row = preview.changedKeys.find(item => item.key === 'ai.modelProviders');
  assert.ok(row);
  assert.equal(row.credentialStatus, 'conflict');
  assert.equal(JSON.stringify(preview).includes('synthetic-current-provider-key'), false);
});

test('selectedFiles 显式空数组直接 400，缺省才恢复全部', async () => {
  const { state, consoleApi } = createHarness({ config: { webConsolePort: 27891 } });
  await assert.rejects(
    consoleApi.restoreBackupPayload({
      files: { config: { webConsolePort: 3000 } },
      selectedFiles: [],
    }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, 'CONFIG_BACKUP_EMPTY_SELECTION');
      return true;
    },
  );
  assert.equal(state.saved, null);

  await consoleApi.restoreBackupPayload({ files: { config: { webConsolePort: 3000 } } });
  assert.deepEqual(state.saved, { config: { webConsolePort: 3000 } });
});

test('恢复预览支持 selectedFiles 并标注预览/恢复范围差异', () => {
  const { consoleApi } = createHarness({
    config: { webConsolePort: 27891 },
    ai: { baseApi: 'https://main.example.test/v1' },
  });
  const preview = consoleApi.buildRestorePreviewPayload({
    files: {
      config: { webConsolePort: 3000 },
      ai: { baseApi: 'https://other.example.test/v1' },
    },
    selectedFiles: ['config'],
  });
  assert.deepEqual(preview.restoredKeys, ['config']);
  assert.equal(preview.previewScope.mode, 'selected');
  assert.deepEqual(preview.previewScope.fileKeys, ['config']);
  assert.deepEqual(preview.previewScope.skippedFileKeys, ['ai']);
  assert.equal(preview.changedKeys.every(item => item.file === 'config'), true);
});

test('非凭据 username schema 字面 ****** 通过备份恢复最终校验', async () => {
  const { state, consoleApi } = createHarness({});
  await consoleApi.restoreBackupPayload({
    files: {
      coreConfig: { username: { type: '******', description: '说明文本' } },
    },
  });
  assert.deepEqual(state.saved, {
    coreConfig: { username: { type: '******', description: '说明文本' } },
  });
});

test('图片监控处置方式与风险阈值保存后不被改写（默认 record/high）', async () => {
  const current = {
    ai: {
      baseApi: 'https://main.example.test/v1',
      apiKey: 'synthetic-key',
      modelType: 'synthetic-model',
      timeout: 60000,
    },
    imageMonitor: {
      enabled: true,
      violationAction: 'record',
      riskThreshold: 'high',
    },
    coreConfig: { tools: { search: {} } },
  };
  const saved = {};
  const consoleApi = createApiSettingsConsole({
    getAllConfigs: () => current,
    setConfig: async (name, value) => {
      saved[name] = value;
      return { historyPersisted: true };
    },
  });
  const built = consoleApi.buildApiSettingsPayload();
  assert.equal(built.imageMonitor.violationAction, 'record');
  assert.equal(built.imageMonitor.riskThreshold, 'high');

  await consoleApi.saveApiSettings({
    imageMonitor: {
      enabled: true,
      apiBase: 'https://monitor.example.test/v1',
      apiKey: '',
      preserveApiKey: true,
      model: 'synthetic-vision-model',
      violationAction: 'record',
      riskThreshold: 'high',
    },
  });
  assert.equal(saved.imageMonitor.violationAction, 'record');
  assert.equal(saved.imageMonitor.riskThreshold, 'high');

  // 旧版 0-1 数值映射为风险等级，未知处置方式回退当前值而不是 recall。
  const legacyCurrent = {
    ai: current.ai,
    imageMonitor: { enabled: true, violationAction: 'record', riskThreshold: 0.4 },
    coreConfig: current.coreConfig,
  };
  const legacyConsole = createApiSettingsConsole({ getAllConfigs: () => legacyCurrent });
  const legacyBuilt = legacyConsole.buildApiSettingsPayload();
  assert.equal(legacyBuilt.imageMonitor.riskThreshold, 'medium');
  assert.equal(legacyBuilt.imageMonitor.violationAction, 'record');
  assert.equal(legacyConsole.precheckApiSettings({ imageMonitor: { violationAction: 'record', riskThreshold: 'high' } }).success, true);

  // 空字符串/false/null 不能被 Number() 成 0 映射为 low，必须回退 high。
  for (const emptyRisk of ['', false, null]) {
    const emptyConsole = createApiSettingsConsole({
      getAllConfigs: () => ({
        ai: current.ai,
        imageMonitor: { enabled: true, violationAction: 'record', riskThreshold: emptyRisk },
        coreConfig: current.coreConfig,
      }),
    });
    assert.equal(emptyConsole.buildApiSettingsPayload().imageMonitor.riskThreshold, 'high', String(emptyRisk));
  }
});

test('备份文件键大小写和空白冲突在筛选前拒绝', async () => {
  const { state, consoleApi } = createHarness({});
  const options = [{ ai: null, AI: false }, { ' ai': null, ai: false }];
  const duplicate = error => error.code === 'CONFIG_BACKUP_DUPLICATE_FILE_KEY' && error.statusCode === 400;
  for (const files of options) {
    const payload = { files: { ...files, config: { webConsolePort: 3000 } }, selectedFiles: ['config'] };
    assert.throws(() => consoleApi.buildRestorePreviewPayload(payload), duplicate);
    await assert.rejects(consoleApi.restoreBackupPayload(payload), duplicate);
  }
  const ambiguousSelection = { files: { config: {} }, selectedFiles: ['config', 'CONFIG'] };
  assert.throws(() => consoleApi.buildRestorePreviewPayload(ambiguousSelection), duplicate);
  await assert.rejects(consoleApi.restoreBackupPayload(ambiguousSelection), duplicate);
  const unsafeFileKey = { files: { 'invalid/name': null, config: {} }, selectedFiles: ['config'] };
  assert.throws(() => consoleApi.buildRestorePreviewPayload(unsafeFileKey), error => error.code === 'CONFIG_BACKUP_INVALID_FILE_KEY');
  await assert.rejects(consoleApi.restoreBackupPayload(unsafeFileKey), error => error.code === 'CONFIG_BACKUP_INVALID_FILE_KEY');
  assert.equal(state.saved, null);
});

test('Web 搜索预检只在搜索设置变化时要求 DeepSeek Base URL，遗留空地址不阻断其他保存', async () => {
  const current = {
    ai: {
      baseApi: 'https://main.example.test/v1',
      apiKey: 'synthetic-current-key',
      userAgent: '',
      modelType: 'synthetic-model',
      timeout: 60000,
      imageConfig: { enabled: false },
    },
    imageMonitor: { enabled: false },
    coreConfig: {
      tools: {
        search: {
          enabled: false,
          apiMode: 'deepseek',
          deepseek: { baseUrl: '', apiKey: 'synthetic-deepseek-key' },
          timeoutMs: 60000,
          maxResults: 5,
        },
      },
    },
  };
  const consoleApi = createApiSettingsConsole({
    getAllConfigs: () => current,
    setConfig: async () => ({ historyPersisted: true }),
  });
  const legacySearch = {
    enabled: false,
    apiMode: 'deepseek',
    deepseek: { baseUrl: '', apiKey: '', preserveApiKey: true },
    timeoutMs: 60000,
    maxResults: 5,
  };
  const precheck = consoleApi.precheckApiSettings({ coreConfig: { tools: { search: legacySearch } } });
  assert.equal(precheck.errors.some(error => /DeepSeek 工具 Base URL/.test(error)), false);

  const enabled = consoleApi.precheckApiSettings({
    coreConfig: { tools: { search: { ...legacySearch, enabled: true } } },
  });
  assert.equal(enabled.errors.some(error => /DeepSeek 工具 Base URL 在 DeepSeek 模式下不能为空/.test(error)), true);

  // 真正保存 DeepSeek 搜索设置（开启搜索）时仍然拦截空地址。
  await assert.rejects(
    consoleApi.saveApiSettings({ coreConfig: { tools: { search: { ...legacySearch, enabled: true } } } }),
    error => error.code === 'API_SETTINGS_SEARCH_INVALID',
  );
  // 关闭搜索（enabled true→false）时不应再强制遗留的 DeepSeek 空地址。
  current.coreConfig.tools.search.enabled = true;
  const disableSearch = { ...legacySearch, enabled: false };
  const disablePrecheck = consoleApi.precheckApiSettings({
    coreConfig: { tools: { search: disableSearch } },
  });
  assert.equal(disablePrecheck.errors.some(error => /DeepSeek 工具 Base URL/.test(error)), false);
  await consoleApi.saveApiSettings({ coreConfig: { tools: { search: disableSearch } } });

  // 只改 AI 配置、搜索字段未变化时不能因为遗留空地址阻断整页保存。
  await consoleApi.saveApiSettings({
    ai: {
      baseApi: 'https://main.example.test/v1',
      apiKey: '',
      preserveApiKey: true,
      modelType: 'synthetic-model',
      timeout: 60000,
    },
    coreConfig: { tools: { search: legacySearch } },
  });

  const withCredentials = consoleApi.precheckApiSettings({
    coreConfig: {
      tools: { search: { ...legacySearch, deepseek: { ...legacySearch.deepseek, baseUrl: 'https://user:pass@search.example.test/v1' } } },
    },
  });
  assert.equal(withCredentials.errors.some(error => /不能包含账号密码/.test(error)), true);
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

test('配置备份恢复拒绝字符串/null/标量文件内容，允许 feeds 等数组', async () => {
  const { state, consoleApi } = createHarness({ config: { webConsolePort: 27891 } });
  for (const value of ['oops', null, 123, true]) {
    await assert.rejects(
      consoleApi.restoreBackupPayload({ files: { config: value } }),
      (error) => {
        assert.equal(error.statusCode, 400);
        assert.equal(error.code, 'CONFIG_BACKUP_INVALID_FILE_VALUE');
        return true;
      },
      String(value),
    );
  }
  assert.throws(
    () => consoleApi.buildRestorePreviewPayload({ files: { config: 'oops' } }),
    error => error.code === 'CONFIG_BACKUP_INVALID_FILE_VALUE' && error.statusCode === 400,
  );
  assert.equal(state.saved, null);

  await consoleApi.restoreBackupPayload({
    files: { feeds: [{ id: 'synthetic-feed', url: 'https://feed.example.test/rss' }] },
  });
  assert.deepEqual(state.saved, {
    feeds: [{ id: 'synthetic-feed', url: 'https://feed.example.test/rss' }],
  });
});

test('恢复预览不会把备份中不存在的当前独有文件标成将删除', () => {
  const { consoleApi } = createHarness({
    config: { webConsolePort: 27891, webConsoleToken: 'synthetic-current-token' },
    syntheticExtra: { keepMe: true },
  });
  const preview = consoleApi.buildRestorePreviewPayload({
    files: { config: { webConsolePort: 3000 } },
  });
  assert.deepEqual(preview.restoredKeys, ['config']);
  assert.deepEqual(preview.keptFileKeys, ['syntheticExtra']);
  assert.equal(preview.changedKeys.some(item => item.file === 'syntheticExtra'), false);
  assert.equal(preview.changedKeys.some(item => item.type === 'deleted' && item.file === 'syntheticExtra'), false);
});

test('备份恢复支持 headers/query 数组与 username value/loginName，并绑定地址', async () => {
  const current = {
    coreConfig: {
      request: {
        url: 'https://api.example.test/v1',
        headers: [{ name: 'X-Key', value: 'synthetic-current-header' }],
        query: [{ name: 'key', value: 'synthetic-current-query' }],
        args: ['--token', 'synthetic-current-arg'],
      },
      username: { value: 'synthetic-current-user', loginName: 'synthetic-current-login' },
    },
  };
  const { state, consoleApi } = createHarness(current);
  const backup = consoleApi.buildBackupPayload();
  assert.equal(JSON.stringify(backup).includes('synthetic-current-'), false);

  await consoleApi.restoreBackupPayload({ files: backup.files });
  assert.deepEqual(state.saved, current);

  // 地址变化时容器内凭据应整体拒绝，不能把当前密钥发到新地址。
  const moved = {
    coreConfig: {
      ...current.coreConfig,
      request: { ...current.coreConfig.request, url: 'https://other.example.test/v1' },
    },
  };
  const movedHarness = createHarness(moved);
  await assert.rejects(
    movedHarness.consoleApi.restoreBackupPayload({ files: backup.files }),
    error => error.code === 'CONFIG_BACKUP_CREDENTIAL_CONFLICT',
  );
  assert.equal(movedHarness.state.saved, null);
});

test('API 设置保存写入图片监控完整字段且不落盘 preserveApiKey', async () => {
  const current = {
    ai: {
      baseApi: 'https://main.example.test/v1',
      apiKey: 'synthetic-current-key',
      modelType: 'synthetic-model',
      imageConfig: { enabled: false, apiKey: 'synthetic-image-key' },
    },
    imageMonitor: { enabled: false },
    coreConfig: { tools: { search: {} } },
  };
  const saved = {};
  const consoleApi = createApiSettingsConsole({
    getAllConfigs: () => current,
    setConfig: async (name, value) => {
      saved[name] = value;
      return { historyPersisted: true };
    },
  });
  await consoleApi.saveApiSettings({
    ai: {
      baseApi: 'https://main.example.test/v1',
      apiKey: '',
      preserveApiKey: true,
      modelType: 'synthetic-model',
      imageConfig: {
        enabled: false,
        apiKey: '',
        preserveApiKey: true,
      },
    },
    imageMonitor: {
      enabled: true,
      storageEnabled: false,
      apiBase: 'https://monitor.example.test/v1',
      apiKey: '',
      preserveApiKey: true,
      model: 'synthetic-vision-model',
      violationAction: 'warn',
      riskThreshold: 'medium',
      monitorQuotedImages: true,
      allowedGroups: ['10001'],
      blockedGroups: ['10002'],
      maxImagesPerMessage: 5,
      duplicateWindowMs: 0,
      temperature: 0.2,
      prompt: 'synthetic-prompt',
    },
  });
  // 运行时要求主配置 config.imageMonitor 同时开启；预检必须明确提示。
  const precheck = consoleApi.precheckApiSettings({
    imageMonitor: { enabled: true, apiBase: 'https://monitor.example.test/v1', model: 'synthetic-vision-model' },
  });
  assert.equal(precheck.warnings.some(item => /主配置 config\.imageMonitor/.test(item)), true);

  assert.equal(Object.prototype.hasOwnProperty.call(saved.ai, 'preserveApiKey'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(saved.ai.imageConfig, 'preserveApiKey'), false);
  assert.equal(saved.ai.imageConfig.apiKey, 'synthetic-image-key');
  assert.equal(saved.imageMonitor.monitorQuotedImages, true);
  assert.deepEqual(saved.imageMonitor.allowedGroups, ['10001']);
  assert.deepEqual(saved.imageMonitor.blockedGroups, ['10002']);
  assert.equal(saved.imageMonitor.maxImagesPerMessage, 5);
  assert.equal(saved.imageMonitor.duplicateWindowMs, 0);
  assert.equal(saved.imageMonitor.temperature, 0.2);
  assert.equal(saved.imageMonitor.prompt, 'synthetic-prompt');
  assert.equal(saved.imageMonitor.violationAction, 'warn');
  assert.equal(saved.imageMonitor.riskThreshold, 'medium');
});

test('API 设置保存中途失败时回滚已写文件', async () => {
  const current = {
    ai: { baseApi: 'https://main.example.test/v1', apiKey: 'synthetic-current-key', modelType: 'synthetic-model' },
    imageMonitor: { enabled: false },
    coreConfig: { tools: { search: {} } },
  };
  const saved = {};
  const consoleApi = createApiSettingsConsole({
    getAllConfigs: () => current,
    setConfig: async (name, value) => {
      if (name === 'imageMonitor') throw new Error('synthetic image monitor write failure');
      saved[name] = value;
      return { historyPersisted: true };
    },
  });
  await assert.rejects(
    consoleApi.saveApiSettings({
      ai: {
        baseApi: 'https://main.example.test/v1',
        apiKey: '',
        preserveApiKey: true,
        modelType: 'synthetic-model',
      },
      imageMonitor: { enabled: true, apiBase: 'https://monitor.example.test/v1', model: 'synthetic-vision-model' },
    }),
    (error) => {
      assert.match(error.message, /synthetic image monitor write failure/);
      assert.equal(error.rolledBack, true);
      assert.match(error.message, /已回滚本次已写入的配置/);
      return true;
    },
  );
  assert.deepEqual(saved.ai, current.ai);
  assert.equal(Object.prototype.hasOwnProperty.call(saved, 'imageMonitor'), false);
});

test('配置备份可预览和恢复自己的 help-diy-history 数组导出', async () => {
  const items = [{ id: 'synthetic-help-id', savedAt: '2026-08-25T00:00:00Z', payload: { enabled: true } }];
  const origin = createHarness({ 'help-diy-history': items, feeds: [] });
  const target = createHarness({ 'help-diy-history': [], feeds: [] });
  const backup = origin.consoleApi.buildBackupPayload();
  const preview = target.consoleApi.buildRestorePreviewPayload(backup);
  assert.deepEqual(preview.restoredKeys, ['help-diy-history', 'feeds']);
  assert.deepEqual(preview.changedKeys.find(row => row.file === 'help-diy-history').next, items);
  await target.consoleApi.restoreBackupPayload(backup);
  assert.deepEqual(target.state.saved, backup.files);
});

test('只在选择范围内校验备份文件内容，预览和写入使用同一范围', async () => {
  const { consoleApi, state } = createHarness({ config: { webConsolePort: 3001 } });
  const files = { config: { webConsolePort: 3000 }, ai: {}, coreConfig: { tools: [] }, feeds: null };
  const payload = { files, selectedFiles: ['config'] };
  const preview = consoleApi.buildRestorePreviewPayload(payload);
  assert.deepEqual(preview.previewScope.skippedFileKeys, ['ai', 'coreConfig', 'feeds']);
  assert.deepEqual(preview.restoredKeys, ['config']);
  await consoleApi.restoreBackupPayload(payload);
  assert.deepEqual(state.saved, { config: files.config });
});

test('queued restore uses current credentials at write time and rejects a changed endpoint', async () => {
  const baseApi = 'https://restore.example.test/v1';
  const initial = { ai: { baseApi, apiKey: 'synthetic-previous' } };
  let current = initial;
  let queue = Promise.resolve();
  let writes = 0;
  const enqueue = operation => {
    const run = queue.then(operation);
    queue = run.catch(() => {});
    return run;
  };
  const api = createConfigBackupConsole({
    getAllConfigs: () => initial,
    updateMultipleConfigs: planner => enqueue(async () => {
      const { files, result } = await planner(structuredClone(current));
      current = { ...current, ...files };
      writes += 1;
      return { result, historyPersisted: false, historyWarning: 'synthetic history warning' };
    }),
  });
  const payload = { files: { ai: { baseApi, apiKey: '******', model: 'restored-model' } }, selectedFiles: ['ai'] };
  assert.equal(api.buildRestorePreviewPayload(payload).credentialConflictCount, 0);

  enqueue(() => { current = { ai: { baseApi: 'https://changed.example.test/v1', apiKey: 'synthetic-changed' } }; });
  await assert.rejects(api.restoreBackupPayload(payload), { statusCode: 409, code: 'CONFIG_BACKUP_CREDENTIAL_CONFLICT' });
  assert.equal(writes, 0);
  assert.equal(current.ai.apiKey, 'synthetic-changed');

  enqueue(() => { current = { ai: { baseApi, apiKey: 'synthetic-rotated' } }; });
  const result = await api.restoreBackupPayload(payload);
  assert.deepEqual(result.restoredKeys, ['ai']);
  assert.equal(result.historyPersisted, false);
  assert.equal(result.historyWarning, 'synthetic history warning');
  assert.equal(writes, 1);
  assert.deepEqual(current.ai, { baseApi, apiKey: 'synthetic-rotated', model: 'restored-model' });
});

test('browser lists files locally before requesting validation of the selected files', async () => {
  const calls = [];
  const { consoleApi } = createHarness({ config: { webConsolePort: 3001 } });
  const window = { CrystelfRequest: { postJson: async (url, payload) => {
    const body = JSON.parse(JSON.stringify(payload));
    calls.push({ url, body });
    return consoleApi.buildRestorePreviewPayload(body);
  } } };
  vm.runInNewContext(fs.readFileSync(new URL('./public/config-backup-shared.js', import.meta.url), 'utf8'), { window });
  const shared = window.CrystelfConfigBackup;
  const files = { config: { webConsolePort: 3000 }, feeds: null };
  const parsed = await shared.readConfigBackupFile({ text: async () => JSON.stringify({ files, selectedFiles: ['feeds'] }) });
  assert.match(shared.renderRestoreSelectionHtml(parsed), /data-restore-file="config"/);
  assert.match(shared.renderRestoreSelectionHtml(parsed), /data-restore-file="feeds"/);
  assert.doesNotMatch(shared.renderRestoreSelectionHtml({ files: { '<invalid>': null } }), /<invalid>/);
  await assert.rejects(shared.previewRestoreConfigBackup(parsed, []), /至少一个/);
  assert.deepEqual(calls, []);

  const { preview } = await shared.previewRestoreConfigBackup(parsed, ['config']);
  assert.deepEqual(calls, [{ url: '/api/config-restore-preview', body: { files, selectedFiles: ['config'] } }]);
  assert.deepEqual(preview.restoredKeys, ['config']);
  assert.deepEqual(preview.previewScope.skippedFileKeys, ['feeds']);
  assert.doesNotMatch(shared.renderRestorePreviewHtml(preview, { selectable: false }), /data-restore-(file|select)/);
});

test('无效已知结构和恢复后清空的 AI 快照被拒绝，旧版可选字段仍然可以缺省', async () => {
  const { consoleApi, state } = createHarness({});
  const invalid = error => error.code === 'CONFIG_BACKUP_INVALID_FILE_VALUE' && error.statusCode === 400;
  for (const files of [
    { ai: {} }, { ai: { '?mode': 'documentation' } }, { ai: { apiKey: '******' } },
    { ai: { baseApi: 'https://ai.example.test/v1', imageConfig: { fallbackApi: { sdWebUi: [] } } } },
    { ai: { dailyGroupSummary: { enabledGroups: 'all' } } },
    { coreConfig: { tools: { search: { deepseek: [] } } } },
    { imageMonitor: { allowedGroups: false } }, { config: { webConsolePort: 99999 } },
    { 'help-diy-history': [{ payload: [] }] }, { feeds: [false] },
  ]) {
    const payload = { files: { config: { webConsolePort: 3000 }, ...files } };
    assert.throws(() => consoleApi.buildRestorePreviewPayload(payload), invalid);
    await assert.rejects(consoleApi.restoreBackupPayload(payload), invalid);
    assert.equal(state.saved, null);
  }
  const legacy = {
    ai: { baseApi: '', apiKey: '', imageConfig: { fallbackApi: {} } },
    coreConfig: { tools: { search: { apiMode: 'deepseek', deepseek: { baseUrl: '' } } } },
    imageMonitor: { enabled: false, riskThreshold: 0.4 },
  };
  assert.deepEqual(consoleApi.buildRestorePreviewPayload({ files: legacy }).restoredKeys, Object.keys(legacy));
  await consoleApi.restoreBackupPayload({ files: legacy });
  assert.deepEqual(state.saved, legacy);
});

test('预览在扁平化前脱敏请求容器和描述对象，区分明文更新、掩码冲突与沿用', () => {
  const request = (base, token, locale) => ({
    url: `https://${base}.example.test/v1`,
    args: ['--token', `${token}-arg`, '--verbose'],
    headers: [{ name: 'X-Key', value: `${token}-header` }, { name: 'Accept-Language', value: locale }],
    query: [{ name: 'key', value: `${token}-query` }],
    auth: { value: `${token}-credential`, vendorData: `${token}-vendor` },
  });
  const current = { coreConfig: { request: request('current', 'synthetic-current', 'en') } };
  const different = { coreConfig: { request: request('target', 'synthetic-imported', 'zh') } };
  const { consoleApi } = createHarness(current);
  const preview = consoleApi.buildRestorePreviewPayload({ files: different });
  const maskedFiles = createHarness(different).consoleApi.buildBackupPayload().files;
  const maskedPreview = consoleApi.buildRestorePreviewPayload({ files: maskedFiles });
  for (const key of ['args', 'headers', 'query', 'auth.value', 'auth.vendorData']) {
    const path = `coreConfig.request.${key}`;
    assert.equal(preview.changedKeys.find(item => item.key === path)?.credentialStatus, '', key);
    assert.equal(maskedPreview.changedKeys.find(item => item.key === path)?.credentialStatus, 'conflict', key);
  }
  assert.equal(preview.credentialConflictCount, 0);
  assert.equal(preview.credentialReusedCount, 0);
  assert.equal(maskedPreview.credentialReusedCount, 0);
  assert.doesNotMatch(JSON.stringify([preview, maskedPreview]), /synthetic-current|synthetic-imported/);
  assert.equal(preview.changedKeys.find(row => row.key.endsWith('.args')).next.at(-1), '--verbose');
  assert.equal(preview.changedKeys.find(row => row.key.endsWith('.headers')).next.at(-1).value, 'zh');

  const reused = consoleApi.buildRestorePreviewPayload({ files: consoleApi.buildBackupPayload().files });
  assert.equal(reused.credentialConflictCount, 0);
  assert.equal(reused.changedKeys.find(row => row.key.endsWith('.args')).credentialStatus, 'reuse');
  assert.equal(reused.changedKeys.find(row => row.key.endsWith('.auth.value')).credentialStatus, 'reuse');
});

test('历史变更用数组容器名和文件快照中的描述上下文脱敏', async () => {
  const argv = ['--header', 'Authorization: Bearer synthetic-history-header', '--token', 'synthetic-history-arg', '--verbose'];
  const stored = { credential: { value: 'synthetic-history-value', vendorData: 'synthetic-history-vendor' } };
  const consoleApi = createConfigBackupConsole({
    listConfigHistoryEntries: async () => [{
      files: { coreConfig: { before: stored, after: stored } },
      changes: [
        { key: 'coreConfig.args', after: argv },
        { key: 'coreConfig.credential.vendorData', before: stored.credential.vendorData, after: stored.credential.vendorData },
      ],
    }],
  });
  const history = await consoleApi.buildHistoryPayload();
  assert.doesNotMatch(JSON.stringify(history), /synthetic-history-/);
  assert.deepEqual(history.items[0].changes[0].after, ['--header', 'Authorization: ******', '--token', '******', '--verbose']);
  assert.equal(history.items[0].changes[1].before, '******');
});

test('配置恢复拒绝把对象配置替换成数组或把 feeds 替换成对象', async () => {
  const { consoleApi } = createHarness({
    ai: { baseApi: 'https://main.example.test/v1', apiKey: 'synthetic-key', modelType: 'synthetic-model' },
    feeds: [{ id: 'synthetic-feed', url: 'https://feed.example.test/rss' }],
  });
  await assert.rejects(
    consoleApi.restoreBackupPayload({ files: { ai: [] } }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.match(error.message, /ai.*必须是对象/);
      return true;
    },
  );
  await assert.rejects(
    consoleApi.restoreBackupPayload({ files: { feeds: { id: 'not-an-array' } } }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.match(error.message, /feeds.*必须是数组/);
      return true;
    },
  );
});
