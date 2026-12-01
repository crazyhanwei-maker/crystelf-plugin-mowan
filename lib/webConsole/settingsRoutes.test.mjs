import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApiSettingsConsole } from './apiSettingsConsole.js';
import { createFeatureConfigConsole } from './featureConfigConsole.js';
import { createPluginSettingsConsole } from './pluginSettingsConsole.js';
import { createRouteUtils } from './routeUtils.js';
import { createSettingsRoutes } from './settingsRoutes.js';

function createResponse() {
  const calls = [];
  return {
    calls,
    writeHead() {},
    end() {},
    sendJson(payload, status) {
      calls.push({ payload, status });
    },
  };
}

function createReadOnlyOptions(invoked) {
  return {
    getWebConsoleConfig: () => ({ readOnly: true }),
    sendJson: (res, payload, status) => {
      if (res && typeof res.sendJson === 'function') res.sendJson(payload, status);
    },
    testApiConnection: async () => { invoked.push('/api/api-settings/test'); return { ok: true }; },
    testApiTargetConnection: async () => { invoked.push('/api/api-settings/test-target'); return { ok: true }; },
    testImageApiConnection: async () => { invoked.push('/api/api-settings/test-image'); return { ok: true }; },
    testImageMonitorApiConnection: async () => { invoked.push('/api/api-settings/test-image-monitor'); return { ok: true }; },
    testSearchApiConnection: async () => { invoked.push('/api/api-settings/test-search'); return { ok: true }; },
    testMemeApiConnection: async () => { invoked.push('/api/api-settings/test-meme'); return { ok: true }; },
  };
}

test('routeUtils 默认放行只读 GET，blockGet/strict 才拒绝副作用 GET', () => {
  const sendCalls = [];
  const utils = createRouteUtils({
    getWebConsoleConfig: () => ({ readOnly: true }),
    sendJson: (res, payload, status) => sendCalls.push({ res, payload, status }),
  });
  const res = createResponse();
  assert.equal(utils.rejectReadOnly({ method: 'GET' }, res), false);
  assert.equal(sendCalls.length, 0);
  assert.equal(utils.rejectReadOnly({ method: 'GET' }, res, { blockGet: true }), true);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].status, 403);
  assert.equal(sendCalls[0].payload.success, false);
  assert.equal(utils.rejectReadOnly({ method: 'POST' }, res, { strict: true }), true);
  const utilsWritable = createRouteUtils({
    getWebConsoleConfig: () => ({ readOnly: false }),
    sendJson: () => { throw new Error('should not reject'); },
  });
  assert.equal(utilsWritable.rejectReadOnly({ method: 'GET' }, res, { blockGet: true }), false);
});

test('关闭只读口令连续失败后进入限流，正确口令也不能继续尝试', async () => {
  const config = { webConsoleToken: 'synthetic-console-token' };
  let writes = 0;
  const routes = createSettingsRoutes({
    ConfigControl: {
      get: () => config,
      set: async () => { writes += 1; },
    },
    getHttpErrorStatus: (_error, fallback) => fallback,
    parseRequestBody: async req => req.body,
    sendJson: (res, payload, status) => res.sendJson(payload, status),
    recordWebConsoleOperation: () => {},
  });
  const url = new URL('http://127.0.0.1/api/web-console/read-only/disable');
  const attempt = async password => {
    const res = createResponse();
    assert.equal(await routes.handle({
      method: 'POST',
      body: { password },
      socket: { remoteAddress: '198.51.100.7' },
    }, res, url), true);
    return res.calls[0];
  };
  for (let index = 0; index < 5; index += 1) {
    const failed = await attempt(`wrong-${index}`);
    assert.equal(failed.status, 403);
  }
  const blocked = await attempt('synthetic-console-token');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.payload.code, 'READ_ONLY_DISABLE_RATE_LIMITED');
  assert.equal(writes, 0);
});

