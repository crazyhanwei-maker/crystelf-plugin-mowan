import fs from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';

const root = process.cwd();
const defaultConfigPath = path.join(root, 'config', 'config.json');
const requestTimeoutMs = Math.max(1000, Number(process.env.WEB_CONSOLE_SMOKE_TIMEOUT_MS || 8000) || 8000);
const cookieJar = new Map();
let csrfToken = '';

const protectedPages = [
  { path: '/index.html', text: '魔丸控制台' },
  { path: '/dependency-check.html', text: '依赖健康面板' },
  { path: '/file-browser.html', text: '文件浏览编辑器' },
  { path: '/plugin-settings.html', text: '插件设置中心' },
  { path: '/config-diagnostics.html', text: '配置来源诊断' },
  { path: '/frontend-diagnostics.html', text: '前端错误诊断' },
  { path: '/console-diagnostics.html', text: '控制台诊断' },
  { path: '/group-summary-diagnostics.html', text: '群总结诊断' },
  { path: '/bot-plugins.html', text: '机器人插件管理' },
  { path: '/group-management.html', text: '群管理' },
  { path: '/qq-simulator.html', text: '模拟调试' },
  { path: '/command-center.html', text: '命令中心' },
  { path: '/agent-workbench.html', text: 'Agent 工作台' },
  { path: '/memory-center.html', text: '记忆与人设中心' },
  { path: '/data-insight.html', text: '数据洞察中心' },
  { path: '/trace-center.html', text: 'AI 对话 Trace' },
  { path: '/version-update.html', text: '版本检查与安全更新' },
  { path: '/update-backups.html', text: '更新备份与回滚' },
  { path: '/data-management.html', text: '数据导出与清理' },
];

function isStructuredVersionCheckPayload(data) {
  return Boolean(data)
    && typeof data.success === 'boolean'
    && typeof data.status === 'string'
    && typeof data.updateAvailable === 'boolean'
    && ['localVersion', 'localCommit', 'branch', 'remoteUrl', 'checkedAt'].every(key => typeof data[key] === 'string')
    && typeof data.dirty === 'boolean'
    && typeof data.cached === 'boolean'
    && (data.success !== false || typeof data.error === 'string');
}

function validateVersionCheckPayload(data, options = {}) {
  if (!isStructuredVersionCheckPayload(data)) return false;
  if (options.isolated !== true) return true;
  return data.success === true
    && data.status === 'up_to_date'
    && typeof data.localCommit === 'string'
    && data.localCommit.length > 0
    && data.remoteCommit === data.localCommit;
}

