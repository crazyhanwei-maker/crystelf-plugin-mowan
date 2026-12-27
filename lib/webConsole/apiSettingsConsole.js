import { createHash } from 'node:crypto';
import Path from '../../constants/path.js';
import { createApiConfigSourceDiagnostics } from './apiConfigSourceDiagnostics.js';
import { buildAiUserAgentHeaders, getDefaultAiUserAgent, normalizeAiUserAgent, validateAiUserAgent } from '../ai/userAgent.js';
import { buildArkAgentPlanImageUrl, buildSenseNovaImageUrl, isArkAgentPlanImageMode, isSenseNovaImageMode } from '../ai/imageApi.js';
import { normalizeOpenAiBaseApi, resolveImageRuntimeConfig } from '../ai/imageRuntimeConfig.js';
import { ImageProcessor } from '../ai/imageProcessor.js';
import { buildOpenAiCompatibleUrl } from '../ai/openAiUrl.js';
import { normalizeReasoningEffort, reasoningEffortLabel } from '../ai/reasoningEffort.js';
import {
  buildSdWebUiApiUrl,
  buildSdWebUiAuthHeaders,
  isSdWebUiImageMode,
  normalizeSdWebUiSettings,
} from '../ai/sdWebUiApi.js';

const IMAGE_RUNTIME_TEST_MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const IMAGE_RUNTIME_TEST_MAX_PREVIEW_CHARS = 7 * 1024 * 1024;
const IMAGE_RUNTIME_TEST_MAX_CACHED_PREVIEW_CHARS = 256 * 1024;
const IMAGE_RUNTIME_TEST_RESULT_TTL_MS = 5 * 60 * 1000;
const IMAGE_RUNTIME_TEST_RESULT_MAX_ENTRIES = 64;
const IMAGE_RUNTIME_TEST_RESULT_MAX_BYTES = 4 * 1024 * 1024;

const fallbackSettings = { enabled: 'boolean', autoSwitchEnabled: 'boolean', failureThreshold: 'number', cooldownMs: 'number' };
const apiKeySettings = { apiKey: 'secret', clearApiKey: 'boolean', preserveApiKey: 'boolean', apiKeyConfigured: 'boolean' };
const sdWebUiSettings = {
  baseApi: 'string', model: 'string', username: 'string', password: 'secret',
  clearPassword: 'boolean', preservePassword: 'boolean', passwordConfigured: 'boolean', samplerName: 'string', scheduler: 'string',
  steps: 'number', cfgScale: 'number', width: 'number', height: 'number', negativePrompt: 'string',
  seed: 'number', denoisingStrength: 'number',
};
const imageApiSettings = {
  ...apiKeySettings, imageMode: 'string', model: 'string', baseApi: 'string', jimengApiUrl: 'string',
  size: 'string', responseFormat: 'string', outputFormat: 'string', watermark: 'boolean', webSearch: 'boolean',
  sdWebUi: sdWebUiSettings,
};
const searchApiSettings = {
  ...apiKeySettings, apiUrl: 'string', markdownApiUrl: 'string', markdownStatusUrl: 'string',
};
const apiSettingsFields = {
  ai: {
    ...apiKeySettings, baseApi: 'string', userAgent: 'string', apiProtocol: 'string', reasoningEffort: 'string', modelType: 'string',
    workingModel: 'string', multimodalModel: 'string', timeout: 'number',
    fallbackApi: {
      ...fallbackSettings, ...apiKeySettings, baseApi: 'string', apiProtocol: 'string',
      modelType: 'string', workingModel: 'string', multimodalModel: 'string',
    },
    imageConfig: {
      ...imageApiSettings, enabled: 'boolean', quality: 'string', background: 'string', timeout: 'number',
      fallbackReply: 'string', fallbackTimeoutReply: 'string', fallbackApi: { ...fallbackSettings, ...imageApiSettings },
    },
    memeConfig: {
      apiBase: 'string', localEnabled: 'boolean', preferLocal: 'boolean', localBaseDir: 'string',
      fallbackApi: { ...fallbackSettings, apiBase: 'string' },
    },
  },
  imageMonitor: {
    ...apiKeySettings, enabled: 'boolean', storageEnabled: 'boolean', apiBase: 'string', model: 'string',
    saveReviewImages: 'boolean', saveMemeImages: 'boolean', saveMemeCharacters: 'list', saveMemeKeywords: 'list',
    analysisTimeoutMs: 'number', fallbackReply: 'string', fallbackTimeoutReply: 'string',
    violationAction: 'action', riskThreshold: 'numberOrString', monitorQuotedImages: 'boolean',
    allowedGroups: 'list', blockedGroups: 'list', maxImagesPerMessage: 'number', duplicateWindowMs: 'number',
    temperature: 'number', prompt: 'string',
    fallbackApi: { ...fallbackSettings, ...apiKeySettings, apiBase: 'string', model: 'string' },
  },
  coreConfig: { tools: { search: {
    ...searchApiSettings, enabled: 'boolean', apiMode: 'string', timeoutMs: 'number', maxResults: 'number', fetchFull: 'boolean',
    deepseek: { ...apiKeySettings, baseUrl: 'string' },
    fallbackApi: { ...fallbackSettings, ...searchApiSettings },
    openReach: { enabled: 'boolean', baseUrl: 'string', searchRegion: 'string', timeoutMs: 'number' },
  } } },
};
const clientSecretFlags = new Set(['clearApiKey', 'preserveApiKey', 'apiKeyConfigured', 'clearPassword', 'preservePassword', 'passwordConfigured']);

