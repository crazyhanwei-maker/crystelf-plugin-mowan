import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validateConfigDocument } from './configValidation.js';

const invalidNumbers = [
  null,
  '',
  '   ',
  true,
  false,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  'NaN',
  'Infinity',
  '-Infinity',
  [],
  {},
];

function aiConfig(patch = {}) {
  return {
    baseApi: 'https://example.test/v1',
    mode: 'default',
    apiKey: 'synthetic-test-key',
    modelType: 'synthetic-model',
    ...patch,
  };
}

test('AI 范围、最小值和直接比较字段拒绝空值、布尔及非有限数字', () => {
  for (const value of invalidNumbers) {
    for (const [field, patch] of [
      ['temperature', { temperature: value }],
      ['timeout', { timeout: value }],
      ['maxIterations', { maxIterations: value }],
    ]) {
      const result = validateConfigDocument('ai', aiConfig(patch));
      assert.equal(result.valid, false, `${field} 必须拒绝 ${String(value)}`);
      assert.ok(result.errors.length > 0);
    }
  }
});

test('严格数字解析仍接受有限数字与数字字符串', () => {
  const result = validateConfigDocument('ai', aiConfig({
    temperature: '0.5',
    timeout: ' 60000 ',
    maxIterations: '-1',
    affinity: { minScore: '-30', maxScore: '50' },
    imageConfig: { sdWebUi: { width: '64', height: 64 } },
  }));
  assert.equal(result.valid, true, result.errors.join('；'));
  assert.equal(validateConfigDocument('ai', aiConfig({ temperature: 0, timeout: 1 })).valid, true);
});

test('好感度上下限单独非法时拒绝，合法时才比较大小', () => {
  for (const value of invalidNumbers) {
    assert.equal(validateConfigDocument('ai', aiConfig({ affinity: { minScore: value } })).valid, false);
    assert.equal(validateConfigDocument('ai', aiConfig({ affinity: { maxScore: value } })).valid, false);
  }
  for (const affinity of [
    { minScore: 10, maxScore: 10 },
    { minScore: 20, maxScore: 10 },
    { minScore: '20', maxScore: '10' },
  ]) {
    const result = validateConfigDocument('ai', aiConfig({ affinity }));
    assert.equal(result.valid, false);
    assert.ok(result.errors.includes('好感度最小值必须小于最大值'));
  }
});

test('SD WebUI 尺寸及控制台分页的剩余 Number 比较不接受非法值', () => {
  for (const value of invalidNumbers) {
    assert.equal(validateConfigDocument('ai', aiConfig({
      imageConfig: { sdWebUi: { width: value, height: value } },
    })).valid, false);
    assert.equal(validateConfigDocument('config', {
      webConsolePageSize: value,
      webConsoleMaxPageSize: value,
    }).valid, false);
  }
  const tooLarge = validateConfigDocument('config', {
    webConsolePageSize: '101',
    webConsoleMaxPageSize: '100',
  });
  assert.equal(tooLarge.valid, false);
  assert.ok(tooLarge.errors.includes('控制台每页数量不能大于最大每页数量'));
  assert.equal(validateConfigDocument('config', {
    webConsolePageSize: '20',
    webConsoleMaxPageSize: '100',
  }).valid, true);
});

test('最小值字段拒绝正无穷，数组和对象不能借 Number 强转通过', () => {
  for (const value of [Number.POSITIVE_INFINITY, 'Infinity', [], {}, true, null, '']) {
    const result = validateConfigDocument('coreConfig', {
      usageControl: { dailyTokenLimit: value },
    });
    assert.equal(result.valid, false, String(value));
  }
});

test('图片监控风险阈值继续拒绝空值、布尔和非有限数字', () => {
  for (const value of [null, '', true, false, Number.NaN, Number.POSITIVE_INFINITY, 'Infinity']) {
    const result = validateConfigDocument('imageMonitor', { riskThreshold: value });
    assert.equal(result.valid, false, String(value));
  }
  const migrated = validateConfigDocument('imageMonitor', { riskThreshold: '0.7' });
  assert.equal(migrated.valid, true, migrated.errors.join('；'));
  assert.equal(migrated.normalizedConfig.riskThreshold, 'high');
});

test('端口、计数和时长等整数语义字段拒绝小数', () => {
  const cases = [
    ['ai', aiConfig({ timeout: 60000.5 }), /整数/],
    ['ai', aiConfig({ maxSessions: 2.5 }), /整数/],
    ['ai', aiConfig({ retryCount: 1.5 }), /整数/],
    ['ai', aiConfig({ dailyGroupSummary: { hour: 1.5 } }), /整数/],
    ['ai', aiConfig({ imageConfig: { timeout: 60000.5 } }), /整数/],
    ['ai', aiConfig({ imageConfig: { sdWebUi: { steps: 20.5 } } }), /整数/],
    ['ai', aiConfig({ imageConfig: { sdWebUi: { seed: 1.5 } } }), /整数/],
    ['ai', aiConfig({ imageConfig: { fallbackApi: { sdWebUi: { steps: 20.5 } } } }), /整数/],
    ['ai', aiConfig({ imageConfig: { fallbackApi: { sdWebUi: { width: 1024.5 } } } }), /整数/],
    ['ai', aiConfig({ imageConfig: { fallbackApi: { sdWebUi: { height: 1024.5 } } } }), /整数/],
    ['ai', aiConfig({ imageConfig: { fallbackApi: { sdWebUi: { seed: 1.5 } } } }), /整数/],
    ['auth', { url: 'https://auth.example.test', default: { timeout: 30.5 } }, /整数/],
    ['poke', { maxTokens: 512.5 }, /整数/],
    ['coreConfig', { usageControl: { dailyTokenLimit: 100.5 } }, /整数/],
    ['coreConfig', { tools: { search: { maxResults: 5.5 } } }, /整数/],
    ['imageMonitor', { maxImagesPerMessage: 3.5 }, /整数/],
    ['config', { maxFeed: 10.5 }, /整数/],
    ['config', { webConsolePageSize: 20.5 }, /整数/],
    ['config', { webConsolePort: 27891.5 }, /整数/],
  ];
  for (const [type, config, message] of cases) {
    const result = validateConfigDocument(type, config);
    assert.equal(result.valid, false, `${type} 应拒绝小数`);
    assert.ok(result.errors.some(error => message.test(error)), result.errors.join('；'));
  }
});

