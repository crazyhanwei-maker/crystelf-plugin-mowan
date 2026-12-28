import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ConfigControl from '../lib/config/configControl.js';
import { exportConfig, importConfig, resetConfig, setConfigData, validateConfig } from './configHandler.js';

globalThis.logger ||= { info() {}, warn() {}, error() {} };
globalThis.plugin ||= class {};
globalThis.segment ||= { image: () => ({}) };
const Result = {
  ok: (data, message) => ({ ok: true, data, message }),
  error: (data, message) => ({ ok: false, data, message }),
};

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(TEST_DIR, '..', 'lib', 'webConsole', 'public');

async function withConfigControlStubs(stubs, fn) {
  const originals = {
    get: ConfigControl.get,
    set: ConfigControl.set,
    setMultiple: ConfigControl.setMultiple,
  };
  Object.assign(ConfigControl, stubs);
  try {
    return await fn();
  } finally {
    Object.assign(ConfigControl, originals);
  }
}

function buildValidAiConfig() {
  return {
    baseApi: 'https://ai.example.test/v1',
    mode: 'chat',
    apiKey: 'synthetic-key',
    modelType: 'synthetic-model',
    temperature: 0.7,
  };
}

function buildValidMusicConfig() {
  return {
    urls: ['https://music.example.test'],
    quality: '320',
  };
}

function buildCoreConfig(search = {}) {
  return {
    tools: {
      search: {
        enabled: true,
        apiMode: 'default',
        maxResults: 5,
        timeoutMs: 60000,
        ...search,
      },
    },
  };
}

function buildFlatAiConfig(extra = {}) {
  const flat = {};
  for (const [key, value] of Object.entries({ ...buildValidAiConfig(), ...extra })) {
    flat[`ai.${key}`] = value;
  }
  return flat;
}

test('Guoba 搜索校验范围与网页保存一致', () => {
  assert.equal(validateConfig('coreConfig', buildCoreConfig()).valid, true);
  assert.equal(validateConfig('coreConfig', buildCoreConfig({ timeoutMs: 60000 })).valid, true);
  for (const timeoutMs of [999, 0, 60001, 120000, Number.NaN]) {
    const result = validateConfig('coreConfig', buildCoreConfig({ timeoutMs }));
    assert.equal(result.valid, false, String(timeoutMs));
    assert.match(result.errors.join(' '), /搜索超时/);
  }
});

test('Guoba 校验 DeepSeek Base URL：模式内必填且只接受无凭据 http(s) 地址', () => {
  const deepseek = (baseUrl) => ({ apiMode: 'deepseek', deepseek: { baseUrl } });
  assert.equal(validateConfig('coreConfig', buildCoreConfig(deepseek('https://search.example.test/v1'))).valid, true);
  for (const baseUrl of ['', '   ', 'ftp://search.example.test/v1', 'search.example.test', 'https://user:pass@search.example.test/v1']) {
    const result = validateConfig('coreConfig', buildCoreConfig(deepseek(baseUrl)));
    assert.equal(result.valid, false, baseUrl);
    assert.match(result.errors.join(' '), /DeepSeek 搜索工具 Base URL/);
  }
  assert.equal(validateConfig('coreConfig', buildCoreConfig({ apiMode: 'default', deepseek: { baseUrl: '' } })).valid, true);
});

test('Guoba 图片监控识别超时范围与 Web/schema 一致（1000-300000）', () => {
  for (const analysisTimeoutMs of [1000, 30000, 300000]) {
    const result = validateConfig('imageMonitor', { enabled: true, analysisTimeoutMs });
    assert.equal(result.valid, true, String(analysisTimeoutMs));
  }
  for (const analysisTimeoutMs of [999, 0, 300001, 600000]) {
    const result = validateConfig('imageMonitor', { enabled: true, analysisTimeoutMs });
    assert.equal(result.valid, false, String(analysisTimeoutMs));
    assert.match(result.errors.join(' '), /图片监控识别超时/);
  }
});

