import { buildImageFallbackConfig } from './apiFallback.js';
import { isSdWebUiImageMode, normalizeSdWebUiSettings } from './sdWebUiApi.js';

export function normalizeOpenAiBaseApi(value = '') {
  return String(value || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

export function mergeImageConfig(userConfig = {}) {
  const defaultImageConfig = {
    enabled: true,
    userAgent: '',
    imageMode: 'openai',
    model: 'gpt-image-2',
    baseApi: 'https://api.openai.com',
    jimengApiUrl: 'http://127.0.0.1:985',
    apiKey: '',
    maxTokens: 16384,
    temperature: 0.7,
    size: '1024x1024',
    responseFormat: 'b64_json',
    modalities: ['text', 'image'],
    timeout: 30000,
    fallbackReply: '图像生成失败，请稍后再试。',
    fallbackTimeoutReply: '图像生成超时。请稍后重试，或把要求说短一点。',
    quality: 'high',
    background: '',
    style: 'vivid',
    outputFormat: 'png',
    watermark: false,
    webSearch: false,
    sdWebUi: {
      baseApi: '',
      model: '',
      username: '',
      password: '',
      samplerName: 'DPM++ 2M',
      scheduler: 'Karras',
      steps: 20,
      cfgScale: 7,
      width: 1024,
      height: 1024,
      negativePrompt: '',
      seed: -1,
      denoisingStrength: 0.7,
    },
  };

  const mergedConfig = { ...defaultImageConfig };
  const imageConfigSource = userConfig?.imageConfig || userConfig;
  const hasConfiguredImageModel = Object.prototype.hasOwnProperty.call(imageConfigSource || {}, 'model');

  if (userConfig?.imageConfig) {
    Object.assign(mergedConfig, userConfig.imageConfig);
    if (!mergedConfig.userAgent && userConfig.userAgent) {
      mergedConfig.userAgent = userConfig.userAgent;
    }
  } else {
    const imageRelatedKeys = [
      'enabled', 'imageMode', 'model', 'jimengApiUrl', 'maxTokens', 'temperature',
      'size', 'responseFormat', 'modalities', 'timeout', 'fallbackReply', 'fallbackTimeoutReply', 'quality', 'background', 'style', 'outputFormat', 'watermark', 'webSearch', 'sdWebUi', 'userAgent'
    ];

    for (const key of imageRelatedKeys) {
      if (userConfig[key] !== undefined) {
        mergedConfig[key] = userConfig[key];
      }
    }
  }

  const imageMode = String(mergedConfig.imageMode || 'openai').trim();
  mergedConfig.imageMode = imageMode;
  if (imageMode === 'jimeng') {
    mergedConfig.model = hasConfiguredImageModel ? String(mergedConfig.model ?? '').trim() : '';
    mergedConfig.jimengApiUrl = String(mergedConfig.jimengApiUrl || '').trim();
    mergedConfig.apiKey = String(mergedConfig.apiKey || '').trim();
    mergedConfig.retryCount = Number(userConfig?.retryCount) > 0 ? Number(userConfig.retryCount) : 0;
    return mergedConfig;
  }

  if (isSdWebUiImageMode(imageMode)) {
    mergedConfig.sdWebUi = normalizeSdWebUiSettings(mergedConfig);
    mergedConfig.baseApi = mergedConfig.sdWebUi.baseApi;
    mergedConfig.model = mergedConfig.sdWebUi.model;
    mergedConfig.apiKey = '';
    mergedConfig.retryCount = Number(userConfig?.retryCount) > 0 ? Number(userConfig.retryCount) : 0;
    return mergedConfig;
  }

  const configuredBaseApi = String(mergedConfig.baseApi ?? '').trim();
  mergedConfig.baseApi = normalizeOpenAiBaseApi(configuredBaseApi || userConfig?.baseApi || '');
  const configuredImageApiKey = String(mergedConfig.apiKey || '').trim();
  const chatBaseApi = normalizeOpenAiBaseApi(userConfig?.baseApi);
  // 旧配置没有独立图像地址时，空 baseApi 表示沿用聊天地址；默认 OpenAI 地址则不能
  // 顺手带上聊天 Key，避免把凭据发送到另一个服务。
  mergedConfig.apiKey = configuredImageApiKey || (
    mergedConfig.baseApi && mergedConfig.baseApi === chatBaseApi
      ? String(userConfig?.apiKey || '').trim()
      : ''
  );
  mergedConfig.retryCount = Number(userConfig?.retryCount) > 0 ? Number(userConfig.retryCount) : 0;

  return mergedConfig;
}

/** Resolve the primary and optional fallback used by the image processor. */
export function resolveImageRuntimeConfig(aiConfig = {}) {
  const primary = mergeImageConfig(aiConfig);
  const fallback = buildImageFallbackConfig(primary);
  return {
    primary,
    fallback,
    fallbackCandidate: fallback || buildImageFallbackConfig(primary, { includeInactive: true }),
  };
}
