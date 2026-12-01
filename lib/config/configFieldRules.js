// 配置字段共享规则：核心校验（configValidation）与 Guoba 适配层共用。
// 图片监控的处置方式/风险阈值/去重窗口/识别超时以及搜索开关语义只在这里维护常量与归一逻辑，
// Guoba 侧不再保留第二份实现；configSchema 中的 Select 选项仍需与这些常量保持一致。
//
// 说明：Web 控制台（lib/webConsole）目前仍保留自己的归一函数；本轮约束不允许改动 Web 文件，
// 因此这里的常量是校验侧的权威来源，后续 Web 侧可逐步改为复用本模块。

export const IMAGE_MONITOR_VIOLATION_ACTIONS = Object.freeze([
  'record',
  'alert',
  'recall',
  'warn',
  'ignore',
]);

export const IMAGE_MONITOR_RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);

export const IMAGE_MONITOR_FIELD_DEFAULTS = Object.freeze({
  riskThreshold: 'high',
  duplicateWindowMs: 300000,
  analysisTimeoutMs: 30000,
  temperature: 0.2,
});

export const IMAGE_MONITOR_FIELD_LIMITS = Object.freeze({
  temperature: Object.freeze({ min: 0, max: 1 }),
  maxImagesPerMessage: Object.freeze({ min: 1, max: 10 }),
  // 0 表示不去重；上限与 configSchema/Web 一致。
  duplicateWindowMs: Object.freeze({ min: 0, max: 3600000 }),
  // 与 configSchema/Web 保持一致：1000-300000 毫秒，避免 Guoba 可保存网页会拒绝的值。
  analysisTimeoutMs: Object.freeze({ min: 1000, max: 300000 }),
});

// 搜索开关缺省语义：显式值优先，其次沿用当前配置，最后回退到运行时默认（开启）。
export const SEARCH_TOOL_DEFAULT_ENABLED = true;

const IMAGE_MONITOR_VIOLATION_ACTION_SET = new Set(IMAGE_MONITOR_VIOLATION_ACTIONS);
const IMAGE_MONITOR_RISK_LEVEL_SET = new Set(IMAGE_MONITOR_RISK_LEVELS);

function hasOwnField(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

// 处置方式归一：未知值回退到 fallback，最终回退到运行时默认 record。
// 兼容旧字段 autoRecallViolation 的布尔语义（true → recall，false → record）。
export function normalizeImageMonitorViolationAction(value, fallback = 'record') {
  const raw = String(value || '').trim().toLowerCase();
  if (IMAGE_MONITOR_VIOLATION_ACTION_SET.has(raw)) return raw;
  if (value === true) return 'recall';
  if (value === false) return 'record';
  const fallbackText = typeof fallback === 'string' ? fallback.trim().toLowerCase() : '';
  if (IMAGE_MONITOR_VIOLATION_ACTION_SET.has(fallbackText)) return fallbackText;
  if (fallback === true) return 'recall';
  return 'record';
}

// 风险等级归一只返回合法等级；无法识别（空值/布尔/越界数字）返回 ''，由调用方决定报错或回退。
export function normalizeImageMonitorRiskLevel(value) {
  if (value === undefined || value === null || typeof value === 'boolean') return '';
  if (typeof value === 'string') {
    const raw = value.trim().toLowerCase();
    if (!raw) return '';
    if (IMAGE_MONITOR_RISK_LEVEL_SET.has(raw)) return raw;
  } else if (typeof value !== 'number') {
    return '';
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 1) return '';
  // 旧版 0-1 数字映射到风险等级（0.7 默认视为 high）；空值不能被 Number() 成 0 映射为 low。
  return num >= 2 / 3 ? 'high' : (num >= 1 / 3 ? 'medium' : 'low');
}

export function normalizeImageMonitorRiskThreshold(value, fallback = IMAGE_MONITOR_FIELD_DEFAULTS.riskThreshold) {
  return normalizeImageMonitorRiskLevel(value)
    || normalizeImageMonitorRiskLevel(fallback)
    || IMAGE_MONITOR_FIELD_DEFAULTS.riskThreshold;
}

export function normalizeDuplicateWindowMs(value, fallback = IMAGE_MONITOR_FIELD_DEFAULTS.duplicateWindowMs) {
  // 显式 0 表示不去重；空值/布尔/非法值回退，不能被 Number() 成 0。
  if (value === undefined || value === null || typeof value === 'boolean' || String(value).trim() === '') {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(
    IMAGE_MONITOR_FIELD_LIMITS.duplicateWindowMs.max,
    Math.round(num),
  );
}

export function normalizeImageMonitorAnalysisTimeoutMs(
  value,
  fallback = IMAGE_MONITOR_FIELD_DEFAULTS.analysisTimeoutMs,
) {
  const num = Number(value);
  const base = Number.isFinite(num) && num > 0 ? num : Number(fallback);
  const safe = Number.isFinite(base) && base > 0 ? base : IMAGE_MONITOR_FIELD_DEFAULTS.analysisTimeoutMs;
  return Math.min(
    IMAGE_MONITOR_FIELD_LIMITS.analysisTimeoutMs.max,
    Math.max(IMAGE_MONITOR_FIELD_LIMITS.analysisTimeoutMs.min, Math.round(safe)),
  );
}

// 搜索 enabled 缺失时沿用当前配置；两者都没有时按默认开启处理（与默认 coreConfig.tools.search.enabled 一致）。
// 显式提供的值（包括字符串 'false'）按严格布尔语义处理，与 Web 保存路径保持一致。
export function resolveSearchToolEnabled(search, previousSearch) {
  if (hasOwnField(search, 'enabled')) return search.enabled === true;
  if (hasOwnField(previousSearch, 'enabled')) return previousSearch.enabled === true;
  return SEARCH_TOOL_DEFAULT_ENABLED;
}