test('Guoba 增量保存只校验改动字段，不阻塞既有历史配置', () => {
  const previous = buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  const updated = { ...previous, tools: { ...previous.tools, logDiagnosis: { enabled: true } } };
  assert.equal(validateConfig('coreConfig', updated, previous).valid, true);

  // 但切到 DeepSeek 模式或清空地址时必须提示必填，与网页预检一致。
  const defaultPrevious = buildCoreConfig({ apiMode: 'default', deepseek: { baseUrl: '' } });
  const switchToDeepseek = buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  assert.equal(validateConfig('coreConfig', switchToDeepseek, defaultPrevious).valid, false);

  // 增量修改 DeepSeek API Key 同样视为真正保存搜索设置，空 Base URL 必须拦截。
  const keyPrevious = buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '', apiKey: '' } });
  const keyUpdated = buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '', apiKey: 'synthetic-new-key' } });
  const keyResult = validateConfig('coreConfig', keyUpdated, keyPrevious);
  assert.equal(keyResult.valid, false);
  assert.match(keyResult.errors.join(' '), /DeepSeek 搜索工具 Base URL/);
});

test('Guoba 关闭搜索时 DeepSeek 空 Base URL 不必填，与网页保存一致', () => {
  const disabled = buildCoreConfig({ enabled: false, apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  assert.equal(validateConfig('coreConfig', disabled).valid, true);
  const enabled = buildCoreConfig({ enabled: true, apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  assert.equal(validateConfig('coreConfig', enabled).valid, false);
});

test('Guoba 图片监控处置方式/风险阈值与 Web 取值对齐', () => {
  for (const violationAction of ['record', 'alert', 'recall', 'warn', 'ignore']) {
    assert.equal(validateConfig('imageMonitor', { violationAction, riskThreshold: 'high' }).valid, true, violationAction);
  }
  assert.equal(validateConfig('imageMonitor', { violationAction: 'weird', riskThreshold: 'high' }).valid, false);
  for (const riskThreshold of ['low', 'medium', 'high', 0.7, 0, 0.4, '0.9']) {
    const config = { violationAction: 'record', riskThreshold };
    const result = validateConfig('imageMonitor', config);
    assert.equal(result.valid, true, String(riskThreshold));
    // Guoba 接受旧版 0-1 数字时必须迁移为等级，不能原样保存给运行时；
    // 迁移只体现在 normalizedConfig 中，校验不改写入参。
    const rawRisk = String(riskThreshold).trim().toLowerCase();
    const expected = ['low', 'medium', 'high'].includes(rawRisk)
      ? rawRisk
      : (Number(riskThreshold) >= 2 / 3 ? 'high' : (Number(riskThreshold) >= 1 / 3 ? 'medium' : 'low'));
    assert.equal(result.normalizedConfig.riskThreshold, expected, String(riskThreshold));
    assert.equal(config.riskThreshold, riskThreshold, String(riskThreshold));
  }
  for (const riskThreshold of ['extreme', 1.2, -0.1, '', null, false]) {
    assert.equal(validateConfig('imageMonitor', { violationAction: 'record', riskThreshold }).valid, false, String(riskThreshold));
  }
});

test('Guoba 图片监控去重窗口 0 表示不去重且上限与 schema/Web 一致', () => {
  for (const duplicateWindowMs of [0, 1000, 3600000]) {
    assert.equal(validateConfig('imageMonitor', { duplicateWindowMs }).valid, true, String(duplicateWindowMs));
  }
  for (const duplicateWindowMs of [-1, 3600001]) {
    const result = validateConfig('imageMonitor', { duplicateWindowMs });
    assert.equal(result.valid, false, String(duplicateWindowMs));
    assert.match(result.errors.join(' '), /去重窗口/);
  }
});

test('Guoba 增量校验 search.enabled 变化时 DeepSeek 空 Base URL 必须报错', () => {
  const disabled = buildCoreConfig({ enabled: false, apiMode: 'deepseek', deepseek: { baseUrl: '', apiKey: '' } });
  const enabled = buildCoreConfig({ enabled: true, apiMode: 'deepseek', deepseek: { baseUrl: '', apiKey: '' } });
  const result = validateConfig('coreConfig', enabled, disabled);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /DeepSeek 搜索工具 Base URL/);
});

test('Guoba 拒绝原型污染配置字段', async () => {
  for (const fieldPath of [
    'ai.__proto__.polluted',
    'ai.constructor.prototype.polluted',
    'ai.prototype.polluted',
  ]) {
    const imported = await importConfig({ config: { [fieldPath]: true } }, { Result });
    assert.equal(imported.ok, false, fieldPath);
    assert.match(imported.message, /非法配置字段/, fieldPath);

    const saved = await setConfigData({ [fieldPath]: true }, { Result });
    assert.equal(saved.ok, false, fieldPath);
    assert.match(saved.message, /非法配置字段/, fieldPath);
  }

  const polluted = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"polluted":true}}');
  const validation = validateConfig('ai', polluted);
  assert.equal(validation.valid, false);
  assert.match(validation.errors.join(' '), /非法字段名/);

  const flatValidation = validateConfig({ 'ai.__proto__.polluted': true });
  assert.equal(flatValidation.valid, false);
  assert.match(flatValidation.errors.join(' '), /非法配置字段/);
});

test('Guoba 多文件保存优先使用 setMultiple 一次性提交', async () => {
  const store = { ai: buildValidAiConfig(), music: buildValidMusicConfig() };
  const batchCalls = [];
  let singleWrites = 0;

  await withConfigControlStubs({
    get: (name) => store[name],
    set: async () => {
      singleWrites += 1;
      throw new Error('set 不应被调用');
    },
    setMultiple: async (configs) => {
      batchCalls.push(configs);
      return { historyPersisted: true };
    },
  }, async () => {
    const result = await setConfigData({ 'AI.temperature': 1.1, 'MUSIC.quality': '320k' }, { Result });
    assert.equal(result.ok, true, result.message);
  });

  assert.equal(singleWrites, 0);
  assert.equal(batchCalls.length, 1);
  assert.deepEqual(Object.keys(batchCalls[0]).sort(), ['ai', 'music']);
  assert.equal(batchCalls[0].ai.temperature, 1.1);
  assert.equal(batchCalls[0].music.quality, '320k');
});

test('Guoba 多文件保存 setMultiple 失败时不会退化为逐文件写入', async () => {
  const store = { ai: buildValidAiConfig(), music: buildValidMusicConfig() };
  let singleWrites = 0;

  await withConfigControlStubs({
    get: (name) => store[name],
    set: async () => {
      singleWrites += 1;
    },
    setMultiple: async () => {
      throw new Error('synthetic atomic failure');
    },
  }, async () => {
    const result = await setConfigData({ 'ai.temperature': 1.2, 'music.quality': 'flac' }, { Result });
    assert.equal(result.ok, false);
    assert.match(result.message, /保存配置失败/);
  });

  assert.equal(singleWrites, 0);
});

test('Guoba 多文件保存缺少 setMultiple 时直接失败，不退化逐文件写入', async () => {
  const store = { ai: buildValidAiConfig(), music: buildValidMusicConfig() };
  let singleWrites = 0;

  await withConfigControlStubs({
    get: (name) => store[name],
    set: async () => {
      singleWrites += 1;
    },
    // 内置 ConfigControl 必然有 setMultiple：缺失视为异常环境，必须整体取消而不是留下半套配置。
    setMultiple: undefined,
  }, async () => {
    const result = await setConfigData({ 'ai.temperature': 1.2, 'music.quality': 'flac' }, { Result });
    assert.equal(result.ok, false);
    assert.match(result.message, /不支持批量写入/);
  });

  assert.equal(singleWrites, 0);
});

test('Guoba 配置名按真实文件名大小写不敏感匹配 camelCase', async () => {
  const store = {
    ai: buildValidAiConfig(),
    imageMonitor: { enabled: false },
  };
  const writes = [];

  await withConfigControlStubs({
    get: (name) => store[name],
    set: async (name, value) => {
      writes.push([name, value]);
      return { historyPersisted: true };
    },
    setMultiple: undefined,
  }, async () => {
    const aiResult = await setConfigData({ 'AI.temperature': 0.9 }, { Result });
    assert.equal(aiResult.ok, true, aiResult.message);

    const monitorResult = await setConfigData({ 'IMAGEMONITOR.enabled': true }, { Result });
    assert.equal(monitorResult.ok, true, monitorResult.message);
  });

  assert.deepEqual(writes.map(([name]) => name), ['ai', 'imageMonitor']);
  assert.equal(writes[0][1].temperature, 0.9);
  assert.equal(writes[1][1].enabled, true);
});

test('Guoba 同一批配置名大小写冲突与未知配置名都会报错且不写入', async () => {
  const store = { ai: buildValidAiConfig() };
  let writes = 0;

  await withConfigControlStubs({
    get: (name) => store[name],
    set: async () => {
      writes += 1;
      return {};
    },
    setMultiple: async () => {
      writes += 1;
      return {};
    },
  }, async () => {
    const conflict = await setConfigData({ 'AI.temperature': 0.8, 'ai.temperature': 0.8 }, { Result });
    assert.equal(conflict.ok, false);
    assert.match(conflict.message, /大小写冲突/);

    const unknown = await setConfigData({ 'notARealConfig.enabled': true }, { Result });
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /未知配置名/);
  });

  assert.equal(writes, 0);
});