test('只读模式下带凭据外呼的 API 测试 GET 全部拒绝', async () => {
  const invoked = [];
  const options = createReadOnlyOptions(invoked);
  const routes = createSettingsRoutes(options);
  const cases = [
    '/api/api-settings/test',
    '/api/api-settings/test-target',
    '/api/api-settings/test-image',
    '/api/api-settings/test-image-monitor',
    '/api/api-settings/test-search',
    '/api/api-settings/test-meme',
  ];
  for (const pathname of cases) {
    const res = createResponse();
    const handled = await routes.handle({ method: 'GET', url: pathname }, res, new URL(pathname, 'http://127.0.0.1'));
    assert.equal(handled, true, `${pathname} should be handled`);
    assert.equal(res.calls.length, 1, `${pathname} should send an error`);
    assert.equal(res.calls[0].status, 403, `${pathname} must be rejected in read-only mode`);
  }
  assert.deepEqual(invoked, [], '只读模式不能触发任何外呼测试');
});

test('可写模式下 API 测试 GET 仍按原逻辑执行', async () => {
  const invoked = [];
  const options = createReadOnlyOptions(invoked);
  options.getWebConsoleConfig = () => ({ readOnly: false });
  const routes = createSettingsRoutes(options);
  for (const pathname of ['/api/api-settings/test', '/api/api-settings/test-image', '/api/api-settings/test-meme']) {
    const res = createResponse();
    const handled = await routes.handle({ method: 'GET', url: pathname }, res, new URL(pathname, 'http://127.0.0.1'));
    assert.equal(handled, true);
    assert.equal(res.calls[0].status, undefined);
    assert.equal(res.calls[0].payload.ok, true);
  }
  assert.deepEqual(invoked, ['/api/api-settings/test', '/api/api-settings/test-image', '/api/api-settings/test-meme']);
});

test('草稿测试路由保留无效草稿供后端校验', async () => {
  const drafts = [];
  const routes = createSettingsRoutes({
    ...createReadOnlyOptions([]),
    getWebConsoleConfig: () => ({ readOnly: false }),
    parseRequestBody: async () => ({ payload: false }),
    testApiTargetConnection: async (_target, _role, draft) => {
      drafts.push(draft);
      return { ok: true };
    },
  });
  const url = new URL('http://127.0.0.1/api/api-settings/test-target');
  assert.equal(await routes.handle({ method: 'POST', url: url.pathname }, createResponse(), url), true);
  assert.deepEqual(drafts, [false]);
});

test('API 预检和保存路由使用相同的部分更新与凭据绑定规则', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crystelf-settings-routes-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const initial = { ai: {
    baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-existing-key', modelType: 'synthetic-model', timeout: 60000,
    imageConfig: { enabled: false },
  } };
  const writes = [];
  const api = createApiSettingsConsole({
    getAllConfigs: () => initial,
    setMultipleConfigs: async files => { writes.push(files); },
    runtimeConfigDir: dir,
    defaultConfigDir: dir,
  });
  const routes = createSettingsRoutes({
    ...api,
    getWebConsoleConfig: () => ({ readOnly: false }),
    getHttpErrorStatus: (error, fallback) => error.statusCode || fallback,
    parseRequestBody: async req => req.body,
    sendJson: (res, payload, status) => res.sendJson(payload, status),
  });
  async function post(action, body) {
    const url = new URL(`/api/api-settings/${action}`, 'http://127.0.0.1');
    const res = createResponse();
    assert.equal(await routes.handle({ method: 'POST', url: url.pathname, body }, res, url), true);
    return res.calls[0];
  }
  const addressOnly = { ai: { baseApi: 'https://other.example.test/v1' } };
  assert.equal((await post('precheck', addressOnly)).payload.ok, false);
  const refused = await post('save', addressOnly);
  assert.equal(refused.status, 409);
  assert.equal(refused.payload.code, 'API_SETTINGS_CREDENTIAL_ENDPOINT_CHANGED');
  assert.deepEqual(writes, []);

  const keyOnly = { ai: { apiKey: 'synthetic-replacement-key' } };
  assert.equal((await post('precheck', keyOnly)).payload.ok, true);
  assert.equal((await post('save', keyOnly)).payload.success, true);
  assert.deepEqual(writes, [{ ai: { ...initial.ai, apiKey: keyOnly.ai.apiKey } }]);
});