const apiChecks = [
  {
    path: '/api/auth/status',
    label: '登录状态',
    validate: data => data && data.success === true && typeof data.loginConfigured === 'boolean',
  },
  {
    path: '/api/overview',
    label: '首页总览',
    validate: data => data?.plugin && data?.runtime,
  },
  {
    path: '/api/version/check',
    label: '版本检查',
    timeoutMs: 45000,
    validate: data => validateVersionCheckPayload(data),
    validateIsolated: data => validateVersionCheckPayload(data, { isolated: true }),
  },
  {
    path: '/api/plugin-catalog',
    label: '插件目录',
    timeoutMs: 45000,
    validate: data => data?.success === true
      && typeof data.generatedAt === 'string'
      && !Number.isNaN(Date.parse(data.generatedAt))
      && Array.isArray(data.categories)
      && Array.isArray(data.items)
      && data.summary
      && ['total', 'installed', 'installable', 'categories'].every(key => Number.isInteger(data.summary[key]))
      && data.summary.total === data.items.length
      && data.summary.categories === data.categories.length
      && data.sourceState
      && typeof data.sourceState.remoteLoaded === 'boolean'
      && typeof data.sourceState.remoteError === 'string'
      && data.items.some(item => item.id === 'yunzai-blacklist-plugin')
      && (data.sourceState.remoteLoaded === true || data.items.length > 0),
  },
  {
    path: '/api/health',
    label: '健康检查',
    validate: data => data?.summary && Array.isArray(data?.issues),
  },
  {
    path: '/api/tasks',
    label: '任务中心',
    validate: data => data?.success === true && Array.isArray(data?.tasks),
  },
  {
    path: '/api/trace-center',
    label: 'AI 对话 Trace 列表',
    validate: data => data?.success === true && Array.isArray(data?.items) && typeof data.stats === 'object',
  },
  {
    path: '/api/plugin-update/task',
    label: '版本安全更新任务状态',
    validate: data => data?.success === true && typeof data.busy === 'boolean' && ('job' in data),
  },
  {
    path: '/api/plugin-update/backups',
    label: '更新备份中心',
    validate: data => data?.success === true
      && Array.isArray(data?.updateBackups)
      && Array.isArray(data?.scheduledBackups)
      && data?.summary
      && Number.isInteger(data.summary.count)
      && data?.settings
      && Number.isInteger(data.settings.retentionDays),
  },
  {
    path: '/api/data-management/overview',
    label: '数据导出与清理概览',
    validate: data => data?.success === true && data?.totals && typeof data.totals.memories === 'number' && Array.isArray(data?.sessions),
  },
  {
    path: '/api/data-management/backups',
    label: '数据备份列表',
    validate: data => data?.success === true && Array.isArray(data?.items),
  },
  {
    path: '/api/data-management/preview',
    label: '数据清理预览（只读）',
    method: 'POST',
    body: { datasets: ['memories'], filters: { query: '__smoke_no_match_query__' } },
    validate: data => data?.success === true && typeof data?.planToken === 'string' && data?.effectiveTotal === 0,
  },
  {
    path: '/api/memory-library',
    label: '记忆与人设',
    validate: data => data?.success === true && Array.isArray(data?.items) && data?.stats,
  },
  {
    path: '/api/command-center',
    label: '命令中心',
    validate: data => data?.success === true
      && Array.isArray(data?.data?.commands)
      && data?.data?.summary
      && Array.isArray(data?.data?.risks)
      && data?.data?.bridge?.config
      && Array.isArray(data?.data?.bridge?.commands),
  },
  {
    path: '/api/command-center/bridge',
    label: '命令桥接安全默认值保存',
    method: 'POST',
    body: {
      enabled: false,
      confirmationTimeoutMs: 60000,
      maxCommandLength: 200,
      policies: [],
    },
    validate: data => data?.success === true
      && data?.data?.config?.enabled === false
      && Array.isArray(data?.data?.config?.policies),
  },
  {
    path: '/api/agent-workbench',
    label: 'Agent 工作台',
    validate: data => data?.success === true
      && data?.data?.config
      && Array.isArray(data?.data?.providers)
      && Array.isArray(data?.data?.workspaces)
      && Array.isArray(data?.data?.tasks),
  },
  {
    path: '/api/agent-workbench/stats',
    label: 'Agent 用量统计',
    validate: data => data?.success === true
      && data?.stats
      && typeof data.stats.taskCount === 'number'
      && data.stats.usage
      && typeof data.stats.usage.total === 'number',
  },
  {
    path: '/api/agent-workbench/settings',
    label: 'Agent 工作台安全默认值保存',
    method: 'POST',
    body: {
      enabled: false,
      defaultProvider: 'opencode',
      timeoutMs: 300000,
      maxConcurrentTasks: 1,
      providers: { opencode: true },
      customApi: { enabled: false, baseApi: '', apiKey: '', model: '', userAgent: '' },
      writeEnabled: false,
      allowNetwork: false,
      allowAllDirectories: false,
      writableWorkspaces: { plugin: true, plugins: false, yunzai: false },
    },
    validate: data => data?.success === true
      && data?.data?.config?.enabled === false
      && data?.data?.config?.writeEnabled === false
      && data?.data?.config?.maxConcurrentTasks === 1,
  },
  {
    path: '/api/agent-workbench/settings',
    label: 'Agent 自定义 API 保存与密钥脱敏',
    method: 'POST',
    body: {
      enabled: false,
      defaultProvider: 'opencode',
      timeoutMs: 300000,
      maxConcurrentTasks: 1,
      providers: { opencode: true },
      customApi: {
        enabled: true,
        baseApi: 'https://agent-smoke.example.com/v1',
        apiKey: 'agent-smoke-secret',
        model: 'agent-smoke-model',
        userAgent: 'crystelf-agent-smoke',
      },
      writeEnabled: false,
      allowNetwork: false,
      allowAllDirectories: false,
      writableWorkspaces: { plugin: true, plugins: false, yunzai: false },
    },
    validate: data => data?.success === true
      && data?.data?.config?.customApi?.enabled === true
      && data?.data?.config?.customApi?.baseApi === 'https://agent-smoke.example.com/v1'
      && data?.data?.config?.customApi?.apiKey === '已配置'
      && !JSON.stringify(data).includes('agent-smoke-secret'),
  },
  {
    path: '/api/global-search?q=命令&limit=8',
    label: '全局搜索',
    validate: data => data?.success === true
      && Array.isArray(data?.data?.items)
      && data?.data?.summary
      && data?.data?.sourceSummary,
  },
  {
    path: '/api/group-summary/diagnostics',
    label: '群总结诊断',
    validate: data => data?.success === true
      && data?.data?.summary
      && Array.isArray(data?.data?.groups)
      && Array.isArray(data?.data?.recommendations),
  },
  {
    path: '/api/config/diagnostics',
    label: '配置来源诊断',
    validate: data => data?.success === true
      && data?.data?.summary
      && Array.isArray(data?.data?.allFiles)
      && Array.isArray(data?.data?.effectiveFields),
  },
  {
    path: '/api/api-settings/test-target',
    label: 'API 单项草稿测试',
    method: 'POST',
    body: {
      target: 'ai-main',
      role: 'fallback',
      payload: {
        ai: {
          fallbackApi: {
            enabled: false,
          },
        },
      },
    },
    validate: data => data?.target === 'ai-main'
      && data?.role === 'fallback'
      && data?.configSource === 'draft'
      && data?.success === false
      && typeof data?.error === 'string'
      && data.error.trim().length > 0,
  },
];