test('Guoba 重置配置在内存组装默认值并一次性提交，不直接写盘', async () => {
  const batchCalls = [];
  const originalWriteFileSync = fs.writeFileSync;
  let directWrites = 0;
  fs.writeFileSync = () => {
    directWrites += 1;
    throw new Error('重置不应直接写盘');
  };

  try {
    await withConfigControlStubs({
      get: () => undefined,
      set: async () => {
        throw new Error('不应逐文件写入');
      },
      setMultiple: async (configs) => {
        batchCalls.push(configs);
        return { historyPersisted: true };
      },
    }, async () => {
      const result = await resetConfig({ Result });
      assert.equal(result.ok, true, result.message);
      assert.match(result.message, /重置成功/);
    });
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }

  assert.equal(directWrites, 0);
  assert.equal(batchCalls.length, 1);
  assert.ok(Object.prototype.hasOwnProperty.call(batchCalls[0], 'coreConfig'));
  assert.ok(Object.prototype.hasOwnProperty.call(batchCalls[0], 'imageMonitor'));
  assert.equal(Object.prototype.hasOwnProperty.call(batchCalls[0], 'coreconfig'), false);
});

test('Guoba 重置配置 setMultiple 失败时不留部分默认文件', async () => {
  const originalWriteFileSync = fs.writeFileSync;
  let directWrites = 0;
  fs.writeFileSync = () => {
    directWrites += 1;
    throw new Error('重置不应直接写盘');
  };

  try {
    await withConfigControlStubs({
      get: () => ({}),
      set: async () => {
        throw new Error('不应逐文件写入');
      },
      setMultiple: async () => {
        throw new Error('synthetic reset failure');
      },
    }, async () => {
      const result = await resetConfig({ Result });
      assert.equal(result.ok, false);
      assert.match(result.message, /重置失败/);
      assert.doesNotMatch(result.message, /重置成功/);
    });
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }

  assert.equal(directWrites, 0);
});