test('saveEditableConfig 与 /api/config/save 保留历史落盘成功和失败状态', async () => {
  for (const writeResult of [
    { historyPersisted: true, historyWarning: '' },
    { historyPersisted: false, historyWarning: '配置历史记录写入失败：磁盘只读' },
    undefined,
  ]) {
    let current = { config: { webConsolePort: 27891, webConsoleReadOnly: false } };
    const writes = [];
    const feature = createFeatureConfigConsole({
      getAllConfigs: () => current,
      setConfig: async (name, value) => {
        writes.push([name, value]);
        current = { ...current, config: value };
        return writeResult;
      },
    });
    const saved = await feature.saveEditableConfig({ webConsole: { webConsolePort: 28891 } });
    assert.equal(saved.webConsole.webConsolePort, 28891);
    assert.equal(saved.historyPersisted, writeResult?.historyPersisted !== false);
    assert.equal(saved.historyWarning, writeResult?.historyPersisted === false
      ? String(writeResult.historyWarning || '配置历史记录写入失败')
      : '');

    const routes = createSettingsRoutes({
      ...feature,
      getWebConsoleConfig: () => ({ readOnly: false }),
      getHttpErrorStatus: (error, fallback) => error.statusCode || fallback,
      parseRequestBody: async () => ({ webConsole: { webConsolePort: 28891 } }),
      sendJson: (res, payload, status) => res.sendJson(payload, status),
    });
    const url = new URL('http://127.0.0.1/api/config/save');
    const res = createResponse();
    assert.equal(await routes.handle({ method: 'POST', body: {} }, res, url), true);
    assert.equal(res.calls.length, 1);
    assert.equal(res.calls[0].payload.success, true);
    assert.equal(res.calls[0].payload.data.webConsole.webConsolePort, 28891);
    assert.equal(res.calls[0].payload.historyPersisted, saved.historyPersisted);
    assert.equal(res.calls[0].payload.historyWarning, saved.historyWarning);
    assert.equal(writes.length, 2);
  }
});

test('插件设置将多配置文件与 skills 一次事务提交并保留历史状态', async () => {
  let configs = {
    config: { webConsoleToken: 'synthetic-console-token', webConsolePort: 27891 },
    ai: { modelType: 'old-model' },
    coreConfig: { tools: { search: { enabled: false } } },
    skills: { enabled: false, definitions: [{ name: 'fixture', enabled: false, tools: [{ name: 'fixture-tool', enabled: false }] }] },
  };
  const defaultSkills = {
    enabled: true,
    definitions: [{ name: 'fixture', tools: [{ name: 'fixture-tool', enabled: true }] }],
  };
  const schema = [
    { field: 'config.webConsolePort', label: '控制台端口', component: 'InputNumber', componentProps: { min: 1, max: 65535 } },
    { field: 'ai.modelType', label: '聊天模型', component: 'Input' },
    { field: 'coreConfig.tools.search.enabled', label: '搜索开关', component: 'Switch' },
  ];
  const setCalls = [];
  const plans = [];
  const ConfigControl = {
    get: key => key ? configs[key] : configs,
    set: async (name, value) => {
      setCalls.push([name, value]);
      throw new Error('transaction path must not call set');
    },
    updateMultiple: async planner => {
      const latest = structuredClone(configs);
      latest.ai.concurrentField = 'preserved';
      const plan = await planner(latest);
      plans.push(structuredClone(plan));
      configs = { ...configs, ...structuredClone(plan.files) };
      return { result: plan.result, historyPersisted: false, historyWarning: 'synthetic plugin history warning' };
    },
  };
  const readRuntimeSkillConfig = () => configs.skills || {};
  const consoleApi = createPluginSettingsConsole({
    ConfigControl,
    guobaSchema: schema,
    readDefaultSkillConfig: () => defaultSkills,
    readRuntimeSkillConfig,
    getSkillConfig: () => ({ ...defaultSkills, ...readRuntimeSkillConfig() }),
  });
  const saved = await consoleApi.savePluginSettings({
    data: {
      'config.webConsolePort': 28891,
      'ai.modelType': 'new-model',
      'coreConfig.tools.search.enabled': true,
    },
    skills: {
      enabled: true,
      autoLoad: true,
      defaultTimeoutMs: 20000,
      definitions: [{ name: 'fixture', enabled: true, tools: [{ name: 'fixture-tool', enabled: true }] }],
    },
  });
  assert.equal(plans.length, 1);
  assert.deepEqual(setCalls, []);
  assert.deepEqual(Object.keys(plans[0].files), ['config', 'ai', 'coreConfig', 'skills']);
  assert.equal(configs.config.webConsolePort, 28891);
  assert.equal(configs.ai.modelType, 'new-model');
  assert.equal(configs.ai.concurrentField, 'preserved');
  assert.equal(configs.coreConfig.tools.search.enabled, true);
  assert.equal(configs.skills.enabled, true);
  assert.equal(configs.skills.definitions[0].enabled, true);
  assert.equal(configs.skills.definitions[0].tools[0].enabled, true);
  assert.equal(saved.historyPersisted, false);
  assert.equal(saved.historyWarning, 'synthetic plugin history warning');
  assert.equal(saved.items.find(item => item.field === 'config.webConsolePort').value, 28891);
});

