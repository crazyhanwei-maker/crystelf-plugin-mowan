import axios from 'axios';
import crypto from 'crypto';
import dns from 'dns/promises';
import fs from 'fs/promises';
import net from 'net';
import path from 'path';
import ConfigControl from '../config/configControl.js';
import Group from '../yunzai/group.js';
import { getTtsTools } from './ttsRegistry.js';
import { getYunzaiCommandBridgeTool } from './yunzaiCommandBridge.js';
import { buildBotLogDiagnosisTool } from './botLogDiagnosisTool.js';
import { buildAgentAutoTools } from './agentAutoTask.js';
import { buildSearchFallbackConfig } from './apiFallback.js';
import {
  isOpenReachAvailable,
  openReachCurl,
  openReachImageSearch,
  openReachRead,
  openReachSearch,
} from './openReachClient.js';
import {
  buildVirtualApiCircuitConfig,
  recordFallbackApiFailure,
  recordFallbackApiSuccess,
  recordPrimaryApiFailure,
  recordPrimaryApiSuccess,
  shouldPreferFallbackApi,
} from './apiCircuitBreaker.js';

const SEARCH_DEBUG_DIR = path.join(process.cwd(), 'data', 'crystelf', 'debug');
const SEARCH_DEBUG_FILE = path.join(SEARCH_DEBUG_DIR, 'search-web.log');

function normalizeApiTimeout(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 30000;
  }
  return Math.min(Math.max(Math.round(numeric), 1000), 30000);
}

function normalizeClientTimeout(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 60000;
  }
  return Math.min(Math.max(Math.round(numeric), 1000), 60000);
}

function normalizeMarkdownTimeout(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 20000;
  }
  return Math.min(Math.max(Math.round(numeric), 20000), 60000);
}

function normalizeDownloadFilename(value = '', targetUrl = '', contentType = '') {
  const supplied = String(value || '').trim();
  let fallback = '';
  try {
    fallback = decodeURIComponent(new URL(targetUrl).pathname.split('/').pop() || '');
  } catch {
    fallback = '';
  }
  const source = supplied || fallback || 'download';
  const safe = source
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+$/, '')
    .slice(0, 120);
  if (safe) return safe;
  const normalizedType = String(contentType || '').toLowerCase();
  const extension = normalizedType.includes('pdf') ? '.pdf'
    : normalizedType.includes('json') ? '.json'
      : normalizedType.includes('text') ? '.txt' : '.bin';
  return `download${extension}`;
}

function normalizeDownloadLimit(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 10 * 1024 * 1024;
  return Math.min(Math.max(Math.round(numeric), 64 * 1024), 20 * 1024 * 1024);
}

