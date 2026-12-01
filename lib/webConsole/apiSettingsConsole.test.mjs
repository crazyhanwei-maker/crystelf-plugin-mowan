import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'node:vm';
import { createApiSettingsConsole } from './apiSettingsConsole.js';
import { ImageProcessor } from '../ai/imageProcessor.js';
import { resolveImageRuntimeConfig } from '../ai/imageRuntimeConfig.js';

function createHarness(initialConfigs = {}, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-api-settings-'));
  const state = {
    configs: JSON.parse(JSON.stringify(initialConfigs)),
    writes: [],
    dir,
  };
  const consoleApi = createApiSettingsConsole({
    getAllConfigs: () => state.configs,
    setMultipleConfigs: async (files) => {
      state.writes.push(files);
      return {};
    },
    runtimeConfigDir: dir,
    defaultConfigDir: dir,
    fetch: async () => { throw new Error('Unexpected test transport call'); },
    ...options,
  });
  return { state, consoleApi };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const imageRuntimeConfigs = {
  ai: {
    baseApi: 'https://chat.example.test/v1',
    apiKey: 'synthetic-parent-key',
    modelType: 'fixture',
    imageConfig: {
      imageMode: 'openai',
      baseApi: 'https://image.example.test/v1',
      apiKey: 'synthetic-image-key',
      model: 'primary-image',
      fallbackApi: {
        enabled: true,
        imageMode: 'openai',
        baseApi: 'https://fallback.example.test/v1',
        apiKey: 'synthetic-fallback-key',
        model: 'fallback-image',
      },
    },
  },
};

function createImageRuntimeProcessor(calls, generate) {
  return {
    validateImageConfig: () => ({ isValid: true }),
    generateImage: async (prompt, config) => {
      calls.push({ operation: 'generate', prompt, config });
      return generate ? generate(calls.length, prompt, config) : { success: true, imageUrl: 'data:image/png;base64,AAAA' };
    },
    editImage: async (prompt, images, config) => {
      calls.push({ operation: 'edit', prompt, images, config });
      return generate ? generate(calls.length, prompt, config) : { success: true, imageUrl: 'data:image/png;base64,AAAA' };
    },
  };
}

async function flushFrontend() {
  await Promise.resolve();
  await Promise.resolve();
}

function createImageRuntimeFrontendHarness(options = {}) {
  const source = fs.readFileSync(new URL('./public/api-settings-image-runtime-test.js', import.meta.url), 'utf8');
  const listenerStart = source.indexOf("$('image-runtime-test-operation')?.addEventListener");
  assert.ok(listenerStart > 0);
  const button = { disabled: false };
  const status = { textContent: '' };
  const result = { className: 'image-runtime-test-result tone-success', children: ['old-preview'], replaceChildren() { this.children = []; } };
  const values = new Map([
    ['image-runtime-test-run-btn', button],
    ['image-runtime-test-status', status],
    ['image-runtime-test-result', result],
    ['image-runtime-test-role', { value: 'primary' }],
    ['image-runtime-test-operation', { value: 'generate' }],
    ['image-runtime-test-prompt', { value: 'fixture prompt' }],
  ]);
  const risks = [];
  const posts = [];
  let blocked = false;
  let uuidCalls = 0;
  const context = vm.createContext({
    apiSettingsState: {},
    $: id => values.get(id),
    crypto: { randomUUID: () => { uuidCalls++; return 'fixture-request-id'; } },
    isApiSettingsWriteBlocked: () => blocked,
    apiSettingsWriteBlockedMessage: () => '当前为只读模式',
    window: { CrystelfDialog: { confirm: options.confirm || (async () => true) } },
    updateDraftFromInputs() {},
    buildApiSettingsPatch: () => ({ ai: { modelType: 'fixture' } }),
    postJson: async (url, request) => {
      posts.push({ url, request });
      return options.postResult || { success: true };
    },
    showRisk: message => risks.push(message),
    showSuccess() {},
  });
  vm.runInContext(source.slice(0, listenerStart), context);
  context.renderImageRuntimeTestResult = () => {};
  return {
    context, button, status, result, risks, posts,
    get blocked() { return blocked; },
    set blocked(value) { blocked = value; },
    get uuidCalls() { return uuidCalls; },
  };
}

test('部分 imageMonitor payload 不清空未提交字段', async () => {
  const { state, consoleApi } = createHarness({
    imageMonitor: {
      enabled: true,
      storageEnabled: true,
      apiBase: 'https://old.example.test/v1',
      apiKey: 'synthetic-image-key',
      model: 'synthetic-image-model',
      maxImagesPerMessage: 7,
      prompt: 'synthetic prompt',
    },
  });
  try {
    await consoleApi.saveApiSettings({ imageMonitor: { apiBase: 'https://old.example.test/v1/' } });
    const saved = state.writes.at(-1).imageMonitor;
    assert.equal(saved.apiBase, 'https://old.example.test/v1/');
    assert.equal(saved.enabled, true);
    assert.equal(saved.storageEnabled, true);
    assert.equal(saved.apiKey, 'synthetic-image-key');
    assert.equal(saved.model, 'synthetic-image-model');
    assert.equal(saved.maxImagesPerMessage, 7);
    assert.equal(saved.prompt, 'synthetic prompt');
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('部分 ai payload 保留主接口和图像配置', async () => {
  const { state, consoleApi } = createHarness({
    ai: {
      baseApi: 'https://chat.example.test/v1',
      apiKey: 'synthetic-chat-key',
      modelType: 'synthetic-chat-model',
      workingModel: 'synthetic-working-model',
      multimodalModel: 'synthetic-vision-model',
      timeout: 60000,
      imageConfig: {
        imageMode: 'openai',
        baseApi: 'https://image.example.test/v1',
        apiKey: 'synthetic-image-key',
      },
    },
  });
  try {
    await consoleApi.saveApiSettings({ ai: { apiKey: 'synthetic-new-chat-key' } });
    const saved = state.writes.at(-1).ai;
    assert.equal(saved.apiKey, 'synthetic-new-chat-key');
    assert.equal(saved.baseApi, 'https://chat.example.test/v1');
    assert.equal(saved.modelType, 'synthetic-chat-model');
    assert.equal(saved.workingModel, 'synthetic-working-model');
    assert.equal(saved.multimodalModel, 'synthetic-vision-model');
    assert.equal(saved.timeout, 60000);
    assert.equal(saved.imageConfig.baseApi, 'https://image.example.test/v1');
    assert.equal(saved.imageConfig.apiKey, 'synthetic-image-key');
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('部分备用 API payload 不会重置备用 SD WebUI', async () => {
  const { state, consoleApi } = createHarness({
    ai: {
      baseApi: 'https://chat.example.test/v1',
      apiKey: 'synthetic-chat-key',
      modelType: 'synthetic-chat-model',
      imageConfig: {
        fallbackApi: {
          enabled: true,
          baseApi: 'https://fallback.example.test/v1',
          apiKey: 'synthetic-fallback-key',
          sdWebUi: {
            baseApi: 'https://sd.example.test',
            password: 'synthetic-sd-password',
            steps: 44,
            samplerName: 'Euler',
          },
        },
      },
    },
  });
  try {
    await consoleApi.saveApiSettings({ ai: { imageConfig: { fallbackApi: { enabled: true } } } });
    const fallback = state.writes.at(-1).ai.imageConfig.fallbackApi;
    assert.equal(fallback.baseApi, 'https://fallback.example.test/v1');
    assert.equal(fallback.apiKey, 'synthetic-fallback-key');
    assert.equal(fallback.sdWebUi.baseApi, 'https://sd.example.test');
    assert.equal(fallback.sdWebUi.password, 'synthetic-sd-password');
    assert.equal(fallback.sdWebUi.steps, 44);
    assert.equal(fallback.sdWebUi.samplerName, 'Euler');
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('显式空密钥仍然可以清空', async () => {
  const { state, consoleApi } = createHarness({
    ai: {
      baseApi: 'https://chat.example.test/v1',
      apiKey: 'synthetic-chat-key',
      modelType: 'synthetic-chat-model',
    },
  });
  try {
    await consoleApi.saveApiSettings({ ai: { apiKey: '' } });
    assert.equal(state.writes.at(-1).ai.apiKey, '');
    assert.equal(state.writes.at(-1).ai.baseApi, 'https://chat.example.test/v1');
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('非对象配置节直接 400，不写入半套配置', async () => {
  const { state, consoleApi } = createHarness({
    ai: { baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-chat-key', modelType: 'synthetic-chat-model' },
  });
  try {
    await assert.rejects(
      consoleApi.saveApiSettings({ ai: [] }),
      (error) => {
        assert.equal(error.statusCode, 400);
        assert.equal(error.code, 'API_SETTINGS_INVALID_SECTION');
        return true;
      },
    );
    assert.deepEqual(state.writes, []);
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('主 AI 继承密钥、SD WebUI 认证和搜索状态地址都检查凭据绑定', async () => {
  const { state, consoleApi } = createHarness({
    ai: {
      baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-chat-key', modelType: 'synthetic-chat', timeout: 60000,
      imageConfig: {
        baseApi: 'https://image.example.test/v1', apiKey: 'synthetic-image-key',
        sdWebUi: { baseApi: 'https://sd.example.test', username: 'synthetic-user', password: 'synthetic-sd-password' },
      },
    },
    coreConfig: { tools: { search: {
      apiUrl: 'https://search.example.test', markdownStatusUrl: 'https://search.example.test/status', apiKey: 'synthetic-search-key',
    } } },
  });
  try {
    for (const patch of [
      { ai: { baseApi: 'https://new-chat.example.test' } },
      { ai: { imageConfig: { baseApi: 'https://new-image.example.test' } } },
      { ai: { imageConfig: { sdWebUi: { username: 'new-user' } } } },
      { coreConfig: { tools: { search: { markdownStatusUrl: 'https://new-search.example.test/status' } } } },
    ]) {
      assert.equal(consoleApi.precheckApiSettings(patch).ok, false);
      await assert.rejects(consoleApi.saveApiSettings(patch), error => error.code === 'API_SETTINGS_CREDENTIAL_ENDPOINT_CHANGED');
    }
    assert.deepEqual(state.writes, []);
    const imagePatch = { ai: { imageConfig: { baseApi: 'https://new-image.example.test', apiKey: 'synthetic-image-key' } } };
    assert.equal(consoleApi.precheckApiSettings(imagePatch).ok, true);
    await consoleApi.saveApiSettings(imagePatch);
    assert.equal(state.writes.at(-1).ai.apiKey, 'synthetic-chat-key');
    assert.equal(state.writes.at(-1).ai.imageConfig.apiKey, 'synthetic-image-key');
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('地址变化时预检、保存及草稿连接测试都禁止隐式复用当前 Key', async () => {
  const { state, consoleApi } = createHarness({ imageMonitor: {
    enabled: true, apiBase: 'https://old.example.test/v1', apiKey: 'synthetic-old-key', model: 'synthetic-model',
  } });
  const apiBase = 'https://new.example.test/v1';
  const conflict = error => error.statusCode === 409 && error.code === 'API_SETTINGS_CREDENTIAL_ENDPOINT_CHANGED';
  try {
    for (const credentials of [{}, { apiKey: '', preserveApiKey: true }]) {
      const patch = { imageMonitor: { apiBase, ...credentials } };
      const precheck = consoleApi.precheckApiSettings(patch);
      assert.equal(precheck.ok, false);
      assert.match(precheck.errors.join(''), /凭据目标已变更/);
      assert.doesNotMatch(JSON.stringify(precheck), /synthetic-old-key/);
      await assert.rejects(consoleApi.saveApiSettings(patch), conflict);
      await assert.rejects(consoleApi.testApiTargetConnection('image-monitor', 'primary', patch), conflict);
    }
    assert.equal(state.writes.length, 0);
    for (const apiKey of ['synthetic-replacement-key', '']) {
      const patch = { imageMonitor: { apiBase, apiKey } };
      assert.equal(consoleApi.precheckApiSettings(patch).ok, true);
      await consoleApi.saveApiSettings(patch);
      assert.equal(state.writes.at(-1).imageMonitor.apiKey, apiKey);
      assert.equal(state.writes.at(-1).imageMonitor.apiBase, apiBase);
    }
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('部分预检使用现有配置，保存不改变省略项', async () => {
  const { state, consoleApi } = createHarness({ ai: {
    baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-current-key', modelType: 'synthetic-chat', timeout: 60000,
    imageConfig: { enabled: false }, memeConfig: { fallbackApi: { cooldownMs: 99 } },
  } });
  try {
    const patch = { ai: { apiKey: 'synthetic-new-key' } };
    const precheck = consoleApi.precheckApiSettings(patch);
    assert.equal(precheck.ok, true);
    assert.deepEqual(precheck.changes.map(change => change.label), ['AI 主对话 API Key']);
    assert.doesNotMatch(JSON.stringify(precheck), /synthetic-(?:current|new)-key/);
    await consoleApi.saveApiSettings(patch);
    assert.deepEqual(state.writes.at(-1).ai, { ...state.configs.ai, apiKey: 'synthetic-new-key' });
    const monitorPrecheck = consoleApi.precheckApiSettings({ imageMonitor: { duplicateWindowMs: 0, prompt: 'synthetic prompt' } });
    assert.deepEqual(monitorPrecheck.changes.map(change => change.label), ['图片监控去重窗口', '图片监控识别提示词']);
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('显式清空不用传入密钥，预检不回显，冲突意图不落盘', async t => {
  const { state, consoleApi } = createHarness({ ai: {
    baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-clear-key', modelType: 'fixture',
    imageConfig: { enabled: false, sdWebUi: { password: 'synthetic-clear-password' } },
  } });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const patch = { ai: { clearApiKey: true, imageConfig: { sdWebUi: { clearPassword: true } } } };
  const precheck = consoleApi.precheckApiSettings(patch);
  assert.equal(precheck.ok, true);
  assert.equal(precheck.changes.filter(change => change.after === '将清空').length, 2);
  assert.doesNotMatch(JSON.stringify(precheck), /synthetic-clear-/);
  await consoleApi.saveApiSettings(patch);
  assert.equal(state.writes[0].ai.apiKey, '');
  assert.equal(state.writes[0].ai.imageConfig.sdWebUi.password, '');
  assert.doesNotMatch(JSON.stringify(state.writes[0]), /clearApiKey|clearPassword/);
  await assert.rejects(consoleApi.saveApiSettings({ ai: { clearApiKey: true, apiKey: 'replacement' } }),
    { code: 'API_SETTINGS_CONFLICTING_CREDENTIAL_INTENT' });
  assert.equal(state.writes.length, 1);
});

test('保存使用事务内的最新配置；草稿拒绝后不触及模拟传输', async t => {
  let transactions = 0;
  let transportCalls = 0;
  const latest = { ai: { baseApi: 'https://chat.example.test/v1', apiKey: 'latest-key', modelType: 'fixture' } };
  const { state, consoleApi } = createHarness({ ai: { ...latest.ai, apiKey: '' } }, {
    updateMultipleConfigs: async planner => {
      transactions++;
      const { files, result } = planner(structuredClone(latest));
      assert.equal(files.ai.apiKey, 'latest-key');
      return { result, historyPersisted: false, historyWarning: 'synthetic history warning' };
    },
    fetch: async () => { transportCalls++; return { ok: true, status: 200 }; },
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const saved = await consoleApi.saveApiSettings({ ai: { modelType: 'new-model', apiKey: '', preserveApiKey: true } });
  assert.equal(saved.historyPersisted, false);
  assert.equal(saved.ai.apiKeyConfigured, true);
  assert.equal(saved.ai.apiKey, '');
  await assert.rejects(consoleApi.saveApiSettings({ ai: { baseApi: 'https://other.example.test/v1' } }),
    { code: 'API_SETTINGS_CREDENTIAL_ENDPOINT_CHANGED' });
  await assert.rejects(consoleApi.testApiTargetConnection('ai-main', 'primary', false), { code: 'API_SETTINGS_INVALID_SECTION' });
  assert.equal(transactions, 2);
  assert.equal(transportCalls, 0);
});

test('图像草稿使用选定角色的运行时配置且不落盘', async t => {
  const calls = [];
  const { state, consoleApi } = createHarness({ ai: {
    apiKey: 'parent-key', baseApi: 'https://chat.example.test/v1', modelType: 'fixture',
    imageConfig: { baseApi: '', apiKey: 'synthetic-image-key', model: 'primary-image', fallbackApi: {
      enabled: true, baseApi: 'https://backup.example.test/v1', apiKey: 'backup-key', model: 'backup-image',
    } },
  } }, {
    createImageProcessor: () => ({
      validateImageConfig: () => ({ isValid: true }),
      generateImage: async (_prompt, config) => {
        calls.push(config);
        return { success: true, imageUrl: 'data:image/png;base64,AAAA' };
      },
    }),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  await assert.rejects(consoleApi.testImageGenerationRuntime({ prompt: 'fixture', payload: { ai: {
    imageConfig: { baseApi: 'https://other.example.test/v1' },
  } } }), { code: 'API_SETTINGS_CREDENTIAL_ENDPOINT_CHANGED' });
  assert.equal(calls.length, 0);
  const result = await consoleApi.testImageGenerationRuntime({ prompt: 'fixture', role: 'fallback', payload: {} });
  assert.equal(result.success, true);
  assert.equal(calls[0].apiKey, 'backup-key');
  assert.equal(calls[0].retryCount, 0);
  assert.equal(calls[0].fallbackApi.enabled, false);
  assert.doesNotMatch(JSON.stringify(result), /backup-key|parent-key/);
  assert.equal(state.writes.length, 0);
});

test('图像运行时区分缺省和空地址，备用 SD WebUI 保留实际继承的认证', () => {
  const ai = { baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-parent-key' };
  assert.equal(resolveImageRuntimeConfig({ ...ai, imageConfig: {} }).primary.baseApi, 'https://api.openai.com');
  const { primary, fallback } = resolveImageRuntimeConfig({ ...ai, imageConfig: {
    baseApi: '', sdWebUi: { username: 'fixture', password: 'synthetic-sd-key' },
    fallbackApi: { imageMode: 'sd-webui', enabled: true, baseApi: 'https://sd.example.test' },
  } });
  assert.equal(primary.baseApi, 'https://chat.example.test');
  assert.equal(primary.apiKey, 'synthetic-parent-key');
  assert.equal(fallback.sdWebUi.baseApi, 'https://sd.example.test');
  assert.equal(fallback.sdWebUi.username, 'fixture');
  assert.equal(fallback.sdWebUi.password, 'synthetic-sd-key');
});

test('纯空白图像地址回退聊天地址，即梦主备未指定模型时保持空模型', () => {
  const ai = { baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-parent-key' };
  const whitespace = resolveImageRuntimeConfig({
    ...ai,
    imageConfig: { baseApi: ' \t ' },
  }).primary;
  assert.equal(whitespace.baseApi, 'https://chat.example.test');
  assert.equal(whitespace.apiKey, 'synthetic-parent-key');

  const primaryJimeng = resolveImageRuntimeConfig({
    ...ai,
    imageConfig: { imageMode: 'jimeng', jimengApiUrl: 'https://jm.example.test' },
  }).primary;
  assert.equal(primaryJimeng.imageMode, 'jimeng');
  assert.equal(primaryJimeng.model, '');

  const fallbackJimeng = resolveImageRuntimeConfig({
    ...ai,
    imageConfig: {
      model: 'primary-image-model',
      fallbackApi: {
        enabled: true,
        imageMode: 'jimeng',
        jimengApiUrl: 'https://fallback-jm.example.test',
      },
    },
  }).fallback;
  assert.equal(fallbackJimeng.imageMode, 'jimeng');
  assert.equal(fallbackJimeng.model, '');
});

test('旧图像配置仅在解析后的图像地址与聊天地址一致时继承聊天 Key', () => {
  const ai = { baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-parent-key' };
  for (const config of [
    ai,
    { ...ai, imageConfig: {} },
    { ...ai, imageConfig: { baseApi: 'https://api.openai.com/v1' } },
    { ...ai, imageConfig: { baseApi: 'https://chat.example.test/custom/v1' } },
  ]) {
    assert.equal(resolveImageRuntimeConfig(config).primary.apiKey, '');
  }
  for (const imageConfig of [
    { baseApi: '' },
    { baseApi: 'https://chat.example.test/v1' },
    { baseApi: 'https://chat.example.test/v1/' },
  ]) {
    assert.equal(resolveImageRuntimeConfig({ ...ai, imageConfig }).primary.apiKey, 'synthetic-parent-key');
  }
  assert.equal(resolveImageRuntimeConfig({ ...ai, imageConfig: {
    baseApi: 'https://image.example.test/v1', apiKey: 'synthetic-image-key',
  } }).primary.apiKey, 'synthetic-image-key');
});

test('legacy setMultipleConfigs 失败时按反序回滚全部目标键并报告结果', async t => {
  const initial = {
    ai: { baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-old-chat-key', modelType: 'old-chat' },
    imageMonitor: { prompt: 'old-image-prompt' },
    coreConfig: { tools: { search: { maxResults: 3 } } },
  };
  const patch = {
    ai: { modelType: 'new-chat' },
    imageMonitor: { prompt: 'new-image-prompt' },
    coreConfig: { tools: { search: { maxResults: 7 } } },
  };
  for (const failRollback of [false, true]) {
    await t.test(failRollback ? '回滚失败也返回失败键' : '全部目标键都回滚', async () => {
      let state;
      const rollbackCalls = [];
      const failure = Object.assign(new Error('synthetic batch failure'), { code: 'SYNTHETIC_BATCH_FAILURE' });
      const harness = createHarness(initial, {
        setMultipleConfigs: async files => {
          state.configs = { ...state.configs, ...structuredClone(files) };
          throw failure;
        },
        setConfig: async (name, value) => {
          rollbackCalls.push([name, structuredClone(value)]);
          if (failRollback && name === 'imageMonitor') throw new Error('synthetic rollback failure');
          state.configs[name] = structuredClone(value);
        },
      });
      state = harness.state;
      t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
      await assert.rejects(harness.consoleApi.saveApiSettings(patch), error => {
        assert.equal(error, failure);
        assert.equal(error.rolledBack, !failRollback);
        assert.deepEqual(error.rollbackFailedKeys, failRollback ? ['imageMonitor'] : []);
        return true;
      });
      assert.deepEqual(rollbackCalls.map(([name]) => name), ['coreConfig', 'imageMonitor', 'ai']);
      for (const [name, value] of rollbackCalls) assert.deepEqual(value, initial[name]);
    });
  }
});

test('legacy 回滚删除保存前不存在的配置键，而不是恢复空对象', async t => {
  for (const batch of [true, false]) {
    await t.test(batch ? '批量写入失败' : '逐文件写入失败', async () => {
      const initial = {
        ai: {
          baseApi: 'https://chat.example.test/v1',
          apiKey: 'synthetic-chat-key',
          modelType: 'old-model',
        },
        coreConfig: { tools: { search: { maxResults: 3 } } },
      };
      let state;
      let rollbackPhase = false;
      const rollbackCalls = [];
      const failure = new Error('synthetic legacy failure');
      const harness = createHarness(initial, {
        setMultipleConfigs: batch ? async files => {
          state.configs = { ...state.configs, ...structuredClone(files) };
          throw failure;
        } : null,
        setConfig: async (name, value) => {
          if (!batch && name === 'coreConfig') {
            state.configs[name] = structuredClone(value);
            rollbackPhase = true;
            throw failure;
          }
          if (batch || rollbackPhase) rollbackCalls.push([name, value]);
          if (value === undefined) delete state.configs[name];
          else state.configs[name] = structuredClone(value);
        },
      });
      state = harness.state;
      t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
      await assert.rejects(harness.consoleApi.saveApiSettings({
        ai: { modelType: 'new-model' },
        imageMonitor: { prompt: 'new-prompt' },
        coreConfig: { tools: { search: { maxResults: 7 } } },
      }), error => error === failure && error.rolledBack === true);
      assert.deepEqual(rollbackCalls, [
        ...(batch ? [['coreConfig', initial.coreConfig]] : []),
        ['imageMonitor', undefined],
        ['ai', initial.ai],
      ]);
      assert.equal(Object.hasOwn(state.configs, 'imageMonitor'), false);
      assert.deepEqual(state.configs.ai, initial.ai);
    });
  }
});

test('默认 OpenAI 兼容连接测试复用生产 /v1 去重规则', async t => {
  let requestedUrl = '';
  const { state, consoleApi } = createHarness({ ai: {
    baseApi: 'https://chat.example.test/v1', apiKey: 'synthetic-chat-key', modelType: 'fixture',
  } }, {
    fetch: async url => {
      requestedUrl = url;
      return { ok: true, status: 200 };
    },
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const result = await consoleApi.testApiConnection();
  assert.equal(result.success, true);
  assert.equal(requestedUrl, 'https://chat.example.test/v1/models');
  assert.doesNotMatch(requestedUrl, /\/v1\/v1\//);
});

test('OpenAI Base 带 query/hash 时按 pathname 合并且保留查询参数', async t => {
  let probeUrl = '';
  const { state, consoleApi } = createHarness({ ai: {
    baseApi: 'https://chat.example.test/v1?token=synthetic-query#fragment',
    apiKey: 'synthetic-chat-key',
    modelType: 'fixture',
  } }, {
    fetch: async url => {
      probeUrl = String(url);
      return { ok: true, status: 200 };
    },
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  assert.equal((await consoleApi.testApiConnection()).success, true);
  assert.equal(probeUrl, 'https://chat.example.test/v1/models?token=synthetic-query#fragment');

  const previousLogger = globalThis.logger;
  globalThis.logger = { info() {}, warn() {}, error() {} };
  t.after(() => { globalThis.logger = previousLogger; });
  let imageUrl = '';
  t.mock.method(axios, 'post', async url => {
    imageUrl = String(url);
    return { data: { data: [{ b64_json: 'AAAA' }] } };
  });
  const result = await new ImageProcessor({ maxRedirects: 0 }).generateImageByOpenAI('fixture', {
    baseApi: 'https://image.example.test/v1?token=synthetic-image-query#fragment',
    apiKey: 'synthetic-image-key',
    model: 'fixture-image-model',
  });
  assert.equal(result.success, true);
  assert.equal(imageUrl, 'https://image.example.test/v1/images/generations?token=synthetic-image-query#fragment');
});

test('连接测试禁用重定向且对请求凭据单独脱敏', async t => {
  const apiKey = 'synthetic-probe-key';
  const { state, consoleApi } = createHarness({ ai: {
    baseApi: 'https://chat.example.test/v1', apiKey, modelType: 'fixture',
  } }, {
    fetch: async (url, options) => {
      assert.match(url, /^https:\/\/chat\.example\.test\//);
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, `Bearer ${apiKey}`);
      throw new Error(`Fixture returned ${apiKey}`);
    },
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const result = await consoleApi.testApiTargetConnection('ai-main', 'primary', {});
  assert.equal(result.success, false);
  assert.match(result.error, /Fixture returned \*{6}/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(apiKey));
});

test('拒绝空节、非法嵌套、未知键和密钥掩码', async () => {
  const { state, consoleApi } = createHarness();
  try {
    for (const [patch, code] of [
      [{ ai: null }, 'API_SETTINGS_INVALID_SECTION'],
      [{ ai: { imageConfig: { fallbackApi: { sdWebUi: null } } } }, 'API_SETTINGS_INVALID_SECTION'],
      [{ imageMonitor: { apiBase: null } }, 'API_SETTINGS_INVALID_FIELD'],
      [{ ai: { imageConfig: { unknown: 'value' } } }, 'API_SETTINGS_UNKNOWN_FIELD'],
      [{ ai: { apiKey: '******' } }, 'API_SETTINGS_MASKED_SECRET'],
    ]) {
      assert.equal(consoleApi.precheckApiSettings(patch).ok, false);
      await assert.rejects(consoleApi.saveApiSettings(patch), error => error.statusCode === 400 && error.code === code);
    }
    assert.deepEqual(state.writes, []);
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

test('图像运行时同 requestId 共享活动请求并重放结果', async t => {
  const calls = [];
  const gate = deferred();
  const started = deferred();
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls, async count => {
      if (count === 1) {
        started.resolve();
        await gate.promise;
      }
      return { success: true, imageUrl: 'data:image/png;base64,AAAA' };
    }),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const request = { requestId: 'runtime-share', role: 'primary', operation: 'generate', prompt: 'fixture' };
  const first = consoleApi.testImageGenerationRuntime(request);
  await started.promise;
  const second = consoleApi.testImageGenerationRuntime({ ...request });
  const conflict = assert.rejects(
    consoleApi.testImageGenerationRuntime({ ...request, prompt: 'changed while active' }),
    { statusCode: 409, code: 'IMAGE_RUNTIME_TEST_IDEMPOTENCY_CONFLICT' },
  );
  assert.equal(calls.length, 1);
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  await conflict;
  assert.equal(firstResult.success, true);
  assert.deepEqual(secondResult, firstResult);
  const replay = await consoleApi.testImageGenerationRuntime({ ...request });
  assert.deepEqual(replay, firstResult);
  assert.equal(calls.length, 1);
  assert.equal(state.writes.length, 0);
});

test('图像运行时不同 requestId 并发返回 BUSY，完成后可重试', async t => {
  const calls = [];
  const gate = deferred();
  const started = deferred();
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls, async count => {
      if (count === 1) {
        started.resolve();
        await gate.promise;
      }
      return { success: true, imageUrl: 'data:image/png;base64,AAAA' };
    }),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const first = consoleApi.testImageGenerationRuntime({ requestId: 'runtime-one', prompt: 'fixture' });
  await started.promise;
  const busy = assert.rejects(
    consoleApi.testImageGenerationRuntime({ requestId: 'runtime-two', prompt: 'fixture' }),
    { statusCode: 409, code: 'IMAGE_RUNTIME_TEST_BUSY' },
  );
  gate.resolve();
  await first;
  await busy;
  const retried = await consoleApi.testImageGenerationRuntime({ requestId: 'runtime-two', prompt: 'fixture' });
  assert.equal(retried.success, true);
  assert.equal(calls.length, 2);
});

test('图像运行时同 requestId 的角色、操作、提示词、图片或配置冲突返回 IDEMPOTENCY_CONFLICT', async t => {
  const calls = [];
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const request = {
    requestId: 'runtime-conflict',
    role: 'primary',
    operation: 'edit',
    prompt: 'fixture',
    imageDataUrl: 'data:image/png;base64,AAAA',
    payload: {},
  };
  assert.equal((await consoleApi.testImageGenerationRuntime(request)).success, true);
  for (const patch of [
    { role: 'fallback' },
    { operation: 'generate' },
    { prompt: 'changed' },
    { prompt: '' },
    { imageDataUrl: 'data:image/png;base64,BBBB' },
    { imageDataUrl: 'invalid-image-data' },
    { payload: { ai: { imageConfig: { model: 'changed-image-model' } } } },
    { payload: { ai: { imageConfig: { unknownField: 'changed' } } } },
  ]) {
    await assert.rejects(
      consoleApi.testImageGenerationRuntime({ ...request, ...patch }),
      { statusCode: 409, code: 'IMAGE_RUNTIME_TEST_IDEMPOTENCY_CONFLICT' },
    );
  }
  assert.equal(calls.length, 1);
});

test('图像运行时异常释放活动请求，同 requestId 后续可重试', async t => {
  const calls = [];
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls, count => {
      if (count === 1) throw new Error('synthetic provider failure');
      return { success: true, imageUrl: 'data:image/png;base64,AAAA' };
    }),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const request = { requestId: 'runtime-retry', prompt: 'fixture' };
  await assert.rejects(consoleApi.testImageGenerationRuntime(request), /synthetic provider failure/);
  assert.equal((await consoleApi.testImageGenerationRuntime(request)).success, true);
  assert.equal(calls.length, 2);
});

test('缺省 requestId 只限制并发，不重放已完成结果', async t => {
  const calls = [];
  const gate = deferred();
  const started = deferred();
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls, async count => {
      if (count === 1) {
        started.resolve();
        await gate.promise;
      }
      return { success: true, imageUrl: 'data:image/png;base64,AAAA' };
    }),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const first = consoleApi.testImageGenerationRuntime({ prompt: 'fixture' });
  await started.promise;
  const busy = assert.rejects(
    consoleApi.testImageGenerationRuntime({ prompt: 'fixture' }),
    { statusCode: 409, code: 'IMAGE_RUNTIME_TEST_BUSY' },
  );
  gate.resolve();
  await first;
  await busy;
  await consoleApi.testImageGenerationRuntime({ prompt: 'fixture' });
  await consoleApi.testImageGenerationRuntime({ prompt: 'fixture' });
  assert.equal(calls.length, 3);
});

test('图像运行时 requestId 结果缓存有过期时间与容量上限', async t => {
  let now = 1000;
  const calls = [];
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    now: () => now,
    createImageProcessor: () => createImageRuntimeProcessor(calls),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const request = { requestId: 'runtime-ttl', prompt: 'fixture' };
  await consoleApi.testImageGenerationRuntime(request);
  await consoleApi.testImageGenerationRuntime(request);
  assert.equal(calls.length, 1);
  now += 24 * 60 * 60 * 1000;
  await consoleApi.testImageGenerationRuntime(request);
  assert.equal(calls.length, 2);

  for (let index = 0; index < 65; index += 1) {
    await consoleApi.testImageGenerationRuntime({ requestId: `runtime-capacity-${index}`, prompt: 'fixture' });
  }
  const callsBeforeEvictedReplay = calls.length;
  await consoleApi.testImageGenerationRuntime(request);
  assert.equal(calls.length, callsBeforeEvictedReplay + 1, '最旧的 requestId 结果应被容量上限淘汰');
});

test('图像运行时指纹只依赖选定运行时配置，payload:{} 与省略 payload 可重放', async t => {
  const calls = [];
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const request = { requestId: 'runtime-resolved-config', role: 'primary', operation: 'generate', prompt: 'fixture' };
  const first = await consoleApi.testImageGenerationRuntime(request);
  state.configs.ai.modelType = 'unrelated-chat-model';
  state.configs.ai.memeConfig = { localEnabled: true };
  state.configs.imageMonitor = { prompt: 'unrelated-monitor-prompt' };
  state.configs.coreConfig = { tools: { search: { maxResults: 9 } } };
  state.configs.ai.imageConfig.fallbackApi.model = 'unselected-fallback-model';
  const emptyPayloadReplay = await consoleApi.testImageGenerationRuntime({ ...request, payload: {} });
  assert.deepEqual(emptyPayloadReplay, first);
  const omittedPayloadReplay = await consoleApi.testImageGenerationRuntime(request);
  assert.deepEqual(omittedPayloadReplay, first);
  assert.equal(calls.length, 1);
  await assert.rejects(consoleApi.testImageGenerationRuntime({
    ...request,
    payload: { ai: { imageConfig: { model: 'changed-selected-model' } } },
  }), { statusCode: 409, code: 'IMAGE_RUNTIME_TEST_IDEMPOTENCY_CONFLICT' });
  assert.equal(calls.length, 1);
});

test('图像运行时缓存不保留大 Base64 预览并限制总字节', async t => {
  const calls = [];
  let previewChars = 512 * 1024;
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls, () => ({
      success: true,
      imageUrl: `data:image/png;base64,${'A'.repeat(previewChars)}`,
    })),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const largeRequest = { requestId: 'runtime-large-preview', prompt: 'fixture' };
  const first = await consoleApi.testImageGenerationRuntime(largeRequest);
  assert.match(first.previewUrl, /^data:image\/png;base64,/);
  const largeReplay = await consoleApi.testImageGenerationRuntime(largeRequest);
  assert.equal(largeReplay.previewUrl, '');
  assert.equal(largeReplay.previewOmitted, true);
  assert.equal(calls.length, 1);

  previewChars = 200 * 1024;
  for (let index = 0; index < 24; index += 1) {
    await consoleApi.testImageGenerationRuntime({ requestId: `runtime-bytes-${index}`, prompt: 'fixture' });
  }
  const callsBeforeEvictedReplay = calls.length;
  await consoleApi.testImageGenerationRuntime({ requestId: 'runtime-bytes-0', prompt: 'fixture' });
  assert.equal(calls.length, callsBeforeEvictedReplay + 1, '总字节上限应淘汰最旧的大预览结果');
  await consoleApi.testImageGenerationRuntime({ requestId: 'runtime-bytes-23', prompt: 'fixture' });
  assert.equal(calls.length, callsBeforeEvictedReplay + 1, '最新结果仍可重放');
});

test('图像运行时缓存重放继续保持错误脱敏', async t => {
  const calls = [];
  const { state, consoleApi } = createHarness(imageRuntimeConfigs, {
    createImageProcessor: () => createImageRuntimeProcessor(calls, () => ({
      success: false,
      error: 'provider rejected synthetic-image-key',
    })),
  });
  t.after(() => fs.rmSync(state.dir, { recursive: true, force: true }));
  const request = { requestId: 'runtime-redacted', prompt: 'fixture' };
  const first = await consoleApi.testImageGenerationRuntime(request);
  const replay = await consoleApi.testImageGenerationRuntime(request);
  assert.equal(first.success, false);
  assert.doesNotMatch(first.error, /synthetic-image-key/);
  assert.match(first.error, /\*{6}/);
  assert.deepEqual(replay, first);
  assert.equal(calls.length, 1);
});

test('真实生图前端确认后才生成 requestId 并随 POST 发送', async () => {
  const confirmation = deferred();
  const completion = deferred();
  let confirmCalls = 0;
  const harness = createImageRuntimeFrontendHarness({
    confirm: () => { confirmCalls++; return confirmation.promise; },
    postResult: completion.promise,
  });
  const running = harness.context.runImageRuntimeTest();
  await flushFrontend();
  assert.equal(confirmCalls, 1);
  assert.equal(harness.uuidCalls, 0);
  assert.equal(harness.result.className, 'image-runtime-test-result hidden');
  assert.deepEqual(harness.result.children, []);
  await harness.context.runImageRuntimeTest();
  assert.equal(confirmCalls, 1);
  confirmation.resolve(true);
  await flushFrontend();
  assert.equal(harness.uuidCalls, 1);
  assert.equal(harness.posts.length, 1);
  assert.equal(harness.posts[0].request.requestId, 'fixture-request-id');
  completion.resolve({ success: true });
  await running;
});

test('真实生图前端区分用户取消与确认后只读且都不发送 POST', async () => {
  const cancelled = createImageRuntimeFrontendHarness({ confirm: async () => false });
  await cancelled.context.runImageRuntimeTest();
  assert.equal(cancelled.posts.length, 0);
  assert.equal(cancelled.uuidCalls, 0);
  assert.equal(cancelled.status.textContent, '已取消');
  assert.equal(cancelled.result.className, 'image-runtime-test-result hidden');
  assert.deepEqual(cancelled.result.children, []);

  const confirmation = deferred();
  const readOnly = createImageRuntimeFrontendHarness({ confirm: () => confirmation.promise });
  const running = readOnly.context.runImageRuntimeTest();
  await flushFrontend();
  readOnly.blocked = true;
  confirmation.resolve(true);
  await running;
  assert.equal(readOnly.posts.length, 0);
  assert.equal(readOnly.uuidCalls, 0);
  assert.match(readOnly.risks.join('\n'), /只读/);
  assert.doesNotMatch(readOnly.status.textContent, /进行中/);
  assert.equal(readOnly.result.className, 'image-runtime-test-result hidden');
  assert.deepEqual(readOnly.result.children, []);

  const initiallyReadOnly = createImageRuntimeFrontendHarness();
  initiallyReadOnly.blocked = true;
  await initiallyReadOnly.context.runImageRuntimeTest();
  assert.equal(initiallyReadOnly.posts.length, 0);
  assert.equal(initiallyReadOnly.result.className, 'image-runtime-test-result hidden');
  assert.deepEqual(initiallyReadOnly.result.children, []);
});