test('初始化模式忽略 skills 草稿，只写登录口令', async () => {
  let configs = {
    config: { webConsoleToken: '' },
    skills: {
      enabled: true,
      definitions: [{ name: 'fixture', enabled: true, tools: [{ name: 'fixture-tool', enabled: true }] }],
    },
  };
  const defaultSkills = { enabled: true, definitions: [{ name: 'fixture', tools: [{ name: 'fixture-tool', enabled: true }] }] };
  const plans = [];
  const ConfigControl = {
    get: key => key ? configs[key] : configs,
    set: async () => { throw new Error('bootstrap must not fall back to independent set'); },
    updateMultiple: async planner => {
      const plan = await planner(structuredClone(configs));
      plans.push(structuredClone(plan));
      configs = { ...configs, ...structuredClone(plan.files) };
      return { result: plan.result, historyPersisted: true };
    },
  };
  const consoleApi = createPluginSettingsConsole({
    ConfigControl,
    guobaSchema: [{ field: 'config.webConsoleToken', label: '控制台登录口令', component: 'Input' }],
    readDefaultSkillConfig: () => defaultSkills,
    readRuntimeSkillConfig: () => configs.skills || {},
    getSkillConfig: () => ({ ...defaultSkills, ...(configs.skills || {}) }),
  });
  const saved = await consoleApi.savePluginSettings({
    bootstrapMode: true,
    data: { 'config.webConsoleToken': 'synthetic-bootstrap-token' },
    skills: {
      enabled: false,
      autoLoad: false,
      defaultTimeoutMs: 'not-a-number',
      definitions: 'not-an-array',
    },
  });
  assert.equal(plans.length, 1);
  assert.deepEqual(Object.keys(plans[0].files), ['config']);
  assert.equal(configs.config.webConsoleToken, 'synthetic-bootstrap-token');
  assert.equal(configs.skills.enabled, true);
  assert.equal(configs.skills.definitions[0].enabled, true);
  assert.equal(saved.bootstrapCompleted, true);
});

test('Skills 部分更新保留省略的 enabled/autoLoad/defaultTimeoutMs', async () => {
  let configs = {
    config: { webConsoleToken: 'synthetic-console-token' },
    skills: {
      enabled: true,
      autoLoad: false,
      defaultTimeoutMs: 42000,
      definitions: [{
        name: 'fixture',
        enabled: false,
        tools: [{ name: 'fixture-tool', enabled: false }],
      }],
    },
  };
  const defaultSkills = {
    enabled: false,
    autoLoad: true,
    defaultTimeoutMs: 15000,
    definitions: [{ name: 'fixture', tools: [{ name: 'fixture-tool', enabled: true }] }],
  };
  const ConfigControl = {
    get: key => key ? configs[key] : configs,
    updateMultiple: async planner => {
      const plan = planner(structuredClone(configs));
      configs = { ...configs, ...structuredClone(plan.files) };
      return { result: plan.result, historyPersisted: true };
    },
  };
  const consoleApi = createPluginSettingsConsole({
    ConfigControl,
    readDefaultSkillConfig: () => defaultSkills,
    readRuntimeSkillConfig: () => configs.skills || {},
    getSkillConfig: () => ({ ...defaultSkills, ...(configs.skills || {}) }),
  });
  await consoleApi.savePluginSettings({
    data: {},
    skills: { definitions: [{ name: 'fixture', enabled: true }] },
  });
  assert.equal(configs.skills.enabled, true);
  assert.equal(configs.skills.autoLoad, false);
  assert.equal(configs.skills.defaultTimeoutMs, 42000);
  assert.equal(configs.skills.definitions[0].enabled, true);
  assert.equal(configs.skills.definitions[0].tools[0].enabled, false);

  await consoleApi.savePluginSettings({ data: {}, skills: { enabled: false } });
  assert.equal(configs.skills.enabled, false);
  assert.equal(configs.skills.autoLoad, false);
  assert.equal(configs.skills.defaultTimeoutMs, 42000);
});