function logPass(message) {
  console.log(`✓ ${message}`);
}

function logSkip(message) {
  console.log(`- 跳过：${message}`);
}

function fail(message) {
  throw new Error(message);
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function getRuntimeConfigPath() {
  return path.join(
    process.env.CRYSTELF_DATA_DIR ? path.resolve(process.env.CRYSTELF_DATA_DIR) : path.resolve(root, '..', '..', 'data', 'crystelf'),
    'config.json',
  );
}

async function readLocalConfig() {
  return {
    ...((await readJsonFile(defaultConfigPath)) || {}),
    ...((await readJsonFile(getRuntimeConfigPath())) || {}),
  };
}

function formatHostForUrl(host = '') {
  const value = String(host || '').trim();
  if (!value || value === '0.0.0.0') return '127.0.0.1';
  if (value === '::') return '[::1]';
  if (value.includes(':') && !value.startsWith('[')) return `[${value}]`;
  return value;
}

function normalizeBaseUrl(value = '') {
  const url = new URL(String(value || '').trim());
  if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

function getSmokeToken(config = {}) {
  return String(
    process.env.WEB_CONSOLE_SMOKE_TOKEN
    || process.env.WEB_CONSOLE_TOKEN
    || config.webConsoleToken
    || '',
  ).trim();
}

function splitSetCookieHeader(value = '') {
  return String(value || '')
    .split(/,(?=\s*[^;,]+=)/)
    .map(item => item.trim())
    .filter(Boolean);
}

function storeResponseCookies(response) {
  const setCookieHeaders = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : splitSetCookieHeader(response.headers.get('set-cookie') || '');

  for (const header of setCookieHeaders) {
    const cookiePair = String(header || '').split(';', 1)[0];
    const index = cookiePair.indexOf('=');
    if (index <= 0) continue;

    const name = cookiePair.slice(0, index).trim();
    const value = cookiePair.slice(index + 1).trim();
    if (!name) continue;

    if (/;\s*max-age=0(?:;|$)/i.test(header)) {
      cookieJar.delete(name);
    } else {
      cookieJar.set(name, value);
    }
  }
}

function getCookieHeader() {
  return Array.from(cookieJar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

async function request(baseUrl, pathname, options = {}) {
  const url = new URL(pathname, baseUrl);
  const headers = {
    Accept: options.accept || '*/*',
    'User-Agent': 'crystelf-webconsole-smoke/1.0',
    ...(options.headers || {}),
  };
  const cookie = getCookieHeader();
  if (cookie) {
    headers.Cookie = cookie;
  }

  const method = String(options.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    headers.Origin = baseUrl.origin;
    headers.Referer = new URL('/login.html', baseUrl).href;
    if (csrfToken) {
      headers['X-Crystelf-CSRF'] = csrfToken;
    }
  }

  const response = await fetch(url, {
    ...options,
    method,
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(Math.max(requestTimeoutMs, Number(options.timeoutMs) || 0)),
  });
  storeResponseCookies(response);
  return response;
}

async function readJsonResponse(response, pathname) {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    fail(`${pathname} 返回 HTTP ${response.status}${data?.error ? `：${data.error}` : ''}`);
  }
  return data;
}

async function fetchText(baseUrl, pathname) {
  const response = await request(baseUrl, pathname, { accept: 'text/html,*/*' });
  if (response.status !== 200) {
    const location = response.headers.get('location');
    fail(`${pathname} 返回 HTTP ${response.status}${location ? `，跳转到 ${location}` : ''}`);
  }
  return await response.text();
}

function collectStaticResources(html = '', baseUrl) {
  const resources = new Set();
  const pattern = /<(?:script|link)\b[^>]*(?:src|href)=["']([^"']+)["']/gi;
  for (const match of html.matchAll(pattern)) {
    const raw = String(match[1] || '').trim();
    if (!raw || raw.startsWith('#') || /^data:/i.test(raw)) {
      continue;
    }

    const url = new URL(raw, baseUrl);
    if (url.origin !== baseUrl.origin) {
      continue;
    }

    const ext = path.posix.extname(url.pathname).toLowerCase();
    if (ext === '.css' || ext === '.js' || ext === '.mjs') {
      resources.add(`${url.pathname}${url.search || ''}`);
    }
  }
  return resources;
}

async function login(baseUrl, token) {
  const response = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ token }),
  });
  const data = await readJsonResponse(response, '/api/auth/login');
  if (data?.authorized !== true) {
    fail('/api/auth/login 没有返回已登录状态');
  }
  csrfToken = String(data.csrfToken || '').trim();
  logPass('控制台登录成功');
}

