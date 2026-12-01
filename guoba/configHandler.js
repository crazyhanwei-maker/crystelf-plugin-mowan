import ConfigControl, {
  containsMaskedConfigSecret,
  maskConfigSecretSnapshot,
  restoreMaskedConfigSecretsWithConflicts,
} from '../lib/config/configControl.js';
import {
  assertSafeConfigSegments,
  isForbiddenConfigKey,
  validateConfigDocument,
} from '../lib/config/configValidation.js';
import UserConfigManager from '../lib/ai/userConfigManager.js';
import { getUsageOverviewSync } from '../lib/ai/usageLogger.js';
import { getTtsModelSummarySync, refreshTtsModelsAndGetSummary } from '../lib/ai/ttsRegistry.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isDeepStrictEqual } from 'util';

// Guoba 适配层：只负责扁平化/展开、配置名解析、深度合并、读写委托与 Result 包装。
// 字段级校验规则统一在 lib/config/configValidation.js，导出脱敏/导入回填复用 ConfigControl 的公开工具。

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getPluginConfigDir() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config');
}

// 每次解析都合并默认配置目录与 ConfigControl 当前缓存：
// Guoba 首次加载可能早于 help-diy/featureToggleBackup 等动态配置注册，永久缓存会让后续解析一直失败。
function getCanonicalConfigNames() {
  const names = new Set();

  try {
    for (const file of fs.readdirSync(getPluginConfigDir())) {
      if (file.endsWith('.json')) {
        names.add(path.basename(file, '.json'));
      }
    }
  } catch {
    // 默认配置目录不可读时退回运行时缓存中的配置名。
  }

  try {
    for (const name of Object.keys(ConfigControl.get() || {})) {
      names.add(name);
    }
  } catch {
    // ConfigControl 尚未初始化时不影响按默认配置文件名校验。
  }

  return names;
}

// 配置文件名保留 camelCase（coreConfig/imageMonitor），不能统一转小写。
// 已知配置名按真实文件名大小写不敏感匹配；skip 模式用于导入：未知动态配置名跳过而不是整包失败。
function resolveConfigName(rawName, knownNames = getCanonicalConfigNames(), { allowUnknown = false } = {}) {
  const name = String(rawName || '').trim();
  if (!name) {
    throw new Error('配置名不能为空');
  }
  if (knownNames.has(name)) return name;

  const lower = name.toLowerCase();
  const matches = [...knownNames].filter(item => item.toLowerCase() === lower);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`配置名大小写不明确: ${matches.join(' / ')}`);
  }
  if (allowUnknown) return '';
  throw new Error(`未知配置名: ${name}`);
}

function cloneValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item));
  }

  if (isPlainObject(value)) {
    const cloned = {};
    for (const [key, item] of Object.entries(value)) {
      cloned[key] = cloneValue(item);
    }
    return cloned;
  }

  return value;
}

function setByPath(target, keyPath, value) {
  const parts = String(keyPath).split('.');
  assertSafeConfigSegments(parts);
  let current = target;

  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isPlainObject(current[part])) {
      current[part] = {};
    }
    current = current[part];
  }

  current[parts[parts.length - 1]] = cloneValue(value);
}

function mergeDeep(base, patch) {
  const result = isPlainObject(base) ? cloneValue(base) : {};

  for (const [key, value] of Object.entries(patch || {})) {
    if (isForbiddenConfigKey(key)) {
      throw new Error(`非法配置字段: ${key}`);
    }
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = mergeDeep(result[key], value);
    } else if (isPlainObject(value)) {
      result[key] = mergeDeep({}, value);
    } else {
      result[key] = cloneValue(value);
    }
  }

  return result;
}

function flattenObject(obj, prefix = '') {
  const result = {};

  for (const [key, value] of Object.entries(obj || {})) {
    if (key === '//' || key.startsWith('?') || isForbiddenConfigKey(key)) continue;

    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenObject(value, nextKey));
    } else {
      result[nextKey] = value;
    }
  }

  return result;
}

