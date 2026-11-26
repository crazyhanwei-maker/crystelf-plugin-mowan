import fs from 'fs/promises';
import path from 'path';

globalThis.logger ||= {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const root = process.cwd();
const configDir = path.join(root, 'config');
const DERIVED_SCHEMA_FIELDS = new Set([
  'coreConfig.usageControl.dailySummary',
  'coreConfig.usageControl.dailySceneSummary',
  'coreConfig.usageControl.dailyModelSummary',
  'coreConfig.usageControl.dailyCostSummary',
  'coreConfig.usageControl.dailyModelCostSummary',
  'coreConfig.usageControl.dailyLogFile',
  'coreConfig.usageControl.totalLogFile',
  'coreConfig.tools.tts.modelSummary',
]);
const EXPECTED_SCHEMA_GROUPS = {
  'ai.maxSessions': '对话与会话',
  'ai.chatHistory': '对话与会话',
  'ai.maxMessageLength': '对话与会话',
  'ai.getChatHistoryLength': '对话与会话',
};

function hasOwnPath(source, parts = []) {
  let current = source;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || Array.isArray(current) || !Object.prototype.hasOwnProperty.call(current, part)) {
      return false;
    }
    current = current[part];
  }
  return true;
}

function normalizeComponentName(value = '') {
  return String(value || '').trim();
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function loadConfigFiles() {
  const entries = await fs.readdir(configDir, { withFileTypes: true });
  const configs = {};
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const name = path.basename(entry.name, '.json');
    configs[name] = await readJson(path.join(configDir, entry.name));
  }
  return configs;
}

async function main() {
  const [{ default: guobaSchema }, { validateConfig }, configs] = await Promise.all([
    import('../guoba/configSchema.js'),
    import('../guoba/configHandler.js'),
    loadConfigFiles(),
  ]);

  const schemaItems = Array.isArray(guobaSchema)
    ? guobaSchema.filter(item => item?.field)
    : [];
  const missingRoots = [];
  const missingFields = [];
  const invalidSecretComponents = [];
  const duplicateFields = [];
  const invalidGroups = [];
  const seenFields = new Set();

  let currentGroup = '默认分组';
  for (const item of Array.isArray(guobaSchema) ? guobaSchema : []) {
    if (item?.component === 'SOFT_GROUP_BEGIN') {
      currentGroup = item.label || '默认分组';
      continue;
    }
    const field = String(item?.field || '').trim();
    const expectedGroup = EXPECTED_SCHEMA_GROUPS[field];
    if (expectedGroup && currentGroup !== expectedGroup) {
      invalidGroups.push(`${field} 应属于 ${expectedGroup}，实际属于 ${currentGroup}`);
    }
  }

  for (const item of schemaItems) {
    const field = String(item.field || '').trim();
    if (!field) continue;
    if (seenFields.has(field)) {
      duplicateFields.push(field);
      continue;
    }
    seenFields.add(field);

    const [configName, ...pathParts] = field.split('.');
    if (!configs[configName]) {
      missingRoots.push(field);
      continue;
    }
    if (!DERIVED_SCHEMA_FIELDS.has(field) && !hasOwnPath(configs[configName], pathParts)) {
      missingFields.push(field);
    }

    const lowerField = field.toLowerCase();
    const component = normalizeComponentName(item.component);
    const sensitive = /(^|\.)(apikey|apiKey|token|password|secret|authorization|cookie)(\.|$)/i.test(field)
      || lowerField.endsWith('apikey')
      || lowerField.endsWith('api_key');
    if (sensitive && component !== 'InputPassword') {
      invalidSecretComponents.push(`${field} 使用 ${component || '未知组件'}`);
    }
  }

  // 网页设置允许保存的搜索参数必须能被 Guoba 整包导入校验接受。
  const searchConfig = (search = {}) => ({
    tools: { search: { enabled: true, apiMode: 'default', maxResults: 5, timeoutMs: 60000, ...search } },
  });
  const searchValidationFailures = [];
  const expectSearchValid = (label, search, expected) => {
    const valid = validateConfig('coreConfig', searchConfig(search)).valid;
    if (valid !== expected) searchValidationFailures.push(`${label}: 期望 ${expected ? '通过' : '拒绝'}`);
  };
  expectSearchValid('默认模式合法范围', {}, true);
  expectSearchValid('超时上限 60000', { timeoutMs: 60000 }, true);
  expectSearchValid('超时超出 60000', { timeoutMs: 90000 }, false);
  expectSearchValid('超时低于 1000', { timeoutMs: 500 }, false);
  expectSearchValid('DeepSeek 必填 Base URL', { apiMode: 'deepseek', deepseek: { baseUrl: '' } }, false);
  expectSearchValid('DeepSeek 非 http(s) Base URL', { apiMode: 'deepseek', deepseek: { baseUrl: 'ftp://search.example.test/v1' } }, false);
  expectSearchValid('DeepSeek 合法 Base URL', { apiMode: 'deepseek', deepseek: { baseUrl: 'https://search.example.test/v1' } }, true);

  const ok = missingRoots.length === 0
    && missingFields.length === 0
    && duplicateFields.length === 0
    && invalidSecretComponents.length === 0
    && invalidGroups.length === 0
    && searchValidationFailures.length === 0;

  const result = {
    ok,
    schemaFields: schemaItems.length,
    configFiles: Object.keys(configs).sort(),
    derivedFields: Array.from(DERIVED_SCHEMA_FIELDS),
    missingRoots,
    missingFields,
    duplicateFields,
    invalidSecretComponents,
    invalidGroups,
    searchValidationFailures,
  };

  console.log(JSON.stringify(result, null, 2));
  if (!ok) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(JSON.stringify({
    ok: false,
    error: error.message,
  }, null, 2));
  process.exitCode = 1;
});