async function checkApi(baseUrl, check, options = {}) {
  const requestOptions = { accept: 'application/json', timeoutMs: check.timeoutMs };
  if (check.method) {
    requestOptions.method = check.method;
  }
  if (check.body !== undefined) {
    requestOptions.headers = { 'Content-Type': 'application/json; charset=utf-8' };
    requestOptions.body = JSON.stringify(check.body);
  }
  const response = await request(baseUrl, check.path, requestOptions);
  const data = await readJsonResponse(response, check.path);
  const validate = options.isolated === true && typeof check.validateIsolated === 'function'
    ? check.validateIsolated
    : check.validate;
  if (!validate(data)) {
    fail(`${check.path} 返回结构不符合预期`);
  }
  logPass(`${check.label}接口正常`);
}

// 起一个假的 OpenAI 兼容供应商，验证「获取模型」真的会向 Base URL 请求 /v1/models
async function withFakeModelProvider(run) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'smoke-model-b' }, { id: 'smoke-model-a' }, { id: 'smoke-model-a' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      if (body.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (Array.isArray(body.tools) && body.tools.length) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'smoke-tools',
          choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{"value":"ok"}' } }] } }],
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'smoke-chat',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function checkAgentTaskMaintenance(baseUrl) {
  const payloadResponse = await request(baseUrl, '/api/agent-workbench', { accept: 'application/json' });
  const payload = await readJsonResponse(payloadResponse, '/api/agent-workbench');
  const config = payload?.data?.config || {};
  const pagination = payload?.data?.taskPagination || {};
  if (Number(config.maxStoredTasks) < 40 || Number(config.maxArchivedTasks) < 0 || Number(pagination.limit) < 1
    || config.taskTokenBudget === undefined || config.taskCostBudget === undefined) {
    fail(`Agent 工作台会话保留/分页/预算字段异常：${JSON.stringify({ maxStoredTasks: config.maxStoredTasks, maxArchivedTasks: config.maxArchivedTasks, taskTokenBudget: config.taskTokenBudget, taskCostBudget: config.taskCostBudget, pagination })}`);
  }

  const stopResponse = await request(baseUrl, '/api/agent-workbench/tasks/stop-all', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ confirmed: true }),
  });
  const stopData = await readJsonResponse(stopResponse, '/api/agent-workbench/tasks/stop-all');
  if (stopData?.success !== true || !Array.isArray(stopData?.canceled)) {
    fail(`/api/agent-workbench/tasks/stop-all 返回异常：${JSON.stringify(stopData)}`);
  }

  const priorityResponse = await request(baseUrl, '/api/agent-workbench/tasks/not-found/priority', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ priority: 'high' }),
  });
  if (priorityResponse.status !== 404) {
    fail(`不存在的会话调整优先级应返回 404，实际 HTTP ${priorityResponse.status}`);
  }

  const pinResponse = await request(baseUrl, '/api/agent-workbench/tasks/not-found/pin', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ pinned: true }),
  });
  if (pinResponse.status !== 404) {
    fail(`不存在的会话置顶应返回 404，实际 HTTP ${pinResponse.status}`);
  }

  const mcpTestResponse = await request(baseUrl, '/api/agent-workbench/zcode/mcp-test', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ name: 'smoke-mcp', type: 'stdio', config: { command: '' } }),
  });
  const mcpTestData = await readJsonResponse(mcpTestResponse, '/api/agent-workbench/zcode/mcp-test');
  if (mcpTestData?.success !== true || mcpTestData?.ok !== false) {
    fail(`ZCode MCP 配置检查返回异常：${JSON.stringify(mcpTestData)}`);
  }
  logPass('Agent 会话保留、分页、预算、置顶、优先级、全部停止与 MCP 检查接口正常');

  const inspectResponse = await request(baseUrl, '/api/agent-workbench/zcode/inspect', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ action: 'all', workspaceId: 'plugin' }),
  });
  const inspectData = await readJsonResponse(inspectResponse, '/api/agent-workbench/zcode/inspect');
  if (inspectData?.success !== true || !inspectData?.workflows) {
    fail(`ZCode app-server 运行状态接口返回异常：${JSON.stringify(inspectData)}`);
  }
  logPass('ZCode app-server 运行状态接口正常');

  // MCP 已拆分到独立 action，避免慢连接拖住工作流/会话结果
  const mcpInspectResponse = await request(baseUrl, '/api/agent-workbench/zcode/inspect', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ action: 'mcp', workspaceId: 'plugin', mode: 'status' }),
  });
  const mcpInspectData = await readJsonResponse(mcpInspectResponse, '/api/agent-workbench/zcode/inspect?action=mcp');
  if (mcpInspectData?.success !== true || mcpInspectData?.supported === false || !Array.isArray(mcpInspectData?.statuses)) {
    fail(`ZCode MCP 独立刷新接口返回异常：${JSON.stringify(mcpInspectData)}`);
  }
  logPass('ZCode MCP 独立刷新接口正常');

  const presetsResponse = await request(baseUrl, '/api/agent-workbench/provider-presets', {
    accept: 'application/json',
  });
  const presetsData = await readJsonResponse(presetsResponse, '/api/agent-workbench/provider-presets');
  if (presetsData?.success !== true || !Array.isArray(presetsData?.presets) || !presetsData.presets.length) {
    fail(`运行时供应商预设接口返回异常：${JSON.stringify(presetsData)}`);
  }
  logPass('运行时供应商预设接口正常');

  const invalidMcpResponse = await request(baseUrl, '/api/agent-workbench/opencode/mcp', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ action: 'connect', name: '../bad', workspaceId: 'plugin' }),
  });
  if (invalidMcpResponse.status !== 400) {
    fail(`OpenCode MCP 非法名称应返回 400，实际 HTTP ${invalidMcpResponse.status}`);
  }
  logPass('OpenCode MCP 服务名校验正常');
}