function expandFlatConfig(data = {}, { unknownConfigName = 'throw' } = {}) {
  const configUpdates = {};
  const rawNamesByConfig = new Map();
  const skippedConfigNames = new Set();
  const knownNames = getCanonicalConfigNames();

  for (const [fieldPath, value] of Object.entries(data || {})) {
    const parts = String(fieldPath).split('.');
    assertSafeConfigSegments(parts);
    const rawConfigName = String(parts[0] || '').trim();

    if (!rawConfigName || rawConfigName === 'feeds' || rawConfigName === 'newcomer') continue;

    // 配置名按真实文件名做大小写不敏感匹配；同一批出现 AI/ai 这类冲突时必须报错。
    const configName = resolveConfigName(rawConfigName, knownNames, {
      allowUnknown: unknownConfigName === 'skip',
    });
    if (!configName) {
      skippedConfigNames.add(rawConfigName);
      continue;
    }
    const rawNames = rawNamesByConfig.get(configName) || new Set();
    rawNames.add(rawConfigName);
    rawNamesByConfig.set(configName, rawNames);
    if (rawNames.size > 1) {
      throw new Error(`配置名大小写冲突: ${[...rawNames].join(' / ')}`);
    }

    if (parts.length === 1) {
      configUpdates[configName] = value;
      continue;
    }

    if (
      !configUpdates[configName] ||
      typeof configUpdates[configName] !== 'object' ||
      Array.isArray(configUpdates[configName])
    ) {
      configUpdates[configName] = {};
    }

    setByPath(configUpdates[configName], parts.slice(1).join('.'), value);
  }

  return { configUpdates, skippedConfigNames };
}

function normalizeMusicUrlsValue(value) {
  if (Array.isArray(value)) {
    return value
      .map(item => String(item || '').trim())
      .filter(Boolean);
  }

  return String(value || '')
    .split(/\r?\n|,|;/)
    .map(item => item.trim())
    .filter(Boolean);
}

function formatMusicUrlsValue(value) {
  return normalizeMusicUrlsValue(value).join('\n');
}

// 导入时把 music.urls 从换行/逗号文本归一为数组，与 setConfigData 的写法保持一致，保证导出/导入可往返。
function normalizeImportedConfigPayload(payload = {}) {
  const result = { ...(payload || {}) };
  for (const key of Object.keys(result)) {
    if (key.trim().toLowerCase() !== 'music.urls') continue;
    const urls = normalizeMusicUrlsValue(result[key]);
    if (urls.length) {
      result[key] = urls;
    } else {
      delete result[key];
    }
  }
  return result;
}

export async function getConfigData() {
  const allConfigs = ConfigControl.get();
  const result = {};

  for (const [configName, configData] of Object.entries(allConfigs || {})) {
    if (configName === 'feeds' || configName === 'newcomer') continue;
    Object.assign(result, flattenObject(configData, configName));
  }

  const musicConfig = allConfigs?.music || {};
  result['music.urls'] = formatMusicUrlsValue(musicConfig.urls ?? musicConfig.url ?? '');

  const usagePricing = allConfigs?.coreConfig?.usageControl
    ? {
        enabled: allConfigs.coreConfig.usageControl.pricingEnabled !== false,
        currencySymbol: allConfigs.coreConfig.usageControl.currencySymbol || '$',
        promptPricePer1M: Number(allConfigs.coreConfig.usageControl.promptPricePer1M || 0),
        completionPricePer1M: Number(allConfigs.coreConfig.usageControl.completionPricePer1M || 0),
        modelPricing: allConfigs.coreConfig.usageControl.modelPricing || '',
      }
    : {};

  const usageOverview = getUsageOverviewSync(new Date(), usagePricing);
  result['coreConfig.usageControl.dailySummary'] = usageOverview.summary_text;
  result['coreConfig.usageControl.dailySceneSummary'] = usageOverview.scene_text;
  result['coreConfig.usageControl.dailyModelSummary'] = usageOverview.model_text;
  result['coreConfig.usageControl.dailyCostSummary'] = usageOverview.cost_text;
  result['coreConfig.usageControl.dailyModelCostSummary'] = usageOverview.model_cost_text;
  result['coreConfig.usageControl.dailyLogFile'] = usageOverview.daily_log_file;
  result['coreConfig.usageControl.totalLogFile'] = usageOverview.all_log_file;
  result['coreConfig.tools.tts.modelSummary'] = '';

  const ttsConfig = allConfigs?.coreConfig?.tools?.tts;
  if (ttsConfig?.modelsUrl) {
    const refreshResult = await refreshTtsModelsAndGetSummary();
    if (!refreshResult.success && refreshResult.error) {
      result['coreConfig.tools.tts.modelSummary'] =
        refreshResult.summary || `模型列表刷新失败: ${refreshResult.error}`;
    } else {
      result['coreConfig.tools.tts.modelSummary'] =
        refreshResult.summary || getTtsModelSummarySync();
    }
  }

  return result;
}

function buildHistoryPersistenceMessage(baseMessage, writeResults = []) {
  const failed = (Array.isArray(writeResults) ? writeResults : []).find(result => result && result.historyPersisted === false);
  if (!failed) return baseMessage;
  const warning = String(failed.historyWarning || '配置历史记录写入失败');
  return `${baseMessage} 但配置历史记录写入失败：${warning}`;
}

function formatConfigNameList(names) {
  return [...(names || [])].join('、');
}