async function downloadWebFile(args = {}, toolCtx = {}) {
  const coreConfig = await ConfigControl.get('coreConfig');
  const webAgentConfig = coreConfig?.tools?.webAgent || {};
  if (webAgentConfig.enabled !== true || webAgentConfig.allowDownloads !== true) {
    return { success: false, error: '群聊网页 Agent 下载功能未启用' };
  }
  if (!toolCtx.groupId || !toolCtx.event) {
    return { success: false, error: '网页文件下载目前只支持群聊' };
  }

  const rawTargetUrl = normalizeOptionalString(args.url);
  if (!rawTargetUrl) return { success: false, error: '下载地址不能为空' };
  let targetUrl;
  try {
    targetUrl = await validateWebReadTargetUrl(rawTargetUrl);
  } catch (error) {
    return { success: false, error: error.message };
  }

  const timeoutMs = normalizeClientTimeout(args.timeout_ms || webAgentConfig.timeoutMs || 30000);
  const maxBytes = normalizeDownloadLimit(webAgentConfig.maxDownloadBytes);
  const startedAt = Date.now();
  const downloadDir = path.join(process.cwd(), 'temp', 'crystelf-plugin', 'web-agent-downloads');
  const response = await axios.get(targetUrl, {
    responseType: 'arraybuffer',
    timeout: timeoutMs,
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    maxRedirects: 0,
    validateStatus: () => true,
  }).catch(error => ({ error }));

  if (response?.error) {
    return { success: false, error: response.error.response?.data?.message || response.error.message };
  }
  const status = Number(response.status || 0);
  if (status < 200 || status >= 300) {
    return { success: false, status, error: `下载请求返回 HTTP ${status}` };
  }
  const buffer = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data || '');
  if (buffer.length > maxBytes) {
    return { success: false, error: `文件超过大小限制（${maxBytes} 字节）` };
  }

  const contentType = String(response.headers?.['content-type'] || '').split(';')[0].trim();
  const filename = normalizeDownloadFilename(args.filename, targetUrl, contentType);
  const storedName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${filename}`;
  const filePath = path.join(downloadDir, storedName);
  await fs.mkdir(downloadDir, { recursive: true });
  await fs.writeFile(filePath, buffer);
  try {
    await Group.sendGroupFile(toolCtx.event, toolCtx.groupId, filePath, filename);
  } catch (error) {
    await fs.rm(filePath, { force: true }).catch(() => {});
    return { success: false, error: `文件发送失败：${error.message}` };
  }

  const cleanupTimer = setTimeout(() => fs.rm(filePath, { force: true }).catch(() => {}), 5 * 60 * 1000);
  cleanupTimer.unref?.();
  logger.info(`[toolRegistry] download_web_file 成功 | group=${toolCtx.groupId} | url="${targetUrl}" | filename="${filename}" | bytes=${buffer.length} | elapsed_ms=${Date.now() - startedAt}`);
  return {
    success: true,
    filename,
    bytes: buffer.length,
    content_type: contentType || 'application/octet-stream',
    sent_to_group: String(toolCtx.groupId),
    elapsed_ms: Date.now() - startedAt,
  };
}

function normalizeOptionalString(value) {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseIpv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return null;
    }
    value = (value << 8) + num;
  }
  return value >>> 0;
}

function isIpv4InCidr(ip, base, prefix) {
  const ipValue = parseIpv4ToInt(ip);
  const baseValue = parseIpv4ToInt(base);
  if (ipValue === null || baseValue === null) {
    return false;
  }
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return (ipValue & mask) === (baseValue & mask);
}

function isBlockedWebReadIpAddress(value = '') {
  const normalized = String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ipType = net.isIP(normalized);
  if (!ipType) {
    return false;
  }

  if (ipType === 4) {
    return isIpv4InCidr(normalized, '0.0.0.0', 8)
      || isIpv4InCidr(normalized, '10.0.0.0', 8)
      || isIpv4InCidr(normalized, '100.64.0.0', 10)
      || isIpv4InCidr(normalized, '127.0.0.0', 8)
      || isIpv4InCidr(normalized, '169.254.0.0', 16)
      || isIpv4InCidr(normalized, '172.16.0.0', 12)
      || isIpv4InCidr(normalized, '192.168.0.0', 16)
      || isIpv4InCidr(normalized, '198.18.0.0', 15)
      || isIpv4InCidr(normalized, '224.0.0.0', 4);
  }

  if (normalized === '::' || normalized === '::1') {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const mappedIpv4 = normalized.slice('::ffff:'.length);
    return net.isIP(mappedIpv4) === 4 ? isBlockedWebReadIpAddress(mappedIpv4) : true;
  }
  if (/^fe[89ab]/.test(normalized)) {
    return true;
  }
  if (/^f[cd]/.test(normalized)) {
    return true;
  }
  if (/^ff/.test(normalized)) {
    return true;
  }
  return false;
}

function isBlockedWebReadHostname(value = '') {
  const normalized = String(value || '').trim().toLowerCase().replace(/\.$/, '');
  if (!normalized) {
    return true;
  }
  return normalized === 'localhost' || normalized.endsWith('.localhost');
}

async function validateWebReadTargetUrl(value = '') {
  let parsed;
  try {
    parsed = new URL(String(value || '').trim());
  } catch {
    throw new Error('网页地址格式不正确');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('网页读取仅允许 http/https 地址');
  }
  if (parsed.username || parsed.password) {
    throw new Error('网页读取地址不允许包含账号密码');
  }

  const hostname = String(parsed.hostname || '').trim().toLowerCase();
  if (isBlockedWebReadHostname(hostname) || isBlockedWebReadIpAddress(hostname)) {
    throw new Error('网页读取拒绝访问本机或内网地址');
  }
  const lookupHostname = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(lookupHostname)) {
    return parsed.toString();
  }

  let records = [];
  try {
    records = await dns.lookup(lookupHostname, { all: true, verbatim: true });
  } catch {
    throw new Error('网页读取目标域名解析失败');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('网页读取目标域名解析失败');
  }
  if (records.some(record => isBlockedWebReadIpAddress(record?.address))) {
    throw new Error('网页读取拒绝访问解析到本机或内网的地址');
  }

  return parsed.toString();
}

function sanitizeText(value, maxLength = 240) {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sanitizeMarkdownText(value, maxLength = 12000) {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, maxLength);
}

async function appendSearchDebugLog(payload) {
  try {
    await fs.mkdir(SEARCH_DEBUG_DIR, { recursive: true });
    await fs.appendFile(
      SEARCH_DEBUG_FILE,
      `${JSON.stringify({ time: new Date().toISOString(), ...payload }, null, 2)}\n`,
      'utf8'
    );
  } catch (error) {
    logger.warn(`[toolRegistry] search_web 本地调试日志写入失败: ${error.message}`);
  }
}

function isSameConfiguredEndpoint(primary = {}, fallback = {}, key = 'apiUrl') {
  return String(primary?.[key] || '').trim() === String(fallback?.[key] || '').trim()
    && String(primary?.apiKey || '').trim() === String(fallback?.apiKey || '').trim();
}

//OpenReach 公共服务兜底：主/备搜索接口都失败或未配置时走免 Key 公共实例
async function tryOpenReachSearchFallback(payload = {}, args = {}, reason = '') {
  const openReachConfig = await isOpenReachAvailable();
  if (!openReachConfig) {
    return null;
  }
  logger.warn(`[toolRegistry] search_web 尝试 OpenReach 兜底 | query="${payload.query}" | reason=${reason || '主/备接口不可用'}`);
  const result = await openReachSearch(payload.query, {
    limit: args.limit,
    region: openReachConfig.searchRegion,
    timeRange: args.time_range,
    timeout_ms: args.timeout_ms,
  });
  if (!result.success) {
    logger.error(`[toolRegistry] search_web OpenReach 兜底失败 | query="${payload.query}" | error=${result.error}`);
    await appendSearchDebugLog({
      stage: 'openreach_failure',
      query: payload.query,
      error: result.error,
      skipped: result.skipped === true,
    });
    return null;
  }
  logger.info(
    `[toolRegistry] search_web OpenReach 兜底成功 | query="${payload.query}" | result_count=${result.count} | elapsed_ms=${result.latencyMs || 0}`
  );
  await appendSearchDebugLog({
    stage: 'openreach_success',
    query: payload.query,
    result_count: result.count,
    provider: result.provider,
    elapsed_ms: result.latencyMs || 0,
    summary: result.summary,
    results: result.results,
  });
  return {
    success: true,
    query: payload.query,
    count: result.count,
    results: result.results,
    summary: result.summary,
    fallback: true,
    openreach: true,
  };
}

//OpenReach 网页读取兜底：主/备 Markdown 接口都失败或未配置时走免 Key 公共实例
async function tryOpenReachReadFallback(targetUrl = '', markdownMaxLength = 12000, reason = '') {
  const openReachConfig = await isOpenReachAvailable();
  if (!openReachConfig) {
    return null;
  }
  logger.warn(`[toolRegistry] fetch_web_markdown 尝试 OpenReach 兜底 | url="${targetUrl}" | reason=${reason || '主/备接口未返回可用正文'}`);
  const result = await openReachRead(targetUrl, { maxChars: markdownMaxLength });
  if (!result.success) {
    logger.error(`[toolRegistry] fetch_web_markdown OpenReach 兜底失败 | url="${targetUrl}" | error=${result.error}`);
    return null;
  }
  logger.info(
    `[toolRegistry] fetch_web_markdown OpenReach 兜底成功 | url="${targetUrl}" | size=${result.size} | elapsed_ms=${result.latencyMs || 0}`
  );
  return {
    success: true,
    url: result.url,
    markdown: result.markdown,
    size: result.size,
    fallback: true,
    openreach: true,
  };
}

function hasSearchEndpoint(searchConfig = {}) {
  return Boolean(String(searchConfig.apiUrl || '').trim());
}

function hasMarkdownEndpoint(searchConfig = {}) {
  return Boolean(String(searchConfig.markdownApiUrl || '').trim() && String(searchConfig.markdownStatusUrl || '').trim());
}

// DeepSeek 独立工具模式：搜索 /tools/search，网页读取 /tools/fetch。
// 与默认主/备 API 模式完全隔离，切换模式不会修改原有搜索渠道配置。
export function normalizeSearchApiMode(value = '') {
  return String(value || '').trim().toLowerCase() === 'deepseek' ? 'deepseek' : 'default';
}

export function isDeepSeekSearchMode(searchConfig = {}) {
  return normalizeSearchApiMode(searchConfig?.apiMode) === 'deepseek';
}

export function buildDeepSeekToolUrls(baseUrl = '') {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  return {
    baseUrl: base,
    searchUrl: base ? `${base}/tools/search` : '',
    fetchUrl: base ? `${base}/tools/fetch` : '',
  };
}

// 把插件工具的 site/filetype/limit/fetch_full 参数翻译成 DeepSeek 工具协议。
export function buildDeepSeekSearchPayload(args = {}, searchConfig = {}) {
  let query = normalizeOptionalString(args.query) || '';
  const site = normalizeOptionalString(args.site);
  const filetype = normalizeOptionalString(args.filetype);
  if (site && !/\bsite:/i.test(query)) query = `${query} site:${site}`.trim();
  if (filetype && !/\bfiletype:/i.test(query)) query = `${query} filetype:${filetype}`.trim();
  const rawCount = Number(args.limit ?? searchConfig.maxResults ?? 10);
  const count = Math.min(Math.max(Number.isFinite(rawCount) ? Math.round(rawCount) : 10, 1), 50);
  const needContent = args.fetch_full === undefined
    ? searchConfig.fetchFull === true
    : args.fetch_full === true;
  const payload = {
    query,
    count,
    need_content: needContent,
  };
  const oriQuestion = normalizeOptionalString(args.ori_question);
  if (oriQuestion) payload.ori_question = oriQuestion;
  const localization = normalizeOptionalString(args.localization);
  if (localization) payload.localization = localization;
  return payload;
}

export function formatDeepSeekSearchResponse(data = {}, args = {}, searchConfig = {}, payload = {}) {
  const rawResults = Array.isArray(data?.results) ? data.results : [];
  const rawLimit = Number(payload.count ?? args.limit ?? searchConfig.maxResults ?? 10);
  const maxResults = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10, 1), 50);
  const results = rawResults.slice(0, maxResults).map((item, index) => {
    const url = sanitizeText(item?.url || item?.link || '', 300);
    let domain = '';
    try {
      domain = url ? new URL(url).hostname : '';
    } catch {
      domain = '';
    }
    const summary = sanitizeText(item?.summary || '', 2000);
    const content = sanitizeText(item?.content || '', 4000);
    const score = Number(item?.rerank_score ?? item?.score);
    const authority = Number(item?.authority);
    return {
      index: index + 1,
      title: sanitizeText(item?.title || item?.name || '无标题', 120),
      url,
      snippet: sanitizeText(item?.snippet || item?.description || summary || content || '', 320),
      content,
      summary,
      source: sanitizeText(item?.site_name || item?.source || item?.site || '', 80),
      domain: sanitizeText(domain, 120),
      publish_time: item?.date || item?.publish_time || undefined,
      score: Number.isFinite(score) ? score : undefined,
      authority: Number.isFinite(authority) ? authority : undefined,
    };
  }).filter(item => item.title || item.url || item.snippet);

  const summary = results
    .map(item => {
      const meta = [item.source || item.domain, item.publish_time].filter(Boolean).join(' | ');
      return `${item.index}. ${item.title}${meta ? ` [${meta}]` : ''}\n链接: ${item.url || '无'}\n摘要: ${item.snippet || '无'}`;
    })
    .join('\n\n');

  return {
    success: true,
    query: payload.query,
    count: results.length,
    totalResults: Number(data?.total_results) || rawResults.length || 0,
    results,
    summary,
    provider: 'deepseek',
  };
}

async function requestDeepSeekSearch(searchConfig = {}, payload = {}, args = {}, clientTimeoutMs = 60000) {
  const { searchUrl } = buildDeepSeekToolUrls(searchConfig?.deepseek?.baseUrl || '');
  const apiKey = String(searchConfig?.deepseek?.apiKey || '').trim();
  const response = await axios.post(searchUrl, payload, {
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    timeout: clientTimeoutMs,
  });
  return formatDeepSeekSearchResponse(response.data || {}, args, searchConfig, payload);
}

export function extractDeepSeekFetchResult(data = {}, targetUrl = '', markdownMaxLength = 12000) {
  const payload = data?.data && typeof data.data === 'object' ? data.data : (data || {});
  const content = String(payload.content || payload.markdown || '').trim();
  if (!content) {
    return { success: false, error: 'DeepSeek 网页读取接口未返回正文' };
  }
  const markdown = sanitizeMarkdownText(content, markdownMaxLength);
  return {
    success: true,
    url: targetUrl,
    title: sanitizeText(payload.title || '', 200),
    markdown,
    size: markdown.length,
    provider: 'deepseek',
  };
}

async function requestDeepSeekWebMarkdown(searchConfig = {}, targetUrl = '', clientTimeoutMs = 20000, markdownMaxLength = 12000) {
  const { fetchUrl } = buildDeepSeekToolUrls(searchConfig?.deepseek?.baseUrl || '');
  const apiKey = String(searchConfig?.deepseek?.apiKey || '').trim();
  const response = await axios.post(fetchUrl, { url: targetUrl }, {
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    timeout: clientTimeoutMs,
  });
  return extractDeepSeekFetchResult(response.data || {}, targetUrl, markdownMaxLength);
}

function formatSearchResponse(data = {}, args = {}, searchConfig = {}, payload = {}) {
  const rawResultsSource = data.results || data.data || data.items || [];
  const rawResults = Array.isArray(rawResultsSource) ? rawResultsSource : [];
  const rawLimit = Number(args.limit ?? searchConfig.maxResults ?? 5);
  const maxResults = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 5, 1), 10);
  const results = rawResults.slice(0, maxResults).map((item, index) => ({
    index: index + 1,
    title: sanitizeText(item.title || item.name || '无标题', 120),
    url: sanitizeText(item.url || item.link || '', 300),
    snippet: sanitizeText(item.snippet || item.description || item.content || '', 320),
    content: sanitizeText(item.content || '', 500),
    source: sanitizeText(item.source || item.site || item.domain || '', 80),
    domain: sanitizeText(item.domain || '', 120),
    publish_time: item.publish_time || undefined,
    score: item.score ?? undefined,
  }));

  const validResults = results.filter(item => item.title || item.url || item.snippet);
  const summary = validResults
    .map(item => {
      const meta = [item.source || item.domain, item.publish_time].filter(Boolean).join(' | ');
      return `${item.index}. ${item.title}${meta ? ` [${meta}]` : ''}\n链接: ${item.url || '无'}\n摘要: ${item.snippet || '无'}`;
    })
    .join('\n\n');

  return {
    success: true,
    query: payload.query,
    count: validResults.length,
    totalResults: data.total_results || rawResults.length || 0,
    results: validResults,
    summary,
  };
}

async function requestSearchWeb(searchConfig = {}, payload = {}, args = {}, clientTimeoutMs = 60000) {
  const response = await axios.post(searchConfig.apiUrl, payload, {
    headers: {
      'Content-Type': 'application/json',
      ...(searchConfig.apiKey ? { Authorization: `Bearer ${searchConfig.apiKey}` } : {}),
    },
    timeout: clientTimeoutMs,
  });

  return formatSearchResponse(response.data || {}, args, searchConfig, payload);
}

async function requestWebMarkdown(searchConfig = {}, targetUrl = '', clientTimeoutMs = 20000, markdownMaxLength = 12000) {
  const headers = {
    'Content-Type': 'application/json',
    ...(searchConfig.apiKey ? { Authorization: `Bearer ${searchConfig.apiKey}` } : {}),
  };

  const submitResp = await axios.post(searchConfig.markdownApiUrl, null, {
    headers,
    params: { url: targetUrl },
    timeout: clientTimeoutMs,
  });
  const taskId = submitResp.data?.task_id || submitResp.data?.id || submitResp.data?.data?.task_id || submitResp.data?.data?.id;
  if (!taskId) {
    return {
      success: false,
      error: '网页转 Markdown 接口未返回 task_id',
    };
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < clientTimeoutMs) {
    await sleep(1500);
    const statusResp = await axios.get(`${String(searchConfig.markdownStatusUrl || '').replace(/\/+$/, '')}/${encodeURIComponent(taskId)}`, {
      headers,
      timeout: clientTimeoutMs,
    });
    const data = statusResp.data || {};
    if (data.status === 'completed') {
      const markdown = sanitizeMarkdownText(data.result?.markdown || '', markdownMaxLength);
      return {
        success: true,
        url: targetUrl,
        task_id: taskId,
        markdown,
        size: data.result?.size || markdown.length,
      };
    }
    if (data.status === 'failed') {
      return {
        success: false,
        error: data.error || '网页转 Markdown 任务失败',
        task_id: taskId,
      };
    }
  }

  return {
    success: false,
    error: '网页转 Markdown 任务等待超时',
    task_id: taskId,
  };
}

async function retryWebMarkdownFallbackIfNeeded({
  result,
  fallbackMarkdownConfig,
  targetUrl,
  clientTimeoutMs,
  markdownMaxLength,
  reason = '',
}) {
  if (result?.success && String(result.markdown || '').trim()) {
    return result;
  }
  if (!fallbackMarkdownConfig) {
    return result;
  }

  logger.warn(`[toolRegistry] fetch_web_markdown 尝试备用API | url="${targetUrl}" | reason=${reason || result?.error || '主接口未返回可用正文'}`);
  try {
    const fallbackResult = await requestWebMarkdown(fallbackMarkdownConfig, targetUrl, clientTimeoutMs, markdownMaxLength);
    return {
      ...fallbackResult,
      fallback: true,
    };
  } catch (fallbackError) {
    logger.error(`[toolRegistry] fetch_web_markdown 备用失败 | url="${targetUrl}" | error=${fallbackError.response?.data?.message || fallbackError.message}`);
    return result;
  }
}

async function searchWebDeepSeek(searchConfig = {}, args = {}) {
  const { baseUrl } = buildDeepSeekToolUrls(searchConfig?.deepseek?.baseUrl || '');
  if (!baseUrl) {
    return { success: false, error: 'DeepSeek 工具模式已启用，但未配置 Base URL' };
  }
  const payload = buildDeepSeekSearchPayload(args, searchConfig);
  if (!payload.query) {
    return { success: false, error: '搜索关键词不能为空' };
  }
  const clientTimeoutMs = normalizeClientTimeout(searchConfig.timeoutMs || 60000);
  const startedAt = Date.now();
  logger.info(
    `[toolRegistry] search_web DeepSeek 开始 | query="${payload.query}" | count=${payload.count} | need_content=${payload.need_content}`
  );
  await appendSearchDebugLog({
    stage: 'deepseek_start',
    query: payload.query,
    count: payload.count,
    need_content: payload.need_content,
  });
  try {
    const result = await requestDeepSeekSearch(searchConfig, payload, args, clientTimeoutMs);
    logger.info(
      `[toolRegistry] search_web DeepSeek 成功 | query="${payload.query}" | result_count=${result.count} | elapsed_ms=${Date.now() - startedAt}`
    );
    await appendSearchDebugLog({
      stage: 'deepseek_success',
      query: payload.query,
      result_count: result.count,
      elapsed_ms: Date.now() - startedAt,
      summary: result.summary,
      results: result.results,
    });
    return {
      success: true,
      query: payload.query,
      count: result.count,
      results: result.results,
      summary: result.summary,
      provider: 'deepseek',
    };
  } catch (error) {
    const responseError = error.response?.data?.error;
    const failureMessage = typeof responseError === 'string'
      ? responseError
      : (responseError?.message || error.response?.data?.message || error.message);
    logger.error(
      `[toolRegistry] search_web DeepSeek 失败 | query="${payload.query}" | status=${error.response?.status || 'none'} | error=${failureMessage}`
    );
    await appendSearchDebugLog({
      stage: 'deepseek_failure',
      query: payload.query,
      status: error.response?.status || 'none',
      elapsed_ms: Date.now() - startedAt,
      error: failureMessage,
      response_data: error.response?.data || null,
    });
    const openReachResult = await tryOpenReachSearchFallback({ query: payload.query }, args, failureMessage);
    if (openReachResult) {
      return openReachResult;
    }
    return { success: false, error: failureMessage };
  }
}

async function fetchWebMarkdownDeepSeek(searchConfig = {}, targetUrl = '', clientTimeoutMs = 20000, markdownMaxLength = 12000) {
  const { baseUrl } = buildDeepSeekToolUrls(searchConfig?.deepseek?.baseUrl || '');
  if (!baseUrl) {
    return { success: false, error: 'DeepSeek 工具模式已启用，但未配置 Base URL' };
  }
  const startedAt = Date.now();
  logger.info(`[toolRegistry] fetch_web_markdown DeepSeek 开始 | url="${targetUrl}" | max_length=${markdownMaxLength}`);
  try {
    const result = await requestDeepSeekWebMarkdown(searchConfig, targetUrl, clientTimeoutMs, markdownMaxLength);
    if (!result.success) {
      const openReachResult = await tryOpenReachReadFallback(targetUrl, markdownMaxLength, result.error);
      return openReachResult || result;
    }
    logger.info(
      `[toolRegistry] fetch_web_markdown DeepSeek 成功 | url="${targetUrl}" | size=${result.size} | elapsed_ms=${Date.now() - startedAt}`
    );
    return result;
  } catch (error) {
    const responseError = error.response?.data?.error;
    const failureMessage = typeof responseError === 'string'
      ? responseError
      : (responseError?.message || error.response?.data?.message || error.message);
    logger.error(
      `[toolRegistry] fetch_web_markdown DeepSeek 失败 | url="${targetUrl}" | status=${error.response?.status || 'none'} | error=${failureMessage}`
    );
    const openReachResult = await tryOpenReachReadFallback(targetUrl, markdownMaxLength, failureMessage);
    if (openReachResult) {
      return openReachResult;
    }
    return { success: false, error: failureMessage };
  }
}

async function searchWeb(args = {}) {
  const coreConfig = await ConfigControl.get('coreConfig');
  const searchConfig = coreConfig?.tools?.search || {};

  if (!searchConfig.enabled) {
    return {
      success: false,
      error: '内置搜索工具未启用',
    };
  }

  if (isDeepSeekSearchMode(searchConfig)) {
    return await searchWebDeepSeek(searchConfig, args);
  }

  const fallbackSearchConfig = buildSearchFallbackConfig(searchConfig, 'search');
  const circuitConfig = buildVirtualApiCircuitConfig(searchConfig, fallbackSearchConfig, 'search');
  const openReachConfig = await isOpenReachAvailable();
  if (!hasSearchEndpoint(searchConfig) && !fallbackSearchConfig?.apiUrl && !openReachConfig) {
    return {
      success: false,
      error: '未配置搜索API地址',
    };
  }

  const apiTimeoutMs = normalizeApiTimeout(args.timeout_ms || searchConfig.timeoutMs || 30000);
  const clientTimeoutMs = normalizeClientTimeout(searchConfig.timeoutMs || 60000);
  const startedAt = Date.now();

  const payload = {
    query: args.query || '',
    site: normalizeOptionalString(args.site),
    filetype: normalizeOptionalString(args.filetype),
    fetch_full: args.fetch_full ?? searchConfig.fetchFull ?? false,
    timeout_ms: apiTimeoutMs,
  };

  if (!payload.query) {
    return {
      success: false,
      error: '搜索关键词不能为空',
    };
  }

  logger.info(
    `[toolRegistry] search_web 开始 | query="${payload.query}" | site="${payload.site || ''}" | filetype="${payload.filetype || ''}" | fetch_full=${payload.fetch_full} | api_timeout_ms=${apiTimeoutMs} | client_timeout_ms=${clientTimeoutMs}`
  );
  await appendSearchDebugLog({
    stage: 'start',
    query: payload.query,
    site: payload.site || '',
    filetype: payload.filetype || '',
    fetch_full: payload.fetch_full,
    api_timeout_ms: apiTimeoutMs,
    client_timeout_ms: clientTimeoutMs,
  });

  const preferSearchFallback = shouldPreferFallbackApi(circuitConfig, 'search_web');
  const usedSearchFallbackFirst = !hasSearchEndpoint(searchConfig) || (preferSearchFallback.preferFallback && fallbackSearchConfig?.apiUrl);
  if (!hasSearchEndpoint(searchConfig) && !fallbackSearchConfig?.apiUrl && openReachConfig) {
    //主/备搜索接口都未配置时直接走 OpenReach 免 Key 公共服务
    const openReachResult = await tryOpenReachSearchFallback(payload, args, '未配置主/备搜索接口');
    if (openReachResult) {
      return openReachResult;
    }
    return {
      success: false,
      error: '未配置搜索API地址，且 OpenReach 兜底不可用',
    };
  }
  try {
    const result = !usedSearchFallbackFirst
      ? await requestSearchWeb(searchConfig, payload, args, clientTimeoutMs)
      : await requestSearchWeb(fallbackSearchConfig, payload, args, clientTimeoutMs);
    if (usedSearchFallbackFirst) {
      recordFallbackApiSuccess(circuitConfig, 'search_web');
    } else {
      recordPrimaryApiSuccess(circuitConfig, 'search_web');
    }

    logger.info(
      `[toolRegistry] search_web 成功 | query="${payload.query}" | result_count=${result.count} | total_results=${result.totalResults || 0} | elapsed_ms=${Date.now() - startedAt}${usedSearchFallbackFirst ? ' | fallback=true' : ''}`
    );
    await appendSearchDebugLog({
      stage: 'success',
      query: payload.query,
      result_count: result.count,
      total_results: result.totalResults || 0,
      elapsed_ms: Date.now() - startedAt,
      fallback: usedSearchFallbackFirst,
      summary: result.summary,
      results: result.results,
    });

    return {
      success: true,
      query: payload.query,
      count: result.count,
      results: result.results,
      summary: result.summary,
      fallback: usedSearchFallbackFirst,
    };
  } catch (error) {
    const failureMessage = error.response?.data?.message || error.message;
    if (usedSearchFallbackFirst) {
      recordFallbackApiFailure(circuitConfig, 'search_web', failureMessage);
    } else {
      recordPrimaryApiFailure(circuitConfig, 'search_web', failureMessage);
    }
    logger.error(
      `[toolRegistry] search_web 失败 | query="${payload.query}" | status=${error.response?.status || 'none'} | api_timeout_ms=${apiTimeoutMs} | client_timeout_ms=${clientTimeoutMs} | elapsed_ms=${Date.now() - startedAt} | error=${failureMessage}`
    );
    await appendSearchDebugLog({
      stage: 'failure',
      query: payload.query,
      status: error.response?.status || 'none',
      api_timeout_ms: apiTimeoutMs,
      client_timeout_ms: clientTimeoutMs,
      elapsed_ms: Date.now() - startedAt,
      error: failureMessage,
      response_data: error.response?.data || null,
    });
    if (!usedSearchFallbackFirst && hasSearchEndpoint(searchConfig) && fallbackSearchConfig && !isSameConfiguredEndpoint(searchConfig, fallbackSearchConfig, 'apiUrl')) {
      try {
        logger.warn(`[toolRegistry] search_web 主接口失败，尝试备用API | query="${payload.query}" | error=${failureMessage}`);
        const fallbackStartedAt = Date.now();
        const fallbackResult = await requestSearchWeb(fallbackSearchConfig, payload, args, clientTimeoutMs);
        recordFallbackApiSuccess(circuitConfig, 'search_web');
        logger.info(
          `[toolRegistry] search_web 备用成功 | query="${payload.query}" | result_count=${fallbackResult.count} | total_results=${fallbackResult.totalResults || 0} | elapsed_ms=${Date.now() - fallbackStartedAt}`
        );
        await appendSearchDebugLog({
          stage: 'fallback_success',
          query: payload.query,
          result_count: fallbackResult.count,
          total_results: fallbackResult.totalResults || 0,
          elapsed_ms: Date.now() - fallbackStartedAt,
          summary: fallbackResult.summary,
          results: fallbackResult.results,
        });
        return {
          success: true,
          query: payload.query,
          count: fallbackResult.count,
          results: fallbackResult.results,
          summary: fallbackResult.summary,
          fallback: true,
        };
      } catch (fallbackError) {
        const fallbackMessage = fallbackError.response?.data?.message || fallbackError.message;
        recordFallbackApiFailure(circuitConfig, 'search_web', fallbackMessage);
        logger.error(`[toolRegistry] search_web 备用失败 | query="${payload.query}" | error=${fallbackMessage}`);
        await appendSearchDebugLog({
          stage: 'fallback_failure',
          query: payload.query,
          status: fallbackError.response?.status || 'none',
          elapsed_ms: Date.now() - startedAt,
          error: fallbackMessage,
          response_data: fallbackError.response?.data || null,
        });
      }
    }
    const openReachResult = await tryOpenReachSearchFallback(payload, args, failureMessage);
    if (openReachResult) {
      return openReachResult;
    }
    return {
      success: false,
      error: failureMessage,
    };
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchWebMarkdown(args = {}) {
  const coreConfig = await ConfigControl.get('coreConfig');
  const searchConfig = coreConfig?.tools?.search || {};
  if (!searchConfig.enabled) {
    return {
      success: false,
      error: '内置搜索工具未启用',
    };
  }

  const rawTargetUrl = normalizeOptionalString(args.url);
  if (!rawTargetUrl) {
    return {
      success: false,
      error: '网页地址不能为空',
    };
  }
  let targetUrl;
  try {
    targetUrl = await validateWebReadTargetUrl(rawTargetUrl);
  } catch (error) {
    return {
      success: false,
      error: error.message,
    };
  }

  const clientTimeoutMs = normalizeMarkdownTimeout(args.timeout_ms || searchConfig.timeoutMs || 20000);
  const markdownMaxLength = Math.min(Math.max(Number(args.max_length || searchConfig.markdownMaxLength || 12000), 1000), 40000);
  logger.info(
    `[toolRegistry] fetch_web_markdown 开始 | url="${targetUrl}" | client_timeout_ms=${clientTimeoutMs} | max_length=${markdownMaxLength}`
  );

  if (isDeepSeekSearchMode(searchConfig)) {
    return await fetchWebMarkdownDeepSeek(searchConfig, targetUrl, clientTimeoutMs, markdownMaxLength);
  }

  const fallbackMarkdownConfig = buildSearchFallbackConfig(searchConfig, 'markdown');
  const circuitConfig = buildVirtualApiCircuitConfig(searchConfig, fallbackMarkdownConfig, 'markdown');
  const openReachConfig = await isOpenReachAvailable();
  const hasMarkdownApi = hasMarkdownEndpoint(searchConfig) || Boolean(fallbackMarkdownConfig);
  if (!hasMarkdownApi && !openReachConfig) {
    return {
      success: false,
      error: '未配置网页转 Markdown 接口地址',
    };
  }

  if (!hasMarkdownApi && openReachConfig) {
    //主/备网页读取接口都未配置时直接走 OpenReach 免 Key 公共服务
    const directResult = await tryOpenReachReadFallback(targetUrl, markdownMaxLength, '未配置主/备网页读取接口');
    if (directResult) {
      return directResult;
    }
    return {
      success: false,
      error: '未配置网页转 Markdown 接口地址，且 OpenReach 兜底不可用',
    };
  }

  const preferMarkdownFallback = shouldPreferFallbackApi(circuitConfig, 'fetch_web_markdown');
  const usedMarkdownFallbackFirst = !hasMarkdownEndpoint(searchConfig) || (preferMarkdownFallback.preferFallback && fallbackMarkdownConfig);
  try {
    const activeConfig = !usedMarkdownFallbackFirst
      ? searchConfig
      : fallbackMarkdownConfig;
    const result = await requestWebMarkdown(activeConfig, targetUrl, clientTimeoutMs, markdownMaxLength);
    if (usedMarkdownFallbackFirst) {
      if (result?.success && String(result.markdown || '').trim()) {
        recordFallbackApiSuccess(circuitConfig, 'fetch_web_markdown');
      } else {
        recordFallbackApiFailure(circuitConfig, 'fetch_web_markdown', result?.error || '备用网页读取未返回可用正文');
      }
      if (result?.success && String(result.markdown || '').trim()) {
        return { ...result, fallback: true };
      }
      const openReachResult = await tryOpenReachReadFallback(targetUrl, markdownMaxLength, result?.error || '备用网页读取未返回可用正文');
      if (openReachResult) {
        return openReachResult;
      }
      return { ...result, fallback: true };
    }
    if (result?.success && String(result.markdown || '').trim()) {
      recordPrimaryApiSuccess(circuitConfig, 'fetch_web_markdown');
    } else {
      recordPrimaryApiFailure(circuitConfig, 'fetch_web_markdown', result?.error || '网页读取未返回可用正文');
    }
    const fallbackRetryResult = await retryWebMarkdownFallbackIfNeeded({
      result,
      fallbackMarkdownConfig: fallbackMarkdownConfig && !isSameConfiguredEndpoint(searchConfig, fallbackMarkdownConfig, 'markdownApiUrl') ? fallbackMarkdownConfig : null,
      targetUrl,
      clientTimeoutMs,
      markdownMaxLength,
    });
    if (fallbackRetryResult?.fallback) {
      if (fallbackRetryResult?.success && String(fallbackRetryResult.markdown || '').trim()) {
        recordFallbackApiSuccess(circuitConfig, 'fetch_web_markdown');
      } else {
        recordFallbackApiFailure(circuitConfig, 'fetch_web_markdown', fallbackRetryResult?.error || '备用网页读取未返回可用正文');
      }
    }
    if (fallbackRetryResult?.success && String(fallbackRetryResult.markdown || '').trim()) {
      return fallbackRetryResult;
    }
    const openReachResult = await tryOpenReachReadFallback(
      targetUrl,
      markdownMaxLength,
      fallbackRetryResult?.error || result?.error || '主/备接口未返回可用正文'
    );
    if (openReachResult) {
      return openReachResult;
    }
    return fallbackRetryResult;
  } catch (error) {
    if (usedMarkdownFallbackFirst) {
      recordFallbackApiFailure(circuitConfig, 'fetch_web_markdown', error.response?.data?.message || error.message);
    } else {
      recordPrimaryApiFailure(circuitConfig, 'fetch_web_markdown', error.response?.data?.message || error.message);
    }
    if (!usedMarkdownFallbackFirst && hasMarkdownEndpoint(searchConfig) && fallbackMarkdownConfig && !isSameConfiguredEndpoint(searchConfig, fallbackMarkdownConfig, 'markdownApiUrl')) {
      const fallbackResult = await retryWebMarkdownFallbackIfNeeded({
        result: { success: false, error: error.response?.data?.message || error.message },
        fallbackMarkdownConfig,
        targetUrl,
        clientTimeoutMs,
        markdownMaxLength,
        reason: error.response?.data?.message || error.message,
      });
      if (fallbackResult?.fallback) {
        if (fallbackResult?.success && String(fallbackResult.markdown || '').trim()) {
          recordFallbackApiSuccess(circuitConfig, 'fetch_web_markdown');
        } else {
          recordFallbackApiFailure(circuitConfig, 'fetch_web_markdown', fallbackResult?.error || '备用网页读取未返回可用正文');
        }
        return fallbackResult;
      }
    }
    const openReachResult = await tryOpenReachReadFallback(
      targetUrl,
      markdownMaxLength,
      error.response?.data?.message || error.message
    );
    if (openReachResult) {
      return openReachResult;
    }
    return {
      success: false,
      error: error.response?.data?.message || error.message,
    };
  }
}

//OpenReach 文搜图：灵晶原本没有图搜能力，公共服务可用即开放
async function imageSearchTool(args = {}) {
  const coreConfig = await ConfigControl.get('coreConfig');
  if (coreConfig?.tools?.search?.enabled !== true) {
    return { success: false, error: '内置搜索工具未启用' };
  }
  const openReachConfig = await isOpenReachAvailable();
  if (!openReachConfig) {
    return { success: false, error: 'OpenReach 图片搜索未启用' };
  }
  const query = normalizeOptionalString(args.query);
  if (!query) {
    return { success: false, error: '图片搜索关键词不能为空' };
  }
  const startedAt = Date.now();
  const result = await openReachImageSearch(query, {
    limit: args.limit,
    region: normalizeOptionalString(args.region) || openReachConfig.searchRegion,
    timeout_ms: args.timeout_ms,
  });
  if (!result.success) {
    return { success: false, error: result.error };
  }
  logger.info(`[toolRegistry] image_search 成功 | query="${query}" | result_count=${result.count} | elapsed_ms=${Date.now() - startedAt}`);
  return {
    success: true,
    query: result.query,
    count: result.count,
    items: result.items,
    summary: result.summary,
    hint: '图片地址已通过服务端可下载校验；分享图片时建议同时附上来源页链接。',
  };
}

//OpenReach Safe Curl：读取公网 JSON/文本/raw 源码，灵晶原本没有该能力
async function readPublicApiTool(args = {}) {
  const coreConfig = await ConfigControl.get('coreConfig');
  if (coreConfig?.tools?.search?.enabled !== true) {
    return { success: false, error: '内置搜索工具未启用' };
  }
  const openReachConfig = await isOpenReachAvailable();
  if (!openReachConfig) {
    return { success: false, error: 'OpenReach 公开接口读取未启用' };
  }
  const rawTargetUrl = normalizeOptionalString(args.url);
  if (!rawTargetUrl) {
    return { success: false, error: '地址不能为空' };
  }
  let targetUrl;
  try {
    targetUrl = await validateWebReadTargetUrl(rawTargetUrl);
  } catch (error) {
    return { success: false, error: error.message };
  }
  const maxChars = Math.min(Math.max(Number(args.max_chars) || 30000, 1000), 100000);
  const startedAt = Date.now();
  const result = await openReachCurl(targetUrl, {
    method: args.method,
    maxChars,
    timeout_ms: args.timeout_ms,
  });
  if (!result.success) {
    return { success: false, error: result.error || '读取失败' };
  }
  logger.info(`[toolRegistry] read_public_api 成功 | url="${targetUrl}" | status=${result.statusCode} | bytes=${result.body.length} | elapsed_ms=${Date.now() - startedAt}`);
  return {
    success: true,
    url: result.url,
    finalUrl: result.finalUrl,
    statusCode: result.statusCode,
    contentType: result.contentType,
    body: result.body,
    truncated: result.truncated === true,
    warning: result.upstreamError,
  };
}

export async function getBuiltinTools(toolCtx = {}) {
  const commandBridgeTool = await getYunzaiCommandBridgeTool(toolCtx).catch(error => {
    logger.warn(`[toolRegistry] Yunzai 命令桥接初始化失败: ${error.message}`);
    return null;
  });
  const coreConfig = await ConfigControl.get('coreConfig');
  const pluginConfig = ConfigControl.get('config') || {};
  const webAgentConfig = coreConfig?.tools?.webAgent || {};
  const botLogDiagnosisTool = coreConfig?.tools?.logDiagnosis?.enabled === true
    && pluginConfig.logDiagnosis !== false
    ? buildBotLogDiagnosisTool(toolCtx, pluginConfig)
    : null;
  const agentAutoTools = (() => {
    try {
      return buildAgentAutoTools(toolCtx) || [];
    } catch (error) {
      logger.warn(`[toolRegistry] 聊天自动 Agent 工具初始化失败: ${error.message}`);
      return [];
    }
  })();
  const webAgentTools = webAgentConfig.enabled === true
    && webAgentConfig.allowDownloads === true
    && toolCtx.groupId
    ? [{
        name: 'download_web_file',
        description: '使用受限网页 Agent 下载一个公网文件并直接发送到当前群。只有用户明确要求下载、保存或发送文件时才调用；不要下载网页正文、未知链接或可能包含敏感内容的文件。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '需要下载的公网文件 URL' },
            filename: { type: 'string', description: '可选的群文件名，不要包含路径' },
            timeout_ms: { type: 'integer', description: '可选，下载超时时间（毫秒）' },
          },
          required: ['url'],
        },
        returnToAI: true,
        stopOnFailure: true,
        handler: downloadWebFile,
      }]
    : [];
  const openReachConfig = await isOpenReachAvailable();
  const openReachTools = openReachConfig
    ? [
        {
          name: 'image_search',
          description: '按关键词搜索网络图片，返回经过可下载校验的图片直链、缩略图与来源页面。当用户想找图片、照片、壁纸、表情包素材时调用；不要用于下载文件到群。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '图片搜索关键词' },
              limit: { type: 'integer', description: '返回图片数量，建议 3-10' },
              region: { type: 'string', description: '可选，搜索区域，如 CN 或 US' },
              timeout_ms: { type: 'integer', description: '可选，本次搜索超时时间（毫秒）' },
            },
            required: ['query'],
          },
          returnToAI: true,
          stopOnFailure: true,
          handler: imageSearchTool,
        },
        {
          name: 'read_public_api',
          description: '读取公网 JSON、文本或 raw 源码内容（GitHub API、raw.githubusercontent.com、公开数据接口等）。仅支持 GET/HEAD，不能访问需要登录、Token 或内网地址的资源；普通网页正文请改用 fetch_web_markdown。',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '公网 JSON/文本/raw 资源地址' },
              max_chars: { type: 'integer', description: '返回正文最大字符数，默认 30000' },
              timeout_ms: { type: 'integer', description: '可选，本次读取超时时间（毫秒）' },
            },
            required: ['url'],
          },
          returnToAI: true,
          stopOnFailure: true,
          handler: readPublicApiTool,
        },
      ]
    : [];
  return [
    {
      name: 'search_web',
      description: '使用内置搜索工具搜索最新网页、文档或指定站点内容。适用于需要外部实时信息时。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词',
          },
          site: {
            type: 'string',
            description: '限定搜索的站点域名，可选',
          },
          filetype: {
            type: 'string',
            description: '限定文件类型，如 pdf/docx/txt，可选',
          },
          limit: {
            type: 'integer',
            description: '返回结果数量，建议 1-10',
          },
          fetch_full: {
            type: 'boolean',
            description: '是否获取完整正文，可选',
          },
          timeout_ms: {
            type: 'integer',
            description: '本次搜索超时时间，可选',
          },
        },
        required: ['query'],
      },
      returnToAI: true,
      stopOnFailure: true,
      handler: searchWeb,
    },
    {
      name: 'fetch_web_markdown',
      description: '读取指定网页正文并转换为 Markdown，适用于搜索后继续阅读网页内容。',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '需要读取的网页地址',
          },
          max_length: {
            type: 'integer',
            description: '返回 Markdown 的最大字符数，可选',
          },
          timeout_ms: {
            type: 'integer',
            description: '本次网页读取超时时间，可选',
          },
        },
        required: ['url'],
      },
      returnToAI: true,
      stopOnFailure: true,
      handler: fetchWebMarkdown,
    },
    ...webAgentTools,
    ...openReachTools,
    ...(botLogDiagnosisTool ? [botLogDiagnosisTool] : []),
    ...agentAutoTools,
    ...getTtsTools(),
    ...(commandBridgeTool ? [commandBridgeTool] : []),
  ];
}

export { downloadWebFile, fetchWebMarkdown, searchWeb, imageSearchTool, readPublicApiTool };