async function checkProviderModels(baseUrl) {
  await withFakeModelProvider(async providerBase => {
    const response = await request(baseUrl, '/api/agent-workbench/provider-models', {
      method: 'POST',
      accept: 'application/json',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ name: 'smoke-provider', baseApi: providerBase, apiKey: 'smoke-key', apiProtocol: 'openai' }),
    });
    const data = await readJsonResponse(response, '/api/agent-workbench/provider-models');
    if (data?.success !== true || !Array.isArray(data?.models)) {
      fail('/api/agent-workbench/provider-models 没有返回模型列表');
    }
    if (data.models.join(',') !== 'smoke-model-a,smoke-model-b') {
      fail(`/api/agent-workbench/provider-models 模型列表不符合预期：${data.models.join(',')}`);
    }
    logPass('Agent 供应商模型列表拉取接口正常');

    const testResponse = await request(baseUrl, '/api/agent-workbench/provider-test', {
      method: 'POST',
      accept: 'application/json',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        name: 'smoke-provider',
        baseApi: providerBase,
        apiKey: 'smoke-key',
        apiProtocol: 'openai',
        models: ['smoke-model-a'],
      }),
    });
    const testData = await readJsonResponse(testResponse, '/api/agent-workbench/provider-test');
    if (testData?.success !== true || testData?.ok !== true || testData?.preview !== 'OK' || testData?.model !== 'smoke-model-a') {
      fail(`/api/agent-workbench/provider-test 返回不符合预期：${JSON.stringify(testData)}`);
    }
    logPass('Agent 供应商连接测试接口正常');

    for (const [mode, validate, label] of [
      ['stream', data => data?.ok === true && data?.stream === true && data?.preview === 'OK', '流式响应'],
      ['tools', data => data?.ok === true && data?.toolCall === 'ping', '工具调用'],
    ]) {
      const modeResponse = await request(baseUrl, '/api/agent-workbench/provider-test', {
        method: 'POST',
        accept: 'application/json',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          name: 'smoke-provider',
          baseApi: providerBase,
          apiKey: 'smoke-key',
          apiProtocol: 'openai',
          models: ['smoke-model-a'],
          model: 'smoke-model-a',
          mode,
        }),
      });
      const modeData = await readJsonResponse(modeResponse, `/api/agent-workbench/provider-test?mode=${mode}`);
      if (modeData?.success !== true || !validate(modeData)) {
        fail(`Agent 供应商${label}测试返回不符合预期：${JSON.stringify(modeData)}`);
      }
      logPass(`Agent 供应商连接测试（${label}）正常`);
    }
  });

  // 缺 Base URL 时必须是 400 业务错误，而不是 500
  const invalidResponse = await request(baseUrl, '/api/agent-workbench/provider-models', {
    method: 'POST',
    accept: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ name: 'smoke-provider' }),
  });
  const invalidData = await invalidResponse.json().catch(() => null);
  if (invalidResponse.status !== 400 || invalidData?.code !== 'AGENT_PROVIDER_BASE_API_REQUIRED') {
    fail(`/api/agent-workbench/provider-models 缺少 Base URL 时返回 HTTP ${invalidResponse.status}`);
  }
  logPass('Agent 供应商模型列表缺参校验正常');
}