test('插件设置保存复用 precheck 校验，校验失败时零写入', async () => {
  let configs = { config: { webConsoleToken: 'synthetic-console-token', webConsolePort: 27891 } };
  const writes = [];
  const ConfigControl = {
    get: key => key ? configs[key] : configs,
    set: async (name, value) => { writes.push(['set', name, value]); },
    updateMultiple: async planner => { writes.push(['updateMultiple']); },
  };
  const consoleApi = createPluginSettingsConsole({
    ConfigControl,
    guobaSchema: [{
      field: 'config.webConsolePort',
      label: '控制台端口',
      component: 'InputNumber',
      componentProps: { min: 1, max: 65535 },
    }],
  });
  const payload = { data: { 'config.webConsolePort': 70000 } };
  const precheck = consoleApi.precheckPluginSettings(payload);
  assert.equal(precheck.ok, false);
  assert.match(precheck.errors.join('；'), /不能大于 65535/);
  await assert.rejects(consoleApi.savePluginSettings(payload), error => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, 'PLUGIN_SETTINGS_VALIDATION_FAILED');
    return true;
  });
  assert.deepEqual(writes, []);
});

test('插件设置无 updateMultiple 时失败会按反序回滚已尝试文件', async () => {
  const initial = {
    config: { webConsoleToken: 'synthetic-console-token', webConsolePort: 27891 },
    ai: { modelType: 'old-model' },
    coreConfig: { tools: { search: { enabled: false } } },
    skills: { enabled: false, definitions: [{ name: 'fixture', enabled: false, tools: [{ name: 'fixture-tool', enabled: false }] }] },
  };
  let configs = structuredClone(initial);
  const defaultSkills = {
    enabled: true,
    definitions: [{ name: 'fixture', tools: [{ name: 'fixture-tool', enabled: true }] }],
  };
  const schema = [
    { field: 'config.webConsolePort', label: '控制台端口', component: 'InputNumber' },
    { field: 'ai.modelType', label: '聊天模型', component: 'Input' },
    { field: 'coreConfig.tools.search.enabled', label: '搜索开关', component: 'Switch' },
  ];
  const writeCalls = [];
  let failSkills = true;
  const failure = new Error('synthetic skills write failure');
  const ConfigControl = {
    get: key => key ? configs[key] : configs,
    set: async (name, value) => {
      writeCalls.push(name);
      configs = { ...configs, [name]: structuredClone(value) };
      if (name === 'skills' && failSkills) {
        failSkills = false;
        throw failure;
      }
      return { historyPersisted: true };
    },
  };
  const readRuntimeSkillConfig = () => configs.skills || {};
  const consoleApi = createPluginSettingsConsole({
    ConfigControl,
    guobaSchema: schema,
    readDefaultSkillConfig: () => defaultSkills,
    readRuntimeSkillConfig,
    getSkillConfig: () => ({ ...defaultSkills, ...readRuntimeSkillConfig() }),
  });
  await assert.rejects(consoleApi.savePluginSettings({
    data: {
      'config.webConsolePort': 28891,
      'ai.modelType': 'new-model',
      'coreConfig.tools.search.enabled': true,
    },
    skills: {
      enabled: true,
      definitions: [{ name: 'fixture', enabled: true, tools: [{ name: 'fixture-tool', enabled: true }] }],
    },
  }), error => {
    assert.equal(error, failure);
    assert.equal(error.rolledBack, true);
    assert.deepEqual(error.rollbackFailedKeys, []);
    return true;
  });
  assert.deepEqual(writeCalls, ['config', 'ai', 'coreConfig', 'skills', 'skills', 'coreConfig', 'ai', 'config']);
  assert.deepEqual(configs, initial);
});