test('整数语义字段继续接受整数数字与数字字符串', () => {
  const result = validateConfigDocument('ai', aiConfig({
    timeout: '60000',
    maxSessions: 4,
    retryCount: '2',
    dailyGroupSummary: { hour: '8', minute: 30, retentionDays: 7 },
    imageConfig: {
      timeout: '60000',
      sdWebUi: { steps: '20', width: 1024, height: '1024', seed: -1 },
      fallbackApi: { sdWebUi: { steps: 20, width: '1024', height: 1024, seed: '2147483647' } },
    },
  }));
  assert.equal(result.valid, true, result.errors.join('；'));
  assert.equal(validateConfigDocument('config', {
    webConsolePort: '27891',
    webConsolePageSize: 20,
    webConsoleMaxPageSize: '100',
  }).valid, true);
  assert.equal(validateConfigDocument('coreConfig', {
    usageControl: { dailyTokenLimit: '1000', dailyRequestLimit: 20 },
    tools: { search: { maxResults: '5', timeoutMs: 60000 } },
  }).valid, true);
});

test('图像超时及主备 SD WebUI 整数字段拒绝空值、布尔和非有限数字', () => {
  for (const value of invalidNumbers) {
    for (const imageConfig of [
      { timeout: value },
      { sdWebUi: { seed: value } },
      { fallbackApi: { sdWebUi: { steps: value } } },
      { fallbackApi: { sdWebUi: { width: value } } },
      { fallbackApi: { sdWebUi: { height: value } } },
      { fallbackApi: { sdWebUi: { seed: value } } },
    ]) {
      const result = validateConfigDocument('ai', aiConfig({ imageConfig }));
      assert.equal(result.valid, false, JSON.stringify(imageConfig));
    }
  }
});

test('每日总结与戳一戳接受 16384 输出上限及运行时迁移的旧默认值', () => {
  for (const maxTokens of [800, 16384, '16384']) {
    assert.equal(validateConfigDocument('ai', aiConfig({
      dailyGroupSummary: { maxTokens },
    })).valid, true, `daily maxTokens=${maxTokens}`);
  }
  for (const maxTokens of [80, 16384, '16384']) {
    assert.equal(validateConfigDocument('poke', { maxTokens }).valid, true, `poke maxTokens=${maxTokens}`);
  }
});

test('搜索开关和可信代理列表拒绝可被静默强转的非法值', () => {
  for (const search of ['yes', 1, 0, null, [], true]) {
    const result = validateConfigDocument('coreConfig', { tools: { search } });
    assert.equal(result.valid, false, `search=${String(search)}`);
    assert.ok(result.errors.includes('搜索工具配置必须是对象'));
  }
  for (const enabled of ['yes', 1, 0, null, {}]) {
    const result = validateConfigDocument('coreConfig', { tools: { search: { enabled } } });
    assert.equal(result.valid, false, `search.enabled=${String(enabled)}`);
    assert.ok(result.errors.includes('搜索工具开关必须是布尔值'));
  }
  for (const proxies of [
    'localhost',
    ['10.0.0.1', 'not-an-ip'],
    [42],
    [''],
    { host: '10.0.0.1' },
  ]) {
    const result = validateConfigDocument('config', { webConsoleTrustedProxies: proxies });
    assert.equal(result.valid, false, JSON.stringify(proxies));
  }
  assert.equal(validateConfigDocument('config', {
    webConsoleTrustedProxies: ['127.0.0.1', '::1', '192.0.2.10'],
  }).valid, true);
  assert.equal(validateConfigDocument('config', {
    webConsoleTrustedProxies: '127.0.0.1, [::1], 192.0.2.10',
  }).valid, true);
  assert.equal(validateConfigDocument('config', {
    webConsoleTrustedProxies: '',
  }).valid, true, '空字符串表示不信任任何代理');
  assert.equal(validateConfigDocument('config', {
    webConsoleTrustedProxies: '   ',
  }).valid, true);
});

test('数字字符串只接受十进制有限值，不接受指数或十六进制形式', () => {
  for (const value of ['1e3', '0x10', '01e2', '+1', '1.2.3']) {
    const result = validateConfigDocument('config', { webConsolePort: value });
    assert.equal(result.valid, false, value);
  }
  for (const value of ['27891', ' 27891 ']) {
    const result = validateConfigDocument('config', { webConsolePort: value });
    assert.equal(result.valid, true, value);
  }
  assert.equal(validateConfigDocument('config', { webConsolePort: '0.5' }).valid, false);
});

test('随插件提供的 AI 与戳一戳默认配置通过统一校验', () => {
  for (const configName of ['ai', 'poke']) {
    const config = JSON.parse(fs.readFileSync(new URL(`../../config/${configName}.json`, import.meta.url), 'utf8'));
    const result = validateConfigDocument(configName, config);
    assert.equal(result.valid, true, `${configName}: ${result.errors.join('；')}`);
  }
});
