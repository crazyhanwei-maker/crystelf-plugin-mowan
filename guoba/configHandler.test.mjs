import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from './configHandler.js';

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

test('Guoba 增量保存只校验改动字段，不阻塞既有历史配置', () => {
  const previous = buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  const updated = { ...previous, tools: { ...previous.tools, logDiagnosis: { enabled: true } } };
  assert.equal(validateConfig('coreConfig', updated, previous).valid, true);

  // 但切到 DeepSeek 模式或清空地址时必须提示必填，与网页预检一致。
  const defaultPrevious = buildCoreConfig({ apiMode: 'default', deepseek: { baseUrl: '' } });
  const switchToDeepseek = buildCoreConfig({ apiMode: 'deepseek', deepseek: { baseUrl: '' } });
  assert.equal(validateConfig('coreConfig', switchToDeepseek, defaultPrevious).valid, false);
});