function getIsolatedSmokeToken() {
  return String(process.env.WEB_CONSOLE_SMOKE_TOKEN || 'crystelf-smoke-token').trim();
}

function createIsolatedRemoteTransports() {
  return {
    versionRemote: async ({ localCommit, branch }) => ({
      commit: localCommit,
      ref: `refs/heads/${branch}`,
    }),
    versionChecker: {
      isAncestor: async (ancestor, descendant) => ancestor === descendant,
    },
    fetch: async () => {
      throw new Error('隔离 smoke 禁止访问远端 HTTP');
    },
    fetchText: async () => {
      throw new Error('隔离 smoke 模拟远程目录不可用');
    },
  };
}

async function loadIsolatedWebConsoleModules() {
  const ConfigControl = (await import('../lib/config/configControl.js')).default;
  const { startWebConsole, stopWebConsole } = await import('../lib/webConsole/server.js');
  return { ConfigControl, startWebConsole, stopWebConsole };
}

async function startIsolatedWebConsole(loadModules = loadIsolatedWebConsoleModules) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crystelf-webconsole-smoke-'));
  const token = getIsolatedSmokeToken();
  const preferredPort = Math.min(65535, Math.max(1, Number(process.env.WEB_CONSOLE_SMOKE_PORT || 27991) || 27991));
  const runtime = { dataDir, previousDataDir: process.env.CRYSTELF_DATA_DIR, token };

  try {
    await fs.writeFile(path.join(dataDir, 'config.json'), `${JSON.stringify({
      webConsole: true,
      webConsoleToken: token,
      webConsoleReadOnly: false,
      webConsoleHost: '127.0.0.1',
      webConsolePort: preferredPort,
      webConsolePortAutoIncrement: true,
    }, null, 2)}\n`, 'utf8');

    process.env.CRYSTELF_DATA_DIR = dataDir;
    globalThis.logger = {
      info: (...args) => console.log('[info]', ...args),
      warn: (...args) => console.log('[warn]', ...args),
      error: (...args) => console.error('[error]', ...args),
      mark: (...args) => console.log('[mark]', ...args),
    };

    const { ConfigControl, startWebConsole, stopWebConsole } = await loadModules();
    runtime.ConfigControl = ConfigControl;
    runtime.stopWebConsole = stopWebConsole;
    await ConfigControl.init();
    const info = await startWebConsole({ remoteTransports: createIsolatedRemoteTransports() });
    if (!info?.url) {
      throw new Error('隔离控制台启动失败，没有返回访问地址');
    }
    runtime.baseUrl = normalizeBaseUrl(info.url);
    return runtime;
  } catch (error) {
    try {
      await cleanupIsolatedWebConsole(runtime);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `隔离控制台启动失败，且启动回滚失败：${cleanupError.message}`);
    }
    throw error;
  }
}