// 写入只有两条路径：单文件用 set；多文件统一 setMultiple 一次性原子提交。
// ConfigControl 是插件内置模块，setMultiple 缺失属于异常环境，直接报错而不是退化为逐文件半套写入。
async function commitConfigUpdates(updates = []) {
  if (!updates.length) return [];

  if (updates.length === 1) {
    const [update] = updates;
    return [await ConfigControl.set(update.configName, update.updatedConfig)];
  }

  if (typeof ConfigControl.setMultiple !== 'function') {
    throw new Error('当前 ConfigControl 不支持批量写入（setMultiple 缺失），已取消保存以避免部分文件写入');
  }

  const configs = {};
  for (const update of updates) {
    configs[update.configName] = update.updatedConfig;
  }
  return [await ConfigControl.setMultiple(configs)];
}

export async function setConfigData(data, { Result }) {
  try {
    const normalizedInput = { ...(data || {}) };
    for (const key of Object.keys(normalizedInput)) {
      // 兼容 Guoba 传回的其它大小写：音乐地址统一归一为换行分隔的字符串。
      if (key.trim().toLowerCase() === 'music.urls') {
        normalizedInput[key] = normalizeMusicUrlsValue(normalizedInput[key]);
      }
    }

    const { configUpdates } = expandFlatConfig(normalizedInput);
    // 先在内存中完成合并与校验，全部通过后再一次性提交，避免中途失败留下部分写入。
    const pendingUpdates = [];

    for (const [configName, newConfigData] of Object.entries(configUpdates)) {
      const existingConfig = ConfigControl.get(configName);
      const baseConfig = existingConfig !== undefined ? existingConfig : {};
      const updatedConfig = mergeDeep(baseConfig, newConfigData);

      if (isDeepStrictEqual(updatedConfig, baseConfig)) continue;
      const validationResult = validateConfigDocument(configName, updatedConfig, baseConfig);
      if (!validationResult.valid) {
        return Result.error({}, `配置验证失败: ${validationResult.errors.join(', ')}`);
      }
      pendingUpdates.push({
        configName,
        // 落盘归一后的值（旧版数字风险阈值等），校验函数本身不改入参。
        updatedConfig: validationResult.normalizedConfig,
      });
    }

    const writeResults = await commitConfigUpdates(pendingUpdates);
    UserConfigManager.clearCache();

    return Result.ok({}, buildHistoryPersistenceMessage('保存成功~', writeResults));
  } catch (error) {
    logger.error('[crystelf-plugin] 保存配置失败:', error);
    return Result.error({}, '保存配置失败: ' + error.message);
  }
}

export async function resetConfig({ Result }) {
  try {
    const configDir = getPluginConfigDir();
    const configFiles = fs.readdirSync(configDir).filter((file) => file.endsWith('.json'));
    const updates = [];
    const seenConfigNames = new Map();

    // 全部默认值先在内存组装，不先直接写盘；随后一次性原子提交，失败时不会留下部分默认文件。
    for (const file of configFiles) {
      const configName = path.basename(file, '.json');
      const lowerName = configName.toLowerCase();
      const existingName = seenConfigNames.get(lowerName);
      if (existingName && existingName !== configName) {
        return Result.error({}, `配置文件名大小写冲突: ${existingName}.json / ${file}`);
      }
      seenConfigNames.set(lowerName, configName);

      const sourcePath = path.join(configDir, file);
      let defaultConfig;
      try {
        defaultConfig = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
      } catch (error) {
        logger.error(`[crystelf-ai] 读取默认配置文件失败 ${file}: ${error.message}`);
        return Result.error({}, `读取默认配置文件失败 ${file}: ${error.message}`);
      }

      updates.push({ configName, updatedConfig: defaultConfig });
    }

    const writeResults = await commitConfigUpdates(updates);
    UserConfigManager.clearCache();

    return Result.ok({}, buildHistoryPersistenceMessage('重置成功~', writeResults));
  } catch (error) {
    logger.error(`[crystelf-ai] 重置配置失败: ${error.message}`);
    return Result.error({}, `重置失败: ${error.message}`);
  }
}

export async function exportConfig({ Result }) {
  try {
    // 直接导出落盘配置（按配置对象逐层脱敏后再扁平化），不包含 getConfigData 的运行时展示字段；
    // 这样导入时能完整回写，也不会把 usageControl 汇总等计算值写成空配置。
    const allConfigs = ConfigControl.get() || {};
    const config = {};

    for (const [configName, configData] of Object.entries(allConfigs)) {
      if (configName === 'feeds' || configName === 'newcomer') continue;
      Object.assign(config, flattenObject(maskConfigSecretSnapshot(configData), configName));
    }

    // 与 getConfigData 的展示格式保持一致：音乐源用换行分隔的字符串。
    const maskedMusic = maskConfigSecretSnapshot(allConfigs.music || {});
    const musicUrls = formatMusicUrlsValue(maskedMusic.urls ?? maskedMusic.url ?? '');
    if (musicUrls) {
      config['music.urls'] = musicUrls;
    } else {
      delete config['music.urls'];
    }

    return Result.ok({ config }, '导出成功~');
  } catch (error) {
    logger.error(`[crystelf-ai] 导出配置失败: ${error.message}`);
    return Result.error({}, `导出失败: ${error.message}`);
  }
}