test('状态健康项：图片监控主开关/自身开关关闭或缺失归为未启用（idle，不算异常）', async () => {
  const { buildHealthItems } = await import('../apps/status.js');
  const baseConfigs = {
    ai: { apiKey: 'synthetic-key', baseApi: 'https://ai.example.test/v1', modelType: 'model-a' },
    imageMonitor: {
      enabled: true,
      apiBase: 'https://monitor.example.test/v1',
      apiKey: 'synthetic-monitor-key',
      model: 'vision-model',
    },
  };
  const findMonitor = (configs) => buildHealthItems(configs).find((item) => item.label === '图片监控');

  const mainOff = findMonitor({ ...baseConfigs, config: { imageMonitor: false } });
  assert.equal(mainOff.tone, 'idle');

  const missingMain = findMonitor({ ...baseConfigs, config: {} });
  assert.equal(missingMain.tone, 'idle');

  const selfOff = findMonitor({
    ...baseConfigs,
    config: { imageMonitor: true },
    imageMonitor: { ...baseConfigs.imageMonitor, enabled: false },
  });
  assert.equal(selfOff.tone, 'idle');

  const bothOn = findMonitor({ ...baseConfigs, config: { imageMonitor: true } });
  assert.equal(bothOn.tone, 'success');

  // 两个开关都打开但配置不完整时才是真正的异常
  const incomplete = findMonitor({
    config: { imageMonitor: true },
    imageMonitor: { enabled: true },
  });
  assert.equal(incomplete.tone, 'warn');
});