test('插件设置 legacy 回滚删除保存前不存在的配置键', async () => {
  const initial = {
    config: { webConsoleToken: 'synthetic-console-token' },
    ai: { modelType: 'old-model' },
  };
  let configs = structuredClone(initial);
  const calls = [];
  const failure = new Error('synthetic plugin legacy failure');
  const ConfigControl = {
    get: key => key ? configs[key] : configs,
    set: async (name, value) => {
      calls.push([name, value]);
      if (name === 'coreConfig' && value?.tools?.search?.enabled === true) {
        configs = { ...configs, [name]: structuredClone(value) };
        throw failure;
      }
      if (value === undefined) delete configs[name];
      else configs = { ...configs, [name]: structuredClone(value) };
    },
  };
  const consoleApi = createPluginSettingsConsole({
    ConfigControl,
    guobaSchema: [
      { field: 'ai.modelType', label: '聊天模型', component: 'Input' },
      { field: 'coreConfig.tools.search.enabled', label: '搜索开关', component: 'Switch' },
    ],
  });
  await assert.rejects(consoleApi.savePluginSettings({
    data: {
      'ai.modelType': 'new-model',
      'coreConfig.tools.search.enabled': true,
    },
  }), error => error === failure && error.rolledBack === true);
  assert.deepEqual(calls, [
    ['ai', { modelType: 'new-model' }],
    ['coreConfig', { tools: { search: { enabled: true } } }],
    ['coreConfig', undefined],
    ['ai', initial.ai],
  ]);
  assert.equal(Object.hasOwn(configs, 'coreConfig'), false);
  assert.deepEqual(configs.ai, initial.ai);
});

test('/api/plugin-settings/save 路由完整透传保存校验错误码和状态', async () => {
  const routes = createSettingsRoutes({
    getWebConsoleConfig: () => ({ readOnly: false }),
    getHttpErrorStatus: (error, fallback) => error.statusCode || fallback,
    parseRequestBody: async () => ({ data: { 'config.webConsolePort': 70000 } }),
    savePluginSettings: async () => {
      throw Object.assign(new Error('控制台端口不能大于 65535。'), {
        statusCode: 422,
        code: 'PLUGIN_SETTINGS_VALIDATION_FAILED',
      });
    },
    sendJson: (res, payload, status) => res.sendJson(payload, status),
  });
  const url = new URL('http://127.0.0.1/api/plugin-settings/save');
  const res = createResponse();
  assert.equal(await routes.handle({ method: 'POST' }, res, url), true);
  assert.deepEqual(res.calls, [{
    status: 422,
    payload: {
      success: false,
      error: '控制台端口不能大于 65535。',
      code: 'PLUGIN_SETTINGS_VALIDATION_FAILED',
    },
  }]);
});

test('/api/plugin-settings/save 顶层透传历史落盘状态', async () => {
  const saved = { items: [], historyPersisted: false, historyWarning: '配置历史记录写入失败：磁盘只读' };
  const routes = createSettingsRoutes({
    getWebConsoleConfig: () => ({ readOnly: false }),
    parseRequestBody: async () => ({ data: {}, skills: {} }),
    savePluginSettings: async () => saved,
    sendJson: (res, payload, status) => res.sendJson(payload, status),
  });
  const url = new URL('http://127.0.0.1/api/plugin-settings/save');
  const res = createResponse();
  assert.equal(await routes.handle({ method: 'POST' }, res, url), true);
  assert.deepEqual(res.calls[0].payload, {
    success: true,
    data: saved,
    historyPersisted: false,
    historyWarning: saved.historyWarning,
  });
});

test('真实生图运行时 409 busy/conflict 状态与实际错误码完整透传', async () => {
  for (const code of ['IMAGE_RUNTIME_TEST_BUSY', 'IMAGE_RUNTIME_TEST_IDEMPOTENCY_CONFLICT']) {
    const calls = [];
    const routes = createSettingsRoutes({
      getWebConsoleConfig: () => ({ readOnly: false }),
      getHttpErrorStatus: (error, fallback) => error.statusCode || fallback,
      parseRequestBody: async () => ({ operation: 'generate', prompt: 'synthetic prompt' }),
      sendJson: (res, payload, status) => calls.push({ payload, status }),
      testImageGenerationRuntime: async body => {
        assert.equal(body.operation, 'generate');
        throw Object.assign(new Error('真实生图任务正在执行'), { statusCode: 409, code });
      },
    });
    const url = new URL('http://127.0.0.1/api/api-settings/test-image-runtime');
    assert.equal(await routes.handle({ method: 'POST' }, createResponse(), url), true);
    assert.deepEqual(calls, [{
      status: 409,
      payload: { success: false, error: '真实生图任务正在执行', code },
    }]);
  }
});