// 导入内容可能来自旧版明文导出：只有确实包含哨兵值时才按当前配置回填，
// 避免把旧版明文密钥覆盖成当前配置的密钥。
function restoreImportedConfigSecrets(configName, importedConfig) {
  if (!containsMaskedConfigSecret(importedConfig)) {
    return { value: importedConfig, conflicts: [], omitted: [] };
  }
  let currentConfig = {};
  try {
    currentConfig = ConfigControl.get(configName) || {};
  } catch {
    currentConfig = {};
  }
  return restoreMaskedConfigSecretsWithConflicts(importedConfig, currentConfig);
}

export async function importConfig(data, { Result }) {
  try {
    if (!data?.config || typeof data.config !== 'object') {
      return Result.error({}, '导入数据格式错误');
    }

    // 导入可能包含当前版本尚未注册的动态配置名（help-diy/featureToggleBackup 等）：
    // 跳过并提示，不让一个未知配置名导致整包导入失败。
    const { configUpdates: importedConfigs, skippedConfigNames } = expandFlatConfig(
      normalizeImportedConfigPayload(data.config),
      { unknownConfigName: 'skip' },
    );
    const entries = Object.entries(importedConfigs);
    const skippedNotice = skippedConfigNames.size
      ? `已跳过未知配置名: ${formatConfigNameList(skippedConfigNames)}`
      : '';
    if (skippedConfigNames.size) {
      logger.warn(`[crystelf-plugin] 导入配置时跳过未知配置名: ${formatConfigNameList(skippedConfigNames)}`);
    }
    if (!entries.length) {
      return Result.error({}, skippedNotice
        ? `导入失败: 没有可导入的已知配置（${skippedNotice}）`
        : '导入数据没有可导入的配置');
    }

    const normalizedConfigs = {};
    const errors = [];
    const secretNotices = [];
    for (const [configName, importedConfig] of entries) {
      const { value: restoredConfig, conflicts, omitted } = restoreImportedConfigSecrets(configName, importedConfig);
      if (conflicts.length) {
        secretNotices.push(`${configName}: ${conflicts.length} 项密钥因地址变化未回填`);
      }
      if (omitted.length) {
        secretNotices.push(`${configName}: ${omitted.length} 项密钥因当前配置无值未回填`);
      }
      const validationResult = validateConfigDocument(configName, restoredConfig);
      if (!validationResult.valid) {
        errors.push(...validationResult.errors.map((error) => `${configName}: ${error}`));
        continue;
      }
      normalizedConfigs[configName] = validationResult.normalizedConfig;
    }
    if (errors.length) {
      const noticeSuffix = secretNotices.length ? `；${secretNotices.join('；')}` : '';
      return Result.error({}, `配置验证失败: ${errors.join(', ')}${noticeSuffix}`);
    }

    const writeResult = await ConfigControl.setMultiple(normalizedConfigs);
    UserConfigManager.clearCache();

    const notices = [skippedNotice, ...secretNotices].filter(Boolean);
    const noticeSuffix = notices.length ? `（${notices.join('；')}）` : '';
    return Result.ok({}, buildHistoryPersistenceMessage(`导入成功~${noticeSuffix}`, [writeResult]));
  } catch (error) {
    logger.error(`[crystelf-ai] 导入配置失败: ${error.message}`);
    return Result.error({}, `导入失败: ${error.message}`);
  }
}

// 兼容 Guoba/脚本调用的薄包装：config 为 null 时按扁平字段展开后逐配置委派核心校验，
// 否则直接调用核心 validateConfigDocument（不再维护第二份字段规则）。
export function validateConfig(configType, config = null, previousConfig = null) {
  if (config === null) {
    let nestedConfigs;
    try {
      nestedConfigs = expandFlatConfig(configType).configUpdates;
    } catch (error) {
      return { valid: false, errors: [error.message] };
    }
    const mergedErrors = [];
    let valid = true;

    for (const [name, value] of Object.entries(nestedConfigs)) {
      const result = validateConfigDocument(name, value);
      if (!result.valid) {
        valid = false;
        mergedErrors.push(...result.errors.map((error) => `${name}: ${error}`));
      }
    }

    return {
      valid,
      errors: mergedErrors,
    };
  }

  return validateConfigDocument(configType, config, previousConfig);
}