test('图片监控 ignore 展示为记录，warn 展示为告警', () => {
  const dashboardSource = fs.readFileSync(path.join(PUBLIC_DIR, 'dashboard-image-monitor.js'), 'utf8');
  const dashboardContext = vm.createContext({});
  vm.runInContext(dashboardSource, dashboardContext);
  for (const action of ['ignore', 'record', '']) {
    assert.equal(dashboardContext.formatImageMonitorAction(action), '记录', action);
  }
  assert.equal(dashboardContext.formatImageMonitorAction('warn'), '告警');
  assert.equal(dashboardContext.formatImageMonitorAction('alert'), '告警');

  const coreSource = fs.readFileSync(path.join(PUBLIC_DIR, 'image-monitor-center-core.js'), 'utf8');
  const coreContext = vm.createContext({ window: {} });
  vm.runInContext(coreSource, coreContext);
  assert.equal(coreContext.formatImageMonitorAction('ignore'), '记录');
  assert.equal(coreContext.formatImageMonitorAction('warn'), '告警');

  const detailSource = fs.readFileSync(path.join(PUBLIC_DIR, 'image-monitor-detail.js'), 'utf8');
  assert.match(detailSource, /case 'ignore':\s*\n\s*case 'record':/);
  assert.doesNotMatch(detailSource, /\\u4e0d\\u5904\\u7f6e/);
});

test('Guoba validateConfig 委派核心 configValidation 模块', async () => {
  const { validateConfigDocument } = await import('../lib/config/configValidation.js');
  const cases = [
    ['ai', buildValidAiConfig()],
    ['ai', { ...buildValidAiConfig(), temperature: 3 }],
    ['coreConfig', buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '' } })],
    ['imageMonitor', { enabled: true, riskThreshold: 0.4 }],
    ['music', { urls: [], quality: '' }],
    ['groupTitle', { approvalRoles: ['owner'] }],
  ];
  for (const [configType, config] of cases) {
    assert.deepEqual(
      validateConfig(configType, config),
      validateConfigDocument(configType, config),
      `${configType}: ${JSON.stringify(config).slice(0, 80)}`,
    );
  }

  const previous = buildCoreConfig({ enabled: false, apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  const updated = buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  assert.deepEqual(
    validateConfig('coreConfig', updated, previous),
    validateConfigDocument('coreConfig', updated, previous),
  );
});

test('Guoba 校验不改写入参，归一值通过 normalizedConfig 返回', () => {
  const imageMonitor = Object.freeze({ violationAction: 'record', riskThreshold: 0.7, duplicateWindowMs: 0 });
  const imageResult = validateConfig('imageMonitor', imageMonitor);
  assert.equal(imageResult.valid, true);
  assert.equal(imageMonitor.riskThreshold, 0.7);
  assert.equal(imageResult.normalizedConfig.riskThreshold, 'high');

  const aiConfig = Object.freeze({ ...buildValidAiConfig(), userAgent: '  synthetic\r\nagent  ' });
  const aiResult = validateConfig('ai', aiConfig);
  assert.equal(aiResult.valid, false);
  assert.equal(aiConfig.userAgent, '  synthetic\r\nagent  ');
  assert.equal(aiResult.normalizedConfig.userAgent, 'synthetic agent');
  assert.notEqual(aiResult.normalizedConfig, aiConfig);
});