async function cleanupIsolatedWebConsole(isolated) {
  if (!isolated) return;
  const errors = [];
  try {
    await isolated.stopWebConsole?.();
  } catch (error) {
    errors.push(`隔离控制台关闭失败：${error.message}`);
  }
  try {
    await isolated.ConfigControl?.closeWatchers?.();
  } catch (error) {
    errors.push(`配置 watcher 关闭失败：${error.message}`);
  }
  if (isolated.previousDataDir === undefined) {
    delete process.env.CRYSTELF_DATA_DIR;
  } else {
    process.env.CRYSTELF_DATA_DIR = isolated.previousDataDir;
  }
  try {
    await fs.rm(isolated.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    errors.push(`临时目录清理失败：${error.message}`);
  }
  if (errors.length > 0) throw new Error(errors.join('；'));
}

async function checkProtectedPages(baseUrl) {
  const resources = new Set();
  for (const page of protectedPages) {
    const html = await fetchText(baseUrl, page.path);
    if (!html.includes(page.text)) {
      fail(`${page.path} 未找到关键文案：${page.text}`);
    }
    collectStaticResources(html, baseUrl).forEach(item => resources.add(item));
    logPass(`${page.path} 页面可访问`);
  }

  for (const resource of resources) {
    const response = await request(baseUrl, resource);
    if (response.status !== 200) {
      fail(`${resource} 静态资源返回 HTTP ${response.status}`);
    }
  }
  logPass(`静态资源可访问：${resources.size} 个`);
}

async function runSmokeChecks(baseUrl, token, options = {}) {

  console.log(`控制台 smoke test：${baseUrl.origin}`);

  let authStatus;
  try {
    const loginHtml = await fetchText(baseUrl, '/login.html');
    if (!loginHtml.includes('魔丸控制台') || !loginHtml.includes('登录口令')) {
      fail('/login.html 未找到登录页关键文案');
    }
    logPass('/login.html 页面可访问');

    const response = await request(baseUrl, '/api/auth/status', { accept: 'application/json' });
    authStatus = await readJsonResponse(response, '/api/auth/status');
    csrfToken = String(authStatus?.csrfToken || '').trim();
    logPass('登录状态接口可访问');
  } catch (error) {
    fail(`控制台连接失败：${error.message}。请确认控制台已启动，或通过 WEB_CONSOLE_SMOKE_URL 指定地址。`);
  }

  if (authStatus?.authorized !== true && authStatus?.loginConfigured === true) {
    if (!token) {
      fail('控制台需要登录，但没有找到口令。请设置 WEB_CONSOLE_SMOKE_TOKEN，或确认 config/config.json 已写入 webConsoleToken。');
    }
    await login(baseUrl, token);
  }

  if (authStatus?.bootstrapMode === true) {
    const html = await fetchText(baseUrl, '/plugin-settings.html?bootstrap=1');
    if (!html.includes('插件设置中心')) {
      fail('/plugin-settings.html?bootstrap=1 未找到初始化页关键文案');
    }
    logPass('初始化设置页可访问');
    logSkip('当前处于首次初始化模式，暂不检查需要完整登录会话的页面');
  } else {
    for (const check of apiChecks) {
      await checkApi(baseUrl, check, options);
    }
    await checkProviderModels(baseUrl);
    await checkAgentTaskMaintenance(baseUrl);
    await checkProtectedPages(baseUrl);
  }

  console.log('控制台 smoke test 通过');
}

async function main() {
  const externalUrl = process.env.WEB_CONSOLE_SMOKE_URL || process.env.WEB_CONSOLE_URL || '';
  let isolated = null;
  try {
    if (externalUrl) {
      const config = await readLocalConfig();
      const baseUrl = normalizeBaseUrl(externalUrl);
      await runSmokeChecks(baseUrl, getSmokeToken(config), { isolated: false });
      return;
    }

    isolated = await startIsolatedWebConsole();
    await runSmokeChecks(isolated.baseUrl, isolated.token, { isolated: true });
  } finally {
    await cleanupIsolatedWebConsole(isolated);
  }
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error?.message || error);
    process.exit(1);
  });