export function createApiSettingsConsole(options = {}) {
  const getAllConfigs = typeof options.getAllConfigs === 'function' ? options.getAllConfigs : () => ({});
  const setConfig = typeof options.setConfig === 'function' ? options.setConfig : async () => {};
  // 提供批量写入时一次性提交 ai/imageMonitor/coreConfig，任一步失败由底层整体回滚；
  // 未提供时退化为逐文件写入，并在失败时按保存前快照回滚已写文件。
  const updateMultipleConfigs = typeof options.updateMultipleConfigs === 'function' ? options.updateMultipleConfigs : null;
  const setMultipleConfigs = typeof options.setMultipleConfigs === 'function' ? options.setMultipleConfigs : null;
  const runtimeConfigDir = options.runtimeConfigDir || Path.config;
  const defaultConfigDir = options.defaultConfigDir || Path.defaultConfigPath;
  const buildBotIdentitySnapshot = typeof options.buildBotIdentitySnapshot === 'function'
    ? options.buildBotIdentitySnapshot
    : (() => ({}));
  const hasConfiguredSecret = typeof options.hasConfiguredSecret === 'function'
    ? options.hasConfiguredSecret
    : (value = '') => Boolean(String(value || '').trim());
  const normalizePositiveNumber = typeof options.normalizePositiveNumber === 'function'
    ? options.normalizePositiveNumber
    : ((value, fallback) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    });
  const normalizeMemeLocalBaseDir = typeof options.normalizeMemeLocalBaseDir === 'function'
    ? options.normalizeMemeLocalBaseDir
    : (value = '') => String(value || '').trim();
  const resolveOpenAiCompatibleUrl = typeof options.buildOpenAiCompatibleUrl === 'function'
    ? options.buildOpenAiCompatibleUrl
    : buildOpenAiCompatibleUrl;
  const createImageProcessor = options.createImageProcessor || (() => new ImageProcessor({ maxRedirects: 0 }));
  const fetchTransport = typeof options.fetch === 'function' ? options.fetch : ((...args) => fetch(...args));
  const fetchFn = (url, init) => {
    assertApiTestUrl(url);
    return fetchTransport(url, { ...init, redirect: 'error' });
  };
  const logger = options.logger || globalThis.logger || console;
  const imageRuntimeTestNow = typeof options.now === 'function' ? options.now : Date.now;
  let imageRuntimeTestActivePromise = null;
  let imageRuntimeTestActiveRequestId = '';
  let imageRuntimeTestActiveFingerprint = '';
  const imageRuntimeTestResultCache = new Map();
  let imageRuntimeTestResultCacheBytes = 0;
  const configSourceDiagnostics = createApiConfigSourceDiagnostics({
    runtimeConfigDir,
    defaultConfigDir,
  });

  function secretIntent(section, key) {
    const suffix = key === 'password' ? 'Password' : 'ApiKey';
    const value = String(section?.[key] || '').trim();
    if (section?.['clear' + suffix] === true) {
      if (value || section['preserve' + suffix] === true) {
        throw apiSettingsError(400, 'API_SETTINGS_CONFLICTING_CREDENTIAL_INTENT', '不能同时清空和保留或更新同一个凭据。');
      }
      return { kind: 'clear', value: '' };
    }
    if (value) return { kind: 'replace', value };
    if (section?.[key] !== undefined && section['preserve' + suffix] !== true) return { kind: 'clear', value: '' };
    return { kind: 'preserve' };
  }

  // AI 主对话接入协议（openai/anthropic/grok），非法值回退 openai
  function normalizeAiProtocolValue(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (raw === 'anthropic' || raw === 'claude' || raw === 'messages') return 'anthropic';
    if (raw === 'grok' || raw === 'gork' || raw === 'xai') return 'grok';
    return 'openai';
  }

  // 备用接口协议：空/非法值保留为 ''（= 跟随主接口），与主接口归一化语义不同
  function normalizeFallbackApiProtocolValue(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (['openai', 'anthropic', 'grok'].includes(raw)) return raw;
    if (raw === 'claude' || raw === 'messages') return 'anthropic';
    if (raw === 'gork' || raw === 'xai') return 'grok';
    return '';
  }

  function normalizeStringList(value = []) {
    if (Array.isArray(value)) {
      return Array.from(new Set(value.map(item => String(item || '').trim()).filter(Boolean))).slice(0, 200);
    }
    return Array.from(new Set(String(value || '')
      .split(/[\n,，;；]+/)
      .map(item => item.trim())
      .filter(Boolean))).slice(0, 200);
  }

  function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  const IMAGE_MONITOR_VIOLATION_ACTIONS = new Set(['record', 'alert', 'recall', 'warn', 'ignore']);
  const IMAGE_MONITOR_RISK_LEVELS = new Set(['low', 'medium', 'high']);

  function normalizeImageMonitorViolationAction(value, fallback) {
    const raw = String(value || '').trim().toLowerCase();
    if (IMAGE_MONITOR_VIOLATION_ACTIONS.has(raw)) return raw;
    // 兼容旧字段：autoRecallViolation 是布尔，true → recall，false → record
    if (value === true) return 'recall';
    if (value === false) return 'record';
    if (typeof fallback === 'string') {
      const fb = fallback.trim().toLowerCase();
      if (IMAGE_MONITOR_VIOLATION_ACTIONS.has(fb)) return fb;
    }
    if (fallback === true) return 'recall';
    // 未知值返回运行时默认的 record，不能悄悄改成 recall。
    return 'record';
  }

  function normalizeImageMonitorRiskLevel(value) {
    if (value === undefined || value === null || typeof value === 'boolean') return '';
    if (typeof value === 'string') {
      const raw = value.trim().toLowerCase();
      if (!raw) return '';
      if (IMAGE_MONITOR_RISK_LEVELS.has(raw)) return raw;
    } else if (typeof value !== 'number') {
      return '';
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 1) return '';
    // 旧版 0-1 数字映射到风险等级（0.7 默认视为 high）；空值不能被 Number() 成 0 映射为 low。
    return num >= 2 / 3 ? 'high' : (num >= 1 / 3 ? 'medium' : 'low');
  }

  function normalizeImageMonitorRiskThreshold(value, fallback) {
    const level = normalizeImageMonitorRiskLevel(value) || normalizeImageMonitorRiskLevel(fallback);
    return level || 'high';
  }

  function normalizeImageMonitorTemperature(value, fallback) {
    if (value === undefined || value === null || typeof value === 'boolean' || String(value).trim() === '') {
      const fbValue = Number(fallback);
      return Number.isFinite(fbValue) ? Math.min(1, Math.max(0, Math.round(fbValue * 100) / 100)) : 0.2;
    }
    const num = Number(value);
    if (Number.isFinite(num)) {
      return Math.min(1, Math.max(0, Math.round(num * 100) / 100));
    }
    const fb = Number(fallback);
    return Number.isFinite(fb) ? Math.min(1, Math.max(0, Math.round(fb * 100) / 100)) : 0.2;
  }

  function normalizeDuplicateWindowMs(value, fallback = 300000) {
    // 显式 0 表示不去重；空值/布尔/非法值回退，不能被 Number() 成 0。
    if (value === undefined || value === null || typeof value === 'boolean' || String(value).trim() === '') {
      return fallback;
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) return fallback;
    return Math.min(3600000, Math.round(num));
  }

  function clampConfigNumber(value, fallback, min, max) {
    const num = Number(value);
    const base = Number.isFinite(num) && num > 0 ? num : Number(fallback);
    const safe = Number.isFinite(base) && base > 0 ? base : min;
    return Math.min(max, Math.max(min, Math.round(safe)));
  }

  function normalizeFallbackAutoSwitch(source = {}, fallback = {}) {
    return {
      autoSwitchEnabled: source.autoSwitchEnabled !== undefined
        ? source.autoSwitchEnabled !== false
        : fallback.autoSwitchEnabled !== false,
      failureThreshold: Math.min(10, Math.max(1, Math.round(normalizePositiveNumber(
        source.failureThreshold,
        normalizePositiveNumber(fallback.failureThreshold, 2),
      )))),
      cooldownMs: Math.min(1800000, Math.max(30000, Math.round(normalizePositiveNumber(
        source.cooldownMs,
        normalizePositiveNumber(fallback.cooldownMs, 300000),
      )))),
    };
  }

  function isHttpUrl(value = '') {
    const text = String(value || '').trim();
    if (!text) return false;
    try {
      const url = new URL(text);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function hasHttpUrlCredentials(value = '') {
    try {
      const url = new URL(String(value || '').trim());
      return Boolean(url.username || url.password);
    } catch {
      return false;
    }
  }

  function assertApiTestUrl(value) {
    if (!isHttpUrl(value) || hasHttpUrlCredentials(value)) {
      throw apiSettingsError(400, 'API_SETTINGS_INVALID_TEST_URL', '测试地址必须是无内嵌账号密码的 http(s) URL。');
    }
  }

  function normalizeUrlForCompare(value = '') {
    return String(value || '').trim().replace(/\/+$/, '').toLowerCase();
  }

  function sameEndpoint(left = '', right = '') {
    const a = normalizeUrlForCompare(left);
    const b = normalizeUrlForCompare(right);
    return Boolean(a && b && a === b);
  }

  function validateArkAgentPlanImageFields(config = {}, label = '火山 Agent Plan', errors = []) {
    const imageSize = String(config.size || '').trim();
    if (imageSize && !/^(?:2K|3K|4K|\d+x\d+)$/i.test(imageSize)) {
      errors.push(`${label} 图像尺寸应为 2K、3K、4K 或 WIDTHxHEIGHT。`);
    }
    if (!['png', 'jpeg'].includes(String(config.outputFormat || 'png').trim().toLowerCase())) {
      errors.push(`${label} 输出格式必须是 png 或 jpeg。`);
    }
    if (!['url', 'b64_json'].includes(String(config.responseFormat || 'url').trim().toLowerCase())) {
      errors.push(`${label} 响应格式必须是 url 或 b64_json。`);
    }
  }

  function normalizeSdWebUiConsoleConfig(source = {}) {
    const normalized = normalizeSdWebUiSettings({ sdWebUi: source });
    return {
      baseApi: normalized.baseApi,
      model: normalized.model,
      username: normalized.username,
      password: String(source.password || ''),
      samplerName: normalized.samplerName,
      scheduler: normalized.scheduler,
      steps: normalized.steps,
      cfgScale: normalized.cfgScale,
      width: normalized.width,
      height: normalized.height,
      negativePrompt: normalized.negativePrompt,
      seed: normalized.seed,
      denoisingStrength: normalized.denoisingStrength,
    };
  }

  function validateSdWebUiFields(source = {}, label = 'SD WebUI', errors = [], warnings = []) {
    const rawBaseApi = String(source.baseApi || '').trim();
    if (!rawBaseApi) {
      warnings.push(`${label} 地址未填写。`);
    } else if (!isHttpUrl(rawBaseApi)) {
      errors.push(`${label} 地址必须是 http(s) URL。`);
    }
    const width = Number(source.width ?? 1024);
    const height = Number(source.height ?? 1024);
    if (!Number.isFinite(width) || width < 64 || width > 4096 || width % 8 !== 0) {
      errors.push(`${label} 宽度必须是 64-4096 之间的 8 的倍数。`);
    }
    if (!Number.isFinite(height) || height < 64 || height > 4096 || height % 8 !== 0) {
      errors.push(`${label} 高度必须是 64-4096 之间的 8 的倍数。`);
    }
    const steps = Number(source.steps ?? 20);
    if (!Number.isFinite(steps) || steps < 1 || steps > 150) errors.push(`${label} 采样步数必须在 1-150 之间。`);
    const cfgScale = Number(source.cfgScale ?? 7);
    if (!Number.isFinite(cfgScale) || cfgScale < 1 || cfgScale > 30) errors.push(`${label} CFG 必须在 1-30 之间。`);
    const denoisingStrength = Number(source.denoisingStrength ?? 0.7);
    if (!Number.isFinite(denoisingStrength) || denoisingStrength < 0 || denoisingStrength > 1) {
      errors.push(`${label} 重绘强度必须在 0-1 之间。`);
    }
  }

  function resolveSecretForTest(value = '') {
    return String(value || '').trim();
  }

  // 测试错误信息可能包含底层请求 URL；禁止回显 userinfo、敏感查询参数或 Authorization 头。
  function sanitizeApiTestErrorMessage(message = '', secrets = []) {
    let redacted = String(message || '');
    for (const value of secrets) {
      const secret = String(value || '').trim();
      if (secret) redacted = redacted.replaceAll(secret, '******');
    }
    return redacted
      .replace(/([a-z][a-z\d+.-]*:\/\/)([^/@\s]+)@/gi, '$1******@')
      .replace(/([?&#](?:key|apikey|api_key|token|access_token|refresh_token|auth|authorization|sign|signature|secret|password|passwd|pwd|credential|clientsecret)=)[^&#\s]*/gi, '$1******')
      .replace(/(authorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s,;]+/gi, '$1******');
  }

  function parseImageRuntimeTestSource(value = '') {
    const source = String(value || '').trim();
    if (!source) return null;
    const match = source.match(/^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/=\s]+)$/i);
    if (!match) {
      throw Object.assign(new Error('测试参考图只支持 PNG、JPEG 或 WebP。'), { statusCode: 400 });
    }
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (!buffer.length) {
      throw Object.assign(new Error('测试参考图内容为空。'), { statusCode: 400 });
    }
    if (buffer.length > IMAGE_RUNTIME_TEST_MAX_SOURCE_BYTES) {
      throw Object.assign(new Error('测试参考图不能超过 4MB。'), { statusCode: 413 });
    }
    return `data:${match[1].toLowerCase()};base64,${buffer.toString('base64')}`;
  }

  function buildImageRuntimeTestConfig(allConfigs = {}, role = 'primary') {
    const aiConfig = allConfigs.ai || {};
    const imageConfig = aiConfig.imageConfig || {};
    const normalizedRole = String(role || '').trim().toLowerCase() === 'fallback' ? 'fallback' : 'primary';
    const { primary, fallback, fallbackCandidate } = resolveImageRuntimeConfig(aiConfig);
    if (normalizedRole === 'fallback' && imageConfig.fallbackApi?.enabled !== true) {
      throw apiSettingsError(400, 'API_SETTINGS_DISABLED_IMAGE_FALLBACK', '图像生成备用 API 未开启。');
    }
    const selected = normalizedRole === 'fallback' ? (fallback || fallbackCandidate) : primary;
    const active = { ...selected, retryCount: 0, fallbackApi: { enabled: false } };
    return { active, normalizedRole };
  }

  function buildImageRuntimePreview(imageUrl = '') {
    const value = String(imageUrl || '').trim();
    if (!value) return { previewUrl: '', sourceType: 'none', imageBytes: 0, previewOmitted: false };
    if (/^https?:\/\//i.test(value)) {
      return {
        previewUrl: `/api/image-proxy?url=${encodeURIComponent(value)}`,
        sourceType: 'url',
        imageBytes: 0,
        previewOmitted: false,
      };
    }
    const dataMatch = value.match(/^data:image\/[a-z0-9.+-]+;base64,(.+)$/i);
    if (!dataMatch) {
      return { previewUrl: '', sourceType: 'unknown', imageBytes: 0, previewOmitted: true };
    }
    const imageBytes = Buffer.from(dataMatch[1], 'base64').length;
    const previewOmitted = value.length > IMAGE_RUNTIME_TEST_MAX_PREVIEW_CHARS;
    return {
      previewUrl: previewOmitted ? '' : value,
      sourceType: 'base64',
      imageBytes,
      previewOmitted,
    };
  }

  function stableImageRuntimeTestValue(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) {
      return `[${value.map(item => stableImageRuntimeTestValue(item)).join(',')}]`;
    }
    if (typeof value === 'object') {
      return `{${Object.keys(value)
        .sort()
        .filter(key => value[key] !== undefined)
        .map(key => `${JSON.stringify(key)}:${stableImageRuntimeTestValue(value[key])}`)
        .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
  }

  function buildImageRuntimeTestFingerprint({ role, operation, prompt, imageDataUrl, runtimeConfig }) {
    return createHash('sha256')
      .update(stableImageRuntimeTestValue({
        role,
        operation,
        prompt,
        imageDataUrl: operation === 'edit' ? String(imageDataUrl || '').trim() : '',
        config: runtimeConfig,
      }))
      .digest('hex');
  }

  function cloneImageRuntimeTestResult(result) {
    return JSON.parse(JSON.stringify(result));
  }

  function buildImageRuntimeTestCacheEntry(fingerprint, result, expiresAt) {
    const cachedResult = cloneImageRuntimeTestResult(result);
    if (cachedResult.previewUrl
      && Buffer.byteLength(String(cachedResult.previewUrl), 'utf8') > IMAGE_RUNTIME_TEST_MAX_CACHED_PREVIEW_CHARS) {
      cachedResult.previewUrl = '';
      cachedResult.previewOmitted = true;
    }
    const entry = { fingerprint, expiresAt, result: cachedResult };
    return {
      ...entry,
      bytes: Buffer.byteLength(JSON.stringify(entry), 'utf8'),
    };
  }

  function deleteImageRuntimeTestResultCacheEntry(requestId) {
    const entry = imageRuntimeTestResultCache.get(requestId);
    if (!entry) return;
    imageRuntimeTestResultCacheBytes -= entry.bytes;
    imageRuntimeTestResultCache.delete(requestId);
  }

  function pruneImageRuntimeTestResultCache(now) {
    for (const [requestId, entry] of imageRuntimeTestResultCache) {
      if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) {
        deleteImageRuntimeTestResultCacheEntry(requestId);
      }
    }
  }

  function storeImageRuntimeTestResult(requestId, fingerprint, result, completedAt) {
    const entry = buildImageRuntimeTestCacheEntry(
      fingerprint,
      result,
      completedAt + IMAGE_RUNTIME_TEST_RESULT_TTL_MS,
    );
    if (entry.bytes > IMAGE_RUNTIME_TEST_RESULT_MAX_BYTES) return;
    deleteImageRuntimeTestResultCacheEntry(requestId);
    imageRuntimeTestResultCache.set(requestId, entry);
    imageRuntimeTestResultCacheBytes += entry.bytes;
    while (imageRuntimeTestResultCache.size > IMAGE_RUNTIME_TEST_RESULT_MAX_ENTRIES
      || imageRuntimeTestResultCacheBytes > IMAGE_RUNTIME_TEST_RESULT_MAX_BYTES) {
      deleteImageRuntimeTestResultCacheEntry(imageRuntimeTestResultCache.keys().next().value);
    }
  }

  function buildTestResultBase(target = '', role = 'primary', label = '') {
    return {
      success: false,
      target,
      role,
      roleLabel: role === 'fallback' ? '备用接口' : '主接口',
      label,
      checkedAt: new Date().toISOString(),
    };
  }

  function buildEndpointDiagnostic({
    endpoint = '',
    model = '',
    timeoutMs = 60000,
    requestConfig = {},
    apiKey = '',
    kind = 'openai',
  } = {}) {
    const normalizedEndpoint = String(endpoint || '').trim();
    let endpointOrigin = '';
    let endpointHost = '';
    let endpointPath = '';
    try {
      const parsed = new URL(normalizedEndpoint);
      endpointOrigin = parsed.origin;
      endpointHost = parsed.host;
      endpointPath = parsed.pathname || '/';
    } catch {
      endpointOrigin = normalizedEndpoint ? '(无效地址)' : '(未配置)';
    }

    const userAgent = kind === 'openai-compatible'
      ? (buildAiUserAgentHeaders(requestConfig)['User-Agent'] || getDefaultAiUserAgent())
      : String(requestConfig?.userAgent || '').trim();
    return {
      kind,
      endpointOrigin,
      endpointHost,
      endpointPath,
      model: String(model || ''),
      timeoutMs: Math.min(300000, Math.max(1000, normalizePositiveNumber(timeoutMs, 60000))),
      userAgent,
      apiKeyConfigured: Boolean(String(apiKey || '').trim()),
    };
  }

  async function probeOpenAiModels({
    target = '',
    role = 'primary',
    label = '',
    baseApi = '',
    apiKey = '',
    model = '',
    timeoutMs = 60000,
    requestConfig = {},
    apiKeyOptional = false,
  } = {}) {
    const resultBase = buildTestResultBase(target, role, label);
    const normalizedBaseApi = String(baseApi || '').trim();
    const normalizedApiKey = resolveSecretForTest(apiKey);
    const safeTimeoutMs = Math.min(300000, Math.max(1000, normalizePositiveNumber(timeoutMs, 60000)));
    const diagnostic = buildEndpointDiagnostic({
      endpoint: normalizedBaseApi,
      model,
      timeoutMs: safeTimeoutMs,
      requestConfig,
      apiKey: normalizedApiKey,
      kind: 'openai-compatible',
    });

    if (!normalizedBaseApi) {
      return { ...resultBase, error: `${label || '接口'}地址未配置。`, timeoutMs: safeTimeoutMs, diagnostic };
    }
    if (!isHttpUrl(normalizedBaseApi)) {
      return { ...resultBase, error: `${label || '接口'}地址不是 http(s) URL。`, timeoutMs: safeTimeoutMs, diagnostic };
    }
    if (!apiKeyOptional && !normalizedApiKey) {
      return { ...resultBase, error: `${label || '接口'} API Key 未配置。`, timeoutMs: safeTimeoutMs, diagnostic };
    }

    const startedAt = Date.now();
    try {
      const response = await fetchFn(resolveOpenAiCompatibleUrl(normalizedBaseApi, '/v1/models'), {
        method: 'GET',
        headers: {
          ...(normalizedApiKey ? { Authorization: `Bearer ${normalizedApiKey}` } : {}),
          ...buildAiUserAgentHeaders(requestConfig),
        },
        signal: AbortSignal.timeout(safeTimeoutMs),
      });
      const latencyMs = Date.now() - startedAt;
      if (response.ok) {
        return {
          ...resultBase,
          success: true,
          detail: `${label || '接口'}可访问，耗时 ${latencyMs}ms${model ? `，模型 ${model}` : ''}`,
          latencyMs,
          timeoutMs: safeTimeoutMs,
          model,
          diagnostic,
        };
      }
      return {
        ...resultBase,
        error: `${label || '接口'}返回 HTTP ${response.status}`,
        statusCode: response.status,
        latencyMs,
        timeoutMs: safeTimeoutMs,
        model,
        diagnostic,
      };
    } catch (error) {
      return {
        ...resultBase,
        error: `${label || '接口'}请求失败：${sanitizeApiTestErrorMessage(error.message, [normalizedApiKey])}`,
        latencyMs: Date.now() - startedAt,
        timeoutMs: safeTimeoutMs,
        model,
        diagnostic,
      };
    }
  }

  async function probeHttpEndpoint({
    target = '',
    role = 'primary',
    label = '',
    url = '',
    timeoutMs = 60000,
    headers = {},
  } = {}) {
    const resultBase = buildTestResultBase(target, role, label);
    const normalizedUrl = String(url || '').trim();
    const safeTimeoutMs = Math.min(300000, Math.max(1000, normalizePositiveNumber(timeoutMs, 60000)));
    const diagnostic = buildEndpointDiagnostic({
      endpoint: normalizedUrl,
      timeoutMs: safeTimeoutMs,
      requestConfig: {},
      apiKey: headers?.Authorization ? 'configured' : '',
      kind: 'http-endpoint',
    });

    if (!normalizedUrl) {
      return { ...resultBase, error: `${label || '接口'}地址未配置。`, timeoutMs: safeTimeoutMs, diagnostic };
    }
    if (!isHttpUrl(normalizedUrl)) {
      return { ...resultBase, error: `${label || '接口'}地址不是 http(s) URL。`, timeoutMs: safeTimeoutMs, diagnostic };
    }

    const startedAt = Date.now();
    try {
      let response = await fetchFn(normalizedUrl, {
        method: 'HEAD',
        headers,
        signal: AbortSignal.timeout(safeTimeoutMs),
      });
      if ([405, 403, 404].includes(Number(response.status))) {
        response = await fetchFn(normalizedUrl, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(safeTimeoutMs),
        });
      }
      const latencyMs = Date.now() - startedAt;
      if (response.ok || [401, 403, 404, 405].includes(Number(response.status))) {
        const authHint = [401, 403].includes(Number(response.status)) ? '，端点存在但需要授权或拒绝了探测请求' : '';
        return {
          ...resultBase,
          success: true,
          detail: `${label || '接口'}端点可达，HTTP ${response.status}${authHint}，耗时 ${latencyMs}ms`,
          statusCode: response.status,
          latencyMs,
          timeoutMs: safeTimeoutMs,
          diagnostic,
        };
      }
      return {
        ...resultBase,
        error: `${label || '接口'}返回 HTTP ${response.status}`,
        statusCode: response.status,
        latencyMs,
        timeoutMs: safeTimeoutMs,
        diagnostic,
      };
    } catch (error) {
      return {
        ...resultBase,
        error: `${label || '接口'}请求失败：${sanitizeApiTestErrorMessage(error.message, [headers.Authorization?.replace(/^(?:Bearer|Basic) /i, '')])}`,
        latencyMs: Date.now() - startedAt,
        timeoutMs: safeTimeoutMs,
        diagnostic,
      };
    }
  }

  function addSecretChange(changes, label, currentValue, patch, key) {
    const { kind, value } = secretIntent(patch, key);
    const hasCurrent = hasConfiguredSecret(currentValue);
    if (kind === 'preserve' || (kind === 'clear' && !hasCurrent) || (kind === 'replace' && value === currentValue)) return;
    changes.push({ label, before: hasCurrent ? '已配置' : '空', after: kind === 'replace' ? '将更新' : '将清空' });
  }

  function normalizeComparableValue(value) {
    if (Array.isArray(value)) {
      return value.map(item => String(item || '').trim()).filter(Boolean).join('\n');
    }
    if (value === true || value === false) {
      return String(value);
    }
    return String(value ?? '').trim();
  }

  function addChange(changes, label, beforeValue, afterValue) {
    const beforeText = normalizeComparableValue(beforeValue);
    const afterText = normalizeComparableValue(afterValue);
    if (beforeText === afterText) {
      return;
    }
    changes.push({
      label,
      before: beforeText || '空',
      after: afterText || '空',
    });
  }

  function buildApiSettingsPayload(allConfigs = getAllConfigs() || {}) {
    const aiConfig = allConfigs.ai || {};
    const coreConfig = allConfigs.coreConfig || {};
    const imageMonitorConfig = allConfigs.imageMonitor || {};
    const aiFallback = aiConfig.fallbackApi || {};
    const imageFallback = aiConfig.imageConfig?.fallbackApi || {};
    const imageFallbackIsAgentPlan = isArkAgentPlanImageMode(imageFallback.imageMode);
    const imageSdWebUi = aiConfig.imageConfig?.sdWebUi || {};
    const imageFallbackSdWebUi = imageFallback.sdWebUi || {};
    const memeFallback = aiConfig.memeConfig?.fallbackApi || {};
    const imageMonitorFallback = imageMonitorConfig.fallbackApi || {};
    const searchFallback = coreConfig.tools?.search?.fallbackApi || {};
    const searchOpenReach = coreConfig.tools?.search?.openReach || {};
    const identity = buildBotIdentitySnapshot(allConfigs);

    return {
      ai: {
        baseApi: aiConfig.baseApi || '',
        apiKey: '',
        apiKeyConfigured: hasConfiguredSecret(aiConfig.apiKey),
        userAgent: aiConfig.userAgent || '',
        defaultUserAgent: getDefaultAiUserAgent(),
        apiProtocol: normalizeAiProtocolValue(aiConfig.apiProtocol),
        reasoningEffort: normalizeReasoningEffort(aiConfig.reasoningEffort),
        modelType: aiConfig.modelType || '',
        workingModel: aiConfig.workingModel || '',
        multimodalModel: aiConfig.multimodalModel || '',
        timeout: normalizePositiveNumber(aiConfig.timeout, 60000),
        fallbackApi: {
          enabled: aiFallback.enabled === true,
          baseApi: aiFallback.baseApi || '',
          apiProtocol: normalizeFallbackApiProtocolValue(aiFallback.apiProtocol),
          apiKey: '',
          apiKeyConfigured: hasConfiguredSecret(aiFallback.apiKey),
          modelType: aiFallback.modelType || '',
          workingModel: aiFallback.workingModel || '',
          multimodalModel: aiFallback.multimodalModel || '',
          ...normalizeFallbackAutoSwitch(aiFallback),
        },
        imageConfig: {
          enabled: aiConfig.imageConfig?.enabled !== false,
          imageMode: aiConfig.imageConfig?.imageMode || 'openai',
          model: aiConfig.imageConfig?.model || '',
          baseApi: aiConfig.imageConfig?.baseApi || '',
          jimengApiUrl: aiConfig.imageConfig?.jimengApiUrl || '',
          apiKey: '',
          apiKeyConfigured: hasConfiguredSecret(aiConfig.imageConfig?.apiKey),
          size: aiConfig.imageConfig?.size || '1024x1024',
          quality: aiConfig.imageConfig?.quality || 'high',
          responseFormat: aiConfig.imageConfig?.responseFormat || 'b64_json',
          outputFormat: aiConfig.imageConfig?.outputFormat || 'png',
          watermark: aiConfig.imageConfig?.watermark === true,
          webSearch: aiConfig.imageConfig?.webSearch === true,
          sdWebUi: {
            ...normalizeSdWebUiConsoleConfig(imageSdWebUi),
            password: '',
            passwordConfigured: hasConfiguredSecret(imageSdWebUi.password),
          },
          background: aiConfig.imageConfig?.background || '',
          timeout: normalizePositiveNumber(aiConfig.imageConfig?.timeout, 60000),
          fallbackReply: aiConfig.imageConfig?.fallbackReply || '',
          fallbackTimeoutReply: aiConfig.imageConfig?.fallbackTimeoutReply || '',
          fallbackApi: {
            enabled: imageFallback.enabled === true,
            imageMode: imageFallback.imageMode || aiConfig.imageConfig?.imageMode || 'openai',
            model: imageFallback.model || '',
            baseApi: imageFallback.baseApi || '',
            jimengApiUrl: imageFallback.jimengApiUrl || '',
            apiKey: '',
            apiKeyConfigured: hasConfiguredSecret(imageFallback.apiKey),
            size: imageFallback.size || (imageFallbackIsAgentPlan ? '2K' : ''),
            responseFormat: imageFallback.responseFormat || (imageFallbackIsAgentPlan ? 'url' : ''),
            outputFormat: imageFallback.outputFormat || (imageFallbackIsAgentPlan ? 'png' : ''),
            watermark: imageFallback.watermark === true,
            webSearch: imageFallback.webSearch === true,
            sdWebUi: {
              ...normalizeSdWebUiConsoleConfig(imageFallbackSdWebUi),
              password: '',
              passwordConfigured: hasConfiguredSecret(imageFallbackSdWebUi.password),
            },
            ...normalizeFallbackAutoSwitch(imageFallback),
          },
        },
        memeConfig: {
          apiBase: aiConfig.memeConfig?.apiBase || '',
          character: aiConfig.memeConfig?.character || aiConfig.character || '',
          defaultCharacter: identity.recommendedCharacter || '灵晶',
          defaultCharacterSource: identity.recommendedCharacterSource,
          personaCardName: identity.personaCardName || '',
          botNickname: identity.botNickname || '灵晶',
          legacyConfiguredCharacter: identity.legacyConfiguredCharacter === true,
          availableEmotions: Array.isArray(aiConfig.memeConfig?.availableEmotions) ? aiConfig.memeConfig.availableEmotions : [],
          localEnabled: aiConfig.memeConfig?.localEnabled !== false,
          preferLocal: aiConfig.memeConfig?.preferLocal === true,
          localBaseDir: aiConfig.memeConfig?.localBaseDir || 'data/chat/meme',
          fallbackApi: {
            enabled: memeFallback.enabled === true,
            apiBase: memeFallback.apiBase || '',
            ...normalizeFallbackAutoSwitch(memeFallback),
          },
        },
      },
      imageMonitor: {
        // 运行时要求主配置 config.imageMonitor 与 imageMonitor.enabled 同时开启；
        // 缺失/false 都视为关闭，概览和预检都基于同一语义。
        mainEnabled: allConfigs.config?.imageMonitor === true,
        enabled: imageMonitorConfig.enabled === true,
        storageEnabled: imageMonitorConfig.storageEnabled === true,
        saveReviewImages: imageMonitorConfig.saveReviewImages !== false,
        saveMemeImages: imageMonitorConfig.saveMemeImages === true,
        saveMemeCharacters: normalizeStringList(imageMonitorConfig.saveMemeCharacters),
        saveMemeKeywords: normalizeStringList(imageMonitorConfig.saveMemeKeywords),
        apiBase: imageMonitorConfig.apiBase || '',
        apiKey: '',
        apiKeyConfigured: hasConfiguredSecret(imageMonitorConfig.apiKey),
        model: imageMonitorConfig.model || '',
        analysisTimeoutMs: clampConfigNumber(imageMonitorConfig.analysisTimeoutMs, 30000, 1000, 300000),
        fallbackReply: imageMonitorConfig.fallbackReply || '',
        fallbackTimeoutReply: imageMonitorConfig.fallbackTimeoutReply || '',
        violationAction: normalizeImageMonitorViolationAction(imageMonitorConfig.violationAction, imageMonitorConfig.autoRecallViolation),
        riskThreshold: normalizeImageMonitorRiskThreshold(imageMonitorConfig.riskThreshold, 'high'),
        monitorQuotedImages: imageMonitorConfig.monitorQuotedImages !== false,
        allowedGroups: normalizeStringList(imageMonitorConfig.allowedGroups),
        blockedGroups: normalizeStringList(imageMonitorConfig.blockedGroups),
        maxImagesPerMessage: clampConfigNumber(imageMonitorConfig.maxImagesPerMessage, 3, 1, 10),
        duplicateWindowMs: normalizeDuplicateWindowMs(imageMonitorConfig.duplicateWindowMs, 300000),
        temperature: normalizeImageMonitorTemperature(imageMonitorConfig.temperature, 0.2),
        prompt: String(imageMonitorConfig.prompt || ''),
        fallbackApi: {
          enabled: imageMonitorFallback.enabled === true,
          apiBase: imageMonitorFallback.apiBase || '',
          apiKey: '',
          apiKeyConfigured: hasConfiguredSecret(imageMonitorFallback.apiKey),
          model: imageMonitorFallback.model || '',
          ...normalizeFallbackAutoSwitch(imageMonitorFallback),
        },
      },
      coreConfig: {
        tools: {
          search: {
            enabled: coreConfig.tools?.search?.enabled === true,
            apiMode: coreConfig.tools?.search?.apiMode === 'deepseek' ? 'deepseek' : 'default',
            deepseek: {
              baseUrl: coreConfig.tools?.search?.deepseek?.baseUrl || '',
              apiKey: '',
              apiKeyConfigured: hasConfiguredSecret(coreConfig.tools?.search?.deepseek?.apiKey),
            },
            apiUrl: coreConfig.tools?.search?.apiUrl || '',
            apiKey: '',
            apiKeyConfigured: hasConfiguredSecret(coreConfig.tools?.search?.apiKey),
            markdownApiUrl: coreConfig.tools?.search?.markdownApiUrl || '',
            markdownStatusUrl: coreConfig.tools?.search?.markdownStatusUrl || '',
            timeoutMs: normalizePositiveNumber(coreConfig.tools?.search?.timeoutMs, 60000),
            maxResults: normalizePositiveNumber(coreConfig.tools?.search?.maxResults, 5),
            fetchFull: coreConfig.tools?.search?.fetchFull === true,
            fallbackApi: {
              enabled: searchFallback.enabled === true,
              apiUrl: searchFallback.apiUrl || '',
              apiKey: '',
              apiKeyConfigured: hasConfiguredSecret(searchFallback.apiKey),
              markdownApiUrl: searchFallback.markdownApiUrl || '',
              markdownStatusUrl: searchFallback.markdownStatusUrl || '',
              ...normalizeFallbackAutoSwitch(searchFallback),
            },
            openReach: {
              enabled: searchOpenReach.enabled === true,
              baseUrl: searchOpenReach.baseUrl || '',
              searchRegion: searchOpenReach.searchRegion || 'auto',
              timeoutMs: normalizePositiveNumber(searchOpenReach.timeoutMs, 30000),
            },
          },
        },
      },
      configSource: configSourceDiagnostics.build(allConfigs),
    };
  }

  function collectSearchConsistencyErrors(search = {}, currentSearch = {}) {
    const errors = [];
    const hasOwn = (object, key) => Boolean(object && Object.prototype.hasOwnProperty.call(object, key));
    const rawTimeout = Number(search.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.round(rawTimeout)
      : (Number(currentSearch.timeoutMs) || 60000);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
      errors.push('搜索超时必须在 1000-60000 毫秒之间。');
    }
    const resolveApiMode = value => (value === 'deepseek' ? 'deepseek' : (value === 'default' ? 'default' : ''));
    const apiMode = resolveApiMode(search.apiMode)
      || resolveApiMode(currentSearch.apiMode)
      || 'default';
    const currentApiMode = resolveApiMode(currentSearch.apiMode) || 'default';
    const incomingDeepseek = isPlainObject(search.deepseek) ? search.deepseek : null;
    const currentDeepseek = isPlainObject(currentSearch.deepseek) ? currentSearch.deepseek : {};
    const deepseek = incomingDeepseek || currentDeepseek;
    const normalizeBaseUrl = value => String(value || '').trim().replace(/\/+$/, '');
    const baseUrl = normalizeBaseUrl(deepseek.baseUrl);
    const currentBaseUrl = normalizeBaseUrl(currentDeepseek.baseUrl);
    // 只有搜索相关字段相对当前配置发生变化时才强制 DeepSeek Base URL 必填：
    // 遗留的 apiMode=deepseek + 空 baseUrl 不应因为用户只改 AI/图片监控就阻断整页保存。
    const searchSettingsChanged = (hasOwn(search, 'apiMode') && apiMode !== currentApiMode)
      || (hasOwn(search, 'enabled') && (search.enabled === true) !== (currentSearch.enabled === true))
      || (incomingDeepseek && hasOwn(incomingDeepseek, 'baseUrl') && baseUrl !== currentBaseUrl)
      || (incomingDeepseek
        && String(incomingDeepseek.apiKey || '').trim()
        && String(incomingDeepseek.apiKey || '').trim() !== String(currentDeepseek.apiKey || '').trim());
    // 关闭搜索时不再强制 DeepSeek Base URL 必填，否则用户无法关闭遗留的空地址配置。
    const searchEnabled = hasOwn(search, 'enabled')
      ? search.enabled === true
      : currentSearch.enabled === true;
    if (apiMode === 'deepseek' && searchSettingsChanged && searchEnabled) {
      if (!baseUrl) {
        errors.push('DeepSeek 工具 Base URL 在 DeepSeek 模式下不能为空。');
      }
    }
    // 只要地址非空，格式与凭据校验始终执行，避免遗留配置被静默放行。
    if (baseUrl) {
      if (!isHttpUrl(baseUrl)) {
        errors.push('DeepSeek 工具 Base URL 必须是 http/https 地址。');
      } else if (hasHttpUrlCredentials(baseUrl)) {
        errors.push('DeepSeek 工具 Base URL 不能包含账号密码。');
      }
    }
    return errors;
  }

  function evaluateApiSettings(patch, allConfigs) {
    const snapshot = buildApiSettingsConfigSnapshot(patch, allConfigs);
    return { snapshot, precheck: validateApiSettingsSnapshot(patch, allConfigs, snapshot) };
  }

  function precheckApiSettings(patch = {}) {
    try {
      return evaluateApiSettings(patch, getAllConfigs() || {}).precheck;
    } catch (error) {
      if (!error.code?.startsWith('API_SETTINGS_')) throw error;
      return buildApiSettingsPrecheckResult([error.message], [], []);
    }
  }

  function getValidatedApiSettingsSnapshot(patch, allConfigs) {
    const { snapshot, precheck } = evaluateApiSettings(patch, allConfigs);
    if (!precheck.ok) throw apiSettingsError(400, 'API_SETTINGS_VALIDATION_FAILED', precheck.errors.join('；'));
    return snapshot;
  }

  function validateApiSettingsSnapshot(patch, allConfigs, payload) {
    const currentAi = allConfigs.ai || {};
    const currentImageConfig = currentAi.imageConfig || {};
    const currentImageMonitor = allConfigs.imageMonitor || {};
    const currentSearch = allConfigs.coreConfig?.tools?.search || {};
    const currentAiFallback = currentAi.fallbackApi || {};
    const currentImageFallback = currentImageConfig.fallbackApi || {};
    const currentMemeFallback = currentAi.memeConfig?.fallbackApi || {};
    const currentImageMonitorFallback = currentImageMonitor.fallbackApi || {};
    const currentSearchFallback = currentSearch.fallbackApi || {};
    const currentSearchDeepseek = currentSearch.deepseek || {};
    const errors = [];
    const warnings = [];
    const changes = [];
    const ai = payload.ai || currentAi;
    const imageConfig = ai.imageConfig || {};
    const memeConfig = ai.memeConfig || {};
    const imageMonitor = payload.imageMonitor || currentImageMonitor;
    const search = payload.coreConfig?.tools?.search || currentSearch;
    const aiFallback = ai.fallbackApi || {};
    const imageFallback = imageConfig.fallbackApi || {};
    const memeFallback = memeConfig.fallbackApi || {};
    const imageMonitorFallback = imageMonitor.fallbackApi || {};
    const searchFallback = search.fallbackApi || {};
    const searchOpenReach = search.openReach || {};
    const searchDeepseek = search.deepseek || {};

    if (patch.ai && ['baseApi', 'apiKey', 'clearApiKey', 'preserveApiKey', 'modelType', 'timeout', 'userAgent', 'apiProtocol'].some(key => Object.hasOwn(patch.ai, key))) {
      if (!String(ai.baseApi || '').trim()) {
        errors.push('AI 主对话 API 地址不能为空。');
      } else if (!isHttpUrl(ai.baseApi)) {
        errors.push('AI 主对话 API 地址必须是 http(s) URL。');
      }
      if (!hasConfiguredSecret(ai.apiKey)) {
        if (secretIntent(patch.ai, 'apiKey').kind === 'clear') warnings.push('AI 主对话 API Key 将清空，无法发起对话。');
        else errors.push('AI 主对话 API Key 不能为空。');
      }
      const userAgentValidation = validateAiUserAgent(patch.ai.userAgent ?? ai.userAgent ?? '');
      if (!userAgentValidation.ok) {
        errors.push(`AI 主对话 User-Agent 不合法：${userAgentValidation.error}`);
      }
      if (!String(ai.modelType || '').trim()) {
        errors.push('AI 主对话模型不能为空。');
      }
      if (patch.ai.timeout !== undefined && Number(patch.ai.timeout) <= 0) {
        errors.push('AI 主对话超时时间必须是正数。');
      }
    }
    if (patch.ai && aiFallback.enabled === true) {
      if (!String(aiFallback.baseApi || '').trim()) {
        warnings.push('AI 主对话备用 API 已开启，但未填写备用 API 地址。');
      } else if (!isHttpUrl(aiFallback.baseApi)) {
        warnings.push('AI 主对话备用 API 地址不是标准 http(s) URL。');
      } else if (sameEndpoint(ai.baseApi, aiFallback.baseApi)) {
        warnings.push('AI 主对话备用 API 与主 API 地址相同，主接口故障时可能无法真正兜底。');
      }
      if (!hasConfiguredSecret(aiFallback.apiKey)) {
        warnings.push('AI 主对话备用 API 已开启，但未配置备用 API Key。');
      }
      if (!String(aiFallback.modelType || '').trim()) {
        warnings.push('AI 主对话备用 API 已开启，但未填写备用文本模型。');
      }
      if (aiFallback.autoSwitchEnabled !== false && !String(aiFallback.baseApi || '').trim()) {
        warnings.push('AI 主对话备用自动切换已开启，但备用地址不完整，触发后无法切换。');
      }
    }

    const imageRuntime = resolveImageRuntimeConfig(ai);
    if (patch.ai?.imageConfig && imageConfig.enabled !== false) {
      const imageMode = imageRuntime.primary.imageMode;
      const imageSize = String(imageConfig.size || '').trim();
      if (isArkAgentPlanImageMode(imageMode)) {
        validateArkAgentPlanImageFields(imageConfig, '火山 Agent Plan', errors);
      } else if (isSenseNovaImageMode(imageMode) && /^3K$/i.test(imageSize)) {
        errors.push('3K 是火山 Agent Plan 专用尺寸，SenseNova 只支持 2K、4K 或具体宽高。');
      } else if (!isSdWebUiImageMode(imageMode) && !isSenseNovaImageMode(imageMode) && /^[234]K$/i.test(imageSize)) {
        errors.push('2K、3K、4K 是火山 Agent Plan 专用尺寸，请切换 Agent Plan 模式或选择具体宽高。');
      }
      if (imageMode === 'jimeng') {
        if (!String(imageConfig.jimengApiUrl || '').trim()) {
          warnings.push('图像生成已启用即梦模式，但未填写即梦 API 地址。');
        } else if (!isHttpUrl(imageConfig.jimengApiUrl)) {
          warnings.push('即梦 API 地址不是标准 http(s) URL。');
        }
      } else if (isSdWebUiImageMode(imageMode)) {
        validateSdWebUiFields({ ...imageRuntime.primary.sdWebUi, ...patch.ai.imageConfig.sdWebUi, baseApi: imageRuntime.primary.baseApi }, 'SD WebUI', errors, warnings);
      } else {
        const imageBaseApi = imageRuntime.primary.baseApi;
        if (!imageBaseApi) {
          warnings.push('图像生成已启用，但未填写图像 API 地址，将回退主对话地址或导致不可用。');
        } else if (!isHttpUrl(imageBaseApi)) {
          warnings.push('图像生成 API 地址不是标准 http(s) URL。');
        }
        if (!hasConfiguredSecret(imageRuntime.primary.apiKey)) {
          warnings.push('图像生成未配置独立或主 API Key，可能无法生成图片。');
        }
        if (!String(imageConfig.model || '').trim()) {
          warnings.push('图像生成已启用，但未填写模型名称。');
        }
        if (isArkAgentPlanImageMode(imageMode) && !/\/api\/plan\/v3(?:\/|$)/i.test(imageBaseApi)) {
          warnings.push('火山 Agent Plan 地址通常应以 /api/plan/v3 结尾。');
        }
      }
      if (imageFallback.enabled === true) {
        const fallbackImageMode = imageRuntime.fallbackCandidate.imageMode;
        if (fallbackImageMode === 'jimeng') {
          if (!String(imageFallback.jimengApiUrl || '').trim()) {
            warnings.push('图像生成备用 API 已开启即梦模式，但未填写备用即梦 API 地址。');
          } else if (!isHttpUrl(imageFallback.jimengApiUrl)) {
            warnings.push('图像生成备用即梦 API 地址不是标准 http(s) URL。');
          }
        } else if (isSdWebUiImageMode(fallbackImageMode)) {
          validateSdWebUiFields({ ...imageRuntime.fallbackCandidate.sdWebUi, ...patch.ai.imageConfig.fallbackApi?.sdWebUi, baseApi: imageRuntime.fallbackCandidate.baseApi }, '备用 SD WebUI', errors, warnings);
          const primarySdUrl = isSdWebUiImageMode(imageMode) ? imageConfig.sdWebUi?.baseApi : imageConfig.baseApi;
          if (sameEndpoint(primarySdUrl, imageFallback.sdWebUi?.baseApi)) {
            warnings.push('备用 SD WebUI 与主图像接口地址相同，生图故障时可能无法真正兜底。');
          }
        } else {
          if (!String(imageFallback.baseApi || '').trim()) {
            warnings.push('图像生成备用 API 已开启，但未填写备用 API 地址。');
          } else if (!isHttpUrl(imageFallback.baseApi)) {
            warnings.push('图像生成备用 API 地址不是标准 http(s) URL。');
          } else if (sameEndpoint(imageConfig.baseApi || ai.baseApi, imageFallback.baseApi)) {
            warnings.push('图像生成备用 API 与主图像 API 地址相同，生图故障时可能无法真正兜底。');
          }
          if (!String(imageFallback.model || '').trim()) {
            warnings.push('图像生成备用 API 已开启，但未填写备用图像模型。');
          }
          if (isArkAgentPlanImageMode(fallbackImageMode) && !/\/api\/plan\/v3(?:\/|$)/i.test(String(imageFallback.baseApi || ''))) {
            warnings.push('备用火山 Agent Plan 地址通常应以 /api/plan/v3 结尾。');
          }
          if (isArkAgentPlanImageMode(fallbackImageMode)) {
            validateArkAgentPlanImageFields(imageFallback, '备用火山 Agent Plan', errors);
          } else if (isSenseNovaImageMode(fallbackImageMode) && /^3K$/i.test(String(imageFallback.size || '').trim())) {
            errors.push('备用 SenseNova 不支持 3K 尺寸，只支持 2K、4K 或具体宽高。');
          } else if (!isSenseNovaImageMode(fallbackImageMode) && /^[234]K$/i.test(String(imageFallback.size || '').trim())) {
            errors.push('备用图像的 2K、3K、4K 尺寸仅适用于火山 Agent Plan。');
          }
        }
        if (!isSdWebUiImageMode(fallbackImageMode)
          && !hasConfiguredSecret(imageFallback.apiKey)) {
          warnings.push('图像生成备用 API 已开启，但未配置备用 API Key。');
        }
      }
    }

    if (patch.imageMonitor && imageMonitor.enabled === true) {
      if (allConfigs.config?.imageMonitor !== true) {
        warnings.push('图片监控自身开关已开启，但主配置 config.imageMonitor 未开启，运行时仍不会监控；请在插件设置中同时开启。');
      }
      if (!String(imageMonitor.apiBase || '').trim()) {
        warnings.push('图片监控已启用，但未填写识别 API 地址。');
      } else if (!isHttpUrl(imageMonitor.apiBase)) {
        warnings.push('图片监控 API 地址不是标准 http(s) URL。');
      }
      if (!hasConfiguredSecret(imageMonitor.apiKey)) {
        warnings.push('图片监控已启用，但未配置 API Key。');
      }
      if (!String(imageMonitor.model || '').trim()) {
        warnings.push('图片监控已启用，但未填写模型名称。');
      }
      if (imageMonitorFallback.enabled === true) {
        if (!String(imageMonitorFallback.apiBase || '').trim()) {
          warnings.push('图片监控备用 API 已开启，但未填写备用识别 API 地址。');
        } else if (!isHttpUrl(imageMonitorFallback.apiBase)) {
          warnings.push('图片监控备用 API 地址不是标准 http(s) URL。');
        } else if (sameEndpoint(imageMonitor.apiBase, imageMonitorFallback.apiBase)) {
          warnings.push('图片监控备用 API 与主识别 API 地址相同，主接口故障时可能无法真正兜底。');
        }
        if (!hasConfiguredSecret(imageMonitorFallback.apiKey)) {
          warnings.push('图片监控备用 API 已开启，但未配置备用 API Key。');
        }
        if (!String(imageMonitorFallback.model || '').trim()) {
          warnings.push('图片监控备用 API 已开启，但未填写备用模型名称。');
        }
      }
      const rawDuplicateWindowValue = patch.imageMonitor.duplicateWindowMs;
      const duplicateWindowProvided = rawDuplicateWindowValue !== undefined
        && rawDuplicateWindowValue !== null
        && typeof rawDuplicateWindowValue !== 'boolean'
        && String(rawDuplicateWindowValue).trim() !== '';
      const rawDuplicateWindowMs = Number(rawDuplicateWindowValue);
      if (duplicateWindowProvided
        && (!Number.isFinite(rawDuplicateWindowMs) || rawDuplicateWindowMs < 0 || rawDuplicateWindowMs > 3600000)) {
        errors.push('图片监控去重时间窗必须在 0-3600000 毫秒之间（0 表示不去重）。');
      }
    }

    const searchPatch = patch.coreConfig?.tools?.search;
    if (searchPatch && search.enabled === true) {
      const searchMaxResults = Number(searchPatch.maxResults ?? search.maxResults ?? 5);
      if (!Number.isFinite(searchMaxResults) || searchMaxResults < 1 || searchMaxResults > 50) {
        errors.push('搜索结果条数必须在 1-50 之间。');
      }
      if (search.apiMode === 'deepseek') {
        if (!hasConfiguredSecret(searchDeepseek.apiKey)) {
          warnings.push('DeepSeek 工具模式已启用，但未配置 API Key。');
        }
      } else {
        if (!String(search.apiUrl || '').trim()) {
          warnings.push('搜索工具已启用，但搜索 API 地址为空。');
        } else if (!isHttpUrl(search.apiUrl)) {
          warnings.push('搜索工具 API 地址不是标准 http(s) URL。');
        }
        if (!String(search.markdownApiUrl || '').trim()) {
          warnings.push('搜索工具已启用，但 Markdown API 地址为空。');
        } else if (!isHttpUrl(search.markdownApiUrl)) {
          warnings.push('搜索工具 Markdown API 地址不是标准 http(s) URL。');
        }
        if (String(search.markdownApiUrl || '').trim() && !String(search.markdownStatusUrl || '').trim()) {
          warnings.push('搜索工具填写了 Markdown 提交地址，但未填写状态查询地址，网页读取可能无法完成。');
        }
        if (String(search.markdownStatusUrl || '').trim() && !isHttpUrl(search.markdownStatusUrl)) {
          warnings.push('搜索工具状态地址不是标准 http(s) URL。');
        }
        if (searchFallback.enabled === true) {
          if (!String(searchFallback.apiUrl || '').trim()) {
            warnings.push('搜索工具备用 API 已开启，但未填写备用搜索 API 地址。');
          } else if (!isHttpUrl(searchFallback.apiUrl)) {
            warnings.push('搜索工具备用搜索 API 地址不是标准 http(s) URL。');
          } else if (sameEndpoint(search.apiUrl, searchFallback.apiUrl)) {
            warnings.push('搜索工具备用搜索 API 与主搜索 API 地址相同，搜索故障时可能无法真正兜底。');
          }
          if (!String(searchFallback.markdownApiUrl || '').trim()) {
            warnings.push('搜索工具备用 API 已开启，但未填写备用网页读取提交地址。');
          } else if (!isHttpUrl(searchFallback.markdownApiUrl)) {
            warnings.push('搜索工具备用网页读取提交地址不是标准 http(s) URL。');
          } else if (sameEndpoint(search.markdownApiUrl, searchFallback.markdownApiUrl)) {
            warnings.push('搜索工具备用网页读取提交地址与主地址相同，网页读取故障时可能无法真正兜底。');
          }
          if (String(searchFallback.markdownApiUrl || '').trim() && !String(searchFallback.markdownStatusUrl || '').trim()) {
            warnings.push('搜索工具备用网页读取已填写提交地址，但缺少备用状态查询地址。');
          }
          if (String(searchFallback.markdownStatusUrl || '').trim() && !isHttpUrl(searchFallback.markdownStatusUrl)) {
            warnings.push('搜索工具备用状态地址不是标准 http(s) URL。');
          }
        }
      }
    }
    if (searchPatch && searchOpenReach.enabled === true) {
      if (!String(searchOpenReach.baseUrl || '').trim()) {
        warnings.push('OpenReach 公共服务已开启，但服务地址为空。');
      } else if (!isHttpUrl(searchOpenReach.baseUrl)) {
        warnings.push('OpenReach 服务地址不是标准 http(s) URL。');
      }
    }

    if (patch.ai?.memeConfig && memeFallback.enabled === true) {
      if (!String(memeFallback.apiBase || '').trim()) {
        warnings.push('表情包备用 API 已开启，但未填写备用表情包 API 地址。');
      } else if (!isHttpUrl(memeFallback.apiBase)) {
        warnings.push('表情包备用 API 地址不是标准 http(s) URL。');
      } else if (sameEndpoint(memeConfig.apiBase, memeFallback.apiBase)) {
        warnings.push('表情包备用 API 与主表情包 API 地址相同，远程服务故障时可能无法真正兜底。');
      }
    }

    addChange(changes, 'AI 主对话 API 地址', currentAi.baseApi, ai.baseApi);
    addChange(changes, 'AI 主对话 User-Agent', currentAi.userAgent, normalizeAiUserAgent(ai.userAgent || ''));
    addChange(changes, 'AI 主对话接入协议', normalizeAiProtocolValue(currentAi.apiProtocol), normalizeAiProtocolValue(ai.apiProtocol));
    addChange(changes, 'AI 主对话思考等级', reasoningEffortLabel(currentAi.reasoningEffort), reasoningEffortLabel(ai.reasoningEffort));
    addChange(changes, 'AI 主对话模型', currentAi.modelType, ai.modelType);
    addChange(changes, '工作模型', currentAi.workingModel, ai.workingModel);
    addChange(changes, '多模态模型', currentAi.multimodalModel, ai.multimodalModel);
    addChange(changes, 'AI 超时时间', currentAi.timeout, ai.timeout);
    addSecretChange(changes, 'AI 主对话 API Key', currentAi.apiKey, patch.ai, 'apiKey');
    addChange(changes, 'AI 主对话备用 API 开关', currentAiFallback.enabled === true, aiFallback.enabled === true);
    addChange(changes, 'AI 主对话备用 API 地址', currentAiFallback.baseApi, aiFallback.baseApi);
    addChange(changes, 'AI 主对话备用接入协议', normalizeFallbackApiProtocolValue(currentAiFallback.apiProtocol) || '跟随主接口', normalizeFallbackApiProtocolValue(aiFallback.apiProtocol) || '跟随主接口');
    addChange(changes, 'AI 主对话备用文本模型', currentAiFallback.modelType, aiFallback.modelType);
    addChange(changes, 'AI 主对话备用工作模型', currentAiFallback.workingModel, aiFallback.workingModel);
    addChange(changes, 'AI 主对话备用多模态模型', currentAiFallback.multimodalModel, aiFallback.multimodalModel);
    addChange(changes, 'AI 主对话备用自动切换', currentAiFallback.autoSwitchEnabled !== false, aiFallback.autoSwitchEnabled !== false);
    addChange(changes, 'AI 主对话备用失败阈值', normalizeFallbackAutoSwitch(currentAiFallback).failureThreshold, normalizeFallbackAutoSwitch(aiFallback).failureThreshold);
    addChange(changes, 'AI 主对话备用冷却时间', normalizeFallbackAutoSwitch(currentAiFallback).cooldownMs, normalizeFallbackAutoSwitch(aiFallback).cooldownMs);
    addSecretChange(changes, 'AI 主对话备用 API Key', currentAiFallback.apiKey, patch.ai?.fallbackApi, 'apiKey');
    addChange(changes, '图像生成开关', currentImageConfig.enabled !== false, imageConfig.enabled !== false);
    addChange(changes, '图像生成模式', currentImageConfig.imageMode, imageConfig.imageMode);
    addChange(changes, '图像生成模型', currentImageConfig.model, imageConfig.model);
    addChange(changes, '图像 API 地址', currentImageConfig.baseApi, imageConfig.baseApi);
    addChange(changes, '即梦 API 地址', currentImageConfig.jimengApiUrl, imageConfig.jimengApiUrl);
    addChange(changes, '图像尺寸', currentImageConfig.size, imageConfig.size);
    addChange(changes, '图像响应格式', currentImageConfig.responseFormat, imageConfig.responseFormat);
    addChange(changes, 'Agent Plan 输出格式', currentImageConfig.outputFormat, imageConfig.outputFormat);
    addChange(changes, 'Agent Plan 水印', currentImageConfig.watermark === true, imageConfig.watermark === true);
    addChange(changes, 'Agent Plan 联网搜索', currentImageConfig.webSearch === true, imageConfig.webSearch === true);
    addChange(changes, 'SD WebUI 地址', currentImageConfig.sdWebUi?.baseApi, imageConfig.sdWebUi?.baseApi);
    addChange(changes, 'SD WebUI 模型', currentImageConfig.sdWebUi?.model, imageConfig.sdWebUi?.model);
    addChange(changes, 'SD WebUI 采样器', currentImageConfig.sdWebUi?.samplerName, imageConfig.sdWebUi?.samplerName);
    addChange(changes, 'SD WebUI 调度器', currentImageConfig.sdWebUi?.scheduler, imageConfig.sdWebUi?.scheduler);
    addChange(changes, 'SD WebUI 采样步数', currentImageConfig.sdWebUi?.steps, imageConfig.sdWebUi?.steps);
    addChange(changes, 'SD WebUI CFG', currentImageConfig.sdWebUi?.cfgScale, imageConfig.sdWebUi?.cfgScale);
    addChange(changes, 'SD WebUI 图片宽度', currentImageConfig.sdWebUi?.width, imageConfig.sdWebUi?.width);
    addChange(changes, 'SD WebUI 图片高度', currentImageConfig.sdWebUi?.height, imageConfig.sdWebUi?.height);
    addChange(changes, 'SD WebUI 随机种子', currentImageConfig.sdWebUi?.seed, imageConfig.sdWebUi?.seed);
    addChange(changes, 'SD WebUI 重绘强度', currentImageConfig.sdWebUi?.denoisingStrength, imageConfig.sdWebUi?.denoisingStrength);
    addSecretChange(changes, 'SD WebUI 认证密码', currentImageConfig.sdWebUi?.password, patch.ai?.imageConfig?.sdWebUi, 'password');
    addSecretChange(changes, '图像生成 API Key', currentImageConfig.apiKey, patch.ai?.imageConfig, 'apiKey');
    addChange(changes, '图像生成备用 API 开关', currentImageFallback.enabled === true, imageFallback.enabled === true);
    addChange(changes, '图像生成备用模式', currentImageFallback.imageMode, imageFallback.imageMode);
    addChange(changes, '图像生成备用模型', currentImageFallback.model, imageFallback.model);
    addChange(changes, '图像生成备用 API 地址', currentImageFallback.baseApi, imageFallback.baseApi);
    addChange(changes, '图像生成备用即梦 API 地址', currentImageFallback.jimengApiUrl, imageFallback.jimengApiUrl);
    addChange(changes, '图像生成备用尺寸', currentImageFallback.size, imageFallback.size);
    addChange(changes, '图像生成备用响应格式', currentImageFallback.responseFormat, imageFallback.responseFormat);
    addChange(changes, '备用 Agent Plan 输出格式', currentImageFallback.outputFormat, imageFallback.outputFormat);
    addChange(changes, '备用 Agent Plan 水印', currentImageFallback.watermark === true, imageFallback.watermark === true);
    addChange(changes, '备用 Agent Plan 联网搜索', currentImageFallback.webSearch === true, imageFallback.webSearch === true);
    addChange(changes, '备用 SD WebUI 地址', currentImageFallback.sdWebUi?.baseApi, imageFallback.sdWebUi?.baseApi);
    addChange(changes, '备用 SD WebUI 模型', currentImageFallback.sdWebUi?.model, imageFallback.sdWebUi?.model);
    addChange(changes, '备用 SD WebUI 采样器', currentImageFallback.sdWebUi?.samplerName, imageFallback.sdWebUi?.samplerName);
    addChange(changes, '备用 SD WebUI 采样步数', currentImageFallback.sdWebUi?.steps, imageFallback.sdWebUi?.steps);
    addSecretChange(changes, '备用 SD WebUI 认证密码', currentImageFallback.sdWebUi?.password, patch.ai?.imageConfig?.fallbackApi?.sdWebUi, 'password');
    addChange(changes, '图像生成备用自动切换', currentImageFallback.autoSwitchEnabled !== false, imageFallback.autoSwitchEnabled !== false);
    addChange(changes, '图像生成备用失败阈值', normalizeFallbackAutoSwitch(currentImageFallback).failureThreshold, normalizeFallbackAutoSwitch(imageFallback).failureThreshold);
    addChange(changes, '图像生成备用冷却时间', normalizeFallbackAutoSwitch(currentImageFallback).cooldownMs, normalizeFallbackAutoSwitch(imageFallback).cooldownMs);
    addSecretChange(changes, '图像生成备用 API Key', currentImageFallback.apiKey, patch.ai?.imageConfig?.fallbackApi, 'apiKey');
    addChange(changes, '表情本地目录', currentAi.memeConfig?.localBaseDir, memeConfig.localBaseDir);
    addChange(changes, '表情包备用 API 开关', currentMemeFallback.enabled === true, memeFallback.enabled === true);
    addChange(changes, '表情包备用 API 地址', currentMemeFallback.apiBase, memeFallback.apiBase);
    addChange(changes, '表情包备用自动切换', currentMemeFallback.autoSwitchEnabled !== false, memeFallback.autoSwitchEnabled !== false);
    addChange(changes, '表情包备用失败阈值', normalizeFallbackAutoSwitch(currentMemeFallback).failureThreshold, normalizeFallbackAutoSwitch(memeFallback).failureThreshold);
    addChange(changes, '表情包备用冷却时间', normalizeFallbackAutoSwitch(currentMemeFallback).cooldownMs, normalizeFallbackAutoSwitch(memeFallback).cooldownMs);
    addChange(changes, '图片监控开关', currentImageMonitor.enabled === true, imageMonitor.enabled === true);
    addChange(changes, '图片本地入库总开关', currentImageMonitor.storageEnabled === true, imageMonitor.storageEnabled === true);
    addChange(changes, '图片监控 API 地址', currentImageMonitor.apiBase, imageMonitor.apiBase);
    addChange(changes, '图片监控模型', currentImageMonitor.model, imageMonitor.model);
    const monitorChanges = {
      saveReviewImages: '图片监控审核图入库', saveMemeImages: '图片监控表情图入库',
      saveMemeCharacters: '图片监控入库角色', saveMemeKeywords: '图片监控入库关键词',
      analysisTimeoutMs: '图片监控识别超时', fallbackReply: '图片监控失败回复', fallbackTimeoutReply: '图片监控超时回复',
      violationAction: '图片监控处置策略', riskThreshold: '图片监控风险阈值', monitorQuotedImages: '图片监控引用图片',
      allowedGroups: '图片监控群白名单', blockedGroups: '图片监控群黑名单', maxImagesPerMessage: '图片监控单条张数',
      duplicateWindowMs: '图片监控去重窗口', temperature: '图片监控识别温度', prompt: '图片监控识别提示词',
    };
    for (const [key, label] of Object.entries(monitorChanges)) {
      if (patch.imageMonitor?.[key] !== undefined) addChange(changes, label, currentImageMonitor[key], imageMonitor[key]);
    }
    addSecretChange(changes, '图片监控 API Key', currentImageMonitor.apiKey, patch.imageMonitor, 'apiKey');
    addChange(changes, '图片监控备用 API 开关', currentImageMonitorFallback.enabled === true, imageMonitorFallback.enabled === true);
    addChange(changes, '图片监控备用 API 地址', currentImageMonitorFallback.apiBase, imageMonitorFallback.apiBase);
    addChange(changes, '图片监控备用模型', currentImageMonitorFallback.model, imageMonitorFallback.model);
    addChange(changes, '图片监控备用自动切换', currentImageMonitorFallback.autoSwitchEnabled !== false, imageMonitorFallback.autoSwitchEnabled !== false);
    addChange(changes, '图片监控备用失败阈值', normalizeFallbackAutoSwitch(currentImageMonitorFallback).failureThreshold, normalizeFallbackAutoSwitch(imageMonitorFallback).failureThreshold);
    addChange(changes, '图片监控备用冷却时间', normalizeFallbackAutoSwitch(currentImageMonitorFallback).cooldownMs, normalizeFallbackAutoSwitch(imageMonitorFallback).cooldownMs);
    addSecretChange(changes, '图片监控备用 API Key', currentImageMonitorFallback.apiKey, patch.imageMonitor?.fallbackApi, 'apiKey');
    addChange(changes, '搜索工具开关', currentSearch.enabled === true, search.enabled === true);
    addChange(changes, '搜索接口模式', currentSearch.apiMode === 'deepseek' ? 'deepseek' : 'default', search.apiMode === 'deepseek' ? 'deepseek' : 'default');
    addChange(changes, '搜索默认条数', normalizePositiveNumber(currentSearch.maxResults, 5), normalizePositiveNumber(search.maxResults, 5));
    addChange(changes, '搜索默认读取正文', currentSearch.fetchFull === true, search.fetchFull === true);
    addChange(changes, 'DeepSeek 工具 Base URL', currentSearchDeepseek.baseUrl, searchDeepseek.baseUrl);
    addSecretChange(changes, 'DeepSeek 工具 API Key', currentSearchDeepseek.apiKey, searchPatch?.deepseek, 'apiKey');
    {
      addChange(changes, '搜索 API', currentSearch.apiUrl, search.apiUrl);
      addChange(changes, '搜索 Markdown API', currentSearch.markdownApiUrl, search.markdownApiUrl);
      addChange(changes, '搜索状态 API', currentSearch.markdownStatusUrl, search.markdownStatusUrl);
      addSecretChange(changes, '搜索工具 API Key', currentSearch.apiKey, searchPatch, 'apiKey');
      addChange(changes, '搜索工具备用 API 开关', currentSearchFallback.enabled === true, searchFallback.enabled === true);
      addChange(changes, '搜索工具备用搜索 API', currentSearchFallback.apiUrl, searchFallback.apiUrl);
      addChange(changes, '搜索工具备用 Markdown API', currentSearchFallback.markdownApiUrl, searchFallback.markdownApiUrl);
      addChange(changes, '搜索工具备用状态 API', currentSearchFallback.markdownStatusUrl, searchFallback.markdownStatusUrl);
      addChange(changes, '搜索工具备用自动切换', currentSearchFallback.autoSwitchEnabled !== false, searchFallback.autoSwitchEnabled !== false);
      addChange(changes, '搜索工具备用失败阈值', normalizeFallbackAutoSwitch(currentSearchFallback).failureThreshold, normalizeFallbackAutoSwitch(searchFallback).failureThreshold);
      addChange(changes, '搜索工具备用冷却时间', normalizeFallbackAutoSwitch(currentSearchFallback).cooldownMs, normalizeFallbackAutoSwitch(searchFallback).cooldownMs);
      addSecretChange(changes, '搜索工具备用 API Key', currentSearchFallback.apiKey, searchPatch?.fallbackApi, 'apiKey');
    }

    return buildApiSettingsPrecheckResult(errors, warnings, changes);
  }

  function buildApiSettingsPrecheckResult(errors, warnings, changes) {
    return {
      success: true,
      ok: errors.length === 0,
      errors,
      warnings,
      changes: changes.slice(0, 30),
      truncatedChanges: changes.length > 30,
      summary: {
        errorCount: errors.length,
        warningCount: warnings.length,
        changeCount: changes.length,
      },
      checkedAt: new Date().toISOString(),
    };
  }

  // preserveApiKey/apiKeyConfigured 只是前端提示字段，绝不能写进运行时配置。
  function stripClientSecretFlags(value) {
    if (!isPlainObject(value)) return value;
    const {
      clearApiKey: _clearApiKey,
      clearPassword: _clearPassword,
      preserveApiKey: _preserveApiKey,
      apiKeyConfigured: _apiKeyConfigured,
      preservePassword: _preservePassword,
      passwordConfigured: _passwordConfigured,
      ...rest
    } = value;
    return rest;
  }

  // 部分客户端（旧缓存前端、脚本）可能只提交少量字段：缺失键沿用当前配置，
  // 显式空串仍按用户清空处理，避免一次不完整 payload 把整节配置写成 undefined。
  function mergeMissingConfigFields(current, incoming) {
    if (!isPlainObject(incoming)) return incoming === undefined ? current : incoming;
    const base = isPlainObject(current) ? { ...current } : {};
    for (const [key, value] of Object.entries(incoming)) {
      if (value === undefined) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (isPlainObject(value) && isPlainObject(base[key])) {
        base[key] = mergeMissingConfigFields(base[key], value);
      } else {
        base[key] = value;
      }
    }
    return base;
  }

  function mergeApiSettingsPayload(payload, allConfigs) {
    if (!isPlainObject(payload)) return {};
    const merged = { ...payload };
    if (Object.prototype.hasOwnProperty.call(payload, 'ai')) {
      merged.ai = isPlainObject(payload.ai)
        ? mergeMissingConfigFields(allConfigs.ai || {}, payload.ai)
        : payload.ai;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'imageMonitor')) {
      merged.imageMonitor = isPlainObject(payload.imageMonitor)
        ? mergeMissingConfigFields(allConfigs.imageMonitor || {}, payload.imageMonitor)
        : payload.imageMonitor;
    }
    const incomingSearch = payload.coreConfig?.tools?.search;
    if (isPlainObject(incomingSearch)) {
      const currentCore = isPlainObject(allConfigs.coreConfig) ? allConfigs.coreConfig : {};
      merged.coreConfig = {
        ...(isPlainObject(payload.coreConfig) ? payload.coreConfig : {}),
        tools: {
          ...(isPlainObject(payload.coreConfig?.tools) ? payload.coreConfig.tools : {}),
          search: mergeMissingConfigFields(currentCore.tools?.search || {}, incomingSearch),
        },
      };
    }
    return merged;
  }

  function apiSettingsError(statusCode, code, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    return error;
  }

  function assertApiSettingsFields(value, fields, label = 'API 配置') {
    if (!isPlainObject(value)) {
      throw apiSettingsError(400, 'API_SETTINGS_INVALID_SECTION', `${label} 必须是对象`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      const field = `${label}.${key}`;
      if (!Object.hasOwn(fields, key)) {
        throw apiSettingsError(400, 'API_SETTINGS_UNKNOWN_FIELD', `${label} 包含不支持的字段`);
      }
      const type = fields[key];
      if (typeof type === 'object') {
        assertApiSettingsFields(item, type, field);
        continue;
      }
      const numeric = (typeof item === 'number' || (typeof item === 'string' && item.trim() !== '')) && Number.isFinite(Number(item));
      const valid = type === 'secret' ? typeof item === 'string'
        : type === 'number' ? numeric
          : type === 'numberOrString' ? numeric || typeof item === 'string'
            : type === 'action' ? typeof item === 'string' || typeof item === 'boolean'
              : type === 'list' ? typeof item === 'string' || (Array.isArray(item) && item.every(entry => typeof entry === 'string' || typeof entry === 'number'))
                : typeof item === type;
      if (!valid) throw apiSettingsError(400, 'API_SETTINGS_INVALID_FIELD', `${field} 的值类型不正确`);
      if (type === 'secret' && /^(?:\*{6}|__configured_secret__)$/i.test(item.trim())) {
        throw apiSettingsError(400, 'API_SETTINGS_MASKED_SECRET', `${field} 不能写入凭据占位符`);
      }
    }
  }

  // 只写实际提交的字段，让归一化器无法改写省略项或补出空的子配置。
  function applyNormalizedPatch(current, normalized, patch) {
    const result = isPlainObject(current) ? { ...current } : {};
    for (const secret of ['apiKey', 'password']) {
      const intent = secretIntent(patch, secret);
      if (intent.kind !== 'preserve') result[secret] = intent.value;
    }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || clientSecretFlags.has(key) || key === 'password' || key === 'apiKey') continue;
      if (isPlainObject(value)) {
        if (Object.keys(value).length > 0) {
          result[key] = applyNormalizedPatch(result[key], normalized?.[key], value);
        }
      } else {
        result[key] = normalized?.[key];
      }
    }
    return result;
  }

  function credentialEndpoint(value) {
    const text = String(value || '').trim();
    try {
      const url = new URL(text);
      url.pathname = url.pathname.replace(/\/+$/, '') || '/';
      url.hash = '';
      return url.href;
    } catch {
      return text;
    }
  }

  function assertCredentialBinding(current, patch, effective) {
    const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
    function check(label, before, submitted, beforeTargets, afterTargets, secret = 'apiKey') {
      if (!hasConfiguredSecret(before?.[secret]) || equal(beforeTargets, afterTargets)) return;
      if (secretIntent(submitted, secret).kind !== 'preserve') return;
      throw apiSettingsError(409, 'API_SETTINGS_CREDENTIAL_ENDPOINT_CHANGED', label + '的凭据目标已变更，请重新填写凭据或明确清空。');
    }
    const ai = current.ai || {};
    const aiPatch = patch.ai || {};
    const nextAi = effective.ai || ai;
    const image = ai.imageConfig || {};
    const nextImage = nextAi.imageConfig || {};
    const beforeRuntime = resolveImageRuntimeConfig(ai);
    const afterRuntime = resolveImageRuntimeConfig(nextAi);
    const monitor = current.imageMonitor || {};
    const nextMonitor = effective.imageMonitor || monitor;
    const search = current.coreConfig?.tools?.search || {};
    const searchPatch = patch.coreConfig?.tools?.search || {};
    const nextSearch = effective.coreConfig?.tools?.search || search;
    const endpoint = credentialEndpoint;
    const mainProtocol = settings => normalizeAiProtocolValue(settings.apiProtocol);
    const fallbackProtocol = settings => normalizeFallbackApiProtocolValue(settings.fallbackApi?.apiProtocol) || mainProtocol(settings);
    // The chat SDK appends its request path to the configured base, including any /v1.
    const chatTarget = settings => endpoint(settings?.baseApi);
    check('AI 主对话接口', ai, aiPatch,
      [mainProtocol(ai), chatTarget(ai)], [mainProtocol(nextAi), chatTarget(nextAi)]);
    check('AI 主对话备用接口', ai.fallbackApi, aiPatch.fallbackApi,
      [fallbackProtocol(ai), chatTarget(ai.fallbackApi)], [fallbackProtocol(nextAi), chatTarget(nextAi.fallbackApi)]);

    function imageTarget(settings) {
      const mode = settings.imageMode;
      if (mode === 'jimeng') return [mode, endpoint(settings.jimengApiUrl)];
      if (isSdWebUiImageMode(mode)) return ['sd-webui', endpoint(settings.baseApi)];
      if (isArkAgentPlanImageMode(mode)) return ['ark-agent-plan', endpoint(buildArkAgentPlanImageUrl(settings.baseApi))];
      if (isSenseNovaImageMode(mode)) return ['sensenova', endpoint(buildSenseNovaImageUrl(settings.baseApi)), endpoint(buildSenseNovaImageUrl(settings.baseApi, 'edit'))];
      return [mode, endpoint(normalizeOpenAiBaseApi(settings.baseApi))];
    }
    const inheritsAi = (stored, runtime) => !stored.apiKey && runtime.imageMode !== 'jimeng' && !isSdWebUiImageMode(runtime.imageMode) && Boolean(runtime.apiKey);
    if (inheritsAi(nextImage, afterRuntime.primary)) {
      const beforeTarget = inheritsAi(image, beforeRuntime.primary)
        ? imageTarget(beforeRuntime.primary)
        : [afterRuntime.primary.imageMode, chatTarget(ai, mainProtocol(ai))];
      check('图像主接口继承 AI 主对话 Key', ai, aiPatch, beforeTarget, imageTarget(afterRuntime.primary));
    }

    function sdTarget(stored, runtime) {
      const sd = isSdWebUiImageMode(runtime.imageMode) ? runtime.sdWebUi : normalizeSdWebUiSettings({ ...runtime, sdWebUi: stored?.sdWebUi });
      return [endpoint(sd.baseApi), sd.username];
    }
    function checkImage(label, before, submitted, after, beforeResolved, afterResolved) {
      check(label, before, submitted, imageTarget(beforeResolved), imageTarget(afterResolved));
      check(label + ' SD WebUI', before?.sdWebUi, submitted?.sdWebUi,
        sdTarget(before, beforeResolved), sdTarget(after, afterResolved), 'password');
    }
    const imagePatch = aiPatch.imageConfig;
    checkImage('图像主接口', image, imagePatch, nextImage, beforeRuntime.primary, afterRuntime.primary);
    checkImage('图像备用接口', image.fallbackApi, imagePatch?.fallbackApi, nextImage.fallbackApi, beforeRuntime.fallbackCandidate, afterRuntime.fallbackCandidate);

    const inheritsSd = (stored, runtime) => isSdWebUiImageMode(runtime.imageMode)
      && stored.fallbackApi?.sdWebUi?.password === undefined && Boolean(runtime.sdWebUi?.password);
    if (inheritsSd(nextImage, afterRuntime.fallbackCandidate)) {
      const beforeTarget = inheritsSd(image, beforeRuntime.fallbackCandidate)
        ? sdTarget(image.fallbackApi, beforeRuntime.fallbackCandidate)
        : sdTarget(image, beforeRuntime.primary);
      check('备用 SD WebUI 继承认证', image.sdWebUi, imagePatch?.sdWebUi,
        beforeTarget, sdTarget(nextImage.fallbackApi, afterRuntime.fallbackCandidate), 'password');
    }

    check('图片监控主接口', monitor, patch.imageMonitor, [endpoint(monitor.apiBase)], [endpoint(nextMonitor.apiBase)]);
    check('图片监控备用接口', monitor.fallbackApi, patch.imageMonitor?.fallbackApi, [endpoint(monitor.fallbackApi?.apiBase)], [endpoint(nextMonitor.fallbackApi?.apiBase)]);
    const searchTargets = settings => [settings?.apiUrl, settings?.markdownApiUrl, settings?.markdownStatusUrl].map(endpoint);
    check('搜索主接口', search, searchPatch, searchTargets(search), searchTargets(nextSearch));
    check('搜索备用接口', search.fallbackApi, searchPatch.fallbackApi, searchTargets(search.fallbackApi), searchTargets(nextSearch.fallbackApi));
    check('DeepSeek 工具接口', search.deepseek, searchPatch.deepseek, [endpoint(search.deepseek?.baseUrl)], [endpoint(nextSearch.deepseek?.baseUrl)]);
  }

  function prepareApiSettingsPatch(payload, allConfigs) {
    assertApiSettingsFields(payload, apiSettingsFields);
    const merged = mergeApiSettingsPayload(payload, allConfigs);
    if (merged.coreConfig?.tools?.search) {
      const searchErrors = collectSearchConsistencyErrors(merged.coreConfig.tools.search, allConfigs.coreConfig?.tools?.search);
      if (searchErrors.length) throw apiSettingsError(400, 'API_SETTINGS_SEARCH_INVALID', searchErrors.join('；'));
    }
    return merged;
  }

  function buildApiSettingsConfigSnapshot(patch = {}, allConfigs = getAllConfigs() || {}, payload = prepareApiSettingsPatch(patch, allConfigs)) {
    const nextConfigs = {
      ...allConfigs,
    };

    if (payload.ai) {
      const currentAi = allConfigs.ai || {};
      const nextAi = {
        ...currentAi,
        ...stripClientSecretFlags(payload.ai),
        baseApi: payload.ai.baseApi,
        userAgent: normalizeAiUserAgent(payload.ai.userAgent || ''),
        apiProtocol: normalizeAiProtocolValue(payload.ai.apiProtocol),
        reasoningEffort: normalizeReasoningEffort(payload.ai.reasoningEffort ?? currentAi.reasoningEffort),
        modelType: payload.ai.modelType,
        workingModel: payload.ai.workingModel,
        multimodalModel: payload.ai.multimodalModel,
        timeout: Math.max(1, normalizePositiveNumber(payload.ai.timeout, normalizePositiveNumber(currentAi.timeout, 60000))),
      };
      // 即使客户端误带这两个字段，也不能落盘。
      delete nextAi.preserveApiKey;
      delete nextAi.apiKeyConfigured;

      if (payload.ai.fallbackApi) {
        nextAi.fallbackApi = {
          ...(currentAi.fallbackApi || {}),
          enabled: payload.ai.fallbackApi.enabled === true,
          baseApi: String(payload.ai.fallbackApi.baseApi || ''),
          apiProtocol: normalizeFallbackApiProtocolValue(payload.ai.fallbackApi.apiProtocol),
          modelType: String(payload.ai.fallbackApi.modelType || ''),
          workingModel: String(payload.ai.fallbackApi.workingModel || ''),
          multimodalModel: String(payload.ai.fallbackApi.multimodalModel || ''),
          ...normalizeFallbackAutoSwitch(payload.ai.fallbackApi, currentAi.fallbackApi || {}),
        };
      }

      if (payload.ai.imageConfig) {
        nextAi.imageConfig = {
          ...currentAi.imageConfig,
          ...stripClientSecretFlags(payload.ai.imageConfig),
          webSearch: payload.ai.imageConfig.webSearch === true,
        };
        delete nextAi.imageConfig.preserveApiKey;
        delete nextAi.imageConfig.apiKeyConfigured;
        if (payload.ai.imageConfig.sdWebUi) {
          nextAi.imageConfig.sdWebUi = {
            ...(currentAi.imageConfig?.sdWebUi || {}),
            ...normalizeSdWebUiConsoleConfig(payload.ai.imageConfig.sdWebUi),

          };
        }
        if (payload.ai.imageConfig.fallbackApi) {
          nextAi.imageConfig.fallbackApi = {
            ...(currentAi.imageConfig?.fallbackApi || {}),
            enabled: payload.ai.imageConfig.fallbackApi.enabled === true,
            imageMode: String(payload.ai.imageConfig.fallbackApi.imageMode || payload.ai.imageConfig.imageMode || 'openai'),
            model: String(payload.ai.imageConfig.fallbackApi.model || ''),
            baseApi: String(payload.ai.imageConfig.fallbackApi.baseApi || ''),
            jimengApiUrl: String(payload.ai.imageConfig.fallbackApi.jimengApiUrl || ''),

            size: String(payload.ai.imageConfig.fallbackApi.size || ''),
            responseFormat: String(payload.ai.imageConfig.fallbackApi.responseFormat || ''),
            outputFormat: String(payload.ai.imageConfig.fallbackApi.outputFormat || ''),
            watermark: payload.ai.imageConfig.fallbackApi.watermark === true,
            webSearch: payload.ai.imageConfig.fallbackApi.webSearch === true,
            sdWebUi: {
              ...(currentAi.imageConfig?.fallbackApi?.sdWebUi || {}),
              ...normalizeSdWebUiConsoleConfig(payload.ai.imageConfig.fallbackApi.sdWebUi || {}),

            },
            ...normalizeFallbackAutoSwitch(payload.ai.imageConfig.fallbackApi, currentAi.imageConfig?.fallbackApi || {}),
          };
        }
      }

      if (payload.ai.memeConfig) {
        nextAi.memeConfig = {
          ...currentAi.memeConfig,
          ...stripClientSecretFlags(payload.ai.memeConfig),
          localEnabled: payload.ai.memeConfig.localEnabled !== false,
          preferLocal: payload.ai.memeConfig.preferLocal === true,
          localBaseDir: normalizeMemeLocalBaseDir(payload.ai.memeConfig.localBaseDir),
        };
        if (payload.ai.memeConfig.fallbackApi) {
          nextAi.memeConfig.fallbackApi = {
            ...(currentAi.memeConfig?.fallbackApi || {}),
            enabled: payload.ai.memeConfig.fallbackApi.enabled === true,
            apiBase: String(payload.ai.memeConfig.fallbackApi.apiBase || ''),
            ...normalizeFallbackAutoSwitch(payload.ai.memeConfig.fallbackApi, currentAi.memeConfig?.fallbackApi || {}),
          };
        }
      }

      nextConfigs.ai = nextAi;
    }

    if (payload.imageMonitor) {
      const currentImageMonitor = allConfigs.imageMonitor || {};
      const nextImageMonitor = {
        ...currentImageMonitor,
        enabled: payload.imageMonitor.enabled,
        storageEnabled: payload.imageMonitor.storageEnabled === true,
        apiBase: payload.imageMonitor.apiBase,
        model: payload.imageMonitor.model,
        saveReviewImages: payload.imageMonitor.saveReviewImages !== false,
        saveMemeImages: payload.imageMonitor.saveMemeImages === true,
        saveMemeCharacters: normalizeStringList(payload.imageMonitor.saveMemeCharacters),
        saveMemeKeywords: normalizeStringList(payload.imageMonitor.saveMemeKeywords),
        analysisTimeoutMs: clampConfigNumber(payload.imageMonitor.analysisTimeoutMs, normalizePositiveNumber(currentImageMonitor.analysisTimeoutMs, 30000), 1000, 300000),
        fallbackReply: String(payload.imageMonitor.fallbackReply || ''),
        fallbackTimeoutReply: String(payload.imageMonitor.fallbackTimeoutReply || ''),
        violationAction: normalizeImageMonitorViolationAction(payload.imageMonitor.violationAction, currentImageMonitor.violationAction),
        riskThreshold: normalizeImageMonitorRiskThreshold(payload.imageMonitor.riskThreshold, normalizeImageMonitorRiskThreshold(currentImageMonitor.riskThreshold, 'high')),
        // 与运行时默认一致：字段缺失视为监控引用图片；显式 false 才关闭
        monitorQuotedImages: payload.imageMonitor.monitorQuotedImages === undefined
          ? currentImageMonitor.monitorQuotedImages !== false
          : payload.imageMonitor.monitorQuotedImages === true,
        allowedGroups: normalizeStringList(payload.imageMonitor.allowedGroups),
        blockedGroups: normalizeStringList(payload.imageMonitor.blockedGroups),
        maxImagesPerMessage: clampConfigNumber(payload.imageMonitor.maxImagesPerMessage, normalizePositiveNumber(currentImageMonitor.maxImagesPerMessage, 3), 1, 10),
        duplicateWindowMs: normalizeDuplicateWindowMs(
          payload.imageMonitor.duplicateWindowMs,
          normalizeDuplicateWindowMs(currentImageMonitor.duplicateWindowMs, 300000),
        ),
        temperature: normalizeImageMonitorTemperature(payload.imageMonitor.temperature, normalizeImageMonitorTemperature(currentImageMonitor.temperature, 0.2)),
        prompt: String(payload.imageMonitor.prompt ?? currentImageMonitor.prompt ?? ''),
      };
      if (payload.imageMonitor.fallbackApi) {
        nextImageMonitor.fallbackApi = {
          ...(currentImageMonitor.fallbackApi || {}),
          enabled: payload.imageMonitor.fallbackApi.enabled === true,
          apiBase: String(payload.imageMonitor.fallbackApi.apiBase || ''),
          model: String(payload.imageMonitor.fallbackApi.model || ''),
          ...normalizeFallbackAutoSwitch(payload.imageMonitor.fallbackApi, currentImageMonitor.fallbackApi || {}),
        };
      }
      nextConfigs.imageMonitor = nextImageMonitor;
    }

    if (payload.coreConfig?.tools?.search) {
      const currentCore = allConfigs.coreConfig || {};
      const nextCore = {
        ...currentCore,
        tools: {
          ...(currentCore.tools || {}),
          search: {
            ...(currentCore.tools?.search || {}),
            enabled: payload.coreConfig.tools.search.enabled,
            apiMode: payload.coreConfig.tools.search.apiMode === 'deepseek'
              ? 'deepseek'
              : payload.coreConfig.tools.search.apiMode === 'default'
                ? 'default'
                : (currentCore.tools?.search?.apiMode === 'deepseek' ? 'deepseek' : 'default'),
            deepseek: payload.coreConfig.tools.search.deepseek ? {
              ...(currentCore.tools?.search?.deepseek || {}),
              baseUrl: String(payload.coreConfig.tools.search.deepseek.baseUrl || '').trim().replace(/\/+$/, ''),

            } : currentCore.tools?.search?.deepseek,
            apiUrl: payload.coreConfig.tools.search.apiUrl,
            markdownApiUrl: payload.coreConfig.tools.search.markdownApiUrl,
            markdownStatusUrl: payload.coreConfig.tools.search.markdownStatusUrl,
            timeoutMs: normalizePositiveNumber(payload.coreConfig.tools.search.timeoutMs, normalizePositiveNumber(currentCore.tools?.search?.timeoutMs, 60000)),
            maxResults: Math.min(Math.max(Math.round(
              Number(payload.coreConfig.tools.search.maxResults)
              || Number(currentCore.tools?.search?.maxResults)
              || 5
            ), 1), 50),
            fetchFull: payload.coreConfig.tools.search.fetchFull === undefined
              ? currentCore.tools?.search?.fetchFull === true
              : payload.coreConfig.tools.search.fetchFull === true,
            fallbackApi: payload.coreConfig.tools.search.fallbackApi ? {
              ...(currentCore.tools?.search?.fallbackApi || {}),
              enabled: payload.coreConfig.tools.search.fallbackApi.enabled === true,
              apiUrl: String(payload.coreConfig.tools.search.fallbackApi.apiUrl || ''),
              markdownApiUrl: String(payload.coreConfig.tools.search.fallbackApi.markdownApiUrl || ''),
              markdownStatusUrl: String(payload.coreConfig.tools.search.fallbackApi.markdownStatusUrl || ''),
              ...normalizeFallbackAutoSwitch(payload.coreConfig.tools.search.fallbackApi, currentCore.tools?.search?.fallbackApi || {}),
            } : currentCore.tools?.search?.fallbackApi,
            openReach: payload.coreConfig.tools.search.openReach ? {
              ...(currentCore.tools?.search?.openReach || {}),
              enabled: payload.coreConfig.tools.search.openReach.enabled === true,
              baseUrl: String(payload.coreConfig.tools.search.openReach.baseUrl || '').trim(),
              searchRegion: String(payload.coreConfig.tools.search.openReach.searchRegion || 'auto').trim() || 'auto',
              timeoutMs: normalizePositiveNumber(payload.coreConfig.tools.search.openReach.timeoutMs, normalizePositiveNumber(currentCore.tools?.search?.openReach?.timeoutMs, 30000)),
            } : currentCore.tools?.search?.openReach,
          },
        },
      };
      nextConfigs.coreConfig = nextCore;
    }

    if (patch.ai) nextConfigs.ai = applyNormalizedPatch(allConfigs.ai, nextConfigs.ai, patch.ai);
    if (patch.imageMonitor) nextConfigs.imageMonitor = applyNormalizedPatch(allConfigs.imageMonitor, nextConfigs.imageMonitor, patch.imageMonitor);
    if (patch.coreConfig?.tools?.search) nextConfigs.coreConfig = applyNormalizedPatch(allConfigs.coreConfig, nextConfigs.coreConfig, patch.coreConfig);
    assertCredentialBinding(allConfigs, patch, nextConfigs);
    return nextConfigs;
  }

  async function saveApiSettings(payload = {}) {
    const plan = current => {
      const nextConfigs = getValidatedApiSettingsSnapshot(payload, current);
      const files = {};
      if (Object.keys(payload.ai || {}).length) files.ai = nextConfigs.ai;
      if (Object.keys(payload.imageMonitor || {}).length) files.imageMonitor = nextConfigs.imageMonitor;
      if (Object.keys(payload.coreConfig?.tools?.search || {}).length) files.coreConfig = nextConfigs.coreConfig;
      return { files, result: nextConfigs };
    };
    if (updateMultipleConfigs) {
      const saved = await updateMultipleConfigs(plan);
      return {
        ...buildApiSettingsPayload(saved.result),
        historyPersisted: saved.historyPersisted !== false,
        historyWarning: saved.historyPersisted === false ? String(saved.historyWarning || '配置历史记录写入失败') : '',
      };
    }
    const previousConfigs = getAllConfigs() || {};
    const { files: filesToWrite } = plan(previousConfigs);
    const rollbackSnapshots = Object.fromEntries(Object.keys(filesToWrite).map(name => [
      name,
      {
        exists: Object.prototype.hasOwnProperty.call(previousConfigs, name),
        value: previousConfigs[name] === undefined ? undefined : JSON.parse(JSON.stringify(previousConfigs[name])),
      },
    ]));

    const writeResults = [];
    const attemptedKeys = [];
    try {
      if (setMultipleConfigs && Object.keys(filesToWrite).length > 0) {
        // legacy 批量接口没有事务快照；失败时无法知道底层写到了哪一步，所有目标键
        // 都必须按保存前内容尝试恢复；原本不存在的键通过 undefined 删除。
        attemptedKeys.push(...Object.keys(filesToWrite));
        writeResults.push(await setMultipleConfigs(filesToWrite));
      } else {
        for (const [name, value] of Object.entries(filesToWrite)) {
          writeResults.push(await setConfig(name, value));
          attemptedKeys.push(name);
        }
      }
    } catch (error) {
      const rolledBackKeys = [];
      const rollbackFailedKeys = [];
      for (const name of [...attemptedKeys].reverse()) {
        try {
          const snapshot = rollbackSnapshots[name];
          const restoreValue = snapshot.exists && snapshot.value !== undefined
            ? JSON.parse(JSON.stringify(snapshot.value))
            : undefined;
          await setConfig(name, restoreValue);
          rolledBackKeys.push(name);
        } catch (rollbackError) {
          rollbackFailedKeys.push(name);
          logger.warn?.(`[crystelf-plugin] API 设置保存失败后回滚 ${name} 失败: ${rollbackError.message}`);
        }
      }
      if (attemptedKeys.length > 0 && error && typeof error === 'object') {
        error.rolledBack = rollbackFailedKeys.length === 0;
        error.rollbackFailedKeys = rollbackFailedKeys;
        if (rolledBackKeys.length) error.message += `；已回滚本次已写入的配置 ${rolledBackKeys.join('、')}`;
        if (rollbackFailedKeys.length) error.message += `；回滚失败，请检查 ${rollbackFailedKeys.join('、')}`;
      }
      throw error;
    }

    // 配置已写入但历史可能落盘失败：把状态带回路由/前端，不能继续显示“完全成功”。
    const failedHistory = writeResults.find(result => result && result.historyPersisted === false);
    return {
      ...buildApiSettingsPayload(),
      historyPersisted: !failedHistory,
      historyWarning: failedHistory ? String(failedHistory.historyWarning || '配置历史记录写入失败') : '',
    };
  }

  async function testApiTargetConnection(target = 'ai-main', role = 'primary', draftPayload = null) {
    const usingDraft = draftPayload !== null && draftPayload !== undefined;
    const savedConfigs = getAllConfigs() || {};
    const allConfigs = usingDraft ? getValidatedApiSettingsSnapshot(draftPayload, savedConfigs) : savedConfigs;
    const normalizedTarget = String(target || 'ai-main').trim();
    const normalizedRole = String(role || 'primary').trim().toLowerCase() === 'fallback' ? 'fallback' : 'primary';
    const aiConfig = allConfigs.ai || {};
    const imageConfig = aiConfig.imageConfig || {};
    const imageMonitorConfig = allConfigs.imageMonitor || {};
    const searchConfig = allConfigs.coreConfig?.tools?.search || {};
    const memeConfig = aiConfig.memeConfig || {};
    const attachConfigSource = result => ({
      ...result,
      configSource: usingDraft ? 'draft' : 'saved',
      configSourceLabel: usingDraft ? '当前页面草稿' : '已保存配置',
    });

    if (normalizedTarget === 'ai-main') {
      const fallback = aiConfig.fallbackApi || {};
      const active = normalizedRole === 'fallback' ? fallback : aiConfig;
      if (normalizedRole === 'fallback' && fallback.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, 'AI 主对话备用 API'), error: 'AI 主对话备用 API 未开启。' });
      }
      return attachConfigSource(await probeOpenAiModels({
        target: normalizedTarget,
        role: normalizedRole,
        label: normalizedRole === 'fallback' ? 'AI 主对话备用 API' : 'AI 主对话 API',
        baseApi: active.baseApi,
        apiKey: active.apiKey,
        model: active.modelType || active.workingModel || aiConfig.modelType || aiConfig.workingModel || '',
        timeoutMs: aiConfig.timeout,
        requestConfig: normalizedRole === 'fallback' ? { ...aiConfig, ...active } : aiConfig,
      }));
    }

    if (normalizedTarget === 'ai-image') {
      if (normalizedRole === 'fallback' && imageConfig.fallbackApi?.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, '图像生成备用 API'), error: '图像生成备用 API 未开启。' });
      }
      const { active } = buildImageRuntimeTestConfig(allConfigs, normalizedRole);
      const imageMode = String(active.imageMode || 'openai').trim();
      if (imageMode === 'jimeng') {
        return attachConfigSource(await probeHttpEndpoint({
          target: normalizedTarget,
          role: normalizedRole,
          label: normalizedRole === 'fallback' ? '备用即梦接口' : '即梦接口',
          url: active.jimengApiUrl,
          timeoutMs: imageConfig.timeout,
        }));
      }
      if (isSdWebUiImageMode(imageMode)) {
        const settings = normalizeSdWebUiSettings(active);
        return attachConfigSource(await probeHttpEndpoint({
          target: normalizedTarget,
          role: normalizedRole,
          label: normalizedRole === 'fallback' ? '备用 SD WebUI' : 'SD WebUI',
          url: buildSdWebUiApiUrl(settings.baseApi, '/sdapi/v1/sd-models'),
          timeoutMs: imageConfig.timeout,
          headers: buildSdWebUiAuthHeaders(settings),
        }));
      }
      if (isArkAgentPlanImageMode(imageMode)) {
        return attachConfigSource(await probeHttpEndpoint({
          target: normalizedTarget,
          role: normalizedRole,
          label: normalizedRole === 'fallback' ? '备用火山 Agent Plan' : '火山 Agent Plan',
          url: buildArkAgentPlanImageUrl(active.baseApi),
          timeoutMs: imageConfig.timeout,
          headers: active.apiKey ? { Authorization: `Bearer ${active.apiKey}` } : {},
        }));
      }
      return attachConfigSource(await probeOpenAiModels({
        target: normalizedTarget,
        role: normalizedRole,
        label: normalizedRole === 'fallback' ? '图像生成备用 API' : '图像生成 API',
        baseApi: active.baseApi,
        apiKey: active.apiKey,
        model: active.model || '',
        timeoutMs: imageConfig.timeout || aiConfig.timeout,
        requestConfig: { ...aiConfig, ...active },
      }));
    }

    if (normalizedTarget === 'image-monitor') {
      const fallback = imageMonitorConfig.fallbackApi || {};
      const active = normalizedRole === 'fallback' ? fallback : imageMonitorConfig;
      if (normalizedRole === 'primary' && imageMonitorConfig.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, '图片监控 API'), error: '图片监控未开启。' });
      }
      if (normalizedRole === 'fallback' && fallback.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, '图片监控备用 API'), error: '图片监控备用 API 未开启。' });
      }
      return attachConfigSource(await probeOpenAiModels({
        target: normalizedTarget,
        role: normalizedRole,
        label: normalizedRole === 'fallback' ? '图片监控备用 API' : '图片监控 API',
        baseApi: active.apiBase,
        apiKey: active.apiKey,
        model: active.model || '',
        timeoutMs: imageMonitorConfig.analysisTimeoutMs || aiConfig.timeout,
        requestConfig: { ...aiConfig, ...active },
        apiKeyOptional: false,
      }));
    }

    if (normalizedTarget === 'search') {
      const fallback = searchConfig.fallbackApi || {};
      const active = normalizedRole === 'fallback' ? fallback : searchConfig;
      if (normalizedRole === 'primary' && searchConfig.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, '搜索工具 API'), error: '搜索工具未开启。' });
      }
      if (normalizedRole === 'fallback' && fallback.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, '搜索工具备用 API'), error: '搜索工具备用 API 未开启。' });
      }
      if (searchConfig.apiMode === 'deepseek') {
        if (normalizedRole === 'fallback') {
          return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, 'DeepSeek 独立工具'), error: 'DeepSeek 模式不使用备用 API。' });
        }
        const baseUrl = String(searchConfig.deepseek?.baseUrl || '').trim().replace(/\/+$/, '');
        if (!baseUrl || !isHttpUrl(baseUrl)) {
          return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, 'DeepSeek 独立工具'), error: 'DeepSeek 工具 Base URL 未配置或不是 http(s) URL。' });
        }
        const apiKey = String(searchConfig.deepseek?.apiKey || '').trim();
        const deepseekTimeoutMs = Math.min(90000, Math.max(5000, normalizePositiveNumber(searchConfig.timeoutMs, 60000)));
        const deepseekStartedAt = Date.now();
        try {
          const response = await fetchFn(`${baseUrl}/tools/search`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({ query: 'crystelf', count: 1, need_content: false }),
            signal: AbortSignal.timeout(deepseekTimeoutMs),
          });
          const latencyMs = Date.now() - deepseekStartedAt;
          const data = await response.json().catch(() => ({}));
          const resultCount = Array.isArray(data.results) ? data.results.length : 0;
          if (response.ok) {
            return attachConfigSource({
              ...buildTestResultBase(normalizedTarget, normalizedRole, 'DeepSeek 独立工具'),
              success: true,
              detail: `DeepSeek /tools/search 探测成功，返回 ${resultCount} 条结果（${latencyMs}ms）。`,
              statusCode: response.status,
              latencyMs,
              timeoutMs: deepseekTimeoutMs,
            });
          }
          const responseError = data.error;
          const message = typeof responseError === 'string'
            ? responseError
            : (responseError?.message || data.message || `HTTP ${response.status}`);
          return attachConfigSource({
            ...buildTestResultBase(normalizedTarget, normalizedRole, 'DeepSeek 独立工具'),
            error: `DeepSeek /tools/search 返回 HTTP ${response.status}：${sanitizeApiTestErrorMessage(message, [apiKey])}`,
            statusCode: response.status,
            latencyMs,
            timeoutMs: deepseekTimeoutMs,
          });
        } catch (error) {
          return attachConfigSource({
            ...buildTestResultBase(normalizedTarget, normalizedRole, 'DeepSeek 独立工具'),
            error: `DeepSeek /tools/search 请求失败：${sanitizeApiTestErrorMessage(error.message, [apiKey])}`,
            latencyMs: Date.now() - deepseekStartedAt,
            timeoutMs: deepseekTimeoutMs,
          });
        }
      }
      const timeoutMs = searchConfig.timeoutMs || aiConfig.timeout || 60000;
      const apiKey = String(active.apiKey || '').trim();
      const headers = {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      };
      const searchProbe = await probeHttpEndpoint({
        target: normalizedTarget,
        role: normalizedRole,
        label: normalizedRole === 'fallback' ? '备用搜索接口' : '搜索接口',
        url: active.apiUrl,
        timeoutMs,
        headers,
      });
      const markdownUrl = active.markdownApiUrl || active.markdownStatusUrl || '';
      const markdownProbe = markdownUrl ? await probeHttpEndpoint({
        target: normalizedTarget,
        role: normalizedRole,
        label: normalizedRole === 'fallback' ? '备用网页读取接口' : '网页读取接口',
        url: markdownUrl,
        timeoutMs,
        headers,
      }) : null;
      return attachConfigSource({
        ...searchProbe,
        success: searchProbe.success === true || markdownProbe?.success === true,
        detail: [
          searchProbe.detail || searchProbe.error,
          markdownProbe ? (markdownProbe.detail || markdownProbe.error) : '网页读取接口未配置。',
        ].filter(Boolean).join('；'),
        markdown: markdownProbe,
      });
    }

    if (normalizedTarget === 'openreach') {
      const openReach = searchConfig.openReach || {};
      if (openReach.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, 'OpenReach 公共服务'), error: 'OpenReach 未开启。' });
      }
      const baseUrl = String(openReach.baseUrl || '').trim().replace(/\/+$/, '');
      if (!baseUrl || !isHttpUrl(baseUrl)) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, 'OpenReach 公共服务'), error: 'OpenReach 服务地址未配置或不是 http(s) URL。' });
      }
      const timeoutMs = Math.min(90000, Math.max(5000, normalizePositiveNumber(openReach.timeoutMs, 30000)));
      const startedAt = Date.now();
      try {
        //真实 POST 搜索探测，而不是只探根路径可达
        const response = await fetchFn(`${baseUrl}/api/web/search`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: 'openreach',
            limit: 1,
            region: String(openReach.searchRegion || 'auto').trim() || 'auto',
            provider: 'auto',
            timeRange: 'any',
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const latencyMs = Date.now() - startedAt;
        const data = await response.json().catch(() => ({}));
        if (Number(response.status) === 200 && Array.isArray(data.items)) {
          return attachConfigSource({
            ...buildTestResultBase(normalizedTarget, normalizedRole, 'OpenReach 公共服务'),
            success: true,
            detail: `搜索探测成功，返回 ${data.items.length} 条结果（${latencyMs}ms，provider=${data.provider || 'auto'}）。`,
            latencyMs,
          });
        }
        return attachConfigSource({
          ...buildTestResultBase(normalizedTarget, normalizedRole, 'OpenReach 公共服务'),
          success: false,
          error: `搜索探测返回 HTTP ${response.status}${data?.message ? `：${sanitizeApiTestErrorMessage(data.message)}` : ''}`,
          latencyMs,
        });
      } catch (error) {
        return attachConfigSource({
          ...buildTestResultBase(normalizedTarget, normalizedRole, 'OpenReach 公共服务'),
          success: false,
          error: sanitizeApiTestErrorMessage(error?.message || 'OpenReach 探测失败'),
        });
      }
    }

    if (normalizedTarget === 'meme') {
      const fallback = memeConfig.fallbackApi || {};
      const activeApiBase = normalizedRole === 'fallback' ? fallback.apiBase : memeConfig.apiBase;
      if (normalizedRole === 'fallback' && fallback.enabled !== true) {
        return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, '表情包备用 API'), error: '表情包备用 API 未开启。' });
      }
      return attachConfigSource(await probeHttpEndpoint({
        target: normalizedTarget,
        role: normalizedRole,
        label: normalizedRole === 'fallback' ? '表情包备用 API' : '表情包 API',
        url: activeApiBase ? `${String(activeApiBase).replace(/\/+$/, '')}/api/characters.php` : '',
        timeoutMs: aiConfig.timeout || 60000,
      }));
    }

    return attachConfigSource({ ...buildTestResultBase(normalizedTarget, normalizedRole, '未知 API'), error: `未知测试目标：${normalizedTarget}` });
  }

  async function testApiConnection() {
    const result = await testApiTargetConnection('ai-main', 'primary');
    return {
      ...result,
      error: result.success ? '' : (result.error || 'API request failed.'),
    };
  }

  async function testImageApiConnection() {
    const result = await testApiTargetConnection('ai-image', 'primary');
    return {
      ...result,
      error: result.success ? '' : (result.error || 'Image API request failed.'),
    };
  }

  async function testImageGenerationRuntime(request = {}) {
    const operation = String(request.operation || 'generate').trim().toLowerCase() === 'edit' ? 'edit' : 'generate';
    const prompt = String(request.prompt || '').trim();
    const requestId = String(request.requestId ?? '').trim();
    if (requestId.length > 128) {
      throw apiSettingsError(400, 'IMAGE_RUNTIME_TEST_INVALID_REQUEST_ID', '真实生图测试 requestId 不能超过 128 个字符。');
    }
    const draft = request.payload === undefined ? request.draft : request.payload;
    const usingDraft = draft !== undefined;
    const savedConfigs = getAllConfigs() || {};
    const normalizedRole = String(request.role || '').trim().toLowerCase() === 'fallback' ? 'fallback' : 'primary';
    const now = imageRuntimeTestNow();
    pruneImageRuntimeTestResultCache(now);
    const cached = requestId ? imageRuntimeTestResultCache.get(requestId) : null;
    const matchesActiveRequest = Boolean(
      imageRuntimeTestActivePromise && requestId && imageRuntimeTestActiveRequestId === requestId,
    );
    const hasPriorRequest = Boolean(cached) || matchesActiveRequest;
    if (imageRuntimeTestActivePromise && !hasPriorRequest) {
      throw apiSettingsError(409, 'IMAGE_RUNTIME_TEST_BUSY', '已有真实生图测试正在执行，请等待完成后再试。');
    }

    let allConfigs;
    let runtimeConfig;
    let sourceImage;
    let fingerprint;
    try {
      if (!prompt) {
        throw Object.assign(new Error('请填写真实生图测试提示词。'), { statusCode: 400 });
      }
      if (prompt.length > 2000) {
        throw Object.assign(new Error('真实生图测试提示词不能超过 2000 个字符。'), { statusCode: 400 });
      }
      allConfigs = usingDraft ? getValidatedApiSettingsSnapshot(draft, savedConfigs) : savedConfigs;
      ({ active: runtimeConfig } = buildImageRuntimeTestConfig(allConfigs, normalizedRole));
      sourceImage = operation === 'edit' ? parseImageRuntimeTestSource(request.imageDataUrl) : null;
      if (operation === 'edit' && !sourceImage) {
        throw Object.assign(new Error('图生图测试必须选择一张参考图片。'), { statusCode: 400 });
      }
      const target = runtimeConfig.imageMode === 'jimeng' ? runtimeConfig.jimengApiUrl : runtimeConfig.baseApi;
      assertApiTestUrl(target);
      fingerprint = buildImageRuntimeTestFingerprint({
        role: normalizedRole,
        operation,
        prompt,
        imageDataUrl: sourceImage || '',
        runtimeConfig,
      });
    } catch (error) {
      if (hasPriorRequest) {
        throw apiSettingsError(409, 'IMAGE_RUNTIME_TEST_IDEMPOTENCY_CONFLICT', '同一 requestId 对应的生图测试参数或配置已变化。');
      }
      throw error;
    }

    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw apiSettingsError(409, 'IMAGE_RUNTIME_TEST_IDEMPOTENCY_CONFLICT', '同一 requestId 对应的生图测试参数或配置已变化。');
      }
      return cloneImageRuntimeTestResult(cached.result);
    }

    if (imageRuntimeTestActivePromise) {
      if (requestId && imageRuntimeTestActiveRequestId === requestId) {
        if (imageRuntimeTestActiveFingerprint !== fingerprint) {
          throw apiSettingsError(409, 'IMAGE_RUNTIME_TEST_IDEMPOTENCY_CONFLICT', '同一 requestId 对应的生图测试参数或配置已变化。');
        }
        return cloneImageRuntimeTestResult(await imageRuntimeTestActivePromise);
      }
      throw apiSettingsError(409, 'IMAGE_RUNTIME_TEST_BUSY', '已有真实生图测试正在执行，请等待完成后再试。');
    }

    const executionPromise = (async () => {
      const processor = createImageProcessor();
      const validation = processor.validateImageConfig(runtimeConfig);
      if (!validation.isValid) {
        throw Object.assign(new Error(validation.errors.join('；')), { statusCode: 400 });
      }

      const startedAt = Date.now();
      const result = operation === 'edit'
        ? await processor.editImage(prompt, [sourceImage], runtimeConfig)
        : await processor.generateImage(prompt, runtimeConfig);
      const latencyMs = Date.now() - startedAt;
      if (!result?.success || !result.imageUrl) {
        return {
          success: false,
          target: 'ai-image-runtime',
          role: normalizedRole,
          operation,
          configSource: usingDraft ? 'draft' : 'saved',
          configSourceLabel: usingDraft ? '当前页面草稿' : '已保存配置',
          latencyMs,
          mode: runtimeConfig.imageMode || 'openai',
          model: result?.model || runtimeConfig.model || '',
          error: sanitizeApiTestErrorMessage(result?.error || result?.response || '接口没有返回图片。', [
            runtimeConfig.apiKey, runtimeConfig.sdWebUi?.password,
            buildSdWebUiAuthHeaders(runtimeConfig.sdWebUi).Authorization?.slice(6),
          ]).slice(0, 800),
        };
      }

      return {
        success: true,
        target: 'ai-image-runtime',
        role: normalizedRole,
        operation,
        configSource: usingDraft ? 'draft' : 'saved',
        configSourceLabel: usingDraft ? '当前页面草稿' : '已保存配置',
        latencyMs,
        mode: runtimeConfig.imageMode || 'openai',
        model: result.model || runtimeConfig.model || '',
        ...buildImageRuntimePreview(result.imageUrl),
      };
    })();
    imageRuntimeTestActivePromise = executionPromise;
    imageRuntimeTestActiveRequestId = requestId;
    imageRuntimeTestActiveFingerprint = fingerprint;
    try {
      const result = await executionPromise;
      if (requestId) {
        const completedAt = imageRuntimeTestNow();
        pruneImageRuntimeTestResultCache(completedAt);
        storeImageRuntimeTestResult(requestId, fingerprint, result, completedAt);
      }
      return cloneImageRuntimeTestResult(result);
    } finally {
      if (imageRuntimeTestActivePromise === executionPromise) {
        imageRuntimeTestActivePromise = null;
        imageRuntimeTestActiveRequestId = '';
        imageRuntimeTestActiveFingerprint = '';
      }
    }
  }

  async function testImageMonitorApiConnection() {
    const result = await testApiTargetConnection('image-monitor', 'primary');
    return {
      ...result,
      error: result.success ? '' : (result.error || 'Image monitor API request failed.'),
    };
  }

  async function testSearchApiConnection() {
    const result = await testApiTargetConnection('search', 'primary');
    return {
      ...result,
      error: result.success ? '' : (result.error || 'Search API request failed.'),
    };
  }

  return {
    buildApiSettingsPayload,
    precheckApiSettings,
    saveApiSettings,
    testApiTargetConnection,
    testApiConnection,
    testImageApiConnection,
    testImageGenerationRuntime,
    testImageMonitorApiConnection,
    testSearchApiConnection,
  };
}