test('Guoba 保存时落盘图片监控归一后的风险阈值', async () => {
  const store = { imageMonitor: { enabled: true, violationAction: 'record', riskThreshold: 'high' } };
  const writes = [];

  await withConfigControlStubs({
    get: (name) => store[name],
    set: async (name, value) => {
      writes.push([name, value]);
      store[name] = value;
      return { historyPersisted: true };
    },
    setMultiple: async () => ({}),
  }, async () => {
    const result = await setConfigData({ 'imageMonitor.riskThreshold': 0.4 }, { Result });
    assert.equal(result.ok, true, result.message);
  });

  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].riskThreshold, 'medium');
});

test('Guoba 搜索 enabled 缺失时沿用当前配置，无当前值时默认开启', () => {
  const previousDisabled = {
    tools: { search: { enabled: false, apiMode: 'deepseek', deepseek: { baseUrl: '', apiKey: '' } } },
  };
  const omitsEnabled = {
    tools: { search: { apiMode: 'deepseek', deepseek: { baseUrl: '', apiKey: 'synthetic-key' } } },
  };
  assert.equal(validateConfig('coreConfig', omitsEnabled, previousDisabled).valid, true);

  const noPrevious = { tools: { search: { apiMode: 'deepseek', deepseek: { baseUrl: '' } } } };
  const noPreviousResult = validateConfig('coreConfig', noPrevious);
  assert.equal(noPreviousResult.valid, false);
  assert.match(noPreviousResult.errors.join(' '), /DeepSeek 搜索工具 Base URL/);

  const normalized = validateConfig('coreConfig', { tools: { search: { maxResults: 5 } } });
  assert.equal(normalized.normalizedConfig.tools.search.enabled, true);
});

test('Guoba 导入时未知动态配置名跳过并提示，不影响已知配置', async () => {
  const store = { ai: buildValidAiConfig() };
  const batchCalls = [];
  const warnings = [];
  const originalWarn = globalThis.logger.warn;
  globalThis.logger.warn = (...args) => warnings.push(args.join(' '));

  try {
    await withConfigControlStubs({
      get: (name) => (name ? store[name] : store),
      set: async () => ({}),
      setMultiple: async (configs) => {
        batchCalls.push(configs);
        return { historyPersisted: true };
      },
    }, async () => {
      const imported = await importConfig({
        config: {
          ...buildFlatAiConfig({ temperature: 1.1 }),
          'featureToggleBackup.enabled': true,
        },
      }, { Result });
      assert.equal(imported.ok, true, imported.message);
      assert.match(imported.message, /已跳过未知配置名: featureToggleBackup/);
    });
  } finally {
    globalThis.logger.warn = originalWarn;
  }

  assert.equal(warnings.length, 1);
  assert.deepEqual(Object.keys(batchCalls[0]), ['ai']);
  assert.equal(batchCalls[0].ai.temperature, 1.1);
});

test('Guoba 配置名解析合并运行时动态注册，不永久缓存首次结果', async () => {
  const store = { ai: buildValidAiConfig() };
  const writes = [];

  await withConfigControlStubs({
    get: (name) => (name ? store[name] : store),
    set: async (name, value) => {
      writes.push([name, value]);
      return { historyPersisted: true };
    },
    setMultiple: async () => ({}),
  }, async () => {
    const first = await setConfigData({ 'ai.temperature': 0.8 }, { Result });
    assert.equal(first.ok, true, first.message);

    // 首次解析之后才注册的动态配置：永久缓存会让后续解析一直报“未知配置名”。
    store['help-diy'] = { enabled: true };
    const dynamic = await setConfigData({ 'HELP-DIY.enabled': false }, { Result });
    assert.equal(dynamic.ok, true, dynamic.message);
  });

  assert.deepEqual(writes.map(([name]) => name), ['ai', 'help-diy']);
  assert.equal(writes[1][1].enabled, false);
});

test('Guoba 保存多文件时透传配置历史写入失败提示', async () => {
  const store = { ai: buildValidAiConfig(), music: buildValidMusicConfig() };

  await withConfigControlStubs({
    get: (name) => store[name],
    set: async () => ({}),
    setMultiple: async () => ({
      historyPersisted: false,
      historyWarning: 'synthetic history failure',
    }),
  }, async () => {
    const result = await setConfigData({ 'ai.temperature': 1.1, 'music.quality': '320k' }, { Result });
    assert.equal(result.ok, true);
    assert.match(result.message, /配置历史记录写入失败/);
    assert.match(result.message, /synthetic history failure/);
  });
});

test('Guoba 导出不含明文凭据，导入时从当前配置回填并可往返', async () => {
  const store = {
    ai: {
      ...buildValidAiConfig(),
      apiKey: 'synthetic-live-key',
      imageConfig: { apiKey: 'synthetic-image-key' },
    },
    music: buildValidMusicConfig(),
  };

  let exported;
  await withConfigControlStubs({
    get: (name) => (name ? store[name] : store),
    set: async () => ({}),
    setMultiple: async () => ({}),
  }, async () => {
    const result = await exportConfig({ Result });
    assert.equal(result.ok, true, result.message);
    exported = result.data.config;
    assert.equal(exported['ai.apiKey'], '******');
    assert.equal(exported['ai.imageConfig.apiKey'], '******');
    assert.equal(exported['music.urls'], 'https://music.example.test');
    assert.doesNotMatch(JSON.stringify(exported), /synthetic-live-key|synthetic-image-key/);
    // 运行时展示字段不能进入导出文档，否则导入会写出只有汇总值的空配置。
    assert.equal(exported['coreConfig.usageControl.dailySummary'], undefined);
    assert.equal(exported['coreConfig.tools.tts.modelSummary'], undefined);
  });

  const batchCalls = [];
  await withConfigControlStubs({
    get: (name) => (name ? store[name] : store),
    set: async () => ({}),
    setMultiple: async (configs) => {
      batchCalls.push(configs);
      return { historyPersisted: true };
    },
  }, async () => {
    const imported = await importConfig({ config: exported }, { Result });
    assert.equal(imported.ok, true, imported.message);
  });

  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].ai.apiKey, 'synthetic-live-key');
  assert.equal(batchCalls[0].ai.imageConfig.apiKey, 'synthetic-image-key');
  assert.deepEqual(batchCalls[0].music.urls, ['https://music.example.test']);
});

test('Guoba 导入旧版明文导出时保留明文，不被当前配置覆盖', async () => {
  const store = { ai: { ...buildValidAiConfig(), apiKey: 'synthetic-current-key' } };
  const batchCalls = [];

  await withConfigControlStubs({
    get: (name) => (name ? store[name] : store),
    set: async () => ({}),
    setMultiple: async (configs) => {
      batchCalls.push(configs);
      return { historyPersisted: true };
    },
  }, async () => {
    const imported = await importConfig({
      config: buildFlatAiConfig({ apiKey: 'synthetic-legacy-plain-key' }),
    }, { Result });
    assert.equal(imported.ok, true, imported.message);
  });

  assert.equal(batchCalls[0].ai.apiKey, 'synthetic-legacy-plain-key');
});

test('Guoba 导入脱敏导出且当前无密钥时给出未回填提示，不写回哨兵值', async () => {
  const store = {
    ai: {
      baseApi: 'https://ai.example.test/v1',
      mode: 'chat',
      modelType: 'synthetic-model',
    },
  };
  let writes = 0;

  await withConfigControlStubs({
    get: (name) => (name ? store[name] : store),
    set: async () => {
      writes += 1;
      return {};
    },
    setMultiple: async () => {
      writes += 1;
      return {};
    },
  }, async () => {
    const result = await importConfig({
      config: buildFlatAiConfig({ apiKey: '******' }),
    }, { Result });
    assert.equal(result.ok, false);
    assert.match(result.message, /密钥因当前配置无值未回填/);
  });

  assert.equal(writes, 0);
});

