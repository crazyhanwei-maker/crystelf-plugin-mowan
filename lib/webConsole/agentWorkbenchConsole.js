import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'node:os';
import path from 'path';
import { spawn } from 'child_process';
import Path from '../../constants/path.js';
import {
  applyCustomVariantValue,
  buildBundledOpenCodeEnvironment,
  getBundledOpenCodeModelRef,
  isBundledOpenCodeBootstrapError,
  resolveBundledOpenCodeBootstrapCommand,
  resolveBundledOpenCodeCommand,
} from './bundledOpenCodeRuntime.js';
import {
  abortZcodeTask,
  cleanupZcodeStateDirs,
  createBundledZcodeTaskId,
  getBundledZcodeStateRoot,
  listBundledZcodeCapabilities,
  resolveBundledZcodeCommand,
  runZcodeTask,
  scrubZcodeTaskProviderConfigs,
} from './bundledZcodeRuntime.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';
import {
  buildZcodeProtocolMcpServers,
  disconnectZcodeAppServerPool,
  inspectBundledZcodeMcp,
  getBundledZcodeWorkflow,
  inspectBundledZcodeOverview,
  inspectBundledZcodeSubagents,
  inspectBundledZcodeWorkflows,
  manageBundledZcodeWorkflow,
  readBundledZcodeSession,
} from './zcodeAppServer.js';
import {
  readZcodePermissionRules,
  readZcodeSessionState,
  readZcodeLastTurnUsage,
  revokeZcodePermissionRule,
  readZcodeSessionPartsCached,
  buildZcodeAssistantTimelines,
  readOpenCodeSessionPartsCached,
  buildOpenCodeAssistantTimelines,
} from './zcodeSessionStore.js';
import { flushRetainedAppServerCloses, runZcodeAppServerForkTask, runZcodeAppServerTask } from './zcodeAppServerSession.js';
import { normalizeAiProtocol } from '../../modules/openai/protocolAdapter.js';
import { buildAiUserAgentHeaders } from '../ai/userAgent.js';
import {
  buildZcodeCheckpointCommand,
  buildZcodeGoalCommand,
  mergeZcodeCheckpoints,
  mergeZcodeGoalEvent,
  normalizeZcodeCheckpointList,
  normalizeZcodeCheckpointTarget,
  normalizeZcodeGoal,
  parseZcodeGoalCommandResponse,
  resolveZcodeReasoningLevel,
} from '../ai/zcodeSession.js';
import {
  mergeZcodeWorkflowEvent,
  normalizeZcodeWorkflowRuns,
} from '../ai/zcodeWorkflow.js';
import {
  appendLiveTimelineReasoningDelta,
  appendLiveTimelineTextDelta,
  breakLiveTimelineText,
  endLiveTimelineReasoning,
  finalizeLiveTimelineItems,
  finishLiveTimelineTool,
  getLiveTimelineSnapshot,
  rebuildLiveTimelineFromOpenCodeSteps,
  resetLiveTimeline,
  serializeLiveTimelineItem,
  setOpenCodeLiveTimelinePart,
  startLiveTimelineTextSegment,
  startLiveTimelineTool,
  upsertOpenCodeLiveTimelineTool,
} from './agentLiveTimeline.js';
import { buildOpenAiCompatibleUrl, getPricingConfig } from './webConsoleConfig.js';
import { WEB_CONSOLE_REQUEST_BODY_MAX_BYTES } from './webConsoleConstants.js';
import { copyAgentBackupSnapshot, createAgentRestoreStorage, getAgentBackupPaths, validateAgentBackup } from './agentBackupStorage.js';
import { logAiUsage, resolveModelPricing, calculateUsageCost } from '../ai/usageLogger.js';

const AGENT_TASK_STORE_DEFAULT = 200;
const AGENT_ARCHIVED_STORE_DEFAULT = 200;
const AGENT_TASK_STORE_MIN = 40;
const AGENT_TASK_STORE_MAX = 1000;
const AGENT_TASK_LIST_DEFAULT = 30;
const AGENT_MESSAGE_LIMIT = 40;
// 逐条记账去重键的落盘上限：只保留最近一批，足够覆盖续聊回读窗口；
// 再早的消息若被回读到，重新记一次的代价远小于无限增长的任务文件。
const AGENT_USAGE_LOGGED_MESSAGE_LIMIT = 400;
// 分片保留窗口：API 默认只发最近 40 条，更早消息按需分页读取；
// 落盘保留更多历史，避免“加载更早”永远只能拿到最近 40 条。
const AGENT_MESSAGE_STORE_LIMIT = 400;
// 孤立分片清理宽限期：新分片可能尚未写入任务索引（导入/崩溃窗口），24h 内一律保留
const AGENT_ORPHAN_SHARD_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// 搜索时最多为多少个任务加载消息分片，避免一次查询把全部历史分片读进内存
const AGENT_SEARCH_MESSAGE_SCAN_LIMIT = 120;
// 签名逐字段哈希正文；序列化后的单字段上限（content 40k / reasoning 20k）都在此范围内，
// 超长时额外采样尾部，兼顾识别能力与 CPU 开销
const AGENT_SIGNATURE_FIELD_LIMIT = 65536;
const AGENT_SIGNATURE_TAIL_LIMIT = 4096;
// Windows 保留设备名：即使带 `.json` 后缀也会被系统解释成设备文件，
// 用它做消息/附件分片 id 会导致写入失败或写到设备上。分片 id 必须拒绝这些名称。
const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
]);
let activeAgentPricing = null;

export function isSafeTaskStoreId(value = '') {
  const id = String(value || '').trim();
  // 与分片文件名规则保持一致：只允许单层安全字符，避免路径穿越/ADS/设备名
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return false;
  return !WINDOWS_RESERVED_DEVICE_NAMES.has(id.toUpperCase());
}

// app-server 结果只有在“没有保留旧进程状态”时才允许回退 CLI：
// 关闭失败/状态被保留时旧进程仍可能占用状态目录，回退 CLI 会双进程打开同一 sqlite。
// stateRetained===false 表示进程已确认退出并完成 finalize：方法不支持等错误可以安全回退 CLI，
// 不能因为 appServerCloseFailed 字段（关闭调用本身报错）就把已释放的状态目录永久当作占用。
export function shouldFallbackZcodeAppServerToCli(result = {}, fallbackCodes = []) {
  if (!result || result.ok === true) return false;
  if (result.stateRetained === true) return false;
  if (result.stateRetained !== false && result.appServerCloseFailed === true) return false;
  return Array.isArray(fallbackCodes) && fallbackCodes.includes(result.errorCode);
}

export function estimateAgentUsageCost(task = {}, pricing = activeAgentPricing) {
  if (!pricing || pricing.enabled === false) return null;
  const usage = task?.providerId === 'zcode' && task?.zcodeSessionUsage
    ? task.zcodeSessionUsage
    : (task?.usage && typeof task.usage === 'object' ? task.usage : {});
  const input = Math.max(0, Number(usage.input || 0));
  const output = Math.max(0, Number(usage.output || 0));
  if (!input && !output) return null;
  const modelPricing = resolveModelPricing(task?.model || '', pricing);
  const cost = calculateUsageCost(input, output, modelPricing);
  return {
    currency: modelPricing.currencySymbol || pricing.currencySymbol || '$',
    input: cost.prompt_cost,
    output: cost.completion_cost,
    total: cost.total_cost,
  };
}

export function evaluateTaskBudget(task = {}, pricing = activeAgentPricing) {
  const tokenBudget = Math.max(0, Number(task?.tokenBudget || 0));
  const costBudget = Math.max(0, Number(task?.costBudget || 0));
  const budgetUsage = task?.providerId === 'zcode' && task?.zcodeSessionUsage
    ? task.zcodeSessionUsage
    : task?.usage;
  const total = Math.max(0, Number(budgetUsage?.total || 0));
  const cost = estimateAgentUsageCost({ ...task, usage: budgetUsage }, pricing);
  const hits = [];
  if (tokenBudget > 0 && total >= tokenBudget) {
    hits.push(`Token ${Math.round(total)} / ${Math.round(tokenBudget)}`);
  }
  if (costBudget > 0 && cost && cost.total >= costBudget) {
    hits.push(`费用 ${cost.currency}${Number(cost.total).toFixed(4)} / ${cost.currency}${Number(costBudget).toFixed(4)}`);
  }
  return { exceeded: hits.length > 0, hits, total, cost, tokenBudget, costBudget };
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

// 会话存储保留策略：普通会话与归档会话分别计数，避免归档任务挤占活跃会话名额。
// 返回按更新时间倒序排列的保留列表；运行中/排队中任务由调用方额外保护。
export function selectRetainedAgentTasks(tasks = [], limits = {}) {
  const maxStored = clampInteger(limits.maxStoredTasks, AGENT_TASK_STORE_DEFAULT, 1, AGENT_TASK_STORE_MAX);
  const maxArchived = clampInteger(limits.maxArchivedTasks, AGENT_ARCHIVED_STORE_DEFAULT, 0, AGENT_TASK_STORE_MAX);
  const sortByUpdated = (left, right) => String(right?.updatedAt || right?.createdAt || '')
    .localeCompare(String(left?.updatedAt || left?.createdAt || ''));
  const all = (Array.isArray(tasks) ? tasks : []).filter(Boolean).sort(sortByUpdated);
  // 置顶会话优先保留，避免长期未打开被保留窗口淘汰
  const keepOrder = (left, right) => Number(right?.pinned === true) - Number(left?.pinned === true)
    || sortByUpdated(left, right);
  const active = all.filter(task => task.archived !== true).sort(keepOrder).slice(0, maxStored);
  const archived = all.filter(task => task.archived === true).sort(keepOrder).slice(0, maxArchived);
  return [...active, ...archived].sort(sortByUpdated);
}

// ZCode 工具调用 → 控制台实时进度文案（只展示动作与目标，不带工具输出内容）
function describeZcodeToolProgress(event = {}) {
  const toolName = String(event.toolName || '').trim();
  let input = {};
  try {
    input = JSON.parse(String(event.input || '{}'));
  } catch {
    input = {};
  }
  const file = String(input.file_path || input.path || input.notebook_path || '').trim();
  const pattern = String(input.pattern || input.query || input.keyword || '').trim();
  if (toolName === 'Read' && file) return `正在读取：${file}`;
  if (toolName === 'Grep' || toolName === 'Glob') return `正在搜索${pattern ? `：${pattern}` : ''}`;
  if (toolName === 'TodoWrite' || toolName === 'TodoRead') return '正在更新任务清单';
  if (toolName === 'WebFetch') return '正在读取网页';
  if (toolName === 'Skill') return '正在加载技能';
  if (toolName === 'TaskOutput' || toolName === 'TaskStop') return `正在处理后台任务：${toolName}`;
  return `正在调用：${toolName || '工具'}`;
}
const AGENT_WORKSPACE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const AGENT_IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};
const AGENT_MESSAGE_TOOL_LIMIT = 20;

export function serializeZcodeLiveTool(tool = {}) {
  return {
    id: normalizeSingleLine(tool.id || '', 120),
    name: normalizeSingleLine(tool.name || '工具', 120),
    status: normalizeSingleLine(tool.status || 'running', 40),
    input: redactAgentText(tool.input || '').slice(-4000),
    output: redactAgentText(tool.output || '').slice(-8000),
    images: (Array.isArray(tool.images) ? tool.images : [])
      .filter(item => isSafeAgentRasterDataUrl(item?.url))
      .slice(0, 2)
      .map(item => ({
        mime: normalizeSingleLine(item.mime || 'image/png', 80),
        url: String(item.url),
      })),
    startedAt: normalizeSingleLine(tool.startedAt || '', 80),
    finishedAt: normalizeSingleLine(tool.finishedAt || '', 80),
    durationMs: Math.max(0, Number(tool.durationMs || 0)),
  };
}

export function beginZcodeLiveTool(task, name = '工具', input = '', toolCallId = '') {
  if (!Array.isArray(task.liveTools)) task.liveTools = [];
  const requestedId = normalizeSingleLine(toolCallId || '', 120);
  if (requestedId) {
    const existing = task.liveTools.find(tool => tool.id === requestedId);
    if (existing) {
      existing.name = normalizeSingleLine(name || existing.name || '工具', 120);
      if (String(input || '').trim()) existing.input = redactAgentText(input || '').slice(-4000);
      return existing;
    }
  }
  const seq = Math.max(0, Number(task.liveToolSeq || 0)) + 1;
  task.liveToolSeq = seq;
  const tool = {
    id: requestedId || `zcode-tool-${seq}`,
    name: normalizeSingleLine(name || '工具', 120),
    status: 'running',
    input: redactAgentText(String(input || '')).slice(-4000),
    output: '',
    images: [],
    startedAt: new Date().toISOString(),
    finishedAt: '',
    durationMs: 0,
  };
  task.liveTools.push(tool);
  if (task.liveTools.length > AGENT_MESSAGE_TOOL_LIMIT) {
    task.liveTools = task.liveTools.slice(-AGENT_MESSAGE_TOOL_LIMIT);
  }
  return tool;
}

export function finishZcodeLiveTool(task, event = {}) {
  const name = normalizeSingleLine(event.toolName || '', 120);
  const toolId = normalizeSingleLine(event.toolCallId || '', 120);
  const tools = Array.isArray(task.liveTools) ? task.liveTools : [];
  let tool = toolId ? (tools.find(item => item.id === toolId && item.status === 'running') || tools.find(item => item.id === toolId) || null) : null;
  if (!tool) tool = [...tools].reverse().find(item => item.status === 'running' && (!name || item.name === name)) || null;
  if (!tool) tool = beginZcodeLiveTool(task, name || '工具', '', toolId);
  tool.status = event.ok === false ? 'error' : 'completed';
  tool.output = redactAgentText(String(event.summary || event.output || '')).slice(-8000);
  tool.finishedAt = new Date().toISOString();
  const startedAt = Date.parse(tool.startedAt || '');
  tool.durationMs = Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : 0;
  return tool;
}

export function finalizeZcodeLiveTools(task) {
  if (!Array.isArray(task.liveTools)) return [];
  const finalStatus = task.status === 'success' ? 'completed' : 'error';
  for (const tool of task.liveTools) {
    if (tool.status !== 'running') continue;
    tool.status = finalStatus;
    tool.finishedAt = task.finishedAt || new Date().toISOString();
    const startedAt = Date.parse(tool.startedAt || '');
    tool.durationMs = Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : 0;
  }
  return task.liveTools.slice(-AGENT_MESSAGE_TOOL_LIMIT).map(serializeZcodeLiveTool);
}
const AGENT_OUTPUT_LIMIT = 160000;
const AGENT_EVENT_LIMIT = 80;
const PROVIDER_PROBE_TTL_MS = 5 * 60 * 1000;
// 198 实测 opencode --version 冷/热都要 25~27s（超售 VPS + 178MB 二进制），15s 必超时误报「CLI 无法启动」
const PROVIDER_PROBE_TIMEOUT_MS = 60000;
// 探测失败只短缓存 1 分钟：启动期一次超时不应把供应商拉黑 5 分钟
const PROVIDER_PROBE_FAILURE_TTL_MS = 60 * 1000;
const PROVIDER_BOOTSTRAP_TIMEOUT_MS = 120000;
const GIT_STATUS_TIMEOUT_MS = 10000;
// 基线要 hash 全部未提交文件（可能上百个）：单批命令按文件数放大超时，否则大工作区必然超时作废
const GIT_BASELINE_FILE_LIMIT = 300;
const GIT_BASELINE_TIMEOUT_MS = 60000;
const AGENT_DIFF_LIMIT = 120000;
const AGENT_PERMISSION_LIMIT = 30;
// 待回答的“问题请求”条数上限（一个请求里可包含多个问题）
const AGENT_QUESTION_LIMIT = 12;
// 单个问题请求里的题数与每题选项上限：既不能出现 8 题截断，也不能让超长选项撑爆载荷。
// 前端按同一份序列化结果渲染，限制只在这里生效。
const AGENT_QUESTION_COUNT_LIMIT = 20;
const AGENT_QUESTION_OPTION_LIMIT = 50;
// 选项标签展示上限：旧客户端会把这个截断后的文本当作答案回传，解析时要能映射回完整标签
const AGENT_QUESTION_LABEL_LIMIT = 300;
// 跟进消息投递失败后的有限次延迟重试：同一轮 flush 不能立即重试，避免超时重复投递
const AGENT_FOLLOW_UP_MAX_ATTEMPTS = 2;
const AGENT_FOLLOW_UP_RETRY_DELAY_MS = 1500;
// OpenCode 运行时关闭失败后的有限次自动重试：失败期间不能让空闲回收/容量淘汰永久卡住
const AGENT_RUNTIME_CLOSE_RETRY_LIMIT = 3;
const AGENT_RUNTIME_CLOSE_RETRY_DELAY_MS = 1500;
const AGENT_STREAM_HEARTBEAT_MS = 15000;
// SSE 慢客户端允许短暂背压，但缓冲区超过上限时主动断开，让 EventSource 重连并补拉状态；
// 不能把 write() 返回 false 当成断线，否则连接还活着却永久失去订阅。
const AGENT_STREAM_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const AGENT_PROGRESS_POLL_MS = 5000;
const AGENT_PROGRESS_MESSAGE_LIMIT = 6;
const AGENT_NOISY_EVENT_TYPES = new Set([
  'plugin.added',
  'catalog.updated',
  'reference.updated',
  'integration.updated',
  'message.part.delta',
  'session.status',
  'session.idle',
]);
const AGENT_TERMINAL_LIMIT = 6;
const AGENT_TERMINAL_OUTPUT_LIMIT = 120000;
const AGENT_ATTACHMENT_LIMIT = 4;
const AGENT_ATTACHMENT_BYTES_LIMIT = 5 * 1024 * 1024;
// 控制台请求体上限 8MB；base64 会膨胀约 1/3，因此原始附件总大小限制为 5MB。
const AGENT_ATTACHMENT_TOTAL_BYTES_LIMIT = 5 * 1024 * 1024;
// app-server 原生附件目前只接受图片 data URL（与 CLI 的 --attach 图片能力对齐）。
const AGENT_APP_SERVER_ATTACHMENT_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
// 会话消息里的附件缩略图同样只允许栅格图片：SVG 可以在被直接打开时执行脚本。
const AGENT_SAFE_ATTACHMENT_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/bmp']);
const AGENT_FOLLOW_UP_LIMIT = 12;
const AGENT_NATIVE_HISTORY_LIMIT = 500;
const AGENT_RUNTIME_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const AGENT_RUNTIME_LIMIT = 2;
const AGENT_SHARED_RUNTIME_KEY = 'opencode-shared';

const PROVIDER_DEFINITIONS = Object.freeze({
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    description: 'OpenCode CLI',
    binary: 'opencode',
  },
  // ZCode 默认关闭（沿用"默认关、显式启用"模式）：providers.zcode 显式开启才可见/可用
  zcode: {
    id: 'zcode',
    label: 'ZCode',
    description: 'ZCode CLI（内置运行时，默认关闭）',
    binary: 'zcode.cjs',
  },
});

function createHttpError(statusCode, message, code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

export function getAgentRuntimeProfile(task = {}, mainApiConfig = {}, modelProviders = []) {
  // 权限档已下沉到按请求 agent（crystelf-read/write/full），运行时只按 API 配置区分；
  // 同一 API 下只读与完全访问复用同一个 OpenCode 进程。
  // 池键必须覆盖 OPENCODE_CONFIG_CONTENT 的全部动态输入，否则切模型/改供应商列表后
  // 任务复用旧进程，报「ProviderModelNotFoundError: Model not found: crystelf-chat/<模型>」：
  // - 主 API 的协议/地址/密钥/模型（配置面板改动）
  // - 任务的模型选择（工作台弹层切换，不改主 API 配置）
  // - 工作台自定义供应商列表（models 注册表 + custom-* / opencode-custom-* 供应商声明）
  const customApi = task.customApi || {};
  const mainIdentity = customApi.enabled === true
    ? ''
    : [
        mainApiConfig.apiProtocol || '',
        mainApiConfig.baseApi || '',
        mainApiConfig.apiKey || '',
        mainApiConfig.workingModel || mainApiConfig.modelType || '',
      ].join(':');
  const modelIdentity = `${task.model || ''}@${task.modelProviderId || ''}`;
  const providersIdentity = JSON.stringify(Array.isArray(modelProviders) ? modelProviders : []);
  // 项目级规则会写入 OPENCODE_CONFIG_CONTENT，必须进入池键，否则同工作区不同规则会复用旧进程
  const projectInstructionsIdentity = task.projectInstructions || '';
  return crypto.createHash('sha256')
    .update(`${customApi.enabled === true}:${customApi.baseApi || ''}:${customApi.apiKey || ''}:${customApi.apiProtocol || ''}:${mainIdentity}:${modelIdentity}:${providersIdentity}:${projectInstructionsIdentity}`)
    .digest('hex')
    .slice(0, 12);
}

// 思考档位智能：给定模型+供应商（可选），返回下拉应显示的档位与协议语义。
// 档位来源优先级：bundled 注册 variants（任务实际可用的）→ models.dev reasoning_options（表驱动）→ 全档兜底。
// 协议语义：anthropic → thinking 预算换算；openai/grok → reasoningEffort 原值。
export function buildAgentVariantIntelligence(options = {}) {
  const model = String(options.model || '').trim();
  const providerId = String(options.providerId || '').trim();
  const isCustomProvider = providerId.startsWith('custom-') || providerId.startsWith('opencode-custom-');
  const isAnthropicProvider = isCustomProvider
    ? normalizeAiProtocol(String(options.providerProtocol || '').toLowerCase()) === 'anthropic'
    : normalizeAiProtocol(String(options.mainProtocol || '').toLowerCase()) === 'anthropic';
  const effortLabels = {
    disabled: '关闭',
    none: '关闭',
    minimal: '最低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
  };
  // 与 bundledOpenCodeRuntime / bundledZcodeRuntime 的 Anthropic 预算保持一致，xhigh 与 max 必须不同
  const thinkingBudgets = { disabled: 0, none: 0, minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384, max: 24576 };
  const catalogOptions = lookupAgentModelReasoningOptions(model);
  // 查表结论（模型在 models.dev 中的档位声明；查不到 = null，无法断言不支持）
  const catalogEfforts = catalogOptions?.find(item => item.type === 'effort')?.values || null;
  const catalogBudgetMin = catalogOptions?.find(item => item.type === 'budget_tokens')?.min || 0;
  const supportedEfforts = catalogEfforts && catalogEfforts.length ? catalogEfforts : null;
  // 下拉档位：查到表就收缩，查不到保持内置真实档位（自定义通道永远保留）
  const variantValues = supportedEfforts || ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const variants = [{ value: '', label: '默认' }]
    .concat(variantValues.map(value => ({ value, label: effortLabels[value] || value })))
    .map(item => {
      if (isAnthropicProvider) {
        if (item.value === 'disabled' || item.value === 'none') return { ...item, semantics: '关闭思考' };
        const budget = item.value ? (thinkingBudgets[item.value] || 0) : 0;
        // budget_tokens 表下限：低于下限的档位按最小合法预算兜底（Anthropic 规范最小 1024）
        const clamped = catalogBudgetMin && budget && budget < catalogBudgetMin ? catalogBudgetMin : budget;
        return { ...item, semantics: item.value ? `thinking 预算 ${clamped || '按 SDK 默认'}` : '由模型决定' };
      }
      const effort = item.value === 'disabled' ? 'none' : item.value;
      return { ...item, semantics: effort ? `reasoningEffort: ${effort}` : '由模型决定' };
    });
  return {
    model,
    providerId,
    protocol: isAnthropicProvider ? 'anthropic' : 'openai',
    reasoningKnown: Boolean(catalogOptions),
    reasoningSupported: catalogOptions ? catalogOptions.length > 0 : null,
    customEnabled: true,
    budgetMin: catalogBudgetMin,
    variants,
  };
}

function clampInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function normalizeSingleLine(value = '', maxLength = 160) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

// 桥任务标题固定为 "[桥]qq:<QQ号> 标题"（见 agentChatBridge 的 BRIDGE_TITLE_PREFIX）：
// “仅通知任务发起人”模式据此把通知限定给发指令的主人；取不到返回空串。
export function parseBridgeNotifyRecipientId(title = '') {
  const match = /^\[桥\]qq:(\d{5,12})(?:\s|$)/.exec(String(title || ''));
  return match ? match[1] : '';
}

// 外部通知里的任务标题行：直接用控制台标题，方便在群里一眼对上工作台里的会话。
// 压成单行并截断，避免长标题折成两三行比任务 ID 还难读；标题为空时返回空串（调用方不拼这一行）。
export function formatNotifyTaskTitle(task = {}) {
  const title = normalizeSingleLine(task?.title || '', 40);
  return title ? `任务：${title}` : '';
}

function normalizePrompt(value = '', maxLength = 6000) {
  return String(value ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, maxLength);
}

function normalizeZcodeSessionUsage(value = null) {
  if (!value || typeof value !== 'object') return null;
  const usage = {
    turns: Math.max(0, Math.trunc(Number(value.turns) || 0)),
    input: Math.max(0, Math.trunc(Number(value.input) || 0)),
    output: Math.max(0, Math.trunc(Number(value.output) || 0)),
    reasoning: Math.max(0, Math.trunc(Number(value.reasoning) || 0)),
    cacheRead: Math.max(0, Math.trunc(Number(value.cacheRead) || 0)),
    cacheWrite: Math.max(0, Math.trunc(Number(value.cacheWrite) || 0)),
    total: Math.max(0, Math.trunc(Number(value.total) || 0)),
    toolCalls: Math.max(0, Math.trunc(Number(value.toolCalls) || 0)),
  };
  return usage.turns > 0 ? usage : null;
}

function normalizeIsoTimestamp(value = '') {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function normalizeProviderId(value = '') {
  const providerId = String(value || '').trim().toLowerCase();
  return Object.hasOwn(PROVIDER_DEFINITIONS, providerId) ? providerId : 'opencode';
}

function normalizeMode(value = '') {
  const mode = String(value || '').trim().toLowerCase();
  if (mode === 'full') return 'full';
  if (mode === 'edit') return 'edit';
  return mode === 'patch' ? 'patch' : 'analyze';
}

function normalizeAgentPriority(value = '') {
  const priority = String(value || '').trim().toLowerCase();
  return ['high', 'low'].includes(priority) ? priority : 'normal';
}

function getAgentPriorityWeight(value = '') {
  return { high: 0, normal: 1, low: 2 }[normalizeAgentPriority(value)] ?? 1;
}

function isWriteMode(mode = '') {
  return ['edit', 'full'].includes(normalizeMode(mode));
}

function isFullAccessMode(mode = '') {
  return normalizeMode(mode) === 'full';
}

function normalizeModel(value = '') {
  const model = String(value || '').trim();
  if (!model) return '';
  if (!/^[A-Za-z0-9._:/-]{1,160}$/.test(model)) {
    throw createHttpError(400, '模型名称只能包含字母、数字、点、斜杠、冒号、下划线和短横线', 'AGENT_MODEL_INVALID');
  }
  return model;
}

function normalizeModelVariant(value = '') {
  const variant = String(value || '').trim();
  if (!variant) return '';
  // 自定义思考值：除档位名外允许纯数字（anthropic thinking 预算按 token 数透传），
  // 新模型的思考参数不用等 models.dev/适配层更新，用户直接填模型认识的值即可
  if (!/^[A-Za-z0-9._:/-]{1,80}$/.test(variant) && !/^\d{1,9}$/.test(variant)) {
    throw createHttpError(400, '思考等级只能包含字母、数字、点、斜杠、冒号、下划线和短横线，或直接填 thinking 预算数字', 'AGENT_MODEL_VARIANT_INVALID');
  }
  return variant;
}

// 解析任务应使用的 OpenCode agent：自定义名透传；内置 plan/build 按模式映射权限档
function resolveOpenCodeTaskAgent(task = {}) {
  const custom = normalizeOpenCodeAgent(task.agent || '', '');
  if (custom && custom !== 'plan' && custom !== 'build') return custom;
  if (isFullAccessMode(task.mode)) return 'crystelf-full';
  if (isWriteMode(task.mode)) return 'crystelf-write';
  return 'crystelf-read';
}

function normalizeOpenCodeAgent(value = '', fallback = '') {
  const agent = String(value || fallback || '').trim();
  if (!agent) return '';
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(agent)) {
    throw createHttpError(400, 'Agent 名称格式无效', 'AGENT_NAME_INVALID');
  }
  return agent;
}

function normalizeModelProviderId(value = '') {
  const providerId = String(value || '').trim();
  if (!providerId) return '';
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(providerId)) {
    throw createHttpError(400, '模型提供方格式无效', 'AGENT_MODEL_PROVIDER_INVALID');
  }
  return providerId;
}

// 任务收尾时拆分「最终回复」与「执行过程分段」：
// 最终回复只保留最后一段，中间分段（段间通常夹着工具调用）收进 processSegments 供折叠展示，
// 否则任务一结束过程就彻底看不到了。上游没回 result.output 时用最后一段兜底当最终回复。
export function splitFinalOutputSegments(outputText = '', segments = []) {
  const processSegments = (Array.isArray(segments) ? segments : [])
    .map(item => String(item || '').trim())
    .filter(Boolean);
  let finalText = String(outputText || '').trim();
  if (!finalText && processSegments.length) finalText = processSegments.pop();
  if (processSegments.length && finalText && processSegments[processSegments.length - 1] === finalText) {
    processSegments.pop();
  }
  return { finalText, processSegments };
}

export function buildOpenCodeModelSelection(model = '', providerId = '') {
  const modelId = normalizeModel(model);
  if (!modelId) return null;
  const normalizedProvider = normalizeModelProviderId(providerId);
  // 调用方可能已经把 provider 前缀拼进 model（如命令行的 `provider/model`），
  // 再单独传 providerId 会拼成 `provider/provider/model`，被 OpenCode 判为模型不存在
  if (normalizedProvider) {
    const prefix = `${normalizedProvider}/`;
    const bareModelId = modelId.toLowerCase().startsWith(prefix.toLowerCase())
      ? normalizeModel(modelId.slice(prefix.length))
      : modelId;
    if (bareModelId) return { providerID: normalizedProvider, modelID: bareModelId };
  }
  const separator = modelId.indexOf('/');
  if (separator > 0) {
    return {
      providerID: normalizeModelProviderId(modelId.slice(0, separator)),
      modelID: normalizeModel(modelId.slice(separator + 1)),
    };
  }
  return { providerID: 'crystelf', modelID: modelId };
}

export function buildAgentDefaultModelSelection(options = {}) {
  const aiConfig = options.aiConfig && typeof options.aiConfig === 'object' ? options.aiConfig : {};
  const customApi = options.customApi?.enabled === true ? options.customApi : {};
  const apiSource = Object.keys(customApi).length ? customApi : aiConfig;
  const model = normalizeSingleLine(
    apiSource.model || apiSource.modelType || aiConfig.modelType || aiConfig.workingModel || '',
    180,
  );
  if (!model) return null;
  return buildOpenCodeModelSelection(getBundledOpenCodeModelRef(model));
}

// 工作台多供应商模型列表：{name, baseApi, apiKey, models:[]}
// 读侧 apiKey 掩码显示，保存时「留空保持原值」
function buildModelProviderLookup(previousList = []) {
  const byName = new Map();
  const byBase = new Map();
  const push = (map, key, item) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  };
  for (const item of Array.isArray(previousList) ? previousList : []) {
    push(byName, normalizeSingleLine(item?.name || '', 40), item);
    push(byBase, normalizeProviderBaseApi(item?.baseApi || ''), item);
  }
  return { byName, byBase };
}

function pickUniqueModelProvider(index, key = '') {
  const items = key ? index.get(key) : null;
  return items && items.length === 1 ? items[0] : null;
}

// 供应商名称允许用户修改，不能作为唯一身份：先按唯一名称匹配，再按唯一 Base URL
// 兜底，保证“只改名不改地址”仍能继承原密钥。重复名称/重复地址视为歧义，不猜；
// 地址兜底只用于旧名称已从草稿中消失的改名场景，避免新增同地址供应商认领旧密钥。
function findPreviousModelProvider(entry = {}, lookup = {}, draftNames = new Set()) {
  const name = normalizeSingleLine(entry?.name || '', 40);
  const byName = pickUniqueModelProvider(lookup.byName, name);
  if (byName) return byName;
  if (!name) return null;
  const byBase = pickUniqueModelProvider(lookup.byBase, normalizeProviderBaseApi(entry?.baseApi || ''));
  if (!byBase) return null;
  // 显式标记为“已配置密钥”的编辑草稿直接按地址认领；旧调用方没带标记时，
  // 只有旧名称确实不在本次草稿里才视为改名。
  if (entry?.apiKeyConfigured === true) return byBase;
  const previousName = normalizeSingleLine(byBase?.name || '', 40);
  if (!previousName || draftNames.has(previousName)) return null;
  return byBase;
}

function normalizeModelProviderEntry(entry = {}, previous = {}) {
  const name = normalizeSingleLine(entry?.name || previous?.name || '', 40);
  const baseApi = normalizeSingleLine(entry?.baseApi || previous?.baseApi || '', 500);
  const rawKey = String(entry?.apiKey ?? '').trim();
  const savedKey = String(previous?.apiKey || '').trim();
  const previousBase = normalizeProviderBaseApi(previous?.baseApi || '');
  const nextBase = normalizeProviderBaseApi(baseApi);
  // 密钥只在 Base URL 未变化时自动复用；改地址必须显式带 reuseApiKey 确认沿用，
  // 否则拒绝保存而不是静默清空——静默清空会让用户以为密钥丢失。
  const reuseApiKey = entry?.reuseApiKey === true;
  const baseChanged = Boolean(savedKey) && Boolean(previousBase) && previousBase !== nextBase;
  const apiKey = rawKey
    ? rawKey.replace(/[\r\n]/g, '').slice(0, 500)
    : (savedKey && (!baseChanged || reuseApiKey) ? savedKey : '');
  // 模型条目：字符串 = 仅模型名（元数据走 models.dev 查表）；对象 = {name, context, vision} 覆盖
  const models = (Array.isArray(entry?.models) ? entry.models : [])
    .map(item => {
      if (typeof item === 'string') {
        const name = normalizeModel(item);
        return name ? { name } : null;
      }
      const name = normalizeModel(item?.name);
      if (!name) return null;
      const context = Math.max(0, Math.round(Number(item?.context) || 0));
      const output = Math.max(0, Math.round(Number(item?.output) || 0));
      const vision = item?.vision === true ? true : item?.vision === false ? false : null;
      return {
        name,
        ...(context > 0 ? { context } : {}),
        ...(output > 0 ? { output } : {}),
        ...(vision !== null ? { vision } : {}),
      };
    })
    .filter(Boolean)
    .slice(0, 30);
  const rawProtocol = String(entry?.apiProtocol ?? previous?.apiProtocol ?? '').trim().toLowerCase();
  const apiProtocol = ['openai', 'openai-responses', 'anthropic', 'grok'].includes(rawProtocol)
    ? rawProtocol
    : (rawProtocol === 'claude' || rawProtocol === 'messages' ? 'anthropic'
      : rawProtocol === 'gork' || rawProtocol === 'xai' ? 'grok'
        : ['responses', 'openai-response', 'openai_responses'].includes(rawProtocol) ? 'openai-responses' : '');
  return {
    item: {
      name,
      baseApi,
      apiKey,
      models,
      apiProtocol,
    },
    conflict: !rawKey && savedKey && baseChanged && !reuseApiKey
      ? { name, previousBase: String(previous.baseApi || ''), baseApi }
      : null,
  };
}

export function normalizeModelProviderList(value = [], previousList = []) {
  const lookup = buildModelProviderLookup(previousList);
  const entries = Array.isArray(value) ? value : [];
  const draftNames = new Set(entries.map(entry => normalizeSingleLine(entry?.name || '', 40)).filter(Boolean));
  const normalized = entries
    .map(entry => normalizeModelProviderEntry(entry, findPreviousModelProvider(entry, lookup, draftNames) || {}))
    .filter(result => result.item.name && result.item.baseApi && result.item.models.length > 0)
    .slice(0, 8);
  const conflicts = normalized.map(result => result.conflict).filter(Boolean);
  if (conflicts.length > 0) {
    const names = conflicts.map(item => `「${item.name}」`).join('、');
    const error = createHttpError(
      400,
      `供应商 ${names} 的 Base URL 已变更，原密钥绑定旧地址，未自动沿用。请重新填写 API Key，或确认沿用原密钥后重试。`,
      'AGENT_PROVIDER_KEY_BASE_MISMATCH',
    );
    error.details = {
      providers: conflicts.map(item => ({
        name: item.name,
        previousBase: item.previousBase,
        baseApi: item.baseApi,
      })),
    };
    throw error;
  }
  return normalized.map(result => result.item);
}

// 给前端的供应商列表：不带 apiKey（掩码为「已配置/未配置」），密钥只保存在服务端
function maskModelProviderList(providers = []) {
  return (Array.isArray(providers) ? providers : []).map(item => ({
    name: item.name,
    baseApi: item.baseApi,
    apiProtocol: item.apiProtocol || '',
    models: item.models,
    apiKeyConfigured: Boolean(item.apiKey),
  }));
}

function normalizeCustomAgentApi(value = {}) {
  const baseApi = String(value?.baseApi || '').trim().replace(/\/+$/, '').slice(0, 500);
  if (baseApi && !/^https?:\/\/[^\s]+$/i.test(baseApi)) {
    throw createHttpError(400, '自定义 API 地址必须是 http 或 https 地址', 'AGENT_CUSTOM_API_URL_INVALID');
  }
  const rawProtocol = String(value?.apiProtocol || '').trim().toLowerCase();
  const apiProtocol = ['openai', 'openai-responses', 'anthropic', 'grok'].includes(rawProtocol)
    ? rawProtocol
    : (rawProtocol === 'claude' || rawProtocol === 'messages' ? 'anthropic'
      : rawProtocol === 'gork' || rawProtocol === 'xai' ? 'grok'
        : ['responses', 'openai-response', 'openai_responses'].includes(rawProtocol) ? 'openai-responses' : '');
  return {
    enabled: value?.enabled === true,
    baseApi,
    apiProtocol,
    apiKey: String(value?.apiKey || '').replace(/[\r\n]/g, '').trim().slice(0, 500),
    model: value?.model ? normalizeModel(value.model) : '',
    userAgent: String(value?.userAgent || '').replace(/[\r\n]/g, '').trim().slice(0, 200),
  };
}

function normalizeProviderBaseApi(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    // 协议/主机大小写不敏感；Base URL 的路径大小写敏感，不能整体 lowerCase
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase();
  }
}

// 供应商密钥回退必须绑定 Base URL：编辑器里改了地址但没重填密钥时，
// 不能把已保存的密钥发给新主机（防止密钥被带到第三方地址）
function resolveProviderApiKey(payload = {}, savedProvider = null, baseApi = '') {
  const explicit = String(payload?.apiKey || '').trim().replace(/[\r\n]/g, '');
  if (explicit) return explicit;
  const savedKey = String(savedProvider?.apiKey || '').trim();
  if (!savedKey) return '';
  if (normalizeProviderBaseApi(savedProvider?.baseApi || '') !== normalizeProviderBaseApi(baseApi)) {
    throw createHttpError(
      400,
      '已保存的 API Key 属于其他 Base URL，切换地址后请重新填写密钥，避免把密钥发送到新地址',
      'AGENT_PROVIDER_KEY_BASE_MISMATCH',
    );
  }
  return savedKey;
}

// 自定义 API 与模型供应商共用同一套绑定规则：地址变了就不能继承旧密钥。
export function inheritCustomApiKey(nextApi = {}, currentApi = {}) {
  const next = { ...(nextApi && typeof nextApi === 'object' ? nextApi : {}) };
  const nextKey = String(next.apiKey || '').trim();
  if (nextKey || !String(currentApi?.apiKey || '').trim()) {
    next.apiKey = nextKey;
    return next;
  }
  const nextBase = normalizeProviderBaseApi(next.baseApi || '');
  const currentBase = normalizeProviderBaseApi(currentApi?.baseApi || '');
  next.apiKey = nextBase && nextBase === currentBase
    ? String(currentApi.apiKey || '').trim()
    : '';
  return next;
}

function normalizeNativeOpenCodeConfig(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { mcp: {}, agent: {}, command: {} };
  const normalizeMap = (source, maxEntries = 40) => Object.fromEntries(Object.entries(source || {})
    .filter(([key, item]) => /^[A-Za-z0-9._-]{1,100}$/.test(key) && item && typeof item === 'object' && !Array.isArray(item))
    .slice(0, maxEntries)
    .map(([key, item]) => [key, JSON.parse(JSON.stringify(item))]));
  return {
    mcp: normalizeMap(value.mcp),
    agent: normalizeMap(value.agent),
    command: normalizeMap(value.command),
  };
}

function maskNativeOpenCodeConfig(value = {}) {
  const sensitive = /key|token|secret|password|passwd|authorization|cookie/i;
  const visit = (item, key = '') => {
    if (sensitive.test(key)) return item ? '已配置' : '';
    if (Array.isArray(item)) return item.slice(0, 100).map(entry => visit(entry, key));
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).slice(0, 100).map(([childKey, childValue]) => [childKey, visit(childValue, childKey)]));
  };
  return visit(normalizeNativeOpenCodeConfig(value));
}

function mergeMaskedNativeOpenCodeConfig(nextValue = {}, currentValue = {}) {
  const merge = (next, current) => {
    if (next === '已配置' && current) return current;
    if (Array.isArray(next)) return next.map((item, index) => merge(item, current?.[index]));
    if (!next || typeof next !== 'object') return next;
    return Object.fromEntries(Object.entries(next).map(([key, value]) => [key, merge(value, current?.[key])]));
  };
  return normalizeNativeOpenCodeConfig(merge(nextValue, currentValue));
}

function normalizeOpenCodeSessionId(value = '') {
  const sessionId = String(value || '').trim();
  if (!sessionId) return '';
  if (!/^ses_[A-Za-z0-9]+$/.test(sessionId)) {
    throw createHttpError(400, 'OpenCode 会话 ID 格式无效', 'AGENT_SESSION_ID_INVALID');
  }
  return sessionId;
}

function normalizeAgentImportSource(value = {}) {
  const source = value.importedFrom && typeof value.importedFrom === 'object' ? value.importedFrom : value;
  return Object.fromEntries(['opencodeSessionId', 'zcodeSessionId', 'zcodeTaskId']
    .map(key => [key, normalizeSingleLine(source[key] || '', 120)])
    .filter(([, id]) => id));
}

function normalizeOpenCodeMessageId(value = '') {
  const messageId = String(value || '').trim();
  return /^msg_[A-Za-z0-9]+$/.test(messageId) ? messageId : '';
}

function normalizeAgentDelivery(value = '') {
  return String(value || '').trim().toLowerCase() === 'steer' ? 'steer' : 'queue';
}

function extractOpenCodeMessageId(value = '') {
  const matches = String(value || '').match(/"messageID"\s*:\s*"(msg_[A-Za-z0-9]+)"/g) || [];
  return matches.length ? normalizeOpenCodeMessageId(matches.at(-1)?.match(/msg_[A-Za-z0-9]+/)?.[0]) : '';
}

const AGENT_MODEL_VISION_CACHE_RELATIVE = path.join('agent-cli-runtime', 'cache', 'opencode', 'models.json');
let agentModelVisionCache = { mtimeMs: 0, map: null };

// 返回 true/false（有结论）或 null（模型不在模型库里，无法判定）
// 模型库缓存（models.dev）→ Map<短模型名, { vision, contextLimit, reasoningOptions }>
// reasoningOptions：[{ type:'effort', values:[...] } / { type:'budget_tokens', min }]，档位自动收缩与协议语义换算用
function getAgentModelMetaMap() {
  try {
    const cachePath = path.join(Path.data, AGENT_MODEL_VISION_CACHE_RELATIVE);
    const mtimeMs = fs.statSync(cachePath).mtimeMs;
    if (!agentModelVisionCache.map || agentModelVisionCache.mtimeMs !== mtimeMs) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const map = new Map();
      for (const provider of Object.values(data)) {
        const models = provider && typeof provider === 'object' ? provider.models : null;
        if (!models || typeof models !== 'object') continue;
        for (const [modelId, meta] of Object.entries(models)) {
          if (!meta || typeof meta !== 'object') continue;
          const shortId = String(modelId).split('/').pop().toLowerCase();
          const vision = meta.attachment === true
            || (Array.isArray(meta.modalities?.input) && meta.modalities.input.includes('image'))
            || meta.capabilities?.input?.image === true;
          const contextLimit = Math.max(0, Number(meta.limit?.context || 0));
          const reasoningOptions = Array.isArray(meta.reasoning_options)
            ? meta.reasoning_options
              .filter(item => item && typeof item === 'object')
              .map(item => ({
                type: normalizeSingleLine(item.type, 40).toLowerCase(),
                values: Array.isArray(item.values) ? item.values.map(value => normalizeSingleLine(value, 60).toLowerCase()).filter(Boolean) : [],
                min: Math.max(0, Number(item.min || 0)),
              }))
              .filter(item => item.type && (item.values.length || item.min > 0))
            : [];
          let entry = map.get(shortId);
          if (!entry) {
            entry = { vision: false, contextLimit: 0, decls: new Map() };
            map.set(shortId, entry);
          }
          // 短名跨网关重复严重（同名模型被几十个网关收录，个别乱标七档）：
          // 档位声明按出现次数取众数，乱标网关自动被多数派淹没
          entry.vision = entry.vision || vision;
          if (!entry.contextLimit && contextLimit) entry.contextLimit = contextLimit;
          if (reasoningOptions.length) {
            const key = JSON.stringify(reasoningOptions);
            entry.decls.set(key, (entry.decls.get(key) || 0) + 1);
          }
        }
      }
      for (const entry of map.values()) {
        let best = null;
        let bestCount = -1;
        for (const [key, count] of entry.decls) {
          if (count > bestCount) {
            bestCount = count;
            best = key;
          }
        }
        entry.reasoningOptions = best ? JSON.parse(best) : [];
        delete entry.decls;
      }
      agentModelVisionCache = { mtimeMs, map };
    }
    return agentModelVisionCache.map;
  } catch {
    return null;
  }
}

// 查表：模型在 models.dev 中的推理档位声明（无结论返回 null）
export function lookupAgentModelReasoningOptions(modelName = '') {
  const key = String(modelName || '').trim().toLowerCase();
  if (!key) return null;
  const map = getAgentModelMetaMap();
  if (!map || !map.has(key)) return null;
  return map.get(key).reasoningOptions || [];
}

// 查表：模型徽章（视觉/上下文窗口），供管理模型的模型列表展示；未知模型 known=false
export function buildAgentModelBadges(names = []) {
  const map = getAgentModelMetaMap();
  const list = (Array.isArray(names) ? names : [])
    .map(name => String(name || '').trim())
    .filter(Boolean)
    .slice(0, 80);
  const badges = {};
  for (const name of list) {
    const meta = map?.get(name.toLowerCase()) || null;
    badges[name] = {
      known: Boolean(meta),
      vision: meta ? meta.vision === true : null,
      contextLimit: meta ? Math.max(0, Number(meta.contextLimit || 0)) : 0,
    };
  }
  return { badges };
}

// 供应商 /models 响应解析：兼容 OpenAI（{data:[{id}]}）、Anthropic（{data:[{id,display_name}]}）、
// 部分网关直出数组或 {models:[...]}，模型名统一取 id/name/model
export function normalizeProviderProtocol(value = '') {
  const raw = String(value || '').trim().toLowerCase();
  if (['openai', 'openai-responses', 'anthropic', 'grok'].includes(raw)) return raw;
  if (raw === 'claude' || raw === 'messages') return 'anthropic';
  if (raw === 'gork' || raw === 'xai') return 'grok';
  if (['responses', 'openai-response', 'openai_responses'].includes(raw)) return 'openai-responses';
  return '';
}

export function parseAgentProviderModelList(payload) {
  const source = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.models) ? payload.models : []));
  const names = source
    .map(item => {
      if (typeof item === 'string') return item;
      return item?.id || item?.name || item?.model || '';
    })
    .map(name => String(name || '').trim())
    .filter(Boolean)
    .slice(0, 500);
  return Array.from(new Set(names)).sort((left, right) => left.localeCompare(right));
}

function lookupAgentModelVision(modelName = '') {
  const key = String(modelName || '').trim().toLowerCase();
  if (!key) return null;
  const map = getAgentModelMetaMap();
  if (!map || !map.has(key)) return null;
  return map.get(key).vision === true;
}

function lookupAgentModelContextLimit(modelName = '') {
  const key = String(modelName || '').trim().toLowerCase();
  if (!key) return 0;
  const map = getAgentModelMetaMap();
  return map && map.has(key) ? Math.max(0, Number(map.get(key).contextLimit || 0)) : 0;
}

// 任务上下文窗口：模型库能查到就以表为准（ZCode 运行时固定按 200K 兜底，
// 1M 模型的旧任务会一直显示 200K 并把进度条顶满），查不到才用任务里记录的值
export function resolveTaskContextLimit(task = {}) {
  const recorded = Math.max(0, Number(task.contextLimit || 0));
  const fromTable = lookupAgentModelContextLimit(task.model || '');
  return fromTable > 0 ? fromTable : recorded;
}

// models.dev 查不到时的高置信纯文本家族兜底（模糊命名家族如 qwen/glm 不在此列，避免误杀）
const AGENT_TEXT_ONLY_MODEL_PATTERNS = [
  /^deepseek/i,
  /^minimax/i,
  /^kimi/i,
  /^mistral/i,
  /^command-?r/i,
  /^doubao/i,
  /^ernie/i,
  /^hunyuan/i,
];

function isLikelyTextOnlyModel(modelName = '') {
  const name = String(modelName || '').toLowerCase();
  if (!name) return false;
  if (/vl|vision|omni|image|gpt-4o|gpt-4\.1|gpt-5|o[34]-|claude|gemini|pixtral/.test(name)) return false;
  return AGENT_TEXT_ONLY_MODEL_PATTERNS.some(pattern => pattern.test(name));
}

// 带图片附件提交前校验：确定不支持图片的模型直接拒绝，省一轮注定空响应的执行
function assertAgentImageSupport(modelName = '') {
  const model = String(modelName || '').trim();
  if (!model) return;
  const fromCache = lookupAgentModelVision(model);
  const unsupported = fromCache === false || (fromCache === null && isLikelyTextOnlyModel(model));
  if (unsupported) {
    throw createHttpError(
      422,
      `当前模型 ${model} 不支持图片输入，请切换视觉模型或移除图片附件后重试`,
      'AGENT_MODEL_IMAGE_UNSUPPORTED',
    );
  }
}

export function normalizeTaskAttachments(value = []) {
  if (!Array.isArray(value)) return [];
  const list = value.slice(0, AGENT_ATTACHMENT_LIMIT).map(item => {
    const name = normalizeSingleLine(item?.name || '附件', 180);
    const declaredMime = normalizeSingleLine(item?.mime || 'application/octet-stream', 120).toLowerCase();
    const url = String(item?.url || '').trim();
    const match = url.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) throw createHttpError(400, `附件“${name}”格式无效`, 'AGENT_ATTACHMENT_INVALID');
    const mime = String(match[1] || declaredMime).toLowerCase().split(';')[0].trim();
    // SVG 等主动内容不能作为会话附件保留：前端会把它渲染成可点击的 data URL。
    if (mime.startsWith('image/') && !AGENT_SAFE_ATTACHMENT_IMAGE_MIMES.has(mime)) {
      throw createHttpError(400, `附件“${name}”的图片类型不受支持，仅允许 PNG/JPEG/WEBP/GIF/BMP`, 'AGENT_ATTACHMENT_UNSAFE_IMAGE');
    }
    const size = Math.floor((match[2].length * 3) / 4) - (match[2].endsWith('==') ? 2 : (match[2].endsWith('=') ? 1 : 0));
    if (size > AGENT_ATTACHMENT_BYTES_LIMIT) {
      throw createHttpError(400, `附件“${name}”超过 5 MB`, 'AGENT_ATTACHMENT_TOO_LARGE');
    }
    return { name, mime, url, size: Math.max(0, size) };
  });
  const totalBytes = list.reduce((sum, item) => sum + item.size, 0);
  if (totalBytes > AGENT_ATTACHMENT_TOTAL_BYTES_LIMIT) {
    throw createHttpError(
      400,
      `附件总大小超过 ${Math.round(AGENT_ATTACHMENT_TOTAL_BYTES_LIMIT / 1024 / 1024)} MB`,
      'AGENT_ATTACHMENTS_TOTAL_TOO_LARGE',
    );
  }
  return list;
}

function normalizeStoredTaskAttachments(value = []) {
  try {
    return normalizeTaskAttachments(value);
  } catch {
    // 旧记录里的附件可能超过新限制/格式已失效：丢附件不能导致整条任务无法恢复
    return [];
  }
}

function isSupportedZcodeAttachment(attachment = {}) {
  return AGENT_APP_SERVER_ATTACHMENT_MIMES.has(
    String(attachment?.mime || '').toLowerCase().split(';')[0].trim(),
  );
}

export function assertZcodeAttachmentSupport(providerId = '', attachments = []) {
  if (providerId !== 'zcode' || !Array.isArray(attachments) || attachments.length === 0) return;
  if (attachments.every(isSupportedZcodeAttachment)) return;
  throw createHttpError(
    400,
    'ZCode 附件仅支持 PNG/JPEG/WEBP/GIF 图片；其他文件类型不会被发送，请移除后重试',
    'AGENT_ZCODE_ATTACHMENT_UNSUPPORTED',
  );
}

function canUseAppServerAttachments(attachments = []) {
  return Array.isArray(attachments) && attachments.length > 0
    && attachments.every(isSupportedZcodeAttachment);
}

// 只允许白名单栅格图片的 data URL：SVG 等主动内容在顶层打开时可能执行脚本。
const AGENT_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp)(?:;charset=[^;,]+)?;base64,/i;
function isSafeAgentRasterDataUrl(value = '') {
  const url = String(value || '');
  return url.length <= 1600000 && AGENT_RASTER_DATA_URL_RE.test(url);
}

// 用户消息入库用的附件列表：保留图片 data URL，前端会话里渲染缩略图预览。
// 只保留白名单栅格图片，避免历史/导入数据里的 SVG 被前端当作可点击链接渲染。
function attachmentMessageList(attachments = []) {
  return (Array.isArray(attachments) ? attachments : []).slice(0, AGENT_ATTACHMENT_LIMIT).map(item => {
    const mime = normalizeSingleLine(item.mime || 'application/octet-stream', 120).toLowerCase().split(';')[0].trim();
    const url = String(item.url || '');
    const safeImage = AGENT_SAFE_ATTACHMENT_IMAGE_MIMES.has(mime) && isSafeAgentRasterDataUrl(url);
    return {
      name: normalizeSingleLine(item.name || '附件', 180),
      mime,
      size: Math.max(0, Number(item.size || 0)),
      url: safeImage ? url : '',
    };
  });
}

// 选项 ID 由标签+描述哈希生成（不再用下标）：选项重排后同一个标签仍映射到同一个 ID，
// 旧客户端的 option-0 之类下标 ID 会失效并返回“选项已更新”，而不是静默选中另一个选项。
function agentQuestionOptionId(label = '', description = '', usedIds = null) {
  let hash = 2166136261;
  hash = foldMessagesSignature(hash, label);
  hash = foldMessagesSignatureText(hash, typeof description === 'string' ? description : JSON.stringify(description || ''));
  let id = `option-${hash.toString(36)}`;
  if (!usedIds) return id;
  // 完全相同的选项（同标签同描述）按出现顺序加后缀，保证同一份列表内 ID 唯一
  let next = id;
  let suffix = 2;
  while (usedIds.has(next)) {
    next = `${id}-${suffix}`;
    suffix += 1;
  }
  return next;
}

function agentQuestionOptions(question = {}) {
  const rawOptions = Array.isArray(question?.options) ? question.options : [];
  const usedIds = new Set();
  const options = [];
  for (const option of rawOptions) {
    if (options.length >= AGENT_QUESTION_OPTION_LIMIT) break;
    const label = String(typeof option === 'string' ? option : (option?.label || option?.value || '')).trim();
    if (!label) continue;
    const description = option?.description || '';
    const id = agentQuestionOptionId(label, description, usedIds);
    usedIds.add(id);
    options.push({
      id,
      label,
      description,
    });
  }
  return options;
}

// 统计有效选项数（与 agentQuestionOptions 一样跳过空标签），用于计算被截断的选项数量。
function countAgentQuestionOptionLabels(question = {}) {
  const rawOptions = Array.isArray(question?.options) ? question.options : [];
  let count = 0;
  for (const option of rawOptions) {
    const label = String(typeof option === 'string' ? option : (option?.label || option?.value || '')).trim();
    if (label) count += 1;
  }
  return count;
}

// 单题选项按显示上限实际裁剪（不只是计数）：保留前 50 个有效选项及其原对象/顺序，
// 这样 agentQuestionOptions 生成的选项 ID 与裁剪前一致，前端提交的 ID 仍能映射回标签。
function trimAgentQuestionOptions(question = {}) {
  const rawOptions = Array.isArray(question?.options) ? question.options : [];
  const totalLabels = countAgentQuestionOptionLabels(question);
  if (totalLabels <= AGENT_QUESTION_OPTION_LIMIT) {
    return { question, truncated: 0 };
  }
  const keptOptions = [];
  let keptLabels = 0;
  for (const option of rawOptions) {
    if (keptLabels >= AGENT_QUESTION_OPTION_LIMIT) break;
    const label = String(typeof option === 'string' ? option : (option?.label || option?.value || '')).trim();
    if (label) keptLabels += 1;
    // 空标签选项保留：下游 agentQuestionOptions 会跳过，不影响有效选项数量与 ID
    keptOptions.push(option);
  }
  return {
    question: { ...question, options: keptOptions },
    truncated: totalLabels - keptLabels,
  };
}

// 上游可能一次下发超过 20 题或单题超过 50 个选项：入库时就按显示上限真正裁齐，
// 保证存储、前端展示与后端校验使用同一份题目/选项。
// 截断数量基于本次实际裁剪量计算，不信任上游自带计数；同时供界面提示与事件告警。
function limitAgentQuestionRequest(request = {}) {
  if (!request || typeof request !== 'object') return request;
  if (!Array.isArray(request.questions)) return { ...request, questions: [] };
  const questions = request.questions;
  const keptQuestions = questions.length > AGENT_QUESTION_COUNT_LIMIT
    ? questions.slice(0, AGENT_QUESTION_COUNT_LIMIT)
    : questions;
  const questionsTruncated = questions.length - keptQuestions.length;
  let optionsTruncated = 0;
  const limitedQuestions = keptQuestions.map(question => {
    const limited = trimAgentQuestionOptions(question);
    optionsTruncated += limited.truncated;
    return limited.question;
  });
  if (!questionsTruncated && !optionsTruncated) return request;
  return {
    ...request,
    questions: limitedQuestions,
    questionsTruncated,
    optionsTruncated,
  };
}

// 截断发生时在任务事件里明确告警（只提示数量，不记录题目正文）。
function warnAgentQuestionTruncated(task, request = {}) {
  const questionsTruncated = Math.max(0, Number(request?.questionsTruncated || 0));
  const optionsTruncated = Math.max(0, Number(request?.optionsTruncated || 0));
  if (!questionsTruncated && !optionsTruncated) return;
  const parts = [];
  if (questionsTruncated) parts.push(`截断 ${questionsTruncated} 个问题`);
  if (optionsTruncated) parts.push(`截断 ${optionsTruncated} 个选项`);
  addTaskEvent(task, 'warn', `问题请求超出工作台展示上限：${parts.join('、')}，仅能回答已展示的部分`);
}

export function resolveAgentQuestionAnswers(request, answers = [], optionIds = []) {
  if (!Array.isArray(answers)) return [];
  return answers.map((answer, questionIndex) => {
    const question = request?.questions?.[questionIndex] || {};
    const options = agentQuestionOptions(question);
    const ids = optionIds?.[questionIndex];
    const values = Array.isArray(answer) ? answer : [answer];
    const resolved = values.map((value, index) => {
      const id = Array.isArray(ids) ? ids[index] : null;
      if (!id) {
        const raw = typeof value === 'string' ? value.trim() : '';
        // 旧客户端只回传文本；显示端会把超长标签截断到 300 字，这里兼容映射回完整选项
        const exact = options.find(option => option.label === raw);
        const truncated = exact || options.find(option => (
          option.label.length > AGENT_QUESTION_LABEL_LIMIT
          && option.label.slice(0, AGENT_QUESTION_LABEL_LIMIT) === raw
        ));
        return truncated?.label || normalizeSingleLine(raw, 500);
      }
      const option = options.find(item => item.id === id);
      if (!option) throw createHttpError(400, '问题选项已更新，请重新选择', 'AGENT_QUESTION_ANSWERS_INVALID');
      return option.label;
    });
    if (question.multiple === true) return resolved;
    if (resolved.length <= 1 || question.custom !== true) return resolved;
    // 前端“单选 + 自定义”会同时提交选中项和自定义文本（自定义项 optionId 为 null）：
    // 约定自定义文本覆盖选中项，避免单选问题因为两个值被判非法。
    const customIndex = resolved.findIndex((label, index) => {
      const id = Array.isArray(ids) ? ids[index] : null;
      if (id) return false;
      return !options.some(option => option.label === label
        || (option.label.length > AGENT_QUESTION_LABEL_LIMIT
          && option.label.slice(0, AGENT_QUESTION_LABEL_LIMIT) === label));
    });
    return customIndex >= 0 ? [resolved[customIndex]] : resolved;
  });
}

// 问题回答校验：数量、单选/多选、选项合法性。自定义输入存在时允许选项外文本。
export function validateAgentQuestionAnswers(request = {}, answers = []) {
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  if (!questions.length) return { ok: true, error: '' };
  if (!Array.isArray(answers) || answers.length !== questions.length) {
    return { ok: false, error: `需要回答 ${questions.length} 个问题，实际提交 ${Array.isArray(answers) ? answers.length : 0} 个` };
  }
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index] || {};
    const selected = Array.isArray(answers[index]) ? answers[index] : [];
    if (!selected.length) {
      return { ok: false, error: `第 ${index + 1} 个问题还没有选择答案` };
    }
    if (question.multiple !== true && selected.length > 1) {
      return { ok: false, error: `第 ${index + 1} 个问题是单选，不能提交多个答案` };
    }
    const optionLabels = agentQuestionOptions(question).map(option => option.label);
    if (optionLabels.length && question.custom !== true) {
      const invalid = selected.find(value => !optionLabels.includes(String(value || '').trim()));
      if (invalid) {
        return { ok: false, error: `第 ${index + 1} 个问题包含不存在的选项：${normalizeSingleLine(invalid, 80)}` };
      }
    }
  }
  return { ok: true, error: '' };
}

// 投递返回时判断结果是否还能落账：只要求任务未取消、消息仍在队列里。
// 注意：主轮会短暂置 followUpClosing 再等待在途 flush，POST 仍可能成功/失败返回；
// 不能因为“正在收尾”就丢弃已完成投递，否则 followUp 会永远停在 admitting，外层循环空转。
export function isFollowUpDeliveryActive(task = {}, followUp = {}) {
  if (!task || !followUp || task.cancelRequested === true) return false;
  return Array.isArray(task.followUps) && task.followUps.some(item => (
    item === followUp || Boolean(item && followUp.id && item.id === followUp.id)
  ));
}

// 超时/网络错误允许有限次延迟重试；400/404 视为不可恢复（上游已拒绝/会话不存在）。
export function resolveFollowUpRetryPlan(followUp = {}, error = null) {
  const attempts = Math.max(1, Number(followUp?.attempts || 1));
  const message = String(error?.message || error || '');
  const failedPlan = { retry: false, failed: true, delayMs: 0 };
  if (attempts >= AGENT_FOLLOW_UP_MAX_ATTEMPTS) return failedPlan;
  // 只有“明确连接未建立、可判定上游未受理”的错误才允许自动重投。
  // 超时/中止、收到任何 HTTP 响应（含 5xx）、或 2xx 响应体解析失败都可能已被上游受理，
  // 自动重投会重复执行指令，因此一律标记失败并由用户手动重试。
  const retryableCodes = new Set([
    'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN',
    // undici 连接阶段超时：请求尚未建立连接，可安全重试
    'UND_ERR_CONNECT_TIMEOUT',
  ]);
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return failedPlan;
  if (error?.name === 'SyntaxError') return failedPlan;
  if (/请求失败（\d{3}）/.test(message)) return failedPlan;
  // 兼容 Node fetch 的 cause 可能是 AggregateError（多地址连接）：收集所有子错误码/消息
  const causeErrors = Array.isArray(error?.cause?.errors) ? error.cause.errors : [];
  const codes = [
    error?.cause?.code,
    error?.code,
    ...causeErrors.map(item => item?.code),
  ].map(value => String(value || '').toUpperCase()).filter(Boolean);
  const causeText = [
    error?.cause?.message,
    error?.message,
    ...causeErrors.map(item => item?.message),
  ].map(value => String(value || '')).join(' ').toUpperCase();
  const connectionNotEstablished = codes.some(code => retryableCodes.has(code))
    || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_CONNECT_TIMEOUT/.test(causeText);
  if (!connectionNotEstablished) return failedPlan;
  return {
    retry: true,
    failed: false,
    delayMs: Math.min(30000, AGENT_FOLLOW_UP_RETRY_DELAY_MS * attempts),
  };
}

function followUpAttachmentDigest(attachments) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(attachments.map(({ name, mime, url }) => [name, mime, url])))
    .digest('hex');
}

function normalizeFollowUpBinding(value) {
  if (!value?.messageId) return null;
  return {
    messageId: normalizeSingleLine(value.messageId, 120),
    attachmentCount: Number(value.attachmentCount),
    digest: String(value.digest || ''),
  };
}

function requireBoundFollowUpAttachments(task, attachments) {
  const binding = task.followUpAttachmentBinding || task.promotedFollowUp;
  if (!binding) return;
  if (attachments.length !== binding.attachmentCount || !attachments.every(isSupportedZcodeAttachment)
    || (binding.digest && followUpAttachmentDigest(attachments) !== binding.digest)) {
    throw createHttpError(409, '无法恢复排队消息的附件，消息未发送，请重新添加附件后发送', 'AGENT_FOLLOW_UP_ATTACHMENT_UNAVAILABLE');
  }
}

function normalizeAgentFollowUps(value = []) {
  if (!Array.isArray(value)) return [];
  return value.slice(-AGENT_FOLLOW_UP_LIMIT).map(item => ({
    id: normalizeSingleLine(item?.id || '', 120),
    messageId: normalizeSingleLine(item?.messageId || '', 120),
    openCodeMessageId: normalizeOpenCodeMessageId(item?.openCodeMessageId || ''),
    prompt: normalizePrompt(item?.prompt || ''),
    attachments: normalizeStoredTaskAttachments(item?.attachments),
    attachmentCount: Number.isInteger(item?.attachmentCount) && item.attachmentCount >= 0
      ? item.attachmentCount : undefined,
    attachmentDigest: String(item?.attachmentDigest || ''),
    delivery: normalizeAgentDelivery(item?.delivery),
    state: String(item?.state || 'pending'),
    // 重启后继续累计投递次数，避免有限重试被重置成无限
    attempts: Math.max(0, Number(item?.attempts || 0)),
    createdAt: item?.createdAt || new Date().toISOString(),
    admittedAt: item?.admittedAt || '',
    error: normalizeSingleLine(item?.error || '', 500),
  })).filter(item => item.id && item.messageId && item.prompt.length >= 2);
}

function stripAnsi(value = '') {
  return String(value || '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

function normalizeTerminalOutput(value = '') {
  return redactAgentText(value)
    .replace(/\u0000\{"cursor":\d+\}/g, '')
    .replace(/\u0000/g, '');
}

// 模型偶尔把附件 data URL 当输出回吐，超长 base64 会把消息和界面撑爆：统一替换为占位符
function stripInlineImageData(value = '') {
  return String(value || '').replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{200,}/gi, 'data:image/[base64 已省略]');
}

function redactAgentText(value = '') {
  return stripAnsi(stripInlineImageData(value))
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|pwd|secret|cookie|token)\s*[:=]\s*)("[^"]+"|'[^']+'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|pwd|secret|cookie|token)"?\s*:\s*)("[^"]+"|'[^']+'|[^\s,;{}]+)/gi, '$1[REDACTED]');
}

function appendLimited(current = '', chunk = '', limit = AGENT_OUTPUT_LIMIT) {
  const next = `${current}${redactAgentText(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || ''))}`;
  return next.length > limit ? next.slice(-limit) : next;
}

export function extractAgentJsonError(value = '') {
  const lines = String(value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const payload = JSON.parse(line);
      if (payload?.type !== 'error') continue;
      const errorData = payload.error?.data || {};
      let responseMessage = '';
      try {
        const responseBody = JSON.parse(String(errorData.responseBody || ''));
        responseMessage = responseBody?.error?.message || responseBody?.message || '';
      } catch {
        responseMessage = '';
      }
      return normalizeSingleLine(
        errorData.message
        || responseMessage
        || payload.error?.message
        || payload.error?.name
        || 'Agent 返回错误事件',
        1000
      );
    } catch {
      // Ignore non-JSON output lines.
    }
  }
  return '';
}

export function extractOpenCodeSessionId(value = '') {
  const matches = String(value || '').match(/"sessionID"\s*:\s*"(ses_[A-Za-z0-9]+)"/g) || [];
  for (const match of matches) {
    const sessionId = match.match(/ses_[A-Za-z0-9]+/)?.[0] || '';
    if (sessionId) return sessionId;
  }
  return '';
}

// 部分 GLM 系供应商会把思考文本原样复述进正文部件（reasoning 与正文双份），
// 导致思考链"漏进"回答气泡。这里按空白不敏感前缀匹配识别这类回声并剥掉；
// 重叠至少 40 个字符（或正文完全被思考前缀覆盖）才动刀，避免误伤恰好同开头的正常回答
function stripReasoningEcho(content = '', reasoning = '') {
  const text = String(content || '');
  const think = String(reasoning || '').trim();
  if (!text || !think) return text;
  const normText = text.replace(/\s+/g, '');
  const normThink = think.replace(/\s+/g, '');
  if (!normText || !normThink) return text;
  let common = 0;
  const limit = Math.min(normText.length, normThink.length);
  while (common < limit && normText[common] === normThink[common]) common += 1;
  if (common < Math.min(40, limit)) return text;
  let cut = 0;
  let seen = 0;
  while (cut < text.length && seen < common) {
    if (!/\s/.test(text[cut])) seen += 1;
    cut += 1;
  }
  return text.slice(cut).replace(/^\s+/, '');
}

// 回声模型表：这些模型的思考"只走正文通道"实时流出，reasoning 部件批量滞后到达。
// 对它们运行中先暂扣正文（防思考漏进气泡），缓冲文本喂给悬浮思考条；
// reasoning 到达后剥离确认、正文再放出答案。
// 持久化到数据目录：定稿剥离会把正文里的回声证据抹掉（重启后无法从消息重种），必须落盘
function getReasoningEchoKey(task = {}) {
  return String(task?.model || '').trim().toLowerCase();
}

// 实时步骤上 stream 的精简形状：内部字段（pendingContent/reasoningHead）不出后端
function serializeLiveStepForStream(step = {}) {
  return {
    messageId: String(step.messageId || ''),
    content: String(step.content || ''),
    reasoning: String(step.reasoning || ''),
    echoStream: String(step.echoStream || ''),
  };
}

// 从已落盘的消息重种回声表（服务重启后内存表丢失，用历史轮次的思考/正文比对恢复）
function reseedReasoningEchoModels(tasks, isReasoningEchoSuspected, markReasoningEcho) {
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (isReasoningEchoSuspected(task)) continue;
    const assistantMessages = (Array.isArray(task.messages) ? task.messages : [])
      .filter(message => message?.role === 'assistant' && String(message.content || '').trim() && String(message.reasoning || '').trim())
      .slice(-3);
    for (const message of assistantMessages) {
      if (stripReasoningEcho(String(message.content || ''), String(message.reasoning || '')) !== String(message.content || '')) {
        markReasoningEcho(task);
        break;
      }
    }
  }
}

function parseOpenCodeTurn(value = '') {
  const textParts = [];
  const reasoningParts = [];
  const tools = [];
  for (const line of String(value || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      if (trimmed) textParts.push(trimmed);
      continue;
    }
    try {
      const item = JSON.parse(trimmed);
      const part = item?.part || item;
      const partType = String(part?.type || item?.type || '').toLowerCase();
      const content = typeof part?.text === 'string'
        ? part.text
        : (typeof item?.text === 'string' ? item.text : '');
      if (partType === 'text' && content.trim()) textParts.push(stripInlineImageData(content.trim()));
      if (partType === 'reasoning' && content.trim()) reasoningParts.push(stripInlineImageData(content.trim()));
      if (partType === 'tool') {
        // read 等工具展示图片时，图片在 state.attachments 里以 data URL 存在；
        // 只保留小体积图片（各限 2 张 / ≤1.2MB base64），避免消息负载膨胀
        const toolImages = (Array.isArray(part?.state?.attachments) ? part.state.attachments : [])
          .filter(item => /^image\//i.test(String(item?.mime || '')) && isSafeAgentRasterDataUrl(item?.url))
          .slice(0, 2)
          .map(item => ({
            mime: normalizeSingleLine(item.mime, 80),
            url: String(item.url),
          }));
        tools.push({
          id: normalizeSingleLine(part?.id || item?.id || '', 120),
          name: normalizeSingleLine(part?.tool || part?.name || item?.tool || '工具调用', 120),
          status: normalizeSingleLine(part?.state?.status || part?.status || 'unknown', 40),
          input: redactAgentText(JSON.stringify(part?.state?.input ?? part?.input ?? {}, null, 2)).slice(0, 4000),
          output: redactAgentText(String(part?.state?.output ?? part?.output ?? '')).slice(0, 8000),
          images: toolImages,
        });
      }
    } catch {
      // Ignore non-JSON output lines here; raw output remains available for diagnostics.
    }
  }
  const reasoningText = reasoningParts.join('\n\n').trim();
  const rawContent = textParts.join('\n\n').trim();
  const cleanContent = stripReasoningEcho(rawContent, reasoningText);
  return {
    messageId: extractOpenCodeMessageId(value),
    content: cleanContent,
    reasoning: reasoningText,
    // 本轮是否检出思考回声（正文被剥离过）：调用方据此标记回声模型
    echo: Boolean(rawContent) && cleanContent !== rawContent,
    tools: tools.slice(-AGENT_MESSAGE_TOOL_LIMIT),
  };
}

function toolInputPreview(value, max = 8000) {
  if (value === undefined || value === null) return '';
  const raw = typeof value === 'string'
    ? value
    : (() => { try { return JSON.stringify(value); } catch { return String(value); } })();
  return redactAgentText(raw).slice(0, max);
}

// 把一段 JSONL（每行 {type:'part', part}）按 messageID 拆成独立的助手步骤，
// 用于分步渲染：每步各自的正文/思考/工具调用，而不是全部拼接成一大段
function parseOpenCodeTurnSteps(value = '') {
  const steps = [];
  const indexByMessage = new Map();
  for (const line of String(value || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let item;
    try {
      item = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const part = item?.part || item;
    const partType = String(part?.type || item?.type || '').toLowerCase();
    if (part.synthetic === true) continue;
    const messageId = normalizeOpenCodeMessageId(part?.messageID || item?.messageID) || `step-${steps.length + 1}`;
    let step = indexByMessage.get(messageId);
    if (!step) {
      step = { messageId, content: '', reasoning: '', tools: [] };
      indexByMessage.set(messageId, step);
      steps.push(step);
    }
    const content = typeof part?.text === 'string' ? part.text : '';
    if (partType === 'text' && content.trim()) {
      const safeContent = stripInlineImageData(content.trim());
      step.content = step.content ? `${step.content}\n\n${safeContent}` : safeContent;
    } else if (partType === 'reasoning' && content.trim()) {
      const safeReasoning = stripInlineImageData(content.trim());
      step.reasoning = step.reasoning ? `${step.reasoning}\n\n${safeReasoning}` : safeReasoning;
    } else if (partType === 'tool') {
      step.tools.push({
        id: normalizeSingleLine(part?.id || item?.id || '', 120),
        name: normalizeSingleLine(part?.tool || part?.name || item?.tool || '工具调用', 120),
        status: normalizeSingleLine(part?.state?.status || part?.status || 'unknown', 40),
        input: redactAgentText(JSON.stringify(part?.state?.input ?? part?.input ?? {}, null, 2)).slice(0, 4000),
        output: redactAgentText(String(part?.state?.output ?? part?.output ?? '')).slice(0, 8000),
        images: [],
      });
    }
  }
  // 思考回声剥离：正文以思考文本开头时只保留正式回答（同 stripReasoningEcho）
  let echo = false;
  for (const step of steps) {
    const clean = stripReasoningEcho(step.content, step.reasoning);
    if (clean !== step.content) echo = true;
    step.content = clean;
  }
  return { steps, echo };
}

// OpenCode 的 session.error 原始载荷：保留状态码、message 与 responseBody，供“原始报错”折叠块排查
function describeOpenCodeErrorDetail(value = {}) {
  const raw = value && typeof value === 'object' ? value : {};
  const data = raw.data && typeof raw.data === 'object' ? raw.data : {};
  const blocks = [];
  const summary = {
    name: String(raw.name || ''),
    message: String(data.message || raw.message || ''),
    statusCode: Number(data.statusCode || 0) || null,
    responseBody: undefined,
  };
  if (data.responseBody !== undefined) {
    const body = String(data.responseBody || '');
    try {
      summary.responseBody = JSON.parse(body);
    } catch {
      summary.responseBody = body;
    }
  }
  blocks.push(JSON.stringify(summary, null, 2));
  return redactAgentText(blocks.join('\n\n')).slice(-8000);
}

function describeOpenCodeSessionError(value = {}) {
  const raw = value && typeof value === 'object' ? value : {};
  const name = String(raw.name || '').trim();
  const data = raw.data && typeof raw.data === 'object' ? raw.data : {};
  let message = String(data.message || raw.message || '').trim();
  // Bun 编译产物会把 "at fn (/chunk.js:1:2)" 调用栈拼进 message，只保留首句
  message = message.split(/\s+at\s+/)[0].replace(/[\s.]+$/, '').trim();
  if (/ProviderModelNotFound/i.test(name) || /^Model not found/i.test(message)) {
    const modelRef = (message.match(/Model not found:\s*([^\s.]+)/i)?.[1] || '').replace(/^[^/]+\//, '');
    return `模型不存在或当前服务商不可用${modelRef ? `：${modelRef}` : ''}`;
  }
  if (/ProviderAuthError/i.test(name) || /invalid api key|unauthorized|authentication/i.test(message)) {
    return 'API 密钥无效或无权限，请检查 API Key 配置';
  }
  if (/MessageOutputLength/i.test(name)) {
    return '模型输出长度达到上限，请缩小任务范围后重试';
  }
  const statusCode = Number(data.statusCode || 0);
  if (statusCode === 401 || statusCode === 403) return 'API 密钥无效或无权限，请检查 API Key 配置';
  if (statusCode === 402) return 'API 额度不足，请检查服务商账户余额';
  if (statusCode === 429) return '触发服务商限流，请稍后重试';
  if (statusCode >= 500) return `服务商服务异常（HTTP ${statusCode}），请稍后重试`;
  const label = [name === 'UnknownError' ? '' : name, message].filter(Boolean).join(': ');
  return normalizeSingleLine(label ? `OpenCode 执行异常：${label}` : 'OpenCode 执行异常：未知错误', 300);
}

export function normalizeUsage(value = {}) {
  if (!value || typeof value !== 'object') return { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 };
  // 已归一化过的对象（持久化恢复/任务内累计）带有 cacheRead/cacheWrite 分项，
  // 其 input 已包含缓存部分，再折一次会翻倍
  const alreadyNormalized = Object.prototype.hasOwnProperty.call(value, 'cacheRead')
    || Object.prototype.hasOwnProperty.call(value, 'cacheWrite');
  const cache = value.cache && typeof value.cache === 'object' ? value.cache : {};
  const cacheRead = Number(alreadyNormalized ? value.cacheRead : (cache.read ?? value.cacheRead ?? value.cache_read ?? value.cachedTokens ?? 0));
  const cacheWrite = Number(alreadyNormalized ? value.cacheWrite : (cache.write ?? value.cacheWrite ?? value.cache_write ?? 0));
  const reasoning = Number(value.reasoning ?? value.reasoningTokens ?? value.reasoning_tokens ?? 0);
  const rawInput = Number(value.input ?? value.inputTokens ?? value.promptTokens ?? value.prompt_tokens ?? 0);
  const rawOutput = Number(value.output ?? value.outputTokens ?? value.completionTokens ?? value.completion_tokens ?? 0);
  // OpenCode 的 input 只含本轮未缓存部分，历史上下文在 cache.read/write 里：
  // 上下文容量与 Token 用量都必须把缓存部分计回来（实测 total = input + cache.read/write + output）
  const input = alreadyNormalized
    ? rawInput
    : rawInput
      + (Number.isFinite(cacheRead) ? Math.max(0, cacheRead) : 0)
      + (Number.isFinite(cacheWrite) ? Math.max(0, cacheWrite) : 0);
  const output = rawOutput + (Number.isFinite(reasoning) ? Math.max(0, reasoning) : 0);
  const total = Number(value.total ?? value.totalTokens ?? value.total_tokens ?? (input + output));
  return {
    input: Math.max(0, Number.isFinite(input) ? input : 0),
    output: Math.max(0, Number.isFinite(output) ? output : 0),
    total: Math.max(0, Number.isFinite(total) ? total : input + output),
    // 原始缓存分项（未并入 input）：前端算平均缓存命中率用
    cacheRead: Math.max(0, Number.isFinite(cacheRead) ? cacheRead : 0),
    cacheWrite: Math.max(0, Number.isFinite(cacheWrite) ? cacheWrite : 0),
  };
}

// 已上报基线随任务落盘：控制台重启后续聊同一会话，不能把历史累计再报一次。
// cacheRead 为可选字段：老版本落盘的基线没有它，差分时不把历史缓存补报成新增。
function normalizeUsageReported(value = null) {
  if (!value || typeof value !== 'object') return undefined;
  const normalize = item => Math.max(0, Number.isFinite(Number(item)) ? Number(item) : 0);
  const input = normalize(value.input);
  const output = normalize(value.output);
  const hasCache = value.cacheRead !== undefined && value.cacheRead !== null && Number.isFinite(Number(value.cacheRead));
  return {
    input,
    output,
    total: Number(value.total) > 0 ? normalize(value.total) : input + output,
    ...(hasCache ? { cacheRead: normalize(value.cacheRead) } : {}),
  };
}

// OpenCode 消息的稳定去重键：优先用上游消息 ID；个别消息缺 ID 时用「创建时间 + token 数」
// 兜底，保证同一条消息跨多次回读算出同一个键（否则会被重复记账）。
export function openCodeUsageMessageKey(message = {}) {
  const info = message?.info && typeof message.info === 'object' ? message.info : message;
  const id = String(info?.id || info?.messageID || message?.messageID || '').trim();
  if (id) return `id:${id}`;
  const raw = message?.usage || message?.tokens || info?.tokens || info?.usage;
  const created = String(info?.time?.created || info?.createdAt || message?.createdAt || '');
  const tokens = normalizeUsage(raw);
  if (!created && tokens.total <= 0) return '';
  return `syn:${created}:${tokens.input}:${tokens.output}:${tokens.total}`;
}

// 从会话消息里挑出「还没记过账的助手消息」，供逐条按请求记账。
// 导出以便单测：去重与角色过滤是这里最容易出错的两条规则。
export function collectUnreportedOpenCodeUsageMessages(messages = [], loggedKeys = new Set()) {
  const items = Array.isArray(messages) ? messages : [];
  const logged = loggedKeys instanceof Set ? loggedKeys : new Set();
  // 批次内也可能出现重复 ID（分页回读的边界重叠），必须在本批内也去重
  const seen = new Set();
  const fresh = [];
  for (const message of items) {
    // 只记助手消息：用户消息没有 token 产出，工具结果也不算一次模型请求
    const info = message?.info && typeof message.info === 'object' ? message.info : message;
    if (String(info?.role || message?.role || '').toLowerCase() !== 'assistant') continue;
    const raw = message?.usage || message?.tokens || info?.tokens || info?.usage;
    const usage = normalizeUsage(raw);
    if (usage.total <= 0) continue;
    const key = openCodeUsageMessageKey(message);
    if (!key || logged.has(key) || seen.has(key)) continue;
    seen.add(key);
    fresh.push({ key, usage });
  }
  return fresh;
}

function getUsageReportedMessageIds(task = {}) {
  if (task._usageReportedMessageIds instanceof Set) return task._usageReportedMessageIds;
  const restored = Array.isArray(task._usageReportedMessageIds) ? task._usageReportedMessageIds : [];
  task._usageReportedMessageIds = new Set(restored.map(item => String(item || '')).filter(Boolean));
  return task._usageReportedMessageIds;
}

// Agent 任务完成：把 OpenCode 会话累计 token 的“本次增量”写入 AI 用量日志。
// 续聊复用同一会话时 task.usage 是全量累计值，必须减去已上报部分，否则重复记账。
// 能拿到会话消息时按「每次模型请求」逐条记账（messages 里每条 assistant 消息 = 一次请求）；
// 拿不到消息（如进程被杀、斜杠命令手工累加）时回退到累计增量，保证不漏记。
function reportAgentTaskUsage(task, { stage = 'success', error = '', messages = null } = {}) {
  try {
    const providerId = task.providerId === 'zcode' ? 'zcode' : 'opencode';
    const elapsedMs = task.startedAt ? Math.max(0, Date.now() - new Date(task.startedAt).getTime()) : undefined;
    const model = task.model || task.modelProviderId || `${providerId}-agent`;
    const sessionId = task.opencodeSessionId || task.id || '';
    const baseEntry = {
      stage: stage === 'error' ? 'error' : 'success',
      provider: providerId,
      api_role: 'primary',
      api_type: 'agent',
      sessionId,
      elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : undefined,
      promptPreview: task.promptPreview || '',
      // 工作台思考强度（OpenCode variant / ZCode 档位）：空值记为 auto（沿用默认，不注入参数）
      reasoningEffort: task.variant || 'auto',
      estimated: false,
      error: stage === 'error' ? error : '',
    };
    // 逐条记账：按消息键去重，同一条消息跨多次回读/续聊只记一次
    const items = Array.isArray(messages) ? messages : [];
    if (items.length) {
      const logged = getUsageReportedMessageIds(task);
      const fresh = collectUnreportedOpenCodeUsageMessages(items, logged);
      for (const item of fresh) logged.add(item.key);
      // 已记账基线必须跟着逐条结果走：否则回退分支会用旧的累计值再报一次
      const totals = fresh.reduce((sum, item) => ({
        input: sum.input + item.usage.input,
        output: sum.output + item.usage.output,
        total: sum.total + item.usage.total,
        cacheRead: sum.cacheRead + item.usage.cacheRead,
      }), { input: 0, output: 0, total: 0, cacheRead: 0 });
      const previous = normalizeUsageReported(task._usageReported) || { input: 0, output: 0, total: 0 };
      task._usageReported = {
        input: previous.input + totals.input,
        output: previous.output + totals.output,
        total: previous.total + totals.total,
        cacheRead: (previous.cacheRead || 0) + totals.cacheRead,
      };
      for (const item of fresh) {
        logAiUsage({
          ...baseEntry,
          scene: `agent_request:${providerId}`,
          model,
          // 每条请求的耗时无法从消息里还原，只在单条时沿用任务总耗时
          elapsedMs: fresh.length === 1 ? baseEntry.elapsedMs : undefined,
          usage: {
            prompt_tokens: item.usage.input,
            completion_tokens: item.usage.output,
            total_tokens: item.usage.total,
            // prompt_tokens 已含缓存命中部分，cached_tokens 供日志拆出缓存输入
            cached_tokens: item.usage.cacheRead,
          },
        }).catch(() => {});
      }
      return;
    }
    const usage = task?.usage || {};
    const prev = normalizeUsageReported(task._usageReported) || { input: 0, output: 0, total: 0 };
    const rawInput = Number(usage.input || 0);
    const rawOutput = Number(usage.output || 0);
    const current = normalizeUsageReported({
      input: rawInput,
      output: rawOutput,
      // 部分上游 total 缺省或为 0，但 input/output 有值：不能让整笔用量被漏记
      total: Number(usage.total) > 0 ? usage.total : rawInput + rawOutput,
      cacheRead: Number(usage.cacheRead || 0),
    });
    const delta = {
      input: Math.max(0, current.input - prev.input),
      output: Math.max(0, current.output - prev.output),
      total: Math.max(0, current.total - prev.total),
      // 老基线没有 cacheRead 字段时本轮按 0 记，避免升级后首轮把历史缓存全量补报
      cacheRead: prev.cacheRead !== undefined ? Math.max(0, current.cacheRead - prev.cacheRead) : 0,
    };
    task._usageReported = current;
    if (delta.total <= 0) return;
    logAiUsage({
      ...baseEntry,
      scene: `agent_task:${providerId}`,
      model,
      usage: {
        prompt_tokens: delta.input,
        completion_tokens: delta.output,
        total_tokens: delta.input + delta.output,
        cached_tokens: delta.cacheRead,
      },
    }).catch(() => {});
  } catch {
    // 用量上报失败不影响任务本身
  }
}

// ZCode 的 task.usage 是「本轮」用量而不是会话累计，直接按轮记账，不做增量差分。
function reportZcodeTurnUsage(task, { stage = 'success', error = '' } = {}) {
  try {
    const usage = task?.usage && typeof task.usage === 'object' ? task.usage : {};
    const normalize = item => Math.max(0, Number.isFinite(Number(item)) ? Number(item) : 0);
    const input = normalize(usage.input);
    const output = normalize(usage.output);
    // task.usage.output 已把 reasoning 并入 completion；日志总 Token 也按
    // prompt+completion 计算，避免出现 completion 大于 total 的口径矛盾。
    // 极端情况下只有 total 没有分项时，保留 total 仍记一笔。
    const total = input + output || normalize(usage.total);
    if (total <= 0) return;
    const elapsedMs = task.startedAt ? Math.max(0, Date.now() - new Date(task.startedAt).getTime()) : undefined;
    logAiUsage({
      stage: stage === 'error' ? 'error' : 'success',
      scene: 'agent_task:zcode',
      model: task.model || task.modelProviderId || 'zcode-agent',
      provider: 'zcode',
      api_role: 'primary',
      api_type: 'agent',
      sessionId: task.zcodeSessionId || task.id || '',
      elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : undefined,
      promptPreview: task.promptPreview || '',
      reasoningEffort: task.variant || 'auto',
      usage: {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: total,
        // input 已包含缓存命中部分（上游 prompt/input_tokens 口径），缓存命中量单列给用量日志
        cached_tokens: normalize(usage.cacheRead),
      },
      estimated: false,
      error: stage === 'error' ? error : '',
    }).catch(() => {});
  } catch {
    // 用量上报失败不影响任务本身
  }
}

// 失败/取消轮次的 result 可能没有 usage：回读会话库最新一轮 turn_usage 兜底。
// 只有本轮开始时间之前的旧行才会被排除，避免把上一轮用量重复记到失败轮。
async function loadMissingZcodeTurnUsage(task, dbPath, readUsage) {
  if (Number(task.usage?.total || 0) > 0 || !task.zcodeSessionId || !dbPath) return;
  const startedAt = Date.parse(task.startedAt || '');
  if (!Number.isFinite(startedAt)) return;
  const latest = await readUsage({ dbPath, sessionId: task.zcodeSessionId }).catch(() => null);
  if (latest && latest.startedAt >= startedAt - 5000) {
    task.usage = {
      input: latest.input,
      output: latest.output,
      total: latest.total,
      cacheRead: latest.cacheRead,
      cacheWrite: latest.cacheWrite,
    };
  }
}

// 缓存命中率用原始分项算：normalizeUsage 的 input 已把 cache.read/write 折进去，
// 只剩合并值就无法还原命中率，所以单独把两个分项透出来
function extractUsageCache(value = {}) {
  if (!value || typeof value !== 'object') return { cacheRead: 0, cacheWrite: 0 };
  const cache = value.cache && typeof value.cache === 'object' ? value.cache : {};
  const cacheRead = Number(cache.read ?? value.cacheRead ?? value.cache_read ?? value.cachedTokens ?? 0);
  const cacheWrite = Number(cache.write ?? value.cacheWrite ?? value.cache_write ?? 0);
  return {
    cacheRead: Math.max(0, Number.isFinite(cacheRead) ? cacheRead : 0),
    cacheWrite: Math.max(0, Number.isFinite(cacheWrite) ? cacheWrite : 0),
  };
}

function extractOpenCodeUsage(messages = []) {
  const total = { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 };
  if (!Array.isArray(messages)) return total;
  for (const message of messages) {
    const raw = message?.usage || message?.tokens || message?.info?.tokens || message?.info?.usage;
    const usage = normalizeUsage(raw);
    const cache = extractUsageCache(raw);
    total.input += usage.input;
    total.output += usage.output;
    total.total += usage.total;
    total.cacheRead += cache.cacheRead;
    total.cacheWrite += cache.cacheWrite;
  }
  return total;
}

/**
 * 分页拉取 OpenCode 会话全部消息，用于精确累计用量：
 * 单次 limit=20 只是「最近 20 条」窗口，长会话会把历史消耗漏掉。
 * 上限 5 页 × 200 条（1000 条消息）兜底，避免异常会话拖垮收尾。
 */
async function fetchOpenCodeUsageMessages(server, sessionId, query) {
  const merged = [];
  const seenIds = new Set();
  let cursor = '';
  for (let round = 0; round < 5; round += 1) {
    const suffix = `${query}&limit=200${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`;
    const batch = await requestOpenCodeJson(
      server,
      `/session/${encodeURIComponent(sessionId)}/message${suffix}`,
      { timeoutMs: 4000 },
    ).catch(() => []);
    const list = Array.isArray(batch) ? batch : (Array.isArray(batch?.messages) ? batch.messages : []);
    const fresh = list.filter(message => {
      const id = (message?.info || message || {}).id;
      if (!id || seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });
    if (!fresh.length) break;
    merged.push(...fresh);
    if (list.length < 200) break;
    const last = fresh[fresh.length - 1];
    const lastId = (last?.info || last || {}).id || '';
    if (!lastId || cursor === lastId) break;
    cursor = lastId;
  }
  return merged;
}

function extractLatestOpenCodeContext(messages = []) {
  if (!Array.isArray(messages)) return { usage: 0, modelProviderId: '', modelId: '' };
  for (const message of [...messages].reverse()) {
    if (message?.info?.role !== 'assistant') continue;
    const info = message.info || message;
    const usage = normalizeUsage(info.tokens || info.usage || message.tokens || message.usage);
    const model = info.model && typeof info.model === 'object' ? info.model : {};
    return {
      usage: Math.max(0, Number(usage.input || usage.total || 0)),
      modelProviderId: normalizeSingleLine(
        info.providerID || info.providerId || model.providerID || model.providerId || '',
        120,
      ),
      modelId: normalizeSingleLine(
        info.modelID || info.modelId || model.modelID || model.modelId || model.id || '',
        180,
      ),
    };
  }
  return { usage: 0, modelProviderId: '', modelId: '' };
}

function normalizeOpenCodeTimestamp(value = '') {
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) {
    const milliseconds = number < 100000000000 ? number * 1000 : number;
    return new Date(milliseconds).toISOString();
  }
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function normalizeOpenCodeHistoryMessages(messages = [], task = {}, markReasoningEcho) {
  return (Array.isArray(messages) ? messages : []).map(item => {
    const info = item?.info && typeof item.info === 'object' ? item.info : item;
    const role = String(info?.role || '').toLowerCase();
    if (role !== 'user' && role !== 'assistant') return null;
    const messageId = normalizeOpenCodeMessageId(info?.id || info?.messageID || item?.messageID);
    const createdAt = normalizeOpenCodeTimestamp(info?.time?.created || info?.createdAt || info?.created);
    const finishedAt = normalizeOpenCodeTimestamp(info?.time?.completed || info?.finishedAt || info?.completed);
    if (role === 'user') {
      const localMessage = (Array.isArray(task.messages) ? task.messages : [])
        .find(message => message?.openCodeMessageId === messageId);
      const content = (Array.isArray(item?.parts) ? item.parts : [])
        .filter(part => String(part?.type || '').toLowerCase() === 'text')
        .map(part => String(part?.text || '').trim())
        .filter(Boolean)
        .join('\n\n');
      const attachments = (Array.isArray(item?.parts) ? item.parts : [])
        .filter(part => String(part?.type || '').toLowerCase() === 'file')
        .slice(0, AGENT_ATTACHMENT_LIMIT)
        .map(part => ({
          name: normalizeSingleLine(part?.filename || part?.name || '附件', 180),
          mime: normalizeSingleLine(part?.mime || part?.mediaType || '', 120),
          size: Math.max(0, Number(part?.size || 0)),
        }));
      return {
        id: messageId || `native-user-${crypto.randomBytes(4).toString('hex')}`,
        openCodeMessageId: messageId,
        role: 'user',
        content: redactAgentText(content),
        attachments,
        createdAt,
        mode: task.mode || 'analyze',
        status: 'sent',
        delivery: localMessage?.delivery || '',
      };
    }
    const parsed = parseOpenCodeTurn(openCodePartsToJsonl(item?.parts, task.opencodeSessionId));
    if (parsed.echo) markReasoningEcho(task);
    // 仅含工具调用/思考的中间步骤是正常链路；无文本+无思考+无工具才是空响应
    const emptyResponse = !parsed.content && !parsed.reasoning && parsed.tools.length === 0;
    return {
      id: messageId || `native-assistant-${crypto.randomBytes(4).toString('hex')}`,
      openCodeMessageId: messageId || parsed.messageId,
      role: 'assistant',
      content: parsed.content,
      reasoning: parsed.reasoning,
      tools: parsed.tools,
      createdAt,
      finishedAt,
      elapsedMs: createdAt && finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(createdAt)) : 0,
      mode: task.mode || 'analyze',
      status: emptyResponse ? 'error' : 'success',
      error: emptyResponse ? '模型返回了空响应（LLM 故障）' : '',
      stderrText: '',
      changedFiles: [],
      diffStat: '',
      diffText: '',
      usage: normalizeUsage(info?.tokens || info?.usage),
    };
  }).filter(Boolean);
}

function isPathInside(parentPath = '', targetPath = '') {
  const relative = path.relative(path.resolve(parentPath), path.resolve(targetPath));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function getComparablePath(targetPath = '') {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(left = '', right = '') {
  return getComparablePath(left) === getComparablePath(right);
}

function resolveExistingDirectory(targetPath = '') {
  try {
    const resolved = fs.realpathSync(path.resolve(String(targetPath || '')));
    return fs.statSync(resolved).isDirectory() ? resolved : '';
  } catch {
    return '';
  }
}

function normalizeWorktree(value = {}, baseWorkspace = null) {
  if (!value || typeof value !== 'object') return null;
  const directory = resolveExistingDirectory(value.directory || '');
  if (!directory || !baseWorkspace) return null;
  return {
    name: normalizeSingleLine(value.name || path.basename(directory), 120),
    branch: normalizeSingleLine(value.branch || '', 200),
    directory,
    baseWorkspaceId: baseWorkspace.id,
  };
}

// 自定义工作区 id：由目录路径派生稳定 slug（任务记录里引用，配置重排不能变）
function workspaceSlugForDirectory(directory) {
  return `custom-${crypto.createHash('sha1').update(String(directory).toLowerCase()).digest('hex').slice(0, 8)}`;
}

// 自定义项目（工作区）裁剪：上限 5 个；每个项目可挂多个源文件夹，第一个为主工作目录。
// 兼容旧数据（只写 directory）与设置页文本（name|directory）。目录必须存在。
function normalizeCustomWorkspaceList(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const seenIds = new Set();
  const result = [];
  for (const item of list.slice(0, 8)) {
    const rawDirs = Array.isArray(item?.directories) && item.directories.length
      ? item.directories
      : [item?.directory];
    const directories = [];
    for (const raw of rawDirs.slice(0, 6)) {
      const rawDir = String(raw || '').trim();
      if (!rawDir) continue;
      const directory = path.isAbsolute(rawDir) ? path.resolve(rawDir) : path.resolve(Path.yunzai || Path.root, rawDir);
      const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
      if (seen.has(key)) continue;
      let stat = null;
      try { stat = fs.statSync(directory); } catch { continue; }
      if (!stat.isDirectory()) continue;
      seen.add(key);
      directories.push(directory);
    }
    if (!directories.length) continue;
    const directory = directories[0];
    const providedId = normalizeSingleLine(item?.id || '', 60);
    let id = providedId && /^custom-[a-z0-9-]+$/i.test(providedId) && !seenIds.has(providedId)
      ? providedId
      : workspaceSlugForDirectory(directory);
    if (seenIds.has(id)) id = workspaceSlugForDirectory(directory);
    seenIds.add(id);
    result.push({
      id,
      name: normalizeSingleLine(item?.name || '', 40) || path.basename(directory),
      directory,
      directories,
      instructions: String(item?.instructions || '').trim().slice(0, 20000),
    });
    if (result.length >= 5) break;
  }
  return result;
}

// 定时巡检计划裁剪：上限 10 条，cron 需为 5 段表达式，推送目标只留纯数字 id
function normalizeAgentScheduleList(value) {
  const list = Array.isArray(value) ? value : [];
  return list.slice(0, 10).map(item => ({
    id: normalizeSingleLine(item?.id || '', 60) || `sched-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: normalizeSingleLine(item?.name || '', 40) || '巡检',
    cron: /^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(String(item?.cron || '').trim()) ? String(item.cron).trim() : '0 9 * * *',
    templateId: normalizeSingleLine(item?.templateId || '', 40),
    prompt: String(item?.prompt || '').slice(0, 2000),
    workspaceId: normalizeSingleLine(item?.workspaceId || 'plugin', 40) || 'plugin',
    pushTargets: {
      groups: (Array.isArray(item?.pushTargets?.groups) ? item.pushTargets.groups : []).map(entry => String(entry || '').trim()).filter(entry => /^\d+$/.test(entry)).slice(0, 10),
      privates: (Array.isArray(item?.pushTargets?.privates) ? item.pushTargets.privates : []).map(entry => String(entry || '').trim()).filter(entry => /^\d+$/.test(entry)).slice(0, 10),
    },
    enabled: item?.enabled === true,
  })).filter(item => item.templateId || item.prompt);
}

// ZCode 自动压缩判定：控制台阈值按百分比，ZCode 自身只按 token 上限压。
// 刚压缩过的 60s 内跳过，避免上游未回报新的 contextUsed 时连续压缩。
export function shouldAutoCompactZcodeContext(options = {}) {
  if (options.enabled === false) return false;
  const usage = Number(options.usage);
  const limit = Number(options.limit);
  if (!Number.isFinite(usage) || usage <= 0) return false;
  if (!Number.isFinite(limit) || limit <= 0) return false;
  const lastCompactedAt = Date.parse(options.lastCompactedAt || '');
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  if (Number.isFinite(lastCompactedAt) && now - lastCompactedAt < 60000) return false;
  const threshold = Math.max(50, Math.min(95, Number(options.threshold) || 80));
  return usage >= (limit * threshold) / 100;
}

function normalizeHttpProxy(value = '') {
  const raw = String(value || '').trim().slice(0, 300);
  if (!raw) return '';
  // 只接受 HTTP(S) 代理地址，避免把任意字符串塞进运行时环境
  return /^https?:\/\/[^\s]+$/i.test(raw) ? raw : '';
}

// ZCode 用户级 AGENTS.md 的默认初始指令：全新部署（字段从未保存过）自动带上；
// 用户在设置里清空（显式空串）后以清空为准，不会被默认值覆盖回来。
const ZCODE_DEFAULT_INSTRUCTIONS = `# 全局指令：深度工作模式（神模式引导）

本文件是用户级全局指令，适用于所有工作区。目的：避免 Flash 类模型的"鬼模式"（思考浅、草率动手、在环境检查上浪费轮次），强制进入"深度规划 + 有验证的交付"模式。

## 行动前：先分类

动手前先判断任务类型，按类型采取对应风格：

- **build（从零构建）** → 直接动手的生产模式：规划架构 → 写代码 → 验证。
- **fix（修复/维护）** → 先检查再规划：定位问题、说明根因，然后才修改。

## 会话记忆

动手前先简要回顾本会话已做的工作，从上次的进度继续，不要重复已完成步骤。

## 反跑题（省 token）

- 不要做无意义的环境检查（echo / whoami / uname / node --version / date 之类），除非任务确实需要验证环境。
- 不要做穷举式 grep/glob 扫描，能定向搜索解决就不用穷举。

## 深度思考

- 写代码前深入思考架构、边界情况和集成点。
- 不要花推理在环境和工具本身。
- 信息完整后再产出；每个推理步骤以"决策"或"需要的信息"收尾，避免空转。

## 交付

- build 任务交付可用成果 + 简短总结。
- 复杂任务做自测验证（数值校验、无头浏览器测试等），并把验证结果写进总结。

---

> 注：以上"会话记忆""反跑题"锚为 Flash 类模型调优。若日后换用非 Flash 模型（如 pro 系列），建议只保留"先分类"和"深度思考"两条，其余可删除。`;

export function normalizeAgentWorkbenchConfig(value = {}) {
  // 自定义工作区：上限 5 个，目录必须存在；写入授权按工作区 id 记在 writableWorkspaces
  const customWorkspaces = normalizeCustomWorkspaceList(value?.customWorkspaces);
  // 只保留仍然存在的自定义工作区授权：目录被删除或改名后旧授权必须自动失效，
  // 未知 id 一律丢弃，避免手改配置文件给不存在的目录开出写入权限。
  const customWritable = {};
  for (const custom of customWorkspaces) {
    customWritable[custom.id] = value?.writableWorkspaces?.[custom.id] === true;
  }
  return {
    enabled: value?.enabled === true,
    writeEnabled: value?.writeEnabled === true,
    allowNetwork: value?.allowNetwork === true,
    allowAllDirectories: value?.allowAllDirectories === true,
    allowTerminal: value?.allowTerminal === true,
    outputImagesEnabled: value?.outputImagesEnabled === true,
    // 外部通知：审批/提问/失败默认提醒，任务成功默认不打扰；单任务单事件去重。
    // notifyPrivateEnabled 是私聊通知总开关；notifyRecipientScope 控制多主人时是否只通知任务发起人。
    notifyPrivateEnabled: value?.notifyPrivateEnabled !== false,
    notifyRecipientScope: value?.notifyRecipientScope === 'sender' ? 'sender' : 'all',
    notifyOnApproval: value?.notifyOnApproval !== false,
    notifyOnQuestion: value?.notifyOnQuestion !== false,
    notifyOnComplete: value?.notifyOnComplete === true,
    notifyOnFailure: value?.notifyOnFailure !== false,
    defaultProvider: normalizeProviderId(value?.defaultProvider),
    timeoutMs: clampInteger(value?.timeoutMs, 1800000, 60000, 7200000),
    maxConcurrentTasks: clampInteger(value?.maxConcurrentTasks, 1, 1, 2),
    maxOpenCodeRuntimes: clampInteger(value?.maxOpenCodeRuntimes, AGENT_RUNTIME_LIMIT, 1, 4),
    runtimeIdleTimeoutMs: clampInteger(value?.runtimeIdleTimeoutMs, AGENT_RUNTIME_IDLE_TIMEOUT_MS, 60000, 600000),
    // 会话存储：普通/归档分开保留；归档不再挤占活跃会话名额
    maxStoredTasks: clampInteger(value?.maxStoredTasks, AGENT_TASK_STORE_DEFAULT, AGENT_TASK_STORE_MIN, AGENT_TASK_STORE_MAX),
    maxArchivedTasks: clampInteger(value?.maxArchivedTasks, AGENT_ARCHIVED_STORE_DEFAULT, AGENT_TASK_STORE_MIN, AGENT_TASK_STORE_MAX),
    // 单任务预算：0 = 不限制；按任务累计用量判断，超限自动停止
    taskTokenBudget: clampInteger(value?.taskTokenBudget, 0, 0, 100000000),
    taskCostBudget: clampNumber(value?.taskCostBudget, 0, 0, 1000000),
    manualContextLimit: clampInteger(value?.manualContextLimit, 0, 0, 10000000),
    autoCompactEnabled: value?.autoCompactEnabled !== false,
    autoCompactThreshold: clampInteger(value?.autoCompactThreshold, 80, 50, 95),
    compactModel: value?.compactModel ? normalizeModel(value.compactModel) : '',
    compactProviderId: value?.compactProviderId ? normalizeModelProviderId(value.compactProviderId) : '',
    providers: {
      opencode: value?.providers?.opencode !== false,
      zcode: value?.providers?.zcode === true,
    },
    // ZCode 运行时：app-server 会话支持实时权限/问答/停止；CLI 兼容一次性 -p 子进程
    zcodeRuntimeMode: value?.zcodeRuntimeMode === 'cli' ? 'cli' : 'app-server',
    // ZCode 并发池：聊天侧与控制台共享；每个进程都吃内存，默认 1、上限 3
    zcodeMaxConcurrent: clampInteger(value?.zcodeMaxConcurrent, 1, 1, 3),
    // 定时巡检计划（QQ 指令/配置文件管理）：上限 10 条
    agentSchedules: normalizeAgentScheduleList(value?.agentSchedules),
    // ZCode 能力配置：用户级自定义指令（写入运行时 HOME 的 ~/.zcode/AGENTS.md）与项目级 MCP 服务器（任务期 .mcp.json）
    // 字段从未保存（undefined）时用默认初始指令；显式空串表示用户主动清空
    zcodeInstructions: String(value?.zcodeInstructions ?? ZCODE_DEFAULT_INSTRUCTIONS).slice(0, 20000),
    zcodeMcpServers: String(value?.zcodeMcpServers || '').slice(0, 20000),
    // 动态工作流：显式开启才给 ZCode 传 --enable-workflow（会启动子 Agent，默认关）
    zcodeEnableWorkflow: value?.zcodeEnableWorkflow === true,
    // 可选 HTTP 代理：仅注入 OpenCode / ZCode 运行时环境，用于模型与工具网络请求
    httpProxy: normalizeHttpProxy(value?.httpProxy),
    // 自定义工作区：上限 5 个，目录必须存在；可写性由 writableWorkspaces 逐个授权
    customWorkspaces,
    customApi: normalizeCustomAgentApi(value?.customApi),
    modelProviders: normalizeModelProviderList(value?.modelProviders, []),
    nativeConfig: normalizeNativeOpenCodeConfig(value?.nativeConfig),
    writableWorkspaces: {
      plugin: value?.writableWorkspaces?.plugin !== false,
      plugins: value?.writableWorkspaces?.plugins === true,
      yunzai: value?.writableWorkspaces?.yunzai === true,
      ...customWritable,
    },
  };
}

export function getAgentWorkspaceOptions(options = {}) {
  const pluginRoot = resolveExistingDirectory(options.pluginRoot || Path.root);
  const yunzaiRoot = resolveExistingDirectory(options.yunzaiRoot || Path.yunzai);
  const pluginsRoot = resolveExistingDirectory(options.pluginsRoot || path.join(yunzaiRoot || Path.yunzai, 'plugins'));
  const candidates = [
    { id: 'plugin', label: '灵晶插件', path: pluginRoot, description: '仅分析 crystelf-plugin', custom: false, directories: [pluginRoot] },
    { id: 'plugins', label: 'Bot 插件目录', path: pluginsRoot, description: '分析已安装插件', custom: false, directories: [pluginsRoot] },
    { id: 'yunzai', label: 'Yunzai 根目录', path: yunzaiRoot, description: '分析 Bot 整体项目', custom: false, directories: [yunzaiRoot] },
  ];
  // 自定义项目（配置驱动）：名称 + 多个源文件夹，第一个为主工作目录；任务记录引用稳定 id
  for (const custom of Array.isArray(options.customWorkspaces) ? options.customWorkspaces : []) {
    if (!custom?.id || !custom?.directory) continue;
    const directories = Array.isArray(custom.directories) && custom.directories.length
      ? custom.directories
      : [custom.directory];
    candidates.push({
      id: custom.id,
      label: custom.name || custom.id,
      path: custom.directory,
      description: directories.length > 1
        ? `自定义项目：${directories.length} 个源文件夹（主目录 ${custom.directory}）`
        : `自定义项目：${custom.directory}`,
      custom: true,
      directories,
      instructions: String(custom.instructions || '').trim(),
    });
  }
  const seen = new Set();
  return candidates.filter(item => {
    if (!item.path) return false;
    const key = process.platform === 'win32' ? item.path.toLowerCase() : item.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveAgentWorkspace(workspaceId = '', options = {}) {
  const id = String(workspaceId || '').trim();
  const workspaces = getAgentWorkspaceOptions(options);
  const workspace = workspaces.find(item => item.id === id);
  if (!workspace) {
    if (id) {
      throw createHttpError(
        400,
        `Agent 工作目录“${id}”不存在或已从项目列表移除，请重新选择工作区`,
        'AGENT_WORKSPACE_NOT_FOUND',
      );
    }
    const fallback = workspaces[0];
    if (!fallback) throw createHttpError(500, '没有可用的 Agent 工作目录', 'AGENT_WORKSPACE_UNAVAILABLE');
    return fallback;
  }
  if (!workspaces.some(item => item.path === workspace.path && isPathInside(item.path, workspace.path))) {
    throw createHttpError(400, 'Agent 工作目录不在允许范围内', 'AGENT_WORKSPACE_DENIED');
  }
  return workspace;
}

function getWindowsNpmBases(env = process.env) {
  const values = [
    env.APPDATA ? path.join(env.APPDATA, 'npm') : '',
    ...String(env.PATH || '').split(path.delimiter),
  ];
  return Array.from(new Set(values.map(item => String(item || '').trim()).filter(Boolean)));
}

function canUseConfigDirectory(targetPath = '') {
  const resolved = path.resolve(String(targetPath || ''));
  let probeFile = '';
  let probeHandle = null;
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return false;
    probeFile = path.join(resolved, `.crystelf-agent-write-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    probeHandle = fs.openSync(probeFile, 'wx');
    fs.closeSync(probeHandle);
    probeHandle = null;
    fs.unlinkSync(probeFile);
    probeFile = '';
    return true;
  } catch {
    return false;
  } finally {
    if (probeHandle !== null) {
      try {
        fs.closeSync(probeHandle);
      } catch {
        // Ignore cleanup errors for the permission probe.
      }
    }
    if (probeFile) {
      try {
        fs.unlinkSync(probeFile);
      } catch {
        // Ignore cleanup errors for the permission probe.
      }
    }
  }
}

function applyWritableAgentDirectory(env, options = {}) {
  const envKey = String(options.envKey || '').trim();
  if (!envKey) return;
  const fallbackPath = path.join(options.fallbackRoot, options.fallbackName);
  if (options.forceFallback === true) {
    fs.mkdirSync(fallbackPath, { recursive: true });
    env[envKey] = fallbackPath;
    return;
  }
  const configuredPath = String(env[envKey] || '').trim();
  if (configuredPath) {
    try {
      fs.mkdirSync(configuredPath, { recursive: true });
    } catch {
      // Fall back to the plugin-owned runtime directory below.
    }
    if (canUseConfigDirectory(configuredPath)) return;
  }
  if (options.defaultPath && canUseConfigDirectory(options.defaultPath)) {
    delete env[envKey];
    return;
  }
  fs.mkdirSync(fallbackPath, { recursive: true });
  env[envKey] = fallbackPath;
}

export function buildAgentProcessEnv(env = process.env, options = {}) {
  const nextEnv = {
    ...env,
    CI: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
  const fallbackRoot = path.resolve(options.fallbackRoot || Path.data);
  const fallbackRuntimeRoot = path.join(fallbackRoot, 'agent-cli-runtime');
  if (options.forcePrivateRuntime === true) {
    const privateHome = path.join(fallbackRuntimeRoot, 'home');
    fs.mkdirSync(path.join(privateHome, '.config'), { recursive: true });
    nextEnv.HOME = privateHome;
    nextEnv.USERPROFILE = privateHome;
  }
  const userHome = String(nextEnv.HOME || nextEnv.USERPROFILE || '').trim();
  applyWritableAgentDirectory(nextEnv, {
    envKey: 'XDG_CONFIG_HOME',
    defaultPath: userHome ? path.join(userHome, '.config') : '',
    fallbackRoot: fallbackRuntimeRoot,
    fallbackName: 'config',
    forceFallback: options.forcePrivateRuntime === true,
  });
  applyWritableAgentDirectory(nextEnv, {
    envKey: 'XDG_DATA_HOME',
    defaultPath: userHome ? path.join(userHome, '.local', 'share') : '',
    fallbackRoot: fallbackRuntimeRoot,
    fallbackName: 'data',
    forceFallback: options.forcePrivateRuntime === true,
  });
  applyWritableAgentDirectory(nextEnv, {
    envKey: 'XDG_STATE_HOME',
    defaultPath: userHome ? path.join(userHome, '.local', 'state') : '',
    fallbackRoot: fallbackRuntimeRoot,
    fallbackName: 'state',
    forceFallback: options.forcePrivateRuntime === true,
  });
  applyWritableAgentDirectory(nextEnv, {
    envKey: 'XDG_CACHE_HOME',
    defaultPath: userHome ? path.join(userHome, '.cache') : '',
    fallbackRoot: fallbackRuntimeRoot,
    fallbackName: 'cache',
    forceFallback: options.forcePrivateRuntime === true,
  });
  return nextEnv;
}

export function resolveAgentProviderCommand(providerId = '', options = {}) {
  const id = normalizeProviderId(providerId);
  const env = options.env || process.env;
  if (id === 'opencode') {
    const bundled = resolveBundledOpenCodeCommand({ rootPath: Path.root });
    if (bundled) return bundled;
  }
  if (id === 'zcode') {
    const bundled = resolveBundledZcodeCommand({});
    if (bundled) return { command: bundled.command, baseArgs: bundled.baseArgs, source: bundled.source };
    return { command: PROVIDER_DEFINITIONS.zcode.binary, baseArgs: [], source: 'PATH' };
  }
  if (process.platform !== 'win32') {
    return { command: PROVIDER_DEFINITIONS[id].binary, baseArgs: [], source: 'PATH' };
  }
  for (const base of getWindowsNpmBases(env)) {
    if (id === 'opencode') {
      const executable = path.join(base, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe');
      if (fs.existsSync(executable)) {
        return { command: executable, baseArgs: [], source: executable };
      }
    }
  }
  return { command: PROVIDER_DEFINITIONS[id].binary, baseArgs: [], source: 'PATH' };
}

let agentWorkbenchImageDisplayEnabled = false;

function buildSafetyPrompt(mode, prompt, options = {}) {
  const fullAccess = isFullAccessMode(mode);
  const allowNetwork = options.allowNetwork === true;
  const allowAllDirectories = options.allowAllDirectories === true;
  // 图片显示开启时，教模型用 Markdown 相对路径引用工作区图片（控制台有专用端点渲染）
  const imageInstruction = agentWorkbenchImageDisplayEnabled
    ? '【图片展示规则】当任务涉及“工作区里的图片文件”（截图、生成的图片、下载的图片等）时，必须用 Markdown 图片语法直接插入展示：![简短描述](相对路径)，例如 ![截图](temp/images/demo.png)，路径写相对于工作区根目录的形式，不要用绝对路径或盘符。注意：用户在对话中上传的图片已经直接显示给用户看了，请正常查看并评价/回答，但不要再把它嵌入回复；回复中禁止输出 data:image/... 这类 base64 图片数据。'
    : '';
  const directoryInstruction = allowAllDirectories
    ? '已授予全目录权限，可以访问当前工作目录以外的目录；仍不得访问密钥、Cookie、口令、运行日志、运行时数据和依赖目录。'
    : '严禁访问当前工作目录以外的路径。';
  const questionInstruction = '【提问规则】当任务存在多种可行方案、信息不足或需要用户确认方向时，必须调用 question 工具向用户提问（给出 2-4 个带简短说明的选项），用户会在控制台看到选择卡片并直接点选；不要在纯文本回复里列出"方案A/方案B"让用户打字回答。';
  const networkInstruction = allowNetwork
    ? '已授予联网权限，可以使用网页读取和搜索工具；严禁进行账号登录、上传隐私数据或修改远程系统。'
    : '联网工具已被禁用。';
  const terminalInstruction = options.allowTerminal === true
    ? '终端工具已启用，但每条命令都必须等待控制台中的人工审批。'
    : '终端命令已被禁用。';
  if (fullAccess) {
    return [
      '你由魔丸控制台以完全访问模式调用。',
      '当前会话已明确授权修改文件、访问当前工作目录以外的目录、联网和执行终端命令；请只围绕用户任务工作，不要主动扩大任务范围。',
      '执行删除、安装依赖、Git、进程、服务、账户或系统配置等高风险操作前，先在对话中说明影响并等待用户明确同意。',
      '完成后说明执行了哪些操作、修改了哪些文件以及仍需人工验证的事项。',
      imageInstruction,
      questionInstruction,
      '用户任务：',
      prompt,
    ].join('\n');
  }
  if (isWriteMode(mode)) {
    return [
      '你由魔丸控制台以受控代码修改模式调用。',
      '请直接在当前工作目录内创建或修改完成任务所需的文件，不要只给出补丁建议。',
      `${directoryInstruction} 严禁安装或删除依赖；严禁操作 Git、进程、服务、账户和系统配置。`,
      `${terminalInstruction}${networkInstruction} 只能使用已授权的工具完成任务。`,
      '完成后说明修改了哪些文件以及仍需人工验证的事项。',
      imageInstruction,
      questionInstruction,
      '用户任务：',
      prompt,
    ].join('\n');
  }
  const modeInstruction = mode === 'patch'
    ? '请给出可审查的修改方案，并在适合时输出 unified diff 补丁文本，但不要实际应用补丁。'
    : '请分析问题、定位相关文件并给出结论与建议。';
  return [
    '你由魔丸控制台以只读 Agent 模式调用。',
    `禁止创建、修改、移动或删除任何文件；禁止安装依赖；禁止执行会改变 Git、进程、服务或系统状态的命令。${directoryInstruction}`,
    `可以读取文件并执行只读查询。${terminalInstruction}${networkInstruction} 遇到需要写入或高风险操作时，只说明建议，不要执行。`,
    modeInstruction,
    imageInstruction,
    questionInstruction,
    '用户任务：',
    prompt,
  ].join('\n');
}

function buildOpenCodeFollowUpRequest(task = {}, followUp = {}) {
  const attachments = Array.isArray(followUp.attachments) ? followUp.attachments : [];
  return {
    delivery: normalizeAgentDelivery(followUp.delivery),
    resume: true,
    prompt: {
      text: buildSafetyPrompt(task.mode, followUp.prompt, {
        fullAccess: isFullAccessMode(task.mode),
        allowNetwork: task.allowNetwork === true,
        allowAllDirectories: task.allowAllDirectories === true,
        allowTerminal: task.allowTerminal === true,
      }),
      ...(attachments.length ? {
        files: attachments.map(item => ({ uri: item.url, name: item.name })),
      } : {}),
    },
  };
}

export function buildAgentRunCommand(options = {}) {
  const providerId = normalizeProviderId(options.providerId);
  const workspacePath = resolveExistingDirectory(options.workspacePath);
  if (!workspacePath) {
    throw createHttpError(400, 'Agent 工作目录不存在', 'AGENT_WORKSPACE_NOT_FOUND');
  }
  const mode = normalizeMode(options.mode);
  const prompt = normalizePrompt(options.prompt);
  if (prompt.length < 2) {
    throw createHttpError(400, '请输入需要 Agent 分析的任务', 'AGENT_PROMPT_REQUIRED');
  }
  const title = normalizeSingleLine(options.title || prompt, 80) || '魔丸控制台 Agent 任务';
  const model = normalizeModel(options.model);
  const variant = normalizeModelVariant(options.variant);
  const sessionId = normalizeOpenCodeSessionId(options.sessionId);
  const executable = resolveAgentProviderCommand(providerId, options);
  const agentName = isWriteMode(mode) ? 'build' : 'plan';
  const args = [
    ...executable.baseArgs,
    'run',
    '--pure',
    '--format',
    'json',
    '--agent',
    agentName,
    '--dir',
    workspacePath,
  ];
  if (sessionId) args.push('--session', sessionId);
  else args.push('--title', title);
  if (options.attachUrl) {
    args.push('--attach', String(options.attachUrl));
    if (options.attachPassword) args.push('--password', String(options.attachPassword));
  }
  if (model) args.push('--model', model);
  if (variant) args.push('--variant', variant);
  args.push(buildSafetyPrompt(mode, prompt, {
    fullAccess: isFullAccessMode(mode),
    allowNetwork: options.allowNetwork === true,
    allowAllDirectories: options.allowAllDirectories === true,
    allowTerminal: options.allowTerminal === true,
  }));
  return {
    providerId,
    command: executable.command,
    args,
    source: executable.source,
    workspacePath,
    mode,
    model,
    variant,
    title,
    sessionId,
    allowNetwork: options.allowNetwork === true,
    allowAllDirectories: options.allowAllDirectories === true,
  };
}

function runCapturedProcess(command, args = [], options = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let forceKillTimer = null;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceKillTimer = setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 3000);
    }, Math.max(1000, Number(options.timeoutMs || 10000)));
    child.stdout?.on('data', chunk => {
      stdout = appendLimited(stdout, chunk, Number(options.outputLimit || 12000));
      options.onStdout?.(chunk);
    });
    child.stderr?.on('data', chunk => {
      stderr = appendLimited(stderr, chunk, Number(options.outputLimit || 12000));
      options.onStderr?.(chunk);
    });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve({ code: -1, error, stdout, stderr, timedOut, child });
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve({ code: Number(code ?? -1), stdout, stderr, timedOut, child });
    });
    options.onSpawn?.(child);
  });
}

async function readProcessResource(pid = 0) {
  const processId = Math.max(0, Math.trunc(Number(pid || 0)));
  if (!processId) return { memoryBytes: 0, cpuPercent: null, cpuTimeMs: 0, threads: 0 };
  const result = process.platform === 'win32'
    ? await runCapturedProcess('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$target = Get-Process -Id ${processId} -ErrorAction Stop; [Console]::Write(([pscustomobject]@{ memoryBytes = [int64]$target.WorkingSet64; cpuTimeMs = [double]$target.TotalProcessorTime.TotalMilliseconds; threads = [int]$target.Threads.Count } | ConvertTo-Json -Compress))`,
    ], { timeoutMs: 3000, outputLimit: 500 })
    : await runCapturedProcess('ps', ['-o', 'rss=', '-o', '%cpu=', '-o', 'nlwp=', '-p', String(processId)], { timeoutMs: 3000, outputLimit: 200 });
  if (result.code !== 0) return { memoryBytes: 0, cpuPercent: null, cpuTimeMs: 0, threads: 0 };
  if (process.platform === 'win32') {
    try {
      const parsed = JSON.parse(String(result.stdout || '').trim());
      return {
        memoryBytes: Math.max(0, Number(parsed?.memoryBytes || 0)),
        cpuPercent: null,
        cpuTimeMs: Math.max(0, Number(parsed?.cpuTimeMs || 0)),
        threads: Math.max(0, Number(parsed?.threads || 0)),
      };
    } catch {
      return { memoryBytes: 0, cpuPercent: null, cpuTimeMs: 0, threads: 0 };
    }
  }
  const [memoryKb, cpuPercent, threads] = String(result.stdout || '').trim().split(/\s+/);
  return {
    memoryBytes: Math.max(0, Number(memoryKb || 0) * 1024),
    cpuPercent: Number.isFinite(Number(cpuPercent)) ? Math.max(0, Number(cpuPercent)) : null,
    cpuTimeMs: 0,
    threads: Math.max(0, Number(threads || 0)),
  };
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = Number(server.address()?.port || 0);
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function buildBasicAuthHeader(username = '', password = '') {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

async function requestOpenCodeJson(server, pathname, options = {}) {
  if (!server?.url || !server?.password) throw new Error('OpenCode 服务尚未启动');
  const timeoutSignal = AbortSignal.timeout(Math.max(1000, Number(options.timeoutMs || 5000)));
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(`${server.url}${pathname}`, {
    method: options.method || 'GET',
    headers: {
      authorization: buildBasicAuthHeader(server.username, server.password),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.headers || {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal,
  });
  if (!response.ok) {
    const details = normalizeSingleLine(await response.text().catch(() => ''), 500);
    throw new Error(`OpenCode 请求失败（${response.status}）${details ? `：${details}` : ''}`);
  }
  if (response.status === 204) return true;
  const text = await response.text();
  return text ? JSON.parse(text) : true;
}

// 远程预设同步：有控制台 HTTP 代理时优先走代理（https-proxy-agent 是 puppeteer 的
// 生产依赖，动态导入失败则回退直连），避免内网/代理环境只能拿到内置旧预设。
async function fetchRemoteText(url, options = {}) {
  const timeoutMs = Math.max(3000, Math.min(30000, Number(options.timeoutMs) || 8000));
  const headers = options.headers && typeof options.headers === 'object' ? options.headers : {};
  const proxy = String(options.proxy || '').trim();
  if (/^https?:\/\//i.test(proxy)) {
    try {
      const [{ HttpsProxyAgent }, https] = await Promise.all([
        import('https-proxy-agent'),
        import('node:https'),
      ]);
      const result = await new Promise((resolve, reject) => {
        const agent = new HttpsProxyAgent(proxy);
        const request = https.get(url, { agent, headers, timeout: timeoutMs }, response => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', chunk => {
            text += String(chunk);
            if (text.length > 5_000_000) request.destroy(new Error('远程响应过大'));
          });
          response.on('end', () => resolve({
            ok: Number(response.statusCode || 0) >= 200 && Number(response.statusCode || 0) < 300,
            status: Number(response.statusCode || 0),
            text,
          }));
        });
        const timer = setTimeout(() => request.destroy(new Error('请求超时')), timeoutMs);
        request.once('close', () => clearTimeout(timer));
        request.once('error', error => {
          clearTimeout(timer);
          reject(error);
        });
      });
      return result;
    } catch {
      // 代理模块不可用或代理连接失败：继续尝试直连
    }
  }
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    ok: response.ok,
    status: response.status,
    text: await response.text().catch(() => ''),
  };
}

function waitForAbortableDelay(delayMs = 250, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(20, Number(delayMs || 0)));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer.unref?.();
  });
}

async function waitForOpenCodeSessionIdle(server, sessionId = '', directory = '', options = {}) {
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 300000));
  const signal = options.signal;
  const completionCheck = typeof options.completionCheck === 'function'
    ? options.completionCheck
    : null;
  const errorCheck = typeof options.errorCheck === 'function' ? options.errorCheck : null;
  const isTurnComplete = async () => !completionCheck || await completionCheck();
  const checkSessionError = () => {
    const message = errorCheck ? errorCheck() : '';
    if (!message) return;
    const error = new Error(message);
    error.name = 'OpenCodeSessionError';
    throw error;
  };
  let waitResult = true;
  try {
    checkSessionError();
    waitResult = await requestOpenCodeJson(
      server,
      `/api/session/${encodeURIComponent(sessionId)}/wait`,
      { method: 'POST', timeoutMs, signal },
    );
    checkSessionError();
    if (await isTurnComplete()) return waitResult;
  } catch (error) {
    if (error?.name === 'OpenCodeSessionError') throw error;
    if (signal?.aborted) throw error;
    // /wait 不可用、超时或被 OpenCode 掐断：降级为状态轮询，不作为任务失败
  }
  const startedAt = Date.now();
  const query = `?directory=${encodeURIComponent(directory)}`;
  let observedBusy = false;
  let statusPollFailures = 0;
  while (Date.now() - startedAt < timeoutMs) {
    checkSessionError();
    let statuses = null;
    try {
      // OpenCode 忙时（流式输出/工具执行）对本机请求也可能超过 5s，单次失败不能判定任务超时
      statuses = await requestOpenCodeJson(server, `/session/status${query}`, {
        timeoutMs: Math.min(15000, timeoutMs),
        signal,
      });
      statusPollFailures = 0;
    } catch (error) {
      if (error?.name === 'OpenCodeSessionError') throw error;
      if (signal?.aborted) throw error;
      statusPollFailures += 1;
      if (statusPollFailures === 1) options.onPollFailure?.('OpenCode 状态查询暂时失败，继续等待本轮完成');
      // 连续约 2 分钟无任何响应才判定为执行异常
      if (statusPollFailures >= 40) {
        const failureError = new Error('OpenCode 状态查询连续失败，会话可能已停止响应');
        failureError.name = 'TimeoutError';
        throw failureError;
      }
      await waitForAbortableDelay(1000, signal);
      continue;
    }
    const status = statuses && typeof statuses === 'object' ? statuses[sessionId] : null;
    const type = String(status?.type || '').toLowerCase();
    if (type === 'busy' || type === 'retry') observedBusy = true;
    if (type === 'idle' || (!type && (observedBusy || Date.now() - startedAt >= 2000))) {
      checkSessionError();
      if (await isTurnComplete()) return waitResult;
    }
    await waitForAbortableDelay(300, signal);
  }
  const timeoutError = new Error(`OpenCode 会话等待超时（${Math.round(timeoutMs / 60000)} 分钟未完成）`);
  timeoutError.name = 'TimeoutError';
  throw timeoutError;
}

function startOpenCodeEventStream(server, directory, onEvent) {
  const controller = new AbortController();
  const query = `?directory=${encodeURIComponent(directory)}`;
  const promise = (async () => {
    try {
      const response = await fetch(`${server.url}/event${query}`, {
        headers: { authorization: buildBasicAuthHeader(server.username, server.password) },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`OpenCode 事件流连接失败（${response.status}）`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() || '';
        for (const frame of frames) {
          const data = frame.split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trim())
            .join('\n');
          if (!data) continue;
          try {
            onEvent?.(JSON.parse(data));
          } catch {
            // 忽略无法解析的事件帧，轮询仍会提供兜底状态。
          }
        }
      }
      reader.releaseLock();
      if (!controller.signal.aborted) {
        onEvent?.({ type: 'crystelf.event_stream_closed', properties: {} });
      }
    } catch (error) {
      if (!controller.signal.aborted) onEvent?.({ type: 'crystelf.event_stream_error', properties: { message: error.message } });
    }
  })();
  return { controller, promise };
}

function openCodePartsToJsonl(parts = [], sessionId = '') {
  return (Array.isArray(parts) ? parts : []).map(part => JSON.stringify({
    type: part?.type || 'part',
    sessionID: sessionId,
    part,
  })).join('\n');
}

function getLatestOpenCodeAssistantOutput(messages = [], sessionId = '', excludedMessageIds = new Set()) {
  const items = Array.isArray(messages) ? messages : [];
  const excluded = excludedMessageIds instanceof Set ? excludedMessageIds : new Set();
  const assistants = items.filter(item => item?.info?.role === 'assistant');
  if (excluded.size) {
    const freshAssistants = assistants.filter(item => {
      const messageId = normalizeOpenCodeMessageId(item?.info?.id || item?.info?.messageID || item?.messageID);
      return messageId && !excluded.has(messageId);
    });
    if (freshAssistants.length) {
      return freshAssistants
        .map(item => openCodePartsToJsonl(item.parts, sessionId))
        .filter(Boolean)
        .join('\n');
    }
    return '';
  }
  let lastUserIndex = -1;
  items.forEach((item, index) => {
    if (item?.info?.role === 'user') lastUserIndex = index;
  });
  return items
    .slice(lastUserIndex + 1)
    .filter(item => item?.info?.role === 'assistant')
    .map(item => openCodePartsToJsonl(item.parts, sessionId))
    .filter(Boolean)
    .join('\n');
}

export function hasCompletedOpenCodeAssistantTurn(messages = [], excludedMessageIds = new Set()) {
  const items = Array.isArray(messages) ? messages : [];
  const excluded = excludedMessageIds instanceof Set ? excludedMessageIds : new Set();
  return items.some(item => {
    if (item?.info?.role !== 'assistant') return false;
    const messageId = normalizeOpenCodeMessageId(item?.info?.id || item?.info?.messageID || item?.messageID);
    if (!messageId || excluded.has(messageId)) return false;
    const info = item?.info && typeof item.info === 'object' ? item.info : item;
    return Boolean(info?.time?.completed || info?.finishedAt || info?.completedAt || info?.completed);
  });
}

async function startAttachedOpenCodeServer(executable, processEnv, workspacePath, onSpawn) {
  // 低配 VPS 上 Bun 二进制冷启动可能超过 12s（加载/杀软扫描），失败自动重试一次
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await spawnAttachedOpenCodeServer(executable, processEnv, workspacePath, onSpawn);
    } catch (error) {
      if (error.code === 'AGENT_OPENCODE_STOP_TIMEOUT') throw error;
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 800));
    }
  }
  throw lastError;
}

async function spawnAttachedOpenCodeServer(executable, processEnv, workspacePath, onSpawn) {
  const port = await getFreeLoopbackPort();
  const username = 'opencode';
  const password = crypto.randomBytes(24).toString('base64url');
  const child = spawn(executable.command, [
    ...executable.baseArgs,
    'serve',
    '--pure',
    '--hostname',
    '127.0.0.1',
    '--port',
    String(port),
  ], {
    cwd: workspacePath,
    env: {
      ...processEnv,
      ...buildRuntimeOwnerEnv(),
      OPENCODE_SERVER_USERNAME: username,
      OPENCODE_SERVER_PASSWORD: password,
    },
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const server = {
    child,
    username,
    password,
    url: `http://127.0.0.1:${port}`,
    stdout: '',
    stderr: '',
  };
  onSpawn?.(server);
  child.stdout?.on('data', chunk => {
    server.stdout = appendLimited(server.stdout, chunk, 12000);
  });
  child.stderr?.on('data', chunk => {
    server.stderr = appendLimited(server.stderr, chunk, 12000);
  });
  let spawnError = null;
  child.once('error', error => {
    spawnError = error;
  });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (spawnError) break;
    if (child.exitCode !== null || child.signalCode != null) break;
    try {
      await requestOpenCodeJson(server, '/global/health', { timeoutMs: 3000 });
      return server;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  await stopAttachedOpenCodeServer(server);
  throw new Error(normalizeSingleLine(
    spawnError?.message || server.stderr || server.stdout || 'OpenCode 后台服务启动超时',
    800,
  ));
}

async function stopAttachedOpenCodeServer(server) {
  const child = server?.child;
  const hasExited = () => !child?.pid || child.exitCode !== null || child.signalCode != null;
  if (hasExited()) return false;
  await new Promise((resolve, reject) => {
    let forceTimer;
    let deadline;
    const cleanup = () => {
      child.removeListener('exit', onExit);
      clearTimeout(forceTimer);
      clearTimeout(deadline);
    };
    const onExit = () => { cleanup(); resolve(); };
    child.once('exit', onExit);
    forceTimer = setTimeout(() => {
      if (hasExited()) return onExit();
      try { child.kill('SIGKILL'); } catch { /* Exit is checked below. */ }
    }, 1500);
    deadline = setTimeout(() => {
      if (hasExited()) return onExit();
      cleanup();
      reject(Object.assign(new Error(`未能确认 OpenCode 进程 ${child.pid} 已退出`), {
        code: 'AGENT_OPENCODE_STOP_TIMEOUT',
      }));
    }, 3500);
    try { child.kill('SIGTERM'); } catch { /* Try the forced stop before reporting failure. */ }
  });
  return true;
}

async function readGitStatus(workspacePath = '') {
  const result = await runCapturedProcess('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all'], {
    cwd: workspacePath,
    timeoutMs: GIT_STATUS_TIMEOUT_MS,
    outputLimit: 50000,
  }).catch(() => null);
  if (!result || result.code !== 0) return null;
  return result.stdout.trimEnd();
}

function normalizeGitFileList(value = []) {
  return Array.isArray(value)
    ? value.slice(0, 300).map(item => String(item || '').replace(/\\/g, '/').trim()).filter(item => item && !path.posix.isAbsolute(item) && !item.split('/').includes('..'))
    : [];
}

// Git 默认会把非 ASCII 路径写成 C 风格引号串（如 "\350\277\233..."）。
// 直接展示会变成一长串八进制转义；状态列表和 diff 匹配也会因此失效。
// 这里按 Git 的转义规则还原 UTF-8 字节，供旧任务数据和未关闭 quotepath 的 Git 使用。
export function decodeGitQuotedPath(value = '') {
  const text = String(value || '');
  if (text.length < 2 || text[0] !== '"' || text[text.length - 1] !== '"') return text;
  const body = text.slice(1, -1);
  const chunks = [];
  const escapes = {
    a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"',
  };
  for (let index = 0; index < body.length;) {
    if (body[index] !== '\\') {
      const next = body.indexOf('\\', index);
      const end = next === -1 ? body.length : next;
      chunks.push(Buffer.from(body.slice(index, end), 'utf8'));
      index = end;
      continue;
    }
    const escaped = body[index + 1];
    if (escaped === undefined) {
      chunks.push(Buffer.from('\\', 'utf8'));
      break;
    }
    if (/[0-7]/.test(escaped)) {
      const octal = body.slice(index + 1, index + 4);
      if (/^[0-7]{3}$/.test(octal)) {
        chunks.push(Buffer.from([parseInt(octal, 8) & 0xff]));
        index += 4;
        continue;
      }
    }
    if (escaped === 'x') {
      const hex = body.slice(index + 2, index + 4);
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        chunks.push(Buffer.from([parseInt(hex, 16)]));
        index += 4;
        continue;
      }
    }
    if (Object.hasOwn(escapes, escaped)) {
      chunks.push(Buffer.from(escapes[escaped], 'utf8'));
      index += 2;
      continue;
    }
    // 未知转义保留原字符，避免把合法文件名吞掉。
    chunks.push(Buffer.from(escaped, 'utf8'));
    index += 2;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function normalizeGitPath(value = '') {
  const text = String(value || '').trim();
  // 重命名条目可能是 `old -> new` 或 `"old" -> "new"`；只取新路径用于展示和 diff 匹配。
  // 引号路径先找到配对的结束引号，避免文件名内部的 " -> " 被误当成重命名分隔符。
  let target = text;
  if (text.startsWith('"')) {
    let end = 1;
    for (; end < text.length; end += 1) {
      if (text[end] === '\\') {
        end += 1;
        continue;
      }
      if (text[end] === '"') {
        end += 1;
        break;
      }
    }
    if (text.slice(end).startsWith(' -> ')) target = text.slice(end + 4);
  } else {
    const arrow = text.indexOf(' -> ');
    if (arrow >= 0) target = text.slice(arrow + 4);
  }
  return decodeGitQuotedPath(target).replace(/\\/g, '/');
}

export function parseGitChangedFiles(status = '') {
  return String(status || '')
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(Boolean)
    .slice(0, 300)
    .map(line => ({
      status: line.slice(0, 2).trim() || '?',
      path: normalizeGitPath(line.slice(3).trim()),
    }))
    .filter(item => item.path);
}

function getGitChangeKind(status = '') {
  const normalized = String(status || '').toUpperCase();
  if (normalized.includes('??') || normalized.includes('A')) return 'added';
  if (normalized.includes('D')) return 'deleted';
  if (normalized.includes('R')) return 'renamed';
  return 'modified';
}

export function parseGitNumstat(value = '') {
  const result = new Map();
  String(value || '').split(/\r?\n/).filter(Boolean).forEach(line => {
    const match = line.match(/^(\d+|-)\s+(\d+|-)\s+(.+)$/);
    if (!match) return;
    const file = normalizeGitPath(match[3]);
    if (!file) return;
    result.set(file, {
      additions: match[1] === '-' ? 0 : Math.max(0, Number(match[1] || 0)),
      deletions: match[2] === '-' ? 0 : Math.max(0, Number(match[2] || 0)),
      ...(match[1] === '-' || match[2] === '-' ? { binary: true } : {}),
    });
  });
  return result;
}

function buildGitChangeSummary(changedFiles = []) {
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  return files.reduce((summary, item) => {
    const kind = item.kind || getGitChangeKind(item.status);
    summary.files += 1;
    summary.additions += Math.max(0, Number(item.additions || 0));
    summary.deletions += Math.max(0, Number(item.deletions || 0));
    if (kind === 'added') summary.addedFiles += 1;
    else if (kind === 'deleted') summary.deletedFiles += 1;
    else if (kind === 'renamed') summary.renamedFiles += 1;
    else summary.modifiedFiles += 1;
    return summary;
  }, {
    files: 0,
    additions: 0,
    deletions: 0,
    addedFiles: 0,
    deletedFiles: 0,
    modifiedFiles: 0,
    renamedFiles: 0,
  });
}

async function readGitChangeAudit(workspacePath = '') {
  const status = await readGitStatus(workspacePath);
  if (status === null) return { available: false, status: '', changedFiles: [], changeSummary: buildGitChangeSummary(), diffStat: '', diffText: '' };
  const [statResult, numstatResult, diffResult] = await Promise.all([
    runCapturedProcess('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--no-ext-diff', '--stat', '--'], {
      cwd: workspacePath,
      timeoutMs: GIT_STATUS_TIMEOUT_MS,
      outputLimit: 30000,
    }).catch(() => null),
    runCapturedProcess('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--no-ext-diff', '--numstat', '--'], {
      cwd: workspacePath,
      timeoutMs: GIT_STATUS_TIMEOUT_MS,
      outputLimit: 30000,
    }).catch(() => null),
    runCapturedProcess('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--no-ext-diff', '--unified=3', '--'], {
      cwd: workspacePath,
      timeoutMs: GIT_STATUS_TIMEOUT_MS,
      outputLimit: AGENT_DIFF_LIMIT,
    }).catch(() => null),
  ]);
  const numstat = parseGitNumstat(numstatResult?.stdout || '');
  const changedFiles = parseGitChangedFiles(status).map(item => ({
    ...item,
    kind: getGitChangeKind(item.status),
    additions: numstat.get(item.path)?.additions || 0,
    deletions: numstat.get(item.path)?.deletions || 0,
  }));
  const untracked = changedFiles.filter(item => item.status === '??').map(item => item.path);
  const untrackedNote = untracked.length
    ? `\n\n未跟踪的新文件（Git diff 不包含内容）：\n${untracked.map(item => `- ${item}`).join('\n')}`
    : '';
  return {
    available: true,
    status,
    changedFiles,
    changeSummary: buildGitChangeSummary(changedFiles),
    diffStat: String(statResult?.stdout || '').trim(),
    diffText: `${String(diffResult?.stdout || '').trim()}${untrackedNote}`.trim(),
  };
}

const AGENT_EMPTY_BLOB_HASH = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

// 任务基线：把任务开始时所有已改动文件的内容写入 git 对象库（不触碰索引/工作树），
// 记录每文件 blob 哈希。结束时只有 blob 变化的文件才算 agent 本轮改动，
// 部署、行尾翻转、外部编辑等与任务无关的变更不会混入文件改动面板。
let emptyBlobHashCache = '';
// 空内容 blob：新建/删除文件的 diff 端点（对象库缺该对象时惰性创建）
async function ensureEmptyBlobHash(workspacePath = '') {
  if (emptyBlobHashCache) return emptyBlobHashCache;
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const result = await runCapturedProcess('git', ['hash-object', '-w', '--', devNull], {
    cwd: workspacePath,
    timeoutMs: GIT_STATUS_TIMEOUT_MS,
    outputLimit: 1000,
  }).catch(() => null);
  emptyBlobHashCache = result && result.code === 0 ? (result.stdout || '').trim() : 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
  return emptyBlobHashCache;
}

export async function captureTaskGitBaseline(workspacePath = '', statusText = '') {
  const allEntries = parseGitChangedFiles(statusText)
    .map(item => ({ path: item.path, status: item.status }));
  // 基线必须覆盖收尾 audit 的全部文件：audit 用 parseGitChangedFiles 的全量结果（上限 300），
  // 基线若只取前 200 个，超出部分在收尾时查不到对照，会被整批判为本轮改动
  // （回归：工作区 300 个未提交文件时面板显示「299 新增」）。
  const entries = allEntries.slice(0, GIT_BASELINE_FILE_LIMIT);
  if (!entries.length) return { available: false, files: [], truncated: false, totalCount: 0 };
  // 工作树里已经删除的文件无法 hash-object；若整批失败，基线会被判定不可用，
  // 结束时所有工作区改动都会混进任务面板。缺失文件用空 blob 记录，其余文件照常写对象库。
  const existing = [];
  const missing = new Set();
  for (const entry of entries) {
    let present = false;
    try {
      present = fs.statSync(path.join(workspacePath, entry.path)).isFile();
    } catch {
      present = false;
    }
    if (present) existing.push(entry);
    else missing.add(entry.path);
  }
  const hashes = new Map();
  if (existing.length) {
    const result = await runCapturedProcess('git', ['hash-object', '-w', '--', ...existing.map(item => item.path)], {
      cwd: workspacePath,
      timeoutMs: GIT_BASELINE_TIMEOUT_MS,
      outputLimit: Math.max(4000, existing.length * 64),
    }).catch(() => null);
    const values = (result?.stdout || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    // 单批 hash-object 可能因个别文件失败（路径超长/被锁）而整体非零退出：
    // 退化为逐个 hash，只把确实失败的文件留给下面的 available:false 判定，
    // 避免一个坏文件让整份基线作废、把所有改动都算到 agent 头上。
    if (result && result.code === 0 && values.length === existing.length) {
      existing.forEach((entry, index) => hashes.set(entry.path, values[index]));
    } else {
      for (const entry of existing) {
        if (hashes.has(entry.path)) continue;
        const single = await runCapturedProcess('git', ['hash-object', '-w', '--', entry.path], {
          cwd: workspacePath,
          timeoutMs: GIT_STATUS_TIMEOUT_MS,
          outputLimit: 200,
        }).catch(() => null);
        const value = (single?.stdout || '').trim();
        if (single && single.code === 0 && value) hashes.set(entry.path, value);
      }
    }
  }
  if (missing.size) {
    const emptyBlob = await ensureEmptyBlobHash(workspacePath);
    for (const filePath of missing) hashes.set(filePath, emptyBlob);
  }
  if (entries.some(item => !hashes.get(item.path))) return { available: false, files: [], truncated: false, totalCount: allEntries.length };
  return {
    available: true,
    files: entries.map(item => ({ path: item.path, status: item.status, blob: hashes.get(item.path) })),
    truncated: allEntries.length > entries.length,
    totalCount: allEntries.length,
  };
}

async function hashWorktreeBlob(workspacePath = '', filePath = '') {
  const result = await runCapturedProcess('git', ['hash-object', '-w', '--', filePath], {
    cwd: workspacePath,
    timeoutMs: GIT_STATUS_TIMEOUT_MS,
    outputLimit: 2000,
  }).catch(() => null);
  return result && result.code === 0 ? (result.stdout || '').trim() : '';
}

async function headBlobOfWorktreeFile(workspacePath = '', filePath = '') {
  const result = await runCapturedProcess('git', ['rev-parse', `HEAD:${filePath}`], {
    cwd: workspacePath,
    timeoutMs: GIT_STATUS_TIMEOUT_MS,
    outputLimit: 2000,
  }).catch(() => null);
  return result && result.code === 0 ? (result.stdout || '').trim() : '';
}

// Agent 修改快照：写入档任务收尾时把整个工作树状态提交到 agent-snapshot/<taskId> 分支留档。
// 全程 plumbing（临时 index + write-tree/commit-tree），不触碰用户的工作树与暂存区；分支引用覆盖式更新
async function createAgentGitSnapshot(workspacePath = '', taskId = '', taskTitle = '') {
  const branch = `agent-snapshot/${String(taskId || '').replace(/[^A-Za-z0-9._-]/g, '')}`;
  if (!taskId || branch === 'agent-snapshot/') return null;
  const message = `[Agent快照] ${String(taskTitle || '').slice(0, 80)}`.trim();
  const tmpIndex = path.join(os.tmpdir(), `crystelf-agent-index-${taskId}-${Date.now()}`);
  const runTempIndex = (args, timeoutMs = 30000) => runCapturedProcess('git', args, {
    cwd: workspacePath,
    timeoutMs,
    outputLimit: 8000,
    env: { ...process.env, GIT_INDEX_FILE: tmpIndex },
  });
  try {
    const head = await runTempIndex(['rev-parse', '--verify', 'HEAD']).catch(() => null);
    const hasHead = head?.code === 0;
    const readTree = await runTempIndex(['read-tree', hasHead ? 'HEAD' : '--empty']);
    if (readTree.code !== 0) throw new Error(normalizeSingleLine(readTree.stderr || 'read-tree 失败', 200));
    const addAll = await runTempIndex(['add', '-A', '--', '.']);
    if (addAll.code !== 0) throw new Error(normalizeSingleLine(addAll.stderr || 'add 失败', 200));
    const tree = await runTempIndex(['write-tree']);
    if (tree.code !== 0) throw new Error(normalizeSingleLine(tree.stderr || 'write-tree 失败', 200));
    const treeSha = (tree.stdout || '').trim();
    if (!/^[0-9a-f]{40}$/.test(treeSha)) throw new Error('write-tree 返回异常');
    const commitArgs = ['commit-tree', treeSha, '-m', message];
    if (hasHead) commitArgs.push('-p', 'HEAD');
    const commit = await runTempIndex(commitArgs);
    if (commit.code !== 0) throw new Error(normalizeSingleLine(commit.stderr || 'commit-tree 失败', 200));
    const commitSha = (commit.stdout || '').trim();
    if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new Error('commit-tree 返回异常');
    const branchResult = await runCapturedProcess('git', ['branch', '-f', branch, commitSha], {
      cwd: workspacePath,
      timeoutMs: 30000,
      outputLimit: 8000,
    });
    if (branchResult.code !== 0) throw new Error(normalizeSingleLine(branchResult.stderr || '创建快照分支失败', 200));
    return { branch, commit: commitSha };
  } catch {
    return null;
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

// 基线撤销：把任务改动的每个文件恢复为任务开始时的内容（基线 blob，经临时 index 构树后二进制安全地
// checkout 回工作树），任务新建的文件直接删除。比 checkout 快照精确：能恢复被 agent 删除的文件，
// 也不动任务未触碰的文件；恢复后的内容通常等于 HEAD，工作树随之回到干净状态
async function undoAgentTaskChanges(task = {}, workspacePath = '') {
  const baseline = task.gitBaseline;
  if (!baseline?.available) {
    throw createHttpError(409, '该任务没有可用的 Git 基线（可能创建于该功能上线前），无法自动回滚', 'AGENT_GIT_BASELINE_MISSING');
  }
  const changed = (Array.isArray(task.changedFiles) ? task.changedFiles : [])
    .map(item => String(item?.path || '').replace(/^\.\//, ''))
    .filter(Boolean)
    .slice(0, 400);
  if (!changed.length) {
    throw createHttpError(409, '该任务没有记录文件改动，无需回滚', 'AGENT_GIT_NOTHING_TO_UNDO');
  }
  const baselineMap = new Map((baseline.files || []).map(item => [String(item.path || ''), String(item.blob || '')]));
  const tmpIndex = path.join(os.tmpdir(), `crystelf-agent-undo-${task.id}-${Date.now()}`);
  const runTempIndex = (args, timeoutMs = 30000) => runCapturedProcess('git', args, {
    cwd: workspacePath,
    timeoutMs,
    outputLimit: 8000,
    env: { ...process.env, GIT_INDEX_FILE: tmpIndex },
  });
  try {
    const empty = await runTempIndex(['read-tree', '--empty']);
    if (empty.code !== 0) throw createHttpError(500, normalizeSingleLine(empty.stderr || '构建撤销索引失败', 200), 'AGENT_GIT_UNDO_FAILED');
    const restoredPaths = [];
    const toRemove = [];
    for (const rel of changed) {
      // 基线只记录任务开始时"已改动"的文件；开始时干净的文件回退到 HEAD 内容（与改动过滤器的回退语义一致）
      let baseBlob = baselineMap.get(rel) || '';
      if (!baseBlob) baseBlob = await headBlobOfWorktreeFile(workspacePath, rel);
      if (baseBlob && /^[0-9a-f]{40}$/.test(baseBlob)) {
        const cacheinfo = await runTempIndex(['update-index', '--add', '--cacheinfo', `100644,${baseBlob},${rel}`]);
        if (cacheinfo.code !== 0) throw createHttpError(500, normalizeSingleLine(cacheinfo.stderr || `构建 ${rel} 的基线索引失败`, 200), 'AGENT_GIT_UNDO_FAILED');
        restoredPaths.push(rel);
      } else {
        toRemove.push(rel); // 任务开始时不存在（agent 新建）：删除
      }
    }
    let treeSha = '';
    if (restoredPaths.length) {
      const tree = await runTempIndex(['write-tree']);
      if (tree.code !== 0) throw createHttpError(500, normalizeSingleLine(tree.stderr || '构建撤销树失败', 200), 'AGENT_GIT_UNDO_FAILED');
      treeSha = (tree.stdout || '').trim();
      const checkout = await runCapturedProcess('git', ['checkout', treeSha, '--', ...restoredPaths], {
        cwd: workspacePath,
        timeoutMs: 60000,
        outputLimit: 20000,
      });
      if (checkout.code !== 0) throw createHttpError(500, normalizeSingleLine(checkout.stderr || '回滚工作树失败', 400), 'AGENT_GIT_UNDO_FAILED');
    }
    let removed = 0;
    const removeFailed = [];
    for (const rel of toRemove) {
      // Windows 瞬时占用会让 rmSync 静默失败（force 只吞 ENOENT），按截止时间重试
      const target = path.join(workspacePath, rel);
      const deadline = Date.now() + 10000;
      let deleted = false;
      for (;;) {
        try {
          fs.rmSync(target, { force: true });
          deleted = !fs.existsSync(target);
        } catch {
          deleted = false;
        }
        if (deleted || Date.now() > deadline) break;
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      if (deleted) removed += 1;
      else removeFailed.push(rel);
    }
    return { restored: restoredPaths.length, removed, failed: removeFailed, total: changed.length };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

function buildPerTaskDiffStat(changedFiles = []) {
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  let totalAdd = 0;
  let totalDel = 0;
  const lines = files.map(item => {
    const add = Math.max(0, Number(item.additions || 0));
    const del = Math.max(0, Number(item.deletions || 0));
    totalAdd += add;
    totalDel += del;
    return `${item.path} | ${Math.max(1, add + del)} ${'+'.repeat(Math.min(30, add))}${'-'.repeat(Math.min(30, del))}`;
  });
  lines.push(`${files.length} 个文件更改，${totalAdd} 插入(+)，${totalDel} 删除(-)`);
  return lines.join('\n');
}

// 结束时过滤：相对任务基线内容有变化的文件才算本轮改动。
// 基线干净的文件对照 HEAD blob，基线已有改动的文件对照其基线 blob。
export async function filterChangedFilesSinceBaseline(workspacePath = '', baseline = {}, audit = {}) {
  if (!baseline?.available) {
    return { changedFiles: audit.changedFiles, diffStat: audit.diffStat, diffText: audit.diffText, baselineFiltered: false };
  }
  const baselineMap = new Map((baseline.files || []).map(item => [item.path, item]));
  const changedFiles = [];
  const diffChunks = [];
  // 未跟踪文件也能通过空 blob 对照生成补丁；只有补丁确实为空时才需要提示
  // “Git diff 不包含内容”，否则会在正常 diff 末尾多出一段伪删除行。
  const untrackedWithoutPatch = [];
  for (const file of audit.changedFiles || []) {
    const base = baselineMap.get(file.path);
    const currentBlob = await hashWorktreeBlob(workspacePath, file.path);
    const baseBlob = base?.blob || '';
    if (baseBlob && currentBlob && baseBlob === currentBlob) continue;
    if ((!baseBlob || baseBlob === AGENT_EMPTY_BLOB_HASH) && !currentBlob) {
      // 基线时文件已不存在（空 blob）、结束时仍不存在（例如任务开始前就删除的文件）
      // 不是本轮改动。只有确认当前路径也不存在时才跳过，避免把 hash 读取失败误判成“没改动”。
      let present = true;
      try {
        fs.statSync(path.join(workspacePath, file.path));
      } catch {
        present = false;
      }
      if (!present) continue;
    }
    const a = baseBlob || await headBlobOfWorktreeFile(workspacePath, file.path) || await ensureEmptyBlobHash(workspacePath);
    const b = currentBlob || await ensureEmptyBlobHash(workspacePath);
    const [numResult, patchResult] = await Promise.all([
      runCapturedProcess('git', ['-c', 'core.quotepath=false', 'diff', '--numstat', a, b], { cwd: workspacePath, timeoutMs: GIT_STATUS_TIMEOUT_MS, outputLimit: 2000 }).catch(() => null),
      runCapturedProcess('git', ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--unified=3', a, b], { cwd: workspacePath, timeoutMs: GIT_STATUS_TIMEOUT_MS, outputLimit: AGENT_DIFF_LIMIT }).catch(() => null),
    ]);
    const numFirst = (numResult?.stdout || '').split('\n')[0] || '';
    const numMatch = numFirst.match(/^(\d+|-)\t(\d+|-)\t/);
    let fileAdd = Math.max(0, Number(file.additions || 0));
    let fileDel = Math.max(0, Number(file.deletions || 0));
    if (numMatch) {
      fileAdd = numMatch[1] === '-' ? 0 : Number(numMatch[1]);
      fileDel = numMatch[2] === '-' ? 0 : Number(numMatch[2]);
    }
    const binary = file.binary === true || (Boolean(numMatch) && (numMatch[1] === '-' || numMatch[2] === '-'));
    let patchText = (patchResult?.stdout || '').trim();
    if (patchText) {
      patchText = `diff --git a/${file.path} b/${file.path}\n` + patchText.replace(/^diff --git .*\n/, '');
      patchText = patchText
        .replace(/^--- a\/[0-9a-f]{7,40}$/m, `--- a/${file.path}`)
        .replace(/^\+\+\+ b\/[0-9a-f]{7,40}$/m, `+++ b/${file.path}`);
      diffChunks.push(patchText);
    } else if (file.status === '??') {
      untrackedWithoutPatch.push(file.path);
    }
    changedFiles.push({ ...file, additions: fileAdd, deletions: fileDel, ...(binary ? { binary: true } : {}) });
  }
  const diffStat = buildPerTaskDiffStat(changedFiles);
  const untrackedNote = untrackedWithoutPatch.length
    ? `\n\n未跟踪的新文件（Git diff 不包含内容）：\n${untrackedWithoutPatch.map(item => `- ${item}`).join('\n')}`
    : '';
  const diffText = `${diffChunks.join('\n\n')}${untrackedNote}`.trim();
  return { changedFiles, diffStat, diffText, baselineFiltered: true };
}

function classifyAgentEventKind(message = '') {
  const text = String(message || '');
  if (/权限|审批|拒绝/.test(text)) return '权限';
  if (/^执行命令|命令：|Bash|命令执行/.test(text)) return '命令';
  if (/文件|写入|编辑|Diff/.test(text)) return '文件';
  if (/工具|调用|Read|Write|Edit|Grep|Glob|WebFetch/.test(text)) return '工具';
  if (/工作流|workflow/i.test(text)) return '工作流';
  if (/模型|Token|上下文|压缩/.test(text)) return '模型';
  if (/队列|任务|会话|启动|完成/.test(text)) return '会话';
  return '系统';
}

function addTaskEvent(task, level, message, kind = '') {
  const text = normalizeSingleLine(message, 500);
  task.events.push({
    time: new Date().toISOString(),
    level,
    kind: kind || classifyAgentEventKind(text),
    message: text,
  });
  task.events = task.events.slice(-AGENT_EVENT_LIMIT);
  task.updatedAt = new Date().toISOString();
}

function resetTaskTurnState(task) {
  task.outputText = '';
  task.liveOutputText = '';
  task.liveStatus = '';
  task.liveToolCount = 0;
  task.liveToolName = '';
  task.liveReasoningText = '';
  task.reasoningText = '';
  task.liveSteps = [];
  task.liveStepsSignature = '';
  resetLiveTimeline(task);
  task.stderrText = '';
  task.error = '';
  if (task.appServerStateRetained !== true
    && (task.appServerStateRetained === false || task.appServerCloseFailed !== true)) delete task.errorCode;
  task.upstreamError = '';
  task.upstreamErrorDetail = '';
  task.events = [];
  task.command = [];
  task.pendingPermissions = [];
  task.pendingQuestions = [];
  task.workspaceChanged = false;
  task.gitCheckAvailable = false;
  task.gitCleanBefore = false;
  task.changedFiles = [];  task.gitBaseline = null;
  task.filesChanged = [];
  task.diffStat = '';
  task.diffText = '';
}

function trimTaskMessages(task) {
  if (task?.messagesLoaded === false && typeof task._loadMessages === 'function') task._loadMessages();
  const list = Array.isArray(task?.messages) ? task.messages : [];
  const total = Math.max(
    list.length,
    Math.max(0, Number(task?.messagesWindowStart || 0)) + list.length,
  );
  task.messages = list.slice(-AGENT_MESSAGE_STORE_LIMIT);
  task.messagesWindowStart = Math.max(0, total - task.messages.length);
  task.messageCount = total;
  // 内存窗口可能只是分片的一段：标记脏，落盘时与旧分片前缀合并，不能直接覆盖成 40 条。
  task.messagesDirty = true;
}

function getTaskElapsedMs(task = {}) {
  const start = Date.parse(task.startedAt || task.createdAt || '');
  const end = Date.parse(task.finishedAt || '') || Date.now();
  return Number.isFinite(start) ? Math.max(0, end - start) : 0;
}

// 旧导入/旧分片可能缺少消息 id：按“种子 + 数组下标 + 内容摘要”生成稳定唯一 id。
// 分片窗口加载与全量合并必须得到同一 id，否则按 id 去重会重复或挤掉旧消息。
function assignMissingMessageIds(messages = [], seed = '') {
  const list = Array.isArray(messages) ? messages : [];
  const used = new Set();
  for (const message of list) {
    const id = String(message?.id || '').trim();
    if (id) used.add(id);
  }
  return list.map((message, index) => {
    const existing = String(message?.id || '').trim();
    if (existing) return message;
    const digest = crypto.createHash('sha1')
      .update(`${seed}|${index}|${message?.role || ''}|${message?.createdAt || ''}|${message?.openCodeMessageId || ''}|${String(message?.content || '').slice(0, 200)}`)
      .digest('hex')
      .slice(0, 16);
    let id = `message-${digest}`;
    let suffix = 1;
    while (used.has(id)) {
      id = `message-${digest}-${suffix}`;
      suffix += 1;
    }
    used.add(id);
    return { ...message, id };
  });
}

function serializeAgentMessage(message = {}) {
  return {
    id: message.id || '',
    role: message.role === 'assistant' ? 'assistant' : 'user',
    openCodeMessageId: normalizeOpenCodeMessageId(message.openCodeMessageId),
    content: redactAgentText(message.content || '').slice(-40000),
    reasoning: redactAgentText(message.reasoning || '').slice(-20000),
    tools: Array.isArray(message.tools) ? message.tools.slice(-AGENT_MESSAGE_TOOL_LIMIT).map(tool => ({
      id: tool.id || '',
      name: tool.name || '工具调用',
      status: tool.status || 'unknown',
      input: redactAgentText(tool.input || '').slice(-4000),
      output: redactAgentText(tool.output || '').slice(-8000),
      images: (Array.isArray(tool.images) ? tool.images : [])
        .filter(item => isSafeAgentRasterDataUrl(item?.url))
        .slice(0, 2)
        .map(item => ({ mime: normalizeSingleLine(item.mime || 'image/png', 80), url: String(item.url) })),
    })) : [],
    attachments: Array.isArray(message.attachments) ? message.attachments.slice(0, AGENT_ATTACHMENT_LIMIT).map(item => ({
      name: normalizeSingleLine(item.name || '附件', 180),
      mime: normalizeSingleLine(item.mime || 'application/octet-stream', 120),
      size: Math.max(0, Number(item.size || 0)),
      // 图片附件回传 data URL 供前端缩略图预览；与工具图片同样 1.6M 字符上限控制载荷
      url: isSafeAgentRasterDataUrl(item.url) ? String(item.url) : '',
    })) : [],
    createdAt: message.createdAt || '',
    finishedAt: message.finishedAt || '',
    elapsedMs: Math.max(0, Number(message.elapsedMs || 0)),
    usage: message.usage && typeof message.usage === 'object' ? {
      input: Math.max(0, Number(message.usage.input || 0)),
      output: Math.max(0, Number(message.usage.output || 0)),
      total: Math.max(0, Number(message.usage.total || 0)),
    } : null,
    mode: message.mode || '',
    status: message.status || '',
    error: redactAgentText(message.error || '').slice(-4000),
    upstreamErrorDetail: redactAgentText(message.upstreamErrorDetail || '').slice(-8000),
    stderrText: redactAgentText(message.stderrText || '').slice(-8000),
    changedFiles: Array.isArray(message.changedFiles) ? message.changedFiles.slice(0, 300) : [],
    diffStat: redactAgentText(message.diffStat || '').slice(-12000),
    diffText: redactAgentText(message.diffText || '').slice(-12000),
    // 本轮执行过程的分段正文：任务结束后最终回复只保留最后一段，
    // 中间段落（每段之间通常夹着工具调用）保存在这里供前端折叠展示
    processSegments: Array.isArray(message.processSegments)
      ? message.processSegments.slice(-20).map(item => redactAgentText(item || '').slice(-8000))
      : [],
    events: Array.isArray(message.events)
      ? message.events.slice(-AGENT_EVENT_LIMIT).map(event => ({
        time: normalizeIsoTimestamp(event?.time) || '',
        level: normalizeSingleLine(event?.level || 'info', 20),
        kind: normalizeSingleLine(event?.kind || '', 20),
        message: redactAgentText(event?.message || '').slice(0, 500),
      }))
      : [],
    delivery: message.delivery ? normalizeAgentDelivery(message.delivery) : '',
  };
}

// OpenCode Todo 列表归一化：事件流捕获、详情兜底拉取、native payload 三处共用
function normalizeTodoItems(value) {
  return (Array.isArray(value) ? value : []).slice(0, 100).map(item => ({
    content: redactAgentText(item?.content || '').slice(0, 1000),
    status: normalizeSingleLine(item?.status || 'pending', 40),
    priority: normalizeSingleLine(item?.priority || 'medium', 40),
  }));
}

// 任务基线的持久化裁剪：只留 path/status/blob（基线撤销要用），上限 400 条
function serializeGitBaseline(baseline) {
  if (!baseline?.available || !Array.isArray(baseline.files)) return null;
  return {
    available: true,
    files: baseline.files.slice(0, 400).map(item => ({
      path: String(item.path || ''),
      status: String(item.status || ''),
      blob: /^[0-9a-f]{40}$/.test(String(item.blob || '')) ? String(item.blob) : '',
    })),
  };
}

// 重启恢复用的控制命令快照：旧记录只有 kind/label/queuedAt，没有 command 时不能猜，
// 必须交回调用方按“命令丢失”中断，否则会把上一轮 prompt 当成新问题重放。
function normalizeStoredControlCommand(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const kind = String(value.kind || '').trim();
  const command = String(value.command || '').trim();
  if (!['goal', 'rewind', 'fork'].includes(kind) || !command) return null;
  return {
    kind,
    command: command.slice(0, 4000),
    label: normalizeSingleLine(value.label || '正在执行 ZCode 会话操作…', 200),
    checkpointId: String(value.checkpointId || '').slice(0, 160),
    queuedAt: normalizeIsoTimestamp(value.queuedAt) || new Date().toISOString(),
    goalAction: String(value.goalAction || ''),
    goalObjective: String(value.goalObjective || '').slice(0, 2000),
  };
}

function serializeTask(task = {}, options = {}) {
  const includeDetails = options.includeDetails !== false;
  // 需要消息的 API 先完成懒加载：损坏/缺失分片会把 messageCount 收敛到可读条数，
  // 若先按持久化计数计算再加载，响应里的 messageCount 会停留在旧值。
  if (options.includeMessages === true && task.messagesLoaded === false && typeof task._loadMessages === 'function') {
    task._loadMessages();
  }
  const messagesLoaded = task.messagesLoaded !== false;
  const messageCount = Math.max(
    messagesLoaded ? (Array.isArray(task.messages) ? task.messages.length : 0) : 0,
    Math.max(0, Number(task.messageCount || 0)),
  );
  // 跟进计数：懒加载时内存只有最近 40 条，API 也不能把已持久化的全量计数显示成窗口值，
  // 否则会出现“落盘 10、接口 0”的不一致（删除消息时 removeTaskMessageLocally 会同步扣减）。
  const followUpCount = messagesLoaded
    ? Math.max(
      Math.max(0, Number(task.followUpCount || 0)),
      Array.isArray(task.messages) ? task.messages.filter(message => message?.role === 'user' && message?.delivery).length : 0,
    )
    : Math.max(0, Number(task.followUpCount || 0));
  const usageCost = estimateAgentUsageCost(task);
  const result = {
    id: task.id || '',
    opencodeSessionId: task.opencodeSessionId || '',
    zcodeSessionId: task.zcodeSessionId || '',
    zcodeTaskId: task.zcodeTaskId || '',
    // ZCode 会话控制：目标、检查点与最近一次回退/分叉；持久化与 API 共用同一份序列化
    zcodeGoal: normalizeZcodeGoal(task.zcodeGoal),
    zcodeCheckpoints: normalizeZcodeCheckpointList(task.zcodeCheckpoints),
    zcodeSessionUsage: normalizeZcodeSessionUsage(task.zcodeSessionUsage),
    zcodeStateRefreshedAt: normalizeIsoTimestamp(task.zcodeStateRefreshedAt),
    zcodeControl: task.controlCommand
      ? {
        kind: String(task.controlCommand.kind || ''),
        // 重启恢复必须能重放命令本身，不能只留标签：只有标签的旧记录会在恢复时明确中断。
        command: String(task.controlCommand.command || '').slice(0, 4000),
        label: String(task.controlCommand.label || ''),
        checkpointId: String(task.controlCommand.checkpointId || '').slice(0, 160),
        queuedAt: String(task.controlCommand.queuedAt || ''),
        goalAction: String(task.controlCommand.goalAction || ''),
        goalObjective: String(task.controlCommand.goalObjective || '').slice(0, 2000),
      }
      : null,
    forkedFromTaskId: task.forkedFromTaskId || '',
    forkedFromSessionId: task.forkedFromSessionId || '',
    lastRewindAt: task.lastRewindAt || '',
    lastForkAt: task.lastForkAt || '',
    title: task.title || '',
    titleCustom: task.titleCustom === true,
    imported: task.imported === true,
    ...(task.imported === true ? { importedFrom: task.importedFrom || {}, importRuntimeIsolated: true } : {}),
    providerId: task.providerId || '',
    providerLabel: task.providerLabel || '',
    workspaceId: task.workspaceId || '',
    workspaceLabel: task.workspaceLabel || '',
    workspacePath: task.workspacePath || '',
    workspaceMissing: task.workspaceMissing === true,
    agent: task.agent || '',
    mode: task.mode || 'analyze',
    model: task.model || '',
    modelProviderId: task.modelProviderId || '',
    variant: normalizeModelVariant(task.variant),
    worktree: task.worktree ? {
      name: task.worktree.name || '',
      branch: task.worktree.branch || '',
      directory: task.worktree.directory || '',
      baseWorkspaceId: task.worktree.baseWorkspaceId || task.workspaceId || '',
    } : null,
    allowNetwork: task.allowNetwork === true,
    allowAllDirectories: task.allowAllDirectories === true,
    allowTerminal: task.allowTerminal === true,
    pendingPermissions: Array.isArray(task.pendingPermissions)
      ? task.pendingPermissions.slice(0, AGENT_PERMISSION_LIMIT).map(item => ({
        id: normalizeSingleLine(item.id, 120),
        action: normalizeSingleLine(item.action || item.permission || 'terminal', 120),
        scope: ['project', 'session'].includes(item.scope) ? item.scope : '',
        autoRejectAfterMs: Math.max(0, Number(item.autoRejectAfterMs) || 0),
        expiresAt: normalizeSingleLine(item.expiresAt || '', 80),
        resources: Array.isArray(item.resources || item.patterns)
          ? (item.resources || item.patterns).slice(0, 20).map(value => redactAgentText(value).slice(0, 1000))
          : [],
        metadata: item.metadata && typeof item.metadata === 'object'
          ? redactAgentText(JSON.stringify(item.metadata, null, 2)).slice(0, 8000)
          : '',
      }))
      : [],
    pendingQuestions: Array.isArray(task.pendingQuestions)
      ? task.pendingQuestions.slice(0, AGENT_QUESTION_LIMIT).map(item => ({
        id: normalizeSingleLine(item.id || item.requestID || item.requestId, 120),
        autoRejectAfterMs: Math.max(0, Number(item.autoRejectAfterMs) || 0),
        expiresAt: normalizeSingleLine(item.expiresAt || '', 80),
        questions: Array.isArray(item.questions) ? item.questions.slice(0, AGENT_QUESTION_COUNT_LIMIT).map(rawQuestion => {
          const question = rawQuestion || {};
          return {
            header: normalizeSingleLine(question.header || '', 120),
            question: redactAgentText(question.question || question.text || '').slice(0, 1000),
            multiple: question.multiple === true,
            custom: question.custom === true,
            options: agentQuestionOptions(question).map(option => ({
              id: option.id,
              label: redactAgentText(option.label).slice(0, AGENT_QUESTION_LABEL_LIMIT),
              description: redactAgentText(option.description).slice(0, 500),
            })),
          };
        }) : [],
        // 上游题目/选项超过展示上限时暴露截断数量，前端可明确提示“还有内容无法回答”
        questionsTruncated: Math.max(0, Number(item.questionsTruncated || 0)),
        optionsTruncated: Math.max(0, Number(item.optionsTruncated || 0)),
      }))
      : [],
    timeoutMs: Math.max(0, Number(task.timeoutMs || 0)),
    tokenBudget: Math.max(0, Number(task.tokenBudget || 0)),
    costBudget: Math.max(0, Number(task.costBudget || 0)),
    budgetExceeded: task.budgetExceeded === true,
    contextUsage: Math.max(0, Number(task.contextUsage || 0)),
    // ZCode 上下文窗口按模型库实时校正：历史任务可能持久化了旧的 200K 兜底值，
    // 模型表里有真实窗口时以表为准（只在能查到且查到的值更大时纠正，避免把已压缩记录改小）
    contextLimit: resolveTaskContextLimit(task),
    lastCompactedAt: task.lastCompactedAt || '',
    priority: normalizeAgentPriority(task.priority),
    retryCount: Math.max(0, Number(task.retryCount || 0)),
    todo: normalizeTodoItems(task.todo),
    // 工作流明细只随选中任务返回；列表载荷保留空数组，避免 30 个任务重复携带事件
    workflowRuns: includeDetails ? normalizeZcodeWorkflowRuns(task.workflowRuns) : [],
    pendingFollowUpCount: Array.isArray(task.followUps)
      ? task.followUps.filter(item => item?.state === 'pending' || item?.state === 'admitting').length
      : 0,
    followUpCount,
    followUpDelivery: normalizeAgentDelivery(task.followUpDelivery),
    acceptsFollowUps: task.providerId === 'opencode'
      && ['pending', 'running'].includes(task.status)
      && task.followUpClosing !== true
      && task.stage !== 'verify',
    retryable: task.status === 'error' || task.stage === 'timeout',
    queuedAt: task.queuedAt || '',
    queuePosition: Math.max(0, Number(task.queuePosition || 0)),
    resumeCount: Math.max(0, Number(task.resumeCount || 0)),
    // ZCode 状态目录被清理后即使任务仍标记为 interrupted，也不能再“恢复原会话”；
    // 没有 zcodeSessionId 时继续按钮会误导用户以为上下文还在。
    resumable: (task.status === 'interrupted' || task.stage === 'timeout')
      && (task.providerId !== 'zcode' || Boolean(task.zcodeSessionId)),
    prompt: redactAgentText(task.prompt || ''),
    promptPreview: task.promptPreview || '',
    // 附件 data URL 体积大：API 载荷不携带；落盘时写入独立附件分片，
    // 主任务文件只保留 attachmentsStored 标志，避免每次防抖持久化重写整段 base64。
    ...(options.includeSecrets === true ? {
      attachmentsStored: task.attachmentsStored === true,
      attachmentsLoadFailed: task.attachmentsLoadFailed === true,
      attachmentsCorrupt: task.attachmentsCorrupt === true,
      attachmentsCurrentDropped: task.attachmentsCurrentDropped === true,
      ...(task.promotedFollowUp ? { promotedFollowUp: task.promotedFollowUp } : {}),
      ...(task.followUpAttachmentBinding ? { followUpAttachmentBinding: task.followUpAttachmentBinding } : {}),
      ...(options.omitAttachments === true ? {} : {
        promptAttachments: (Array.isArray(task.promptAttachments) ? task.promptAttachments : []).slice(0, AGENT_ATTACHMENT_LIMIT).map(item => ({
          name: normalizeSingleLine(item.name || '附件', 180),
          mime: normalizeSingleLine(item.mime || 'application/octet-stream', 120),
          url: String(item.url || ''),
          size: Math.max(0, Number(item.size || 0)),
        })),
      }),
    } : {}),
    turnCount: Math.max(0, Number(task.turnCount || 0)),
    messageCount,
    writeConfirmed: task.writeConfirmed === true,
    customApi: {
      enabled: task.customApi?.enabled === true,
      baseApi: task.customApi?.baseApi || '',
      apiProtocol: task.customApi?.apiProtocol || '',
      // 落盘（includeSecrets）绝不写 key；API 载荷只返回“已配置”掩码。
      apiKey: options.includeSecrets === true ? '' : (task.customApi?.apiKey ? '已配置' : ''),
      model: task.customApi?.model || '',
      userAgent: task.customApi?.userAgent || '',
    },
    status: task.status || 'unknown',
    compacting: task.compacting === true,
    ...(task.status === 'running' && Array.isArray(task.liveSteps) && task.liveSteps.length ? {
      liveSteps: task.liveSteps.slice(-20).map(step => ({
        messageId: normalizeSingleLine(step.messageId || '', 120),
        content: redactAgentText(step.content || '').slice(-6000),
        reasoning: redactAgentText(step.reasoning || '').slice(-2000),
        echoStream: redactAgentText(step.echoStream || '').slice(-6000),
      })),
    } : {}),
    ...(task.status === 'running' && Array.isArray(task.liveTools) && task.liveTools.length ? {
      liveTools: task.liveTools.slice(-AGENT_MESSAGE_TOOL_LIMIT).map(serializeZcodeLiveTool),
    } : {}),
    ...(task.status === 'running' ? {
      liveTimeline: getLiveTimelineSnapshot(task, serializeZcodeLiveTool),
    } : {}),
    archived: task.archived === true,
    pinned: task.pinned === true,
    stage: task.stage || '',
    createdAt: task.createdAt || '',
    startedAt: task.startedAt || '',
    finishedAt: task.finishedAt || '',
    updatedAt: task.updatedAt || '',
    elapsedMs: getTaskElapsedMs(task),
    timedOut: task.timedOut === true,
    canceled: task.canceled === true,
    cancelRequested: task.cancelRequested === true,
    exitCode: Number.isFinite(Number(task.exitCode)) ? Number(task.exitCode) : null,
    // ZCode app-server 关闭失败时状态目录可能仍被旧进程占用：持久化标记，阻止直接重试/删除/清理
    appServerCloseFailed: task.appServerCloseFailed === true && task.appServerStateRetained !== false,
    ...(typeof task.appServerStateRetained === 'boolean' ? { appServerStateRetained: task.appServerStateRetained } : {}),
    outputText: includeDetails ? redactAgentText(task.liveOutputText || task.outputText || '') : '',
    liveStatus: includeDetails ? redactAgentText(task.liveStatus || '') : '',
    // 正在执行的完整命令（保留换行，前端用等宽块展示）；执行结束清空
    liveCommand: includeDetails ? redactAgentText(task.liveCommand || '') : '',
    // 按段落的实时正文（ZCode 每轮会输出多段，段间夹工具调用）；结果落定后清空
    outputSegments: includeDetails && Array.isArray(task.liveOutputSegments)
      ? task.liveOutputSegments.slice(-20).map(item => redactAgentText(item))
      : [],
    liveReasoning: includeDetails ? redactAgentText(task.liveReasoningText || '') : '',
    liveToolCount: Math.max(0, Number(task.liveToolCount || 0)),
    stderrText: includeDetails ? redactAgentText(task.stderrText || '') : '',
    error: redactAgentText(task.error || ''),
    // 结构化错误码（如 AGENT_ZCODE_APP_SERVER_CLOSE_FAILED）：前端据此区分保护态与普通失败
    errorCode: normalizeSingleLine(task.errorCode || '', 120),
    // 原始上游错误（HTTP 响应体/诊断）：控制台“本轮未完成”卡片里折叠展示
    upstreamError: redactAgentText(task.upstreamError || '').slice(0, 2000),
    upstreamErrorDetail: includeDetails ? redactAgentText(task.upstreamErrorDetail || '').slice(-8000) : '',
    usage: task.usage && typeof task.usage === 'object' ? {
      input: Math.max(0, Number(task.usage.input || 0)),
      output: Math.max(0, Number(task.usage.output || 0)),
      total: Math.max(0, Number(task.usage.total || 0)),
      // 缓存分项：前端据此计算「平均缓存命中率」
      cacheRead: Math.max(0, Number(task.usage.cacheRead || 0)),
      cacheWrite: Math.max(0, Number(task.usage.cacheWrite || 0)),
      ...(usageCost ? { cost: usageCost } : {}),
    } : { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
    workspaceChanged: task.workspaceChanged === true,
    gitCheckAvailable: task.gitCheckAvailable === true,
    gitCleanBefore: task.gitCleanBefore === true,
    gitSnapshotBranch: task.gitSnapshotBranch || '',
    gitSnapshotCommit: /^[0-9a-f]{40}$/.test(String(task.gitSnapshotCommit || '')) ? task.gitSnapshotCommit : '',
    gitBaseline: serializeGitBaseline(task.gitBaseline),
    changedFiles: Array.isArray(task.changedFiles) ? task.changedFiles.slice(0, 300) : [],
    filesChanged: Array.isArray(task.filesChanged) ? task.filesChanged.slice(0, 300) : [],
    diffStat: redactAgentText(task.diffStat || ''),
    diffText: includeDetails ? redactAgentText(task.diffText || '') : '',
    events: includeDetails && Array.isArray(task.events) ? task.events.slice(-AGENT_EVENT_LIMIT) : [],
    command: includeDetails && Array.isArray(task.command) ? task.command : [],
  };
  if (options.includeSecrets === true) {
    if (options.omitAttachments !== true) {
      result.currentAttachments = Array.isArray(task.currentAttachments)
        ? task.currentAttachments.slice(0, AGENT_ATTACHMENT_LIMIT)
        : [];
    }
    // 自定义关闭错误码只随持久化快照保存；普通 API 不暴露该内部字段。
    if (task._appServerCloseErrorCode) {
      result.appServerCloseErrorCode = normalizeSingleLine(task._appServerCloseErrorCode, 120);
    }
    // 用量上报基线随任务落盘，重启后继续同一 OpenCode 会话不会重复记账
    const usageReported = normalizeUsageReported(task._usageReported);
    if (usageReported) result.usageReported = usageReported;
    // 逐条记账的去重键同样要落盘：否则重启后回读到同一批历史消息会全部再记一次
    const loggedMessageIds = getUsageReportedMessageIds(task);
    if (loggedMessageIds.size) result.usageReportedMessageIds = [...loggedMessageIds].slice(-AGENT_USAGE_LOGGED_MESSAGE_LIMIT);
  }
  if (options.includeMessages === true) {
    if (task.messagesLoaded === false && typeof task._loadMessages === 'function') task._loadMessages();
    result.messages = Array.isArray(task.messages)
      ? task.messages.slice(-AGENT_MESSAGE_LIMIT).map(serializeAgentMessage)
      : [];
  }
  if (options.includeMessageStore === true) {
    result.messagesStored = task.messagesStored === true;
    result.messagesSignature = task.messagesSignature || '';
    // 落盘计数以 materialize 按 retained 全量算出的值为准，窗口值只能兜底：
    // 懒加载时内存只有最近 40 条，直接用窗口计数会把旧消息里的跟进/工具调用写成 0。
    result.followUpCount = followUpCount;
    result.toolCallCount = Math.max(
      Number(task.toolCallCount || 0),
      messagesLoaded
        ? (Array.isArray(task.messages) ? task.messages.reduce((sum, message) => sum + (Array.isArray(message.tools) ? message.tools.length : 0), 0) : 0)
        : 0,
    );
  }
  if (options.includeSecrets === true) {
    result.pendingFollowUps = Array.isArray(task.followUps)
      ? task.followUps.slice(-AGENT_FOLLOW_UP_LIMIT).map(item => ({
        id: item.id,
        messageId: item.messageId,
        openCodeMessageId: item.openCodeMessageId || '',
        prompt: item.prompt,
        attachmentCount: item.attachments?.length || 0,
        ...(item.attachmentDigest ? { attachmentDigest: item.attachmentDigest } : {}),
        attachments: options.omitAttachments === true ? [] : item.attachments,
        delivery: normalizeAgentDelivery(item.delivery),
        state: item.state,
        attempts: Math.max(0, Number(item.attempts || 0)),
        createdAt: item.createdAt,
        admittedAt: item.admittedAt || '',
        error: item.error || '',
      }))
      : [];
  } else if (Array.isArray(task.followUps) && task.followUps.length) {
    // 运行中队列要给前端管理面板看；不返回附件 data URL，避免任务列表被图片撑大。
    result.pendingFollowUps = task.followUps.slice(-AGENT_FOLLOW_UP_LIMIT).map(item => ({
      id: item.id,
      messageId: item.messageId,
      prompt: item.prompt,
      delivery: normalizeAgentDelivery(item.delivery),
      state: item.state,
      createdAt: item.createdAt,
      error: item.error || '',
    }));
  }
  // 懒加载发生在 result 构造过程中：这两个状态必须在 includeMessages 加载之后再取，
  // 否则 API 会先看到 false，前端无法提示分片损坏。
  result.messagesCorrupt = task.messagesCorrupt === true;
  result.attachmentsCorrupt = task.attachmentsCorrupt === true;
  result.attachmentsLoadFailed = task.attachmentsLoadFailed === true;
  return result;
}

export function createAgentWorkbenchConsole(options = {}) {
  const ConfigControl = options.ConfigControl;
  agentWorkbenchImageDisplayEnabled = ConfigControl?.get?.('coreConfig')?.tools?.agentWorkbench?.outputImagesEnabled === true;
  const logger = options.logger || console;
  // 测试/多实例隔离：可覆盖 ZCode 全局状态根，避免启动清扫触碰真实任务目录
  const zcodeStateRoot = String(options.zcodeStateRoot || '').trim();
  const zcodeStateRootOptions = () => (zcodeStateRoot ? { stateRoot: zcodeStateRoot } : {});
  // 测试注入（默认关闭）：允许用可控延迟的 provider 探针复现 createTask 的并发竞态
  const testHooks = options.testHooks && typeof options.testHooks === 'object' ? options.testHooks : {};
  // 测试注入：可替换会话请求/压缩运行时，复现删除竞态、关闭等待与并发压缩
  const invokeTaskOpenCode = typeof testHooks.requestTaskOpenCode === 'function'
    ? (...args) => testHooks.requestTaskOpenCode(...args)
    : (...args) => requestTaskOpenCode(...args);
  const invokeCompactZcodeTask = typeof testHooks.runZcodeTask === 'function'
    ? (...args) => testHooks.runZcodeTask(...args)
    : (...args) => runZcodeTask(...args);
  // 普通 ZCode 轮次同样允许测试注入，避免真实拉起运行时；与压缩共用同一可控 runner。
  const invokeRunZcodeTask = invokeCompactZcodeTask;
  let recordWebConsoleOperation = typeof options.recordWebConsoleOperation === 'function'
    ? options.recordWebConsoleOperation
    : (() => {});
  // 外部通知（QQ/邮件由 server 注入）：审批、提问、任务终态各通知一次。
  let notifyAgentWorkbenchEvent = typeof options.notifyAgentWorkbenchEvent === 'function'
    ? options.notifyAgentWorkbenchEvent
    : null;
  // workbenchSingleton 可能先被 QQ/微信桥创建，随后 server 才拿到实例；
  // 这里允许后注入审计/通知钩子，避免共享单例漏掉 server 侧集成。
  function configureIntegrations(next = {}) {
    if (typeof next.recordWebConsoleOperation === 'function') {
      recordWebConsoleOperation = next.recordWebConsoleOperation;
    }
    if (typeof next.notifyAgentWorkbenchEvent === 'function') {
      notifyAgentWorkbenchEvent = next.notifyAgentWorkbenchEvent;
    }
  }
  const workspaceOptions = {
    pluginRoot: options.pluginRoot || Path.root,
    yunzaiRoot: options.yunzaiRoot || Path.yunzai,
    pluginsRoot: options.pluginsRoot || path.join(options.yunzaiRoot || Path.yunzai, 'plugins'),
  };
  // 运行时工作区选项：合并当前配置的自定义工作区（配置驱动，改设置即时生效）
  const currentWorkspaceOptions = () => ({
    ...workspaceOptions,
    customWorkspaces: getConfig().customWorkspaces || [],
  });
  const getWorkspaceInstructions = workspaceId => {
    const workspace = getAgentWorkspaceOptions(currentWorkspaceOptions())
      .find(item => item.id === workspaceId);
    return String(workspace?.instructions || '').trim();
  };
  const mergeAgentInstructions = (base, project) => [String(base || '').trim(), String(project || '').trim()]
    .filter(Boolean)
    .join('\n\n---\n\n')
    .slice(0, 30000);
  const tasks = new Map();
  // 同一 existingTask 的“创建新一轮”互斥：两个并发 createTask 都可能在 status 变为 pending 前
  // 通过检查并各自追加消息，最终只有一条被调度执行，另一条成为幽灵消息。
  const taskCreationInFlight = new Set();
  const sessionDeletes = new Set();
  const directoryReservations = new Map();
  const readSessionState = testHooks.readZcodeSessionState || readZcodeSessionState;
  const flushAppServerCloses = testHooks.flushRetainedAppServerCloses || flushRetainedAppServerCloses;
  // ZCode skills/commands 探测需要启动 CLI；按工作目录缓存 30 秒，并合并并发请求
  const zcodeCapabilityCache = new Map();
  let providerPresetCache = { atMs: 0, value: null };
  const zcodeCapabilityInflight = new Map();
  // 同一个搜索词的重试/轮询复用同一份分片扫描预算：不能在每次 10s 刷新时
  // 重新拿到 120 个名额，否则几轮后仍会把所有历史分片加载进内存。
  const messageSearchBudgets = new Map();
  function getMessageSearchBudget(query = '', status = '', includeArchived = false, reset = false, filters = {}) {
    const normalized = normalizeSingleLine(query || '', 200).toLowerCase();
    if (!normalized) return { remaining: 0, scanned: 0, limited: false };
    // 预算键必须包含所有筛选条件：切换 provider/workspace 后是一次新的搜索，
    // 不能沿用上一个筛选组合已经耗尽的 120 个扫描名额。
    const provider = normalizeSingleLine(filters.provider || '', 40).toLowerCase();
    const workspace = normalizeSingleLine(filters.workspace || '', 60).toLowerCase();
    const key = `${includeArchived ? 1 : 0}|${normalizeSingleLine(status || '', 40).toLowerCase()}|${provider}|${workspace}|${normalized}`;
    if (reset) messageSearchBudgets.delete(key);
    let budget = messageSearchBudgets.get(key);
    if (!budget) {
      budget = { remaining: AGENT_SEARCH_MESSAGE_SCAN_LIMIT, scanned: 0, limited: false };
      messageSearchBudgets.set(key, budget);
      if (messageSearchBudgets.size > 16) {
        const oldest = messageSearchBudgets.keys().next().value;
        if (oldest !== undefined) messageSearchBudgets.delete(oldest);
      }
    }
    return budget;
  }
  const sessionStorePath = path.resolve(options.sessionStorePath || path.join(Path.data, 'agent-workbench-sessions.json'));
  const messageStoreDir = path.join(path.dirname(sessionStorePath), 'agent-workbench-messages');
  // 图片附件 data URL 体积大：与消息分片一样独立存放，主任务文件只留标志；
  // 否则每次 500ms 防抖落盘都会把所有任务的 base64 图片重新序列化一遍。
  const attachmentStoreDir = path.join(path.dirname(sessionStorePath), 'agent-workbench-attachments');
  // 归档会话独立文件：活动会话频繁写入时不必反复重写归档大对象
  const archiveStorePath = path.join(path.dirname(sessionStorePath), 'agent-workbench-archived.json');
  const backupStorePaths = { ...getAgentBackupPaths(path.dirname(sessionStorePath)), sessions: sessionStorePath };
  // 跟进/新轮次事务的跨分片回滚日志。与整库恢复日志分开，崩溃后先重放本日志，
  // 再读取任务索引，避免半提交的附件或消息被当作候选事务已成功。
  const followUpRollbackJournalPath = path.join(path.dirname(sessionStorePath), '.agent-workbench-follow-up-rollback.json');
  const followUpRollbackTerminalPhases = new Set(['rolled-back', 'committed']);
  const followUpRollbackPhases = new Set(['prepared', 'attachments', 'messages', 'index', 'rollback-failed', ...followUpRollbackTerminalPhases]);
  const restoreStorage = createAgentRestoreStorage(backupStorePaths, logger);
  const reasoningEchoModels = new Set();
  let echoStoreDirty = false;
  let backupMaintenance = false;
  let recoveryRequired = false;
  // 启动回滚失败的可读摘要（不含堆栈/敏感路径细节），随只读 payload 暴露给前端
  let recoveryError = '';
  // 关闭失败：保持 shuttingDown=true（半关闭状态绝不放行写），但允许再次调用 shutdownForLifecycle 重试；
  // 同时通过 getLifecycleState() 暴露明确状态，避免单例静默复用不可用实例。
  let shutdownFailed = false;
  let shutdownError = '';
  let inFlightMutations = 0;
  // 关闭时等待在途写操作的上限（测试可调小，避免真的等 8 秒）
  const mutationDrainTimeoutMs = Math.max(50, Number(options.mutationDrainTimeoutMs) || 8000);

  function assertOutsideBackupMaintenance() {
    // 恢复失败后磁盘可能半恢复且已禁止写入：不能提示“稍后重试”，必须让调用方知道需人工处理
    if (recoveryRequired) {
      throw createHttpError(409, 'Agent 数据恢复失败，已进入只读维护态，请人工处理或重启服务', 'AGENT_RECOVERY_REQUIRED');
    }
    if (shuttingDown) {
      if (shutdownFailed) {
        throw createHttpError(409, 'Agent 工作台关闭失败，实例不可用，请重试关闭或重启服务', 'AGENT_WORKBENCH_SHUTDOWN_FAILED');
      }
      throw createHttpError(409, 'Agent 工作台正在关闭，请稍后重试', 'AGENT_BACKUP_MAINTENANCE');
    }
    if (backupMaintenance) {
      throw createHttpError(409, 'Agent 存储正在维护，请稍后重试', 'AGENT_BACKUP_MAINTENANCE');
    }
  }

  // 主读入口（payload/native/capabilities 等）在恢复进行中同样拒绝，
  // 避免整页 200 而任务详情 409；recoveryRequired 下放行只读，由 payload 携带标记。
  function assertReadEntryAvailable() {
    if (shuttingDown) {
      if (shutdownFailed) {
        throw createHttpError(409, 'Agent 工作台关闭失败，实例不可用，请重试关闭或重启服务', 'AGENT_WORKBENCH_SHUTDOWN_FAILED');
      }
      throw createHttpError(409, 'Agent 工作台正在关闭，请稍后重试', 'AGENT_BACKUP_MAINTENANCE');
    }
    if (backupMaintenance && !recoveryRequired) {
      throw createHttpError(409, 'Agent 存储正在维护，请稍后重试', 'AGENT_BACKUP_MAINTENANCE');
    }
  }

  // Command 执行期间禁止对同一会话做新一轮/重试/会话管理/状态清理，避免与在途 command 抢同一状态目录。
  function assertSessionCommandIdle(task) {
    if (task?.sessionCommandInFlight === true) {
      throw createHttpError(409, '该会话正在执行 Command，请等待完成后再试', 'AGENT_SESSION_COMMAND_IN_FLIGHT');
    }
    if (task && sessionDeletes.has(task)) {
      throw createHttpError(409, '会话正在删除，请稍后重试', 'AGENT_SESSION_DELETING');
    }
  }

  function assertNoTaskContinuation(task) {
    if (taskCreationInFlight.has(task.id)) {
      throw createHttpError(409, '该会话正在创建新一轮，请稍后重试', 'AGENT_TASK_CREATING');
    }
  }

  async function withSessionDeletion(task, remove) {
    assertSessionCommandIdle(task);
    assertNoTaskContinuation(task);
    sessionDeletes.add(task);
    try {
      return await remove();
    } finally {
      sessionDeletes.delete(task);
    }
  }

  // 压缩与普通轮次共用同一会话/状态目录：压缩期间所有会碰会话的写操作都按“忙”处理。
  function assertTaskNotCompacting(task, message = '会话正在压缩上下文，请稍候') {
    if (task?.compacting === true) {
      throw createHttpError(409, message, 'AGENT_SESSION_COMPACTING');
    }
  }

  // app-server 未确认关闭时状态目录可能仍被旧进程占用：需要显式 force 才能继续。
  // stateRetained===false 表示关闭调用虽报错但进程已退出并完成 finalize，不再需要保护。
  function isAppServerStateRetained(task = {}) {
    if (task?.appServerStateRetained === true) return true;
    return task?.appServerStateRetained !== false && task?.appServerCloseFailed === true;
  }

  function assertAppServerStateNotRetained(task, force = false, message = '该会话的 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请使用 force 继续或重启服务') {
    if (!isAppServerStateRetained(task)) return;
    // force 只对本次请求有效：force 重试/恢复会留下瞬态 bypass，重试成功后由运行结果清除保护标记
    if (force === true || task?.appServerForceBypass === true) return;
    throw createHttpError(409, message, 'AGENT_ZCODE_STATE_RETAINED');
  }

  function getZcodeRetainedStateBlocker(task, allowOwnBypass = false) {
    if (task.providerId !== 'zcode') return null;
    if (isAppServerStateRetained(task) && !(allowOwnBypass && task.appServerForceBypass === true)) return task;
    if (!task.zcodeTaskId) return null;
    return Array.from(tasks.values()).find(item => item !== task && item.providerId === 'zcode'
      && item.zcodeTaskId === task.zcodeTaskId && isAppServerStateRetained(item)) || null;
  }

  function assertZcodeDispatchState(task) {
    if (getZcodeRetainedStateBlocker(task, true)) {
      throw createHttpError(409, 'ZCode app-server 未确认关闭，已停止执行，避免复用仍被占用的状态目录', 'AGENT_ZCODE_STATE_RETAINED');
    }
  }

  function selectTasksForStorage(items) {
    const retained = new Set(selectRetainedAgentTasks(items, getTaskStoreLimits()));
    return items.filter(task => retained.has(task) || isProtectedFromRetention(task));
  }

  function isProtectedFromRetention(task) {
    return task.status === 'running' || task.status === 'pending'
      || task.compacting === true || task.sessionCommandInFlight === true
      || sessionDeletes.has(task) || taskCreationInFlight.has(task.id) || isAppServerStateRetained(task);
  }

  // createTask 的会话级互斥：仅在“已有会话要创建新一轮”时占位（运行中跟进走队列不受影响）。
  // 占位在 promise settle 后释放，正常/异常/提前返回都不会泄漏。
  function withSessionCreationLock(mutate) {
    return (...args) => {
      const payload = args[0] && typeof args[0] === 'object' ? args[0] : {};
      const requestedTaskId = normalizeSingleLine(payload.sessionId || '', 120);
      const existingTask = requestedTaskId ? tasks.get(requestedTaskId) : null;
      if (!existingTask) return mutate(...args);
      assertSessionCommandIdle(existingTask);
      // 上一轮 app-server 未确认关闭：继续复用同一 zcodeTaskId/状态目录可能撞上仍在运行的旧进程
      if (isAppServerStateRetained(existingTask) && payload.force !== true && existingTask.appServerForceBypass !== true) {
        throw createHttpError(
          409,
          '该会话的 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请使用 force 继续或重启服务',
          'AGENT_ZCODE_STATE_RETAINED',
        );
      }
      if (existingTask.status === 'pending' || existingTask.status === 'running') return mutate(...args);
      if (taskCreationInFlight.has(requestedTaskId)) {
        throw createHttpError(409, '该会话正在创建新一轮，请稍后重试', 'AGENT_TASK_CREATING');
      }
      taskCreationInFlight.add(requestedTaskId);
      let result;
      try {
        result = mutate(...args);
      } catch (error) {
        taskCreationInFlight.delete(requestedTaskId);
        throw error;
      }
      if (result && typeof result.then === 'function') {
        return result.finally(() => taskCreationInFlight.delete(requestedTaskId));
      }
      taskCreationInFlight.delete(requestedTaskId);
      return result;
    };
  }

  // createTask 会在 probeProvider / resolveTaskWorkspacePath 等异步步骤后继续写任务对象：
  // 期间用户可能删除、归档、重试或开始压缩。每段 await 后必须重新校验同一对象与状态，
  // 不能把已删除/已替换的任务重新 tasks.set 复活，也不能覆盖 archived/prompt。
  function snapshotTaskCreationState(task) {
    if (!task) return null;
    return {
      task,
      status: String(task.status || ''),
      archived: task.archived === true,
      compacting: task.compacting === true,
      sessionCommandInFlight: task.sessionCommandInFlight === true,
      retryCount: Math.max(0, Number(task.retryCount || 0)),
      resumeCount: Math.max(0, Number(task.resumeCount || 0)),
    };
  }

  function assertTaskCreationTargetValid(snapshot, actionLabel = '发送消息') {
    if (!snapshot?.task) return;
    const { task } = snapshot;
    const current = tasks.get(task.id);
    if (!current) {
      throw createHttpError(409, `该会话已被删除，无法继续${actionLabel}`, 'AGENT_TASK_REMOVED');
    }
    if (current !== task) {
      throw createHttpError(409, '该会话记录已被替换，请刷新后重试', 'AGENT_TASK_REPLACED');
    }
    if (sessionDeletes.has(current) && actionLabel !== '删除会话') assertSessionCommandIdle(current);
    if (current.compacting === true) {
      throw createHttpError(409, '会话正在压缩上下文，请等压缩完成后再发送', 'AGENT_SESSION_COMPACTING');
    }
    if (current.sessionCommandInFlight === true) {
      throw createHttpError(409, '该会话正在执行 Command，请等待完成后再试', 'AGENT_SESSION_COMMAND_IN_FLIGHT');
    }
    if (current.archived === true && snapshot.archived !== true) {
      throw createHttpError(409, '该会话已被归档，请先恢复到会话列表后再发送', 'AGENT_SESSION_ARCHIVED');
    }
    if (current.status === 'pending' || current.status === 'running') {
      throw createHttpError(409, '该会话已开始新的轮次，请稍后刷新后重试', 'AGENT_SESSION_BUSY');
    }
    if (current.status !== snapshot.status
      || Math.max(0, Number(current.retryCount || 0)) !== snapshot.retryCount
      || Math.max(0, Number(current.resumeCount || 0)) !== snapshot.resumeCount) {
      throw createHttpError(409, '该会话状态已被重试/恢复操作更新，请刷新后重试', 'AGENT_TASK_STATE_CHANGED');
    }
  }

  // Hold the reservation across awaits while an operation has a live task reference.
  function guardMutation(mutate) {
    return (...args) => {
      assertOutsideBackupMaintenance();
      inFlightMutations += 1;
      let asynchronous = false;
      try {
        const result = mutate(...args);
        if (result && typeof result.then === 'function') {
          asynchronous = true;
          return result.finally(() => { inFlightMutations -= 1; });
        }
        return result;
      } finally {
        if (!asynchronous) inFlightMutations -= 1;
      }
    };
  }

  // 只读接口在恢复/回滚失败后仍要能读到内存快照（控制台不能变成空白且全部 409）；
  // 恢复进行中的维护窗口依旧拒绝读取，避免读到半切换状态。
  // 与 guardMutation 一样占用 in-flight 名额，防止异步读取期间被数据恢复替换存储。
  function guardRead(read) {
    return (...args) => {
      assertReadEntryAvailable();
      inFlightMutations += 1;
      let asynchronous = false;
      try {
        const result = read(...args);
        if (result && typeof result.then === 'function') {
          asynchronous = true;
          return result.finally(() => { inFlightMutations -= 1; });
        }
        return result;
      } finally {
        if (!asynchronous) inFlightMutations -= 1;
      }
    };
  }

  function loadReasoningEchoModels({ strict = false } = {}) {
    reasoningEchoModels.clear();
    echoStoreDirty = false;
    try {
      const stored = JSON.parse(fs.readFileSync(backupStorePaths.echo, 'utf8'));
      if (!Array.isArray(stored)) throw new Error('Echo 模型存储不是数组');
      for (const key of stored) {
        const value = String(key).trim().toLowerCase();
        if (value) reasoningEchoModels.add(value);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && strict) throw error;
    }
  }

  function flushReasoningEchoModels() {
    if (!echoStoreDirty) return;
    writeJsonAtomic(backupStorePaths.echo, [...reasoningEchoModels]);
    echoStoreDirty = false;
  }

  function markReasoningEcho(task = {}) {
    const key = getReasoningEchoKey(task);
    if (!key || reasoningEchoModels.has(key)) return;
    reasoningEchoModels.add(key);
    echoStoreDirty = true;
    if (backupMaintenance || recoveryRequired) return;
    try {
      flushReasoningEchoModels();
    } catch (error) {
      logger.warn?.(`[agent-workbench] 保存 Echo 模型失败：${error.message}`);
    }
  }

  function isReasoningEchoSuspected(task = {}) {
    return reasoningEchoModels.has(getReasoningEchoKey(task));
  }
  let lastArchivedStoreJson = null;
  const providerProbeCache = new Map();
  const providerBootstrapInFlight = new Map();
  const streamSubscribers = new Set();
  // 从未有浏览器订阅时（QQ/自动任务场景常见）不计算消息签名、不序列化、不写回放环；
  // 一旦有过订阅者，断线重连仍需 Last-Event-ID 补发，因此继续保留事件历史。
  let streamHasSubscribed = false;
  const streamTimers = new Map();
  const streamDeltaBuffers = new Map();
  // SSE 事件回放：EventSource 断线重连会带 Last-Event-ID；保留一小段事件环，
  // 把断线期间错过的增量补上。完整状态仍由前端 ready 重连后的强制刷新兜底。
  const streamEpoch = crypto.randomBytes(8).toString('hex');
  let streamEventSeq = 0;
  let streamEventHistoryBytes = 0;
  const streamEventHistory = [];
  const AGENT_STREAM_REPLAY_LIMIT = 200;
  const AGENT_STREAM_REPLAY_BYTES = 2 * 1024 * 1024;
  const workspaceRuntimes = new Map();
  const attachedOpenCodeServers = new Map();
  const runtimeResourceSamples = new Map();
  const runtimeStartupInFlight = new Map();
  const terminals = new Map();
  let terminalReservations = 0;
  let dispatchTimer = null;
  let shuttingDown = false;
  const runningTasks = new Set();

  function clearWorkspaceRuntimeIdleTimer(runtime) {
    if (!runtime?.idleTimer) return;
    clearTimeout(runtime.idleTimer);
    runtime.idleTimer = null;
  }

  function hasActiveRuntimeTerminals(runtime) {
    return Boolean(runtime?.terminalReservations) || Array.from(terminals.values()).some(terminal => (
      terminal.runtime === runtime && terminal.status === 'running'
    ));
  }

  function hasActiveRuntimeTasks(runtime) {
    return Boolean(runtime?.activeTaskIds?.size);
  }

  function clearWorkspaceRuntimeCloseRetry(runtime) {
    if (!runtime?.closeRetryTimer) return;
    clearTimeout(runtime.closeRetryTimer);
    runtime.closeRetryTimer = null;
  }

  // 关闭失败后 closePromise 会被清空但 closing 仍为 true：空闲回收/容量淘汰不能因此永久跳过。
  // 这里安排有限次延迟重试（unref），成功后清理；失败状态仍通过 closeFailed 暴露给前端手动重试。
  function scheduleWorkspaceRuntimeCloseRetry(runtime) {
    if (!runtime || runtime.closeRetryTimer || shuttingDown) return;
    const attempts = Math.max(0, Number(runtime.closeRetryAttempts || 0));
    if (attempts >= AGENT_RUNTIME_CLOSE_RETRY_LIMIT) return;
    runtime.closeRetryAttempts = attempts + 1;
    const timer = setTimeout(() => {
      if (runtime.closeRetryTimer === timer) runtime.closeRetryTimer = null;
      if (shuttingDown || workspaceRuntimes.get(runtime.runtimeKey) !== runtime) return;
      closeWorkspaceRuntime(runtime).catch(error => {
        logger.warn?.(`[agent-workbench] 重试关闭 OpenCode 运行时失败（第 ${runtime.closeRetryAttempts} 次）：${error.message}`);
      });
    }, AGENT_RUNTIME_CLOSE_RETRY_DELAY_MS * (attempts + 1));
    timer.unref?.();
    runtime.closeRetryTimer = timer;
  }

  async function closeWorkspaceRuntime(runtime) {
    if (!runtime) return false;
    if (runtime.closePromise) return runtime.closePromise;
    runtime.closing = true;
    clearWorkspaceRuntimeIdleTimer(runtime);
    runtime.closePromise = (async () => {
      const closed = await stopAttachedOpenCodeServer(runtime.server);
      if (workspaceRuntimes.get(runtime.runtimeKey) === runtime) workspaceRuntimes.delete(runtime.runtimeKey);
      clearWorkspaceRuntimeCloseRetry(runtime);
      runtime.closeRetryAttempts = 0;
      emitWorkbenchUpdate('terminal', { workspaceId: runtime.workspace.id, terminals: listTerminals(runtime.workspace.id) });
      return closed;
    })().catch(error => {
      // Keep it non-reusable, but let idle cleanup / capacity eviction retry on a timer.
      runtime.closePromise = null;
      scheduleWorkspaceRuntimeCloseRetry(runtime);
      throw error;
    });
    return runtime.closePromise;
  }

  function scheduleWorkspaceRuntimeCleanup(runtime) {
    if (!runtime) return;
    if (runtime.closing) {
      // 已经失败（无 closePromise）时补一次重试，避免空闲回收永久跳过
      if (!runtime.closePromise) scheduleWorkspaceRuntimeCloseRetry(runtime);
      return;
    }
    clearWorkspaceRuntimeIdleTimer(runtime);
    const idleTimeoutMs = getConfig().runtimeIdleTimeoutMs;
    const remaining = Math.max(1000, idleTimeoutMs - (Date.now() - runtime.lastUsedAt));
    runtime.idleTimer = setTimeout(async () => {
      runtime.idleTimer = null;
      if (workspaceRuntimes.get(runtime.runtimeKey) !== runtime) return;
      if (runtime.closing) {
        if (!runtime.closePromise) scheduleWorkspaceRuntimeCloseRetry(runtime);
        return;
      }
      if (hasActiveRuntimeTasks(runtime) || hasActiveRuntimeTerminals(runtime)) {
        runtime.lastUsedAt = Date.now();
        scheduleWorkspaceRuntimeCleanup(runtime);
        return;
      }
      await closeWorkspaceRuntime(runtime).catch(error => {
        logger.warn?.(`[agent-workbench] 自动回收 OpenCode 服务失败: ${error.message}`);
      });
    }, remaining);
    runtime.idleTimer.unref?.();
  }

  async function ensureWorkspaceRuntimeCapacity(runtimeKey = '') {
    const limit = getConfig().maxOpenCodeRuntimes;
    const pendingCount = Array.from(runtimeStartupInFlight.keys()).filter(key => key !== runtimeKey).length;
    let projectedCount = workspaceRuntimes.size + pendingCount;
    while (projectedCount >= limit) {
      const candidate = Array.from(workspaceRuntimes.values())
        .filter(runtime => runtime.runtimeKey !== runtimeKey
          && !runtime.closing
          && !hasActiveRuntimeTasks(runtime)
          && !hasActiveRuntimeTerminals(runtime))
        .sort((left, right) => Number(left.lastUsedAt || 0) - Number(right.lastUsedAt || 0))[0];
      if (!candidate) {
        throw createHttpError(
          429,
          `OpenCode 运行时已达到上限 ${limit}，请关闭空闲会话或在设置中提高上限`,
          'AGENT_RUNTIME_LIMIT_REACHED',
        );
      }
      await closeWorkspaceRuntime(candidate);
      projectedCount = workspaceRuntimes.size + pendingCount;
    }
  }

  function writeStreamEvent(res, eventName, payload, eventId = null, rawData = '') {
    if (res.writableEnded || res.destroyed) return false;
    const data = rawData || JSON.stringify(payload);
    const chunk = `${eventId !== null ? `id: ${streamEpoch}:${eventId}\n` : ''}event: ${eventName}\ndata: ${data}\n\n`;
    let writeOk = true;
    try {
      writeOk = res.write(chunk) !== false;
    } catch {
      return false;
    }
    // res.write() 返回 false 只表示内核缓冲区已满，数据仍会被发送；继续保留订阅。
    // 不能立刻断开（大消息在快客户端上也可能短暂返回 false），给 5 秒排空时间；
    // 仍超过上限时才主动断开，让 EventSource 重连并靠完整刷新恢复。
    if (!writeOk && !res.__crystelfSseOverflowTimer) {
      const timer = setTimeout(() => {
        delete res.__crystelfSseOverflowTimer;
        if (res.writableEnded || res.destroyed) return;
        if (Number(res.writableLength || 0) > AGENT_STREAM_MAX_BUFFER_BYTES) {
          try { res.destroy?.(); } catch { /* ignore */ }
        }
      }, 5000);
      timer.unref?.();
      res.__crystelfSseOverflowTimer = timer;
    }
    return true;
  }

  function rememberStreamEvent(eventName, data) {
    const id = ++streamEventSeq;
    streamEventHistory.push({ id, eventName, data });
    streamEventHistoryBytes += Buffer.byteLength(data);
    while (streamEventHistory.length > AGENT_STREAM_REPLAY_LIMIT || streamEventHistoryBytes > AGENT_STREAM_REPLAY_BYTES) {
      const removed = streamEventHistory.shift();
      if (!removed) break;
      streamEventHistoryBytes = Math.max(0, streamEventHistoryBytes - Buffer.byteLength(removed.data));
    }
    return id;
  }

  function broadcastStreamEvent(eventName, payload) {
    if (!streamHasSubscribed) return;
    const data = JSON.stringify(payload);
    const eventId = rememberStreamEvent(eventName, data);
    for (const res of streamSubscribers) {
      if (!writeStreamEvent(res, eventName, payload, eventId, data)) streamSubscribers.delete(res);
    }
  }

  function flushTaskDelta(taskId = '') {
    const pending = streamDeltaBuffers.get(taskId);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    streamDeltaBuffers.delete(taskId);
    const task = tasks.get(taskId);
    const payload = {
      taskId,
      updatedAt: task?.updatedAt || new Date().toISOString(),
      status: task?.status || 'running',
      stage: task?.stage || 'running',
      ...(typeof pending.liveStatus === 'string' ? { liveStatus: pending.liveStatus } : {}),
      ...(typeof pending.liveCommand === 'string' ? { liveCommand: pending.liveCommand } : {}),
      ...(Array.isArray(pending.outputSegments) ? { outputSegments: pending.outputSegments } : {}),
      ...(typeof pending.liveReasoning === 'string' ? { liveReasoning: pending.liveReasoning } : {}),
      ...(Array.isArray(pending.liveTools) ? { liveTools: pending.liveTools } : {}),
      ...(Array.isArray(pending.timelineFull) ? { timelineFull: pending.timelineFull } : {}),
      ...(pending.timelineUpserts && pending.timelineUpserts.size ? { timelineUpserts: [...pending.timelineUpserts.values()] } : {}),
      ...(pending.contextUsage !== null && pending.contextUsage !== undefined ? { contextUsage: pending.contextUsage } : {}),
      ...(pending.steps
        ? { steps: pending.steps }
        : (pending.outputText !== null ? { outputText: pending.outputText } : { delta: pending.delta })),
    };
    broadcastStreamEvent('task_delta', payload);
  }

  function emitTaskDelta(task, change = {}) {
    if (!task?.id || !streamHasSubscribed) return;
    const pending = streamDeltaBuffers.get(task.id) || { delta: '', outputText: null, steps: null, liveStatus: null, liveCommand: null, outputSegments: null, liveReasoning: null, liveTools: null, contextUsage: null, timer: null };
    if (change.contextUsage !== undefined) {
      const usage = Math.max(0, Math.round(Number(change.contextUsage) || 0));
      pending.contextUsage = usage;
    }
    if (change.liveStatus !== undefined) {
      pending.liveStatus = String(change.liveStatus || '');
    }
    if (Array.isArray(change.outputSegments)) {
      pending.outputSegments = change.outputSegments.map(item => String(item || ''));
    }
    if (change.liveCommand !== undefined) {
      pending.liveCommand = String(change.liveCommand || '');
    }
    if (change.liveReasoning !== undefined) {
      pending.liveReasoning = String(change.liveReasoning || '');
    }
    if (Array.isArray(change.liveTools)) {
      pending.liveTools = change.liveTools.map(serializeZcodeLiveTool);
    }
    if (Array.isArray(change.timelineFull)) {
      pending.timelineFull = change.timelineFull;
      pending.timelineUpserts = null;
    }
    if (Array.isArray(change.timelineUpserts) && change.timelineUpserts.length) {
      if (!pending.timelineUpserts) pending.timelineUpserts = new Map();
      for (const item of change.timelineUpserts) {
        if (item?.key) pending.timelineUpserts.set(String(item.key), item);
      }
    }
    if (change.outputText !== undefined) {
      pending.outputText = redactAgentText(change.outputText || '');
      pending.delta = '';
    } else if (Array.isArray(change.steps)) {
      pending.steps = change.steps;
      pending.delta = '';
    } else if (pending.outputText === null && !pending.steps && change.delta) {
      pending.delta = appendLimited(pending.delta, change.delta, 24000);
    }
    if (!pending.timer) {
      pending.timer = setTimeout(() => flushTaskDelta(task.id), 60);
      pending.timer.unref?.();
    }
    streamDeltaBuffers.set(task.id, pending);
  }

  // 实时时间线增量下发：同批次多次更新同一行（按 key）只在 60ms 合并窗口内发送最后一次结果；
  // 需要整包替换时（重置/溢出/轮询重建）发 timelineFull，前端先应用 full 再应用 upserts。
  function emitLiveTimelineItems(task, changed = []) {
    if (!task || !Array.isArray(task.liveTimeline)) return;
    if (task._liveTimelineDirtyFull) {
      task._liveTimelineDirtyFull = false;
      emitTaskDelta(task, { timelineFull: getLiveTimelineSnapshot(task, serializeZcodeLiveTool) });
      return;
    }
    if (!Array.isArray(changed) || !changed.length) return;
    emitTaskDelta(task, {
      timelineUpserts: changed.map(item => serializeLiveTimelineItem(item, serializeZcodeLiveTool)),
    });
  }

  function emitTaskUpdate(task, eventName = 'task', immediate = false) {
    if (task && (task.status === 'running' || task.status === 'pending')) {
      // 续跑/重试会重新进入运行态：允许任务再次结束事件通知。
      task._terminalNotified = false;
    }
    maybeNotifyTaskTerminal(task);
    if (!task) return;
    // 没有订阅者就跳过签名/序列化/回放写入；外部终态通知已在上面处理，不受影响。
    if (!streamHasSubscribed) return;
    const emit = () => {
      streamTimers.delete(task.id);
      // 实时状态更新不必每次携带全部历史消息：消息签名变化（新增/终态变化）时才带上，
      // 否则只发元数据；前端 mergeStreamTask 会保留已有 messages。
      const messagesSignature = taskMessagesSignature(task);
      const includeMessages = task._streamMessagesSignature !== messagesSignature;
      if (includeMessages) task._streamMessagesSignature = messagesSignature;
      broadcastStreamEvent(eventName, { task: serializeTaskForClient(task, { includeMessages }) });
    };
    if (immediate) {
      flushTaskDelta(task.id);
      const timer = streamTimers.get(task.id);
      if (timer) clearTimeout(timer);
      emit();
      return;
    }
    if (!streamTimers.has(task.id)) {
      streamTimers.set(task.id, setTimeout(emit, 120));
    }
  }

  function emitWorkbenchUpdate(eventName, payload) {
    broadcastStreamEvent(eventName, payload);
  }

  function subscribeEvents(req, res) {
    streamHasSubscribed = true;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 2000\n\n`);
    // EventSource 自动重连会带 Last-Event-ID；先补发断线期间的增量，再发 ready。
    // 补发窗口有限，缺口由前端 ready 后的强制完整刷新兜底。
    let cursor = String(req.headers?.['last-event-id'] || '');
    if (!cursor && req.url) {
      try { cursor = new URL(req.url, 'http://localhost').searchParams.get('lastEventId') || ''; } catch { /* 无游标 */ }
    }
    const match = /^([a-f0-9]{16}):(\d+)$/.exec(cursor);
    const lastEventId = match?.[1] === streamEpoch ? Number(match[2]) : null;
    const firstReplayId = streamEventHistory[0]?.id ?? streamEventSeq + 1;
    const replayGap = Boolean(cursor) && (lastEventId === null || !Number.isSafeInteger(lastEventId)
      || lastEventId > streamEventSeq || lastEventId < firstReplayId - 1);
    if (lastEventId !== null && !replayGap) {
      for (const entry of streamEventHistory) {
        if (entry.id <= lastEventId) continue;
        if (!writeStreamEvent(res, entry.eventName, null, entry.id, entry.data)) break;
      }
    }
    writeStreamEvent(res, 'ready', { time: new Date().toISOString(), replayGap }, streamEventSeq);
    // 新订阅者没有历史 messages：清掉签名，让下一次任务更新重新带一次完整消息。
    for (const task of tasks.values()) delete task._streamMessagesSignature;
    streamSubscribers.add(res);
    const heartbeat = setInterval(() => {
      if (!writeStreamEvent(res, 'ping', { time: new Date().toISOString() })) {
        clearInterval(heartbeat);
        streamSubscribers.delete(res);
      }
    }, AGENT_STREAM_HEARTBEAT_MS);
    heartbeat.unref?.();
    const cleanup = () => {
      clearInterval(heartbeat);
      if (res.__crystelfSseOverflowTimer) {
        clearTimeout(res.__crystelfSseOverflowTimer);
        delete res.__crystelfSseOverflowTimer;
      }
      streamSubscribers.delete(res);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
  }

  function closeEventStreams() {
    for (const res of streamSubscribers) {
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }

  function getConfig() {
    const config = normalizeAgentWorkbenchConfig(ConfigControl?.get?.('coreConfig')?.tools?.agentWorkbench || {});
    // 每次都同步图片展示开关：插件加载时配置可能尚未就绪，开关也可能被即时修改
    agentWorkbenchImageDisplayEnabled = config.outputImagesEnabled === true;
    return config;
  }

  function buildNativeOpenCodeEnvironment(config = getConfig()) {
    let processEnv = buildAgentProcessEnv();
    if (resolveBundledOpenCodeCommand({ rootPath: Path.root })) {
      const bundledRuntime = buildBundledOpenCodeEnvironment({
        aiConfig: ConfigControl?.get?.('ai') || {},
        model: config.customApi?.model || '',
        modelProviders: config.modelProviders,
        writeMode: true,
        customApi: config.customApi,
        allowNetwork: config.allowNetwork === true,
        allowAllDirectories: config.allowAllDirectories === true,
        allowTerminal: config.allowTerminal === true,
        nativeConfig: config.nativeConfig,
        httpProxy: config.httpProxy,
      });
      processEnv = buildAgentProcessEnv(bundledRuntime.env, { fallbackRoot: bundledRuntime.runtimeRoot });
      processEnv.OPENCODE_CONFIG_CONTENT = bundledRuntime.env.OPENCODE_CONFIG_CONTENT;
    }
    return processEnv;
  }

  function getRuntimeKey(workspaceId = '', directory = '', runtimeOptions = {}) {
    return `${AGENT_SHARED_RUNTIME_KEY}:${runtimeOptions.profile || 'native'}`;
  }

  async function getDirectoryRuntime(workspaceId = '', directory = '', runtimeOptions = {}) {
    const config = getConfig();
    // 关闭/维护开始后绝不能再拉起新的 OpenCode 进程：等待 runtime 的在途读请求
    // 必须在这里失败，而不是在 closeOpenCodeRuntimes 之后又启动一个孤儿 serve。
    assertReadEntryAvailable();
    if (!config.enabled) throw createHttpError(403, 'Agent 工作台当前未启用', 'AGENT_WORKBENCH_DISABLED');
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    const resolvedDirectory = resolveExistingDirectory(directory || workspace.path);
    if (!resolvedDirectory) throw createHttpError(404, 'Agent 实际工作目录不存在', 'AGENT_DIRECTORY_NOT_FOUND');
    const runtimeKey = getRuntimeKey(workspace.id, resolvedDirectory, runtimeOptions);
    const existing = workspaceRuntimes.get(runtimeKey);
    if (existing?.closing) {
      await closeWorkspaceRuntime(existing);
    }
    const current = workspaceRuntimes.get(runtimeKey);
    if (current?.server?.child?.exitCode === null && !current.server.child.killed && !current.closing) {
      current.lastUsedAt = Date.now();
      scheduleWorkspaceRuntimeCleanup(current);
      return current;
    }
    if (current) await closeWorkspaceRuntime(current);
    const pending = runtimeStartupInFlight.get(runtimeKey);
    if (pending) return await pending;
    const startup = (async () => {
      const active = workspaceRuntimes.get(runtimeKey);
      if (active?.server?.child?.exitCode === null && !active.server.child.killed && !active.closing) return active;
      await ensureWorkspaceRuntimeCapacity(runtimeKey);
      const processEnv = runtimeOptions.processEnv || buildNativeOpenCodeEnvironment(config);
      const executable = resolveAgentProviderCommand('opencode', { env: processEnv });
      const failedServer = attachedOpenCodeServers.get(runtimeKey);
      if (failedServer) await stopAttachedOpenCodeServer(failedServer);
      const server = await startAttachedOpenCodeServer(executable, processEnv, resolvedDirectory, spawned => {
        attachedOpenCodeServers.set(runtimeKey, spawned);
        const forget = () => {
          if (attachedOpenCodeServers.get(runtimeKey) === spawned) attachedOpenCodeServers.delete(runtimeKey);
        };
        // Spawn may fail without an 'exit' event; 'close' also covers that case.
        spawned.child.once('exit', forget);
        spawned.child.once('close', forget);
      });
      const createdAt = new Date().toISOString();
      const runtime = {
        id: `runtime-${crypto.randomBytes(6).toString('hex')}`,
        workspace: { ...workspace, path: resolvedDirectory },
        baseWorkspace: workspace,
        runtimeKey,
        profile: runtimeOptions.profile || 'native',
        server,
        activeTaskIds: new Set(),
        createdAt,
        lastUsedAt: Date.now(),
        idleTimer: null,
        closing: false,
        closePromise: null,
      };
      workspaceRuntimes.set(runtimeKey, runtime);
      server.child.once('exit', () => {
        clearWorkspaceRuntimeIdleTimer(runtime);
        if (workspaceRuntimes.get(runtimeKey)?.server === server) workspaceRuntimes.delete(runtimeKey);
        for (const terminal of terminals.values()) {
          if (terminal.runtime !== runtime) continue;
          terminal.status = 'exited';
          terminal.updatedAt = new Date().toISOString();
        }
        emitWorkbenchUpdate('terminal', { workspaceId: workspace.id, terminals: listTerminals(workspace.id) });
      });
      scheduleWorkspaceRuntimeCleanup(runtime);
      return runtime;
    })();
    runtimeStartupInFlight.set(runtimeKey, startup);
    try {
      return await startup;
    } finally {
      if (runtimeStartupInFlight.get(runtimeKey) === startup) runtimeStartupInFlight.delete(runtimeKey);
    }
  }

  async function getWorkspaceRuntime(workspaceId = '') {
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    return await getDirectoryRuntime(workspace.id, workspace.path);
  }

  async function requestDirectoryOpenCode(workspaceId, directory, pathname, options = {}, runtimeOptions = {}) {
    const runtime = await getDirectoryRuntime(workspaceId, directory, runtimeOptions);
    runtime.lastUsedAt = Date.now();
    scheduleWorkspaceRuntimeCleanup(runtime);
    const separator = pathname.includes('?') ? '&' : '?';
    const resolvedDirectory = resolveExistingDirectory(directory) || runtime.workspace.path;
    return await requestOpenCodeJson(runtime.server, `${pathname}${separator}directory=${encodeURIComponent(resolvedDirectory)}`, options);
  }

  async function requestWorkspaceOpenCode(workspaceId, pathname, options = {}) {
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    return await requestDirectoryOpenCode(workspace.id, workspace.path, pathname, options);
  }

  async function listWorkspaceWorktrees(workspaceId = '') {
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    const result = await requestWorkspaceOpenCode(workspace.id, '/experimental/worktree', { timeoutMs: 10000 });
    return Array.isArray(result)
      ? result.map(resolveExistingDirectory).filter(Boolean)
      : [];
  }

  async function resolveTaskWorkspacePath(task = {}) {
    const workspace = resolveAgentWorkspace(task.workspaceId, currentWorkspaceOptions());
    if (!task.worktree) return workspace.path;
    const expected = resolveExistingDirectory(task.worktree.directory || task.workspacePath || '');
    if (!expected) throw createHttpError(409, '该会话的 Worktree 已不存在，请在能力中心检查', 'AGENT_WORKTREE_MISSING');
    const available = await listWorkspaceWorktrees(workspace.id);
    const matched = available.find(item => isSamePath(item, expected));
    if (!matched) throw createHttpError(403, '该目录不是 OpenCode 为当前工作区创建的 Worktree', 'AGENT_WORKTREE_DENIED');
    task.workspacePath = matched;
    task.worktree.directory = matched;
    return matched;
  }

  async function requestTaskOpenCode(task, pathname, options = {}) {
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    const directory = await resolveTaskWorkspacePath(task);
    return await requestDirectoryOpenCode(task.workspaceId, directory, pathname, options, {
      profile: task.openCodeRuntimeProfile || 'native',
    });
  }

  async function createWorkspaceWorktree(workspaceId = '', name = '') {
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    const result = await requestWorkspaceOpenCode(workspace.id, '/experimental/worktree', {
      method: 'POST',
      body: { name: normalizeSingleLine(name || `agent-${Date.now().toString(36)}`, 120) },
      timeoutMs: 30000,
    });
    const worktree = normalizeWorktree({ ...result, baseWorkspaceId: workspace.id }, workspace);
    if (!worktree) throw createHttpError(500, 'OpenCode 已返回 Worktree，但目录不可用', 'AGENT_WORKTREE_CREATE_INVALID');
    const available = await listWorkspaceWorktrees(workspace.id);
    if (!available.some(item => isSamePath(item, worktree.directory))) {
      throw createHttpError(500, '新 Worktree 未出现在 OpenCode 目录列表中', 'AGENT_WORKTREE_CREATE_UNVERIFIED');
    }
    return worktree;
  }

  function serializeTerminal(terminal = {}) {
    return {
      id: terminal.id || '',
      workspaceId: terminal.workspaceId || '',
      title: terminal.title || '终端',
      command: terminal.command || '',
      cwd: terminal.cwd || '',
      status: terminal.status || 'unknown',
      pid: Math.max(0, Number(terminal.pid || 0)),
      exitCode: terminal.exitCode === undefined ? null : Number(terminal.exitCode),
      output: redactAgentText(terminal.output || '').slice(-AGENT_TERMINAL_OUTPUT_LIMIT),
      createdAt: terminal.createdAt || '',
      updatedAt: terminal.updatedAt || '',
    };
  }

  function listTerminals(workspaceId = '') {
    return Array.from(terminals.values())
      .filter(item => !workspaceId || item.workspaceId === workspaceId)
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .slice(0, AGENT_TERMINAL_LIMIT)
      .map(serializeTerminal);
  }

  function getTaskStoreLimits() {
    const config = getConfig();
    return {
      maxStoredTasks: clampInteger(config.maxStoredTasks, AGENT_TASK_STORE_DEFAULT, AGENT_TASK_STORE_MIN, AGENT_TASK_STORE_MAX),
      maxArchivedTasks: clampInteger(config.maxArchivedTasks, AGENT_ARCHIVED_STORE_DEFAULT, 0, AGENT_TASK_STORE_MAX),
    };
  }

  function getTaskListLimitMax() {
    const limits = getTaskStoreLimits();
    return Math.max(AGENT_TASK_LIST_DEFAULT, Math.min(
      AGENT_TASK_STORE_MAX * 2,
      limits.maxStoredTasks + limits.maxArchivedTasks,
    ));
  }

  // 事件风暴期间 persistTasks 会被高频触发：防抖 500ms 合并为一次落盘，
  // 并用「临时文件 + rename」原子写，避免写一半崩溃导致整个会话库解析失败
  let tasksStoreWriteTimer = null;
  let tasksStoreDirty = false;
  // 关闭后旧实例不能再排/写落盘：热重载或同目录新实例启动后，旧实例迟到的定时器
  // 若继续写会把新实例的索引覆盖回旧内存快照。shutdown 内部显式 flush 通过 allowClosed 放行。
  let storeWritesClosed = false;
  let shutdownCompleted = false;
  let shutdownInFlight = null;

  function scheduleTaskStoreWrite(delayMs = 500) {
    if (tasksStoreWriteTimer) return;
    tasksStoreWriteTimer = setTimeout(() => {
      tasksStoreWriteTimer = null;
      if (backupMaintenance || recoveryRequired || shuttingDown || storeWritesClosed) return;
      try {
        writeTasksStore();
        tasksStoreDirty = false;
      } catch (error) {
        logger.warn?.(`[agent-workbench] 保存会话记录失败: ${error.message}`);
        // 瞬时 IO 失败后必须自动重试，不能把 dirty 状态一直拖到下一次
        // 业务写入或进程退出；退避避免持续失败时形成 500ms 写风暴。
        if (tasksStoreDirty && protectedStorePaths.size === 0
          && !backupMaintenance && !recoveryRequired && !shuttingDown && !storeWritesClosed) {
          scheduleTaskStoreWrite(5000);
        }
      }
    }, delayMs);
  }

  function persistTasks() {
    if (recoveryRequired || shuttingDown || storeWritesClosed) return;
    tasksStoreDirty = true;
    if (backupMaintenance || tasksStoreWriteTimer) return;
    scheduleTaskStoreWrite(500);
  }

  function flushPendingTaskStore({ force = false, allowClosed = false } = {}) {
    clearTimeout(tasksStoreWriteTimer);
    tasksStoreWriteTimer = null;
    if (recoveryRequired) return false;
    if (storeWritesClosed && !allowClosed) return false;
    if (force || tasksStoreDirty) {
      try {
        writeTasksStore({ strict: true, allowClosed });
        tasksStoreDirty = false;
      } catch (error) {
        // flush 调用方可能只记录错误；仍保持 dirty 并安排退避重试，
        // 避免强制写失败后状态一直停留在内存。
        if (!shuttingDown && !storeWritesClosed && !recoveryRequired && protectedStorePaths.size === 0) {
          scheduleTaskStoreWrite(5000);
        }
        throw error;
      }
    }
    flushReasoningEchoModels();
    return true;
  }

  // 删除任务时先同步写任务索引，再删消息/附件分片：避免崩溃窗口里“索引仍有任务、历史已被删空”。
  // 索引写失败返回 false，调用方保留分片交给启动孤儿清理，绝不让任务复活成空历史。
  function persistTaskIndexBeforeShardRemoval(label = '删除会话') {
    try {
      const written = flushPendingTaskStore({ force: true });
      if (written === false) {
        logger.warn?.(`[agent-workbench] ${label}：任务索引当前不可写，已保留消息分片等待下次启动清理`);
        return false;
      }
      return true;
    } catch (error) {
      logger.warn?.(`[agent-workbench] ${label}：写入任务索引失败，已保留消息分片等待下次启动清理：${error.message}`);
      return false;
    }
  }

  function writeJsonAtomic(filePath, payload, { durable = false } = {}) {
    writeTaskStoreFileAtomic(filePath, JSON.stringify(payload), { durable });
  }

  function syncTaskStoreDirectory(directory) {
    let fd;
    try {
      fd = fs.openSync(directory, 'r');
    } catch (error) {
      // Windows 不支持通过目录句柄 fsync；其它平台必须把失败传给事务处理。
      if (process.platform === 'win32' && ['EISDIR', 'EPERM', 'EINVAL'].includes(error?.code)) return;
      throw error;
    }
    try {
      fs.fsyncSync(fd);
    } catch (error) {
      if (process.platform === 'win32' && ['EISDIR', 'EPERM', 'EINVAL'].includes(error?.code)) return;
      throw error;
    } finally {
      fs.closeSync(fd);
    }
  }

  function writeTaskStoreFileAtomic(filePath, contents, { durable = false } = {}) {
    const directory = path.dirname(filePath);
    fs.mkdirSync(directory, { recursive: true });
    let originalMode = null;
    try {
      originalMode = fs.statSync(filePath).mode & 0o777;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const tmpPath = `${filePath}.tmp-${crypto.randomUUID()}`;
    let fd = null;
    try {
      fd = fs.openSync(tmpPath, 'wx', 0o600);
      // open 的 mode 仍受 umask 影响，显式 fchmod 保证临时文件在写入期间始终为 0600。
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, contents, 'utf8');
      if (durable || backupMaintenance) fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmpPath, filePath);
      // rename 之后磁盘上已经是新内容：chmod/目录 fsync 失败只记录告警，
      // 不能把已发布的新内容误报成整体写入失败并触发调用方回滚。
      if (originalMode !== null) {
        try {
          fs.chmodSync(filePath, originalMode);
        } catch (error) {
          logger?.warn?.(`[agent-workbench] 任务存储权限恢复失败（内容已发布）：${error.message}`);
        }
      }
      try {
        syncTaskStoreDirectory(directory);
      } catch (error) {
        logger?.warn?.(`[agent-workbench] 任务存储目录 fsync 失败（内容已发布）：${error.message}`);
      }
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* preserve write error */ }
      }
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* preserve write error */ }
      throw error;
    }
  }

  function removeTaskStoreFile(filePath) {
    fs.rmSync(filePath, { force: true });
    try {
      fs.lstatSync(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    const error = new Error('任务存储文件删除失败');
    error.code = 'AGENT_TASK_STORE_DELETE_FAILED';
    throw error;
  }

  const storageWarnings = [];
  const protectedStorePaths = new Set();
  let storageWarningSeq = 0;

  function recordStorageWarning(message, details = {}) {
    const warning = {
      id: `storage-${++storageWarningSeq}`,
      time: new Date().toISOString(),
      message: String(message || ''),
      ...details,
    };
    storageWarnings.push(warning);
    if (storageWarnings.length > 20) storageWarnings.shift();
    logger.warn?.(`[agent-workbench] ${warning.message}`);
    return warning;
  }

  // ===== 外部通知：同一事件只通知一次，避免轮询/事件流重复触发 =====
  const notifiedEventKeys = new Map();

  function notifyEventOnce(key = '', payload = {}) {
    if (!notifyAgentWorkbenchEvent || !key) return;
    // 私聊通知总开关：关闭后连去重表也不记，重新打开后同一事件若再次触发仍可提醒
    if (getConfig().notifyPrivateEnabled === false) return;
    const now = Date.now();
    for (const [itemKey, time] of notifiedEventKeys) {
      if (now - time > 6 * 60 * 60 * 1000) notifiedEventKeys.delete(itemKey);
    }
    if (notifiedEventKeys.has(key)) return;
    notifiedEventKeys.set(key, now);
    Promise.resolve()
      .then(() => notifyAgentWorkbenchEvent({ key, time: new Date(now).toISOString(), ...payload }))
      .catch(error => logger.warn?.(`[agent-workbench] 外部通知失败: ${error.message}`));
  }

  // “通知对象 = 仅发送任务的本人”时，从桥任务标题里取出发指令的 QQ 主人。
  // 取不到（控制台创建/微信桥）返回空串，由通知通道保持原有“全部主人”行为。
  function resolveNotifyRecipientId(task = {}) {
    if (getConfig().notifyRecipientScope !== 'sender') return '';
    return parseBridgeNotifyRecipientId(task?.title);
  }

  // 通知文案统一带任务标题行（formatNotifyTaskTitle 为空则不拼），三处保持一致
  function notifyApprovalRequested(task = {}, item = {}) {
    if (getConfig().notifyOnApproval === false || !item?.id) return;
    const titleLine = formatNotifyTaskTitle(task);
    notifyEventOnce(`permission:${task.id}:${item.id}`, {
      type: 'approval',
      taskId: task.id,
      recipientId: resolveNotifyRecipientId(task),
      text: [`🔐 Agent 等待审批`, titleLine, '请打开工作台查看请求。', `任务 ID：${task.id}`]
        .filter(Boolean).join('\n'),
    });
  }

  function notifyQuestionRequested(task = {}, item = {}) {
    if (getConfig().notifyOnQuestion === false || !item?.id) return;
    const titleLine = formatNotifyTaskTitle(task);
    notifyEventOnce(`question:${task.id}:${item.id}`, {
      type: 'question',
      taskId: task.id,
      recipientId: resolveNotifyRecipientId(task),
      text: [`❓ Agent 等待你的回答`, titleLine, '请打开工作台回答问题。', `任务 ID：${task.id}`]
        .filter(Boolean).join('\n'),
    });
  }

  function maybeNotifyTaskTerminal(task = {}) {
    if (!task?.id || task._terminalNotified === true) return;
    const status = String(task.status || '');
    if (!['success', 'error', 'canceled', 'interrupted'].includes(status)) return;
    task._terminalNotified = true;
    const config = getConfig();
    const isSuccess = status === 'success';
    if (isSuccess ? config.notifyOnComplete !== true : config.notifyOnFailure === false) return;
    const labels = { success: '已完成', error: '失败', canceled: '已取消', interrupted: '已中断' };
    const elapsed = Math.max(0, Number(getTaskElapsedMs(task) || 0));
    const minutes = Math.floor(elapsed / 60000);
    const seconds = Math.round((elapsed % 60000) / 1000);
    notifyEventOnce(`terminal:${task.id}:${status}:${task.startedAt || ''}`, {
      type: isSuccess ? 'task_complete' : 'task_failure',
      taskId: task.id,
      status,
      recipientId: resolveNotifyRecipientId(task),
      text: [
        `${isSuccess ? '✅' : '⚠️'} Agent 任务${labels[status] || '已结束'}`,
        formatNotifyTaskTitle(task),
        `耗时：${minutes ? `${minutes} 分 ` : ''}${seconds} 秒`,
        `任务 ID：${task.id}`,
      ].filter(Boolean).join('\n'),
    });
  }

  // 解析/IO 失败时先把原文件复制成 .corrupt-<时间>，避免启动后的自动落盘把最后一份可恢复内容覆盖掉。
  // 连备份都失败时加入保护名单，宁可暂时不落盘，也不能继续写空库。
  function quarantineCorruptFile(filePath, error, label = '任务存储') {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${filePath}.corrupt-${stamp}`;
    try {
      if (fs.existsSync(filePath)) {
        // 不覆盖既有备份，避免备份路径被预先放置的 symlink/旧文件影响。
        fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
        // 会话/附件备份同样可能包含敏感内容，复制后立即收紧权限。
        try {
          fs.chmodSync(backupPath, 0o600);
        } catch (chmodError) {
          logger.warn?.(`[agent-workbench] 收紧损坏存储备份权限失败 ${path.basename(backupPath)}：${chmodError.message}`);
        }
      }
      recordStorageWarning(`${label}读取失败，已备份到 ${path.basename(backupPath)}：${error?.message || error}`, {
        filePath,
        backupPath,
      });
      return backupPath;
    } catch (copyError) {
      protectedStorePaths.add(filePath);
      recordStorageWarning(`${label}读取失败且备份失败，已阻止自动覆盖原文件：${copyError?.message || copyError}`, {
        filePath,
      });
      return '';
    }
  }

  function readStoredTaskArray(filePath) {
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { items: [], missing: true, error: null };
      return { items: [], missing: false, error };
    }
    try {
      const value = JSON.parse(raw);
      if (!Array.isArray(value)) {
        return { items: [], missing: false, error: new Error('任务存储不是数组') };
      }
      return { items: value, missing: false, error: null };
    } catch (error) {
      return { items: [], missing: false, error };
    }
  }

  function readJsonShard(filePath) {
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { value: null, missing: true, error: null };
      return { value: null, missing: false, error };
    }
    try {
      return { value: JSON.parse(raw), missing: false, error: null };
    } catch (error) {
      return { value: null, missing: false, error };
    }
  }

  function taskMessageStorePath(taskId) {
    const id = String(taskId || '').trim();
    if (!isSafeTaskStoreId(id)) return '';
    return path.join(messageStoreDir, `${id}.json`);
  }

  function taskMessagesSignature(task = {}) {
    return buildTaskMessagesSignature(Array.isArray(task.messages) ? task.messages : []);
  }

  // 删除较早消息时内存里可能只有最近 40 条：若只过滤内存，被删消息仍留在分片前缀，
  // 下一次 materialize 按“分片前缀 + 内存窗口”重建时会被写回来。因此记录瞬态删除集合
  // （_deletedMessageIds 不落盘），读取/合并/落盘统一过滤，分片成功重写后再清空。
  function filterDeletedTaskMessages(task, messages) {
    const list = Array.isArray(messages) ? messages : [];
    const deleted = task?._deletedMessageIds;
    if (!(deleted instanceof Set) || deleted.size === 0) return list;
    return list.filter(message => {
      const id = normalizeOpenCodeMessageId(message?.openCodeMessageId || message?.id);
      return !id || !deleted.has(id);
    });
  }

  function removeTaskMessageLocally(task, messageId) {
    const id = normalizeOpenCodeMessageId(messageId);
    if (!task || !id) return 0;
    // 从全量历史（分片前缀 + 内存窗口）定位被删消息：它可能不在最近 40 条窗口里，
    // 只按内存过滤会漏掉计数扣减，随后 taskMessageCounters 的 Math.max 会把旧计数保留成偏高值。
    const allMessages = readAllTaskMessages(task);
    // 同一本地 id 在分片前缀/内存窗口里可能出现多次：按本地 id 去重后再统计，
    // 避免同一条记录被重复扣减计数。
    const removedByLocalId = new Map();
    for (let index = 0; index < allMessages.length; index += 1) {
      const message = allMessages[index];
      if (normalizeOpenCodeMessageId(message?.openCodeMessageId || message?.id) !== id) continue;
      const localId = String(message?.id || '').trim();
      const key = localId || `#${index}`;
      if (!removedByLocalId.has(key)) removedByLocalId.set(key, message);
    }
    const removedMessages = Array.from(removedByLocalId.values());
    const removedCount = removedMessages.length;
    if (removedCount > 0) {
      const removedFollowUps = removedMessages.filter(message => message?.role === 'user' && message?.delivery).length;
      const removedToolCalls = removedMessages.reduce((sum, message) => (
        sum + (Array.isArray(message.tools) ? message.tools.length : 0)
      ), 0);
      // 已持久化计数可能比窗口多/少，先按全量历史校准再扣减，且不小于 0
      const followUpBaseline = Math.max(
        Number(task.followUpCount || 0),
        allMessages.filter(message => message?.role === 'user' && message?.delivery).length,
      );
      const toolCallBaseline = Math.max(
        Number(task.toolCallCount || 0),
        allMessages.reduce((sum, message) => sum + (Array.isArray(message.tools) ? message.tools.length : 0), 0),
      );
      task.followUpCount = Math.max(0, followUpBaseline - removedFollowUps);
      task.toolCallCount = Math.max(0, toolCallBaseline - removedToolCalls);
      // messageCount 立即扣减，保证删除接口返回的条数与分页 total 一致（落盘 rewrite 后会精确重算）
      task.messageCount = Math.max(
        0,
        Math.max(Number(task.messageCount || 0), allMessages.length) - removedCount,
      );
    }
    if (!(task._deletedMessageIds instanceof Set)) task._deletedMessageIds = new Set();
    task._deletedMessageIds.add(id);
    const before = Array.isArray(task.messages) ? task.messages.length : 0;
    task.messages = filterDeletedTaskMessages(task, task.messages);
    const removedInWindow = Math.max(0, before - task.messages.length);
    if (removedCount > 0) {
      // 内存窗口删除后窗口长度会变短；删除发生在窗口之前时，窗口起点同步前移，
      // 保持 messageCount ≈ messagesWindowStart + 内存窗口长度，避免删除后计数虚高。
      const removedOutsideWindow = Math.max(0, removedCount - removedInWindow);
      task.messagesWindowStart = Math.max(0, Number(task.messagesWindowStart || 0) - removedOutsideWindow);
    }
    // 即使被删消息不在内存窗口也要标记脏，确保下一次落盘会重写分片、真正移除旧消息
    task.messagesDirty = true;
    return removedInWindow;
  }

  function taskMessageCounters(task = {}) {
    const messages = Array.isArray(task.messages) ? task.messages : [];
    const windowStart = Math.max(0, Number(task.messagesWindowStart || 0));
    return {
      // 内存里可能只有最近 40 条，messageCount 必须保留分片总数，供“加载更早”判断。
      messageCount: Math.max(windowStart + messages.length, Number(task.messageCount || 0)),
      // 计数同理：懒加载只装了最近 40 条，窗口值不能把已持久化的全量计数改小。
      followUpCount: Math.max(
        Number(task.followUpCount || 0),
        messages.filter(message => message?.role === 'user' && message?.delivery).length,
      ),
      toolCallCount: Math.max(
        Number(task.toolCallCount || 0),
        messages.reduce((sum, message) => sum + (Array.isArray(message.tools) ? message.tools.length : 0), 0),
      ),
    };
  }

  // 分片读取/解析失败：隔离备份 + 标记任务。标记后本进程不再重复读取/重复备份，
  // 也不允许没有新增消息的落盘把损坏分片覆盖成空/最近 40 条。
  function markTaskMessagesCorrupt(task, filePath, error) {
    if (!task) return '';
    // 分片不可读时只剩内存窗口可读：messageCount 必须收敛到实际可读条数，
    // 否则 API/分页 total 会继续展示已无法读取的历史条数。
    task.messageCount = Array.isArray(task.messages) ? task.messages.length : 0;
    if (task._messagesShardUnreadable === true) return task.messagesCorruptBackup || '';
    const backupPath = task.messagesCorruptBackup || quarantineCorruptFile(filePath, error, `任务 ${task.id} 消息分片`);
    const firstDetection = task.messagesCorrupt !== true;
    task.messagesCorrupt = true;
    task.messagesCorruptBackup = backupPath;
    task._messagesShardUnreadable = true;
    if (firstDetection) {
      addTaskEvent(task, 'error', `消息分片读取失败，已隔离备份${backupPath ? `到 ${path.basename(backupPath)}` : '（备份失败，已阻止自动覆盖）'}，原历史不会静默丢失`);
    }
    return backupPath;
  }

  // 历史会话的消息按任务分片存放；主会话文件只保留元数据。加载过的任务继续常驻内存，
  // 未打开过的任务在详情/导出/搜索时按需读取，避免启动时解析整份大 JSON。
  function ensureTaskMessagesLoaded(task) {
    if (!task) return [];
    // 恢复回滚失败后磁盘可能处于半恢复状态：只返回当前内存窗口，
    // 不读分片、不标记损坏、不生成 .corrupt 备份，避免读操作把刚恢复的内存快照覆盖掉。
    if (recoveryRequired) return Array.isArray(task.messages) ? task.messages : [];
    if (task.messagesLoaded !== false) return Array.isArray(task.messages) ? task.messages : [];
    task.messagesLoaded = true;
    if (task.messagesStored !== true) {
      task.messages = Array.isArray(task.messages) ? task.messages : [];
      return task.messages;
    }
    try {
      const filePath = taskMessageStorePath(task.id);
      if (!filePath) {
        task.messages = [];
        task.messagesStored = false;
        task.messageCount = 0;
        return task.messages;
      }
      if (task._messagesShardUnreadable === true) {
        // 已经确认损坏：不重复读取/重复隔离，直接使用空内存窗口（原内容在 .corrupt 备份里）
        task.messages = [];
        task.messagesWindowStart = 0;
        task.messagesDirty = false;
        Object.assign(task, taskMessageCounters(task));
        task.messageCount = task.messages.length;
        return task.messages;
      }
      const read = readJsonShard(filePath);
      // 文件缺失视为空历史；文件存在却解析出 null/非数组说明分片已损坏，必须隔离而不是静默当空。
      if (read.error || (!read.missing && !Array.isArray(read.value))) {
        const error = read.error || new Error('消息分片不是数组');
        markTaskMessagesCorrupt(task, filePath, error);
        task.messages = [];
        task.messagesWindowStart = 0;
        task.messagesDirty = false;
        Object.assign(task, taskMessageCounters(task));
        task.messageCount = task.messages.length;
        return task.messages;
      }
      task.messagesCorrupt = false;
      task.messagesCorruptBackup = '';
      task._messagesShardUnreadable = false;
      const storedMessages = Array.isArray(read.value) ? read.value : [];
      // 先给全量分片补齐缺失 id，再截取窗口：保证窗口与 readAllTaskMessages 生成的 id 一致
      const identifiedMessages = assignMissingMessageIds(storedMessages, task.id);
      const windowMessages = identifiedMessages
        .slice(-AGENT_MESSAGE_LIMIT)
        .map(serializeAgentMessage);
      task.messages = filterDeletedTaskMessages(task, windowMessages);
      // 窗口起点按未过滤的分片下标计算，避免删除过滤后起点偏移导致前缀重复/错位
      task.messagesWindowStart = Math.max(0, storedMessages.length - windowMessages.length);
      task.messagesDirty = false;
      if (read.missing) {
        task.messagesStored = false;
        // 分片缺失且内存没有可用窗口：可读历史就是 0 条，messageCount 同步收敛
        task.messageCount = task.messages.length;
      } else {
        // 分片完整但短于持久化的 messageCount（崩溃/旧版本计数虚高）：
        // 以实际可读条数为准，否则“加载更早”会一直请求不存在的历史。
        task.messageCount = Math.max(
          identifiedMessages.length,
          task.messagesWindowStart + task.messages.length,
        );
      }
    } catch {
      task.messages = [];
    }
    Object.assign(task, taskMessageCounters(task));
    return task.messages;
  }

  function materializeTaskMessages(task, { durable = false } = {}) {
    if (!task || task.messagesLoaded === false) return;
    const filePath = taskMessageStorePath(task.id);
    if (!filePath) return;
    const messages = Array.isArray(task.messages) ? task.messages : [];
    const exists = fs.existsSync(filePath);
    // 未修改且分片已存在时不要重写：内存里可能只有最近 40 条，重写会把更早历史截断。
    if (task.messagesStored === true && exists && task.messagesDirty !== true
      && task.messagesSignature === taskMessagesSignature(task)) {
      Object.assign(task, taskMessageCounters(task));
      return;
    }
    // 分片损坏且没有新增消息时不要写回空数组/内存窗口；否则会把隔离出来的原文件覆盖掉。
    if (task.messagesCorrupt === true && (messages.length === 0 || task.messagesDirty !== true)) return;

    const retained = readAllTaskMessages(task).map(serializeAgentMessage);
    // 读取时才发现损坏：本轮没有新增消息就只备份不重写；有新增消息也必须先有 .corrupt 备份。
    if (task.messagesCorrupt === true) {
      if (retained.length === 0 || task.messagesDirty !== true) return;
      if (!task.messagesCorruptBackup) {
        recordStorageWarning(`任务 ${task.id} 消息分片损坏且备份失败，已阻止覆盖原文件`, { filePath });
        return;
      }
    }
    const rebuiltFromCorrupt = task.messagesCorrupt === true;
    const corruptBackupPath = task.messagesCorruptBackup;
    writeJsonAtomic(filePath, retained, { durable });
    task.messagesStored = true;
    task.messagesCorrupt = false;
    task.messagesCorruptBackup = '';
    task._messagesShardUnreadable = false;
    task.messagesSignature = taskMessagesSignature(task);
    task.messagesDirty = false;
    // 分片最多保留 STORE_LIMIT：messageCount 以实际落盘条数为准，
    // 内存窗口起始位置随之回推，下一次分页仍能继续读到。
    task.messageCount = retained.length;
    task.messagesWindowStart = Math.max(0, retained.length - Math.min(messages.length, retained.length));
    // 计数用 retained 全量重算：内存窗口只有最近 40 条，用窗口计会低计旧消息里的跟进/工具调用。
    task.followUpCount = retained.filter(message => message?.role === 'user' && message?.delivery).length;
    task.toolCallCount = retained.reduce((sum, message) => sum + (Array.isArray(message.tools) ? message.tools.length : 0), 0);
    // 删除集合里被删的消息已经不在新分片里，重写成功后清空，避免后续合并继续过滤新消息
    if (task._deletedMessageIds instanceof Set) task._deletedMessageIds.clear();
    if (rebuiltFromCorrupt) {
      addTaskEvent(task, 'warn', `消息分片已重建为当前内存窗口${corruptBackupPath ? `，损坏内容保留在 ${path.basename(corruptBackupPath)}` : ''}`);
    }
  }

  function taskAttachmentStorePath(taskId) {
    const id = String(taskId || '').trim();
    if (!isSafeTaskStoreId(id)) return '';
    return path.join(attachmentStoreDir, `${id}.json`);
  }

  function taskAttachmentsSignature(task = {}) {
    const list = [
      ...(Array.isArray(task.promptAttachments) ? task.promptAttachments : []),
      ...(Array.isArray(task.currentAttachments) ? task.currentAttachments : []),
    ];
    let hash = 2166136261;
    for (const item of list) {
      hash = foldMessagesSignatureText(hash, `${item?.name || ''}|${item?.mime || ''}|${String(item?.url || '').length}|${String(item?.url || '').slice(-128)}`);
    }
    return `${list.length}:${hash.toString(36)}`;
  }

  function markTaskAttachmentsLoadFailed(task, filePath, error, { corrupt = false } = {}) {
    if (!task) return;
    const firstDetection = task.attachmentsLoadFailed !== true && task.attachmentsCorrupt !== true;
    task.attachmentsLoadFailed = true;
    if (corrupt) task.attachmentsCorrupt = true;
    task.promptAttachments = [];
    task.currentAttachments = [];
    let backupPath = '';
    if (filePath && fs.existsSync(filePath) && task._attachmentsShardUnreadable !== true) {
      backupPath = quarantineCorruptFile(filePath, error, `任务 ${task.id} 附件分片`);
      task._attachmentsShardUnreadable = true;
    }
    if (corrupt && backupPath) task.attachmentsCorruptBackup = backupPath;
    if (firstDetection) {
      addTaskEvent(task, 'error', `附件分片${corrupt ? '损坏' : '读取失败'}，已隔离备份${backupPath ? `到 ${path.basename(backupPath)}` : '（备份失败，已阻止自动覆盖）'}，恢复附件前不得按纯文本重试`);
    }
  }

  // 附件也是懒加载：主任务文件只记录 attachmentsStored，重试/续跑前再读取分片。
  // 读取/格式失败必须留下明确状态，绝不能把不可用附件静默归一成空数组。
  function ensureTaskAttachmentsLoaded(task) {
    if (!task) return [];
    if (task.attachmentsLoaded !== false) {
      if (task.attachmentsLoadFailed === true || task.attachmentsCorrupt === true) return [];
      return [
        ...(Array.isArray(task.promptAttachments) ? task.promptAttachments : []),
        ...(Array.isArray(task.currentAttachments) ? task.currentAttachments : []),
      ];
    }
    task.attachmentsLoaded = true;
    if (task.attachmentsStored !== true) {
      task.promptAttachments = Array.isArray(task.promptAttachments) ? task.promptAttachments : [];
      task.currentAttachments = Array.isArray(task.currentAttachments) ? task.currentAttachments : [];
      return [...task.promptAttachments, ...task.currentAttachments];
    }
    const filePath = taskAttachmentStorePath(task.id);
    if (!filePath) {
      markTaskAttachmentsLoadFailed(task, '', new Error('附件分片路径无效'));
      return [];
    }
    const read = readJsonShard(filePath);
    if (read.error) {
      markTaskAttachmentsLoadFailed(task, filePath, read.error);
      return [];
    }
    if (read.missing) {
      markTaskAttachmentsLoadFailed(task, filePath, new Error('索引引用的附件分片缺失'));
      return [];
    }
    const parsed = read.value;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || !Object.hasOwn(parsed, 'promptAttachments')
      || !Object.hasOwn(parsed, 'currentAttachments')) {
      markTaskAttachmentsLoadFailed(task, filePath, new Error('附件分片缺少必要字段'), { corrupt: true });
      return [];
    }
    let promptAttachments;
    let currentAttachments;
    try {
      if (parsed.promptAttachments !== undefined && !Array.isArray(parsed.promptAttachments)) {
        throw new Error('promptAttachments 不是数组');
      }
      if (parsed.currentAttachments !== undefined && !Array.isArray(parsed.currentAttachments)) {
        throw new Error('currentAttachments 不是数组');
      }
      promptAttachments = normalizeTaskAttachments(parsed.promptAttachments || []);
      currentAttachments = normalizeTaskAttachments(parsed.currentAttachments || []);
      if (parsed.followUpAttachments !== undefined) {
        if (!Array.isArray(parsed.followUpAttachments)) throw new Error('followUpAttachments 不是数组');
        for (const item of parsed.followUpAttachments) {
          if (!item || typeof item !== 'object' || Array.isArray(item)
            || !item.id || !item.messageId || !Array.isArray(item.attachments)) {
            throw new Error('followUpAttachments 条目格式无效');
          }
          normalizeTaskAttachments(item.attachments);
        }
      }
    } catch (error) {
      markTaskAttachmentsLoadFailed(task, filePath, error, { corrupt: true });
      return [];
    }
    task.attachmentsCorrupt = false;
    task.attachmentsCorruptBackup = '';
    task.attachmentsLoadFailed = false;
    task._attachmentsShardUnreadable = false;
    const promptBinding = task.followUpAttachmentBinding;
    const promptMatches = !promptBinding || (parsed.promptFollowUpMessageId || parsed.currentFollowUpMessageId) === promptBinding.messageId;
    task.promptAttachments = promptMatches ? promptAttachments : [];
    // 非排队任务（中断/终态）恢复时已主动丢弃本轮 currentAttachments：
    // 附件分片里可能还留着崩溃前的数据，不能因为懒加载又把它带回下一轮。
    const currentBinding = task.promotedFollowUp || (task.stage === 'pending' && task.retryCount > 0 && promptBinding);
    const currentMatches = !currentBinding || parsed.currentFollowUpMessageId === currentBinding.messageId;
    task.currentAttachments = task.attachmentsCurrentDropped === true || !currentMatches
      ? []
      : currentAttachments;
    return [...task.promptAttachments, ...task.currentAttachments];
  }

  function assertTaskAttachmentsAvailable(task) {
    if (task?.attachmentsLoadFailed === true || task?.attachmentsCorrupt === true) {
      throw createHttpError(409, '任务附件无法读取或格式无效，请先恢复附件后再重试', 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE');
    }
  }

  function materializeTaskAttachments(task, { durable = false } = {}) {
    if (!task || task.attachmentsLoaded === false) return;
    const filePath = taskAttachmentStorePath(task.id);
    if (!filePath) return;
    const promptAttachments = Array.isArray(task.promptAttachments) ? task.promptAttachments : [];
    const currentAttachments = Array.isArray(task.currentAttachments) ? task.currentAttachments : [];
    const followUpAttachments = (task.followUps || [])
      .filter(item => item.attachments?.length > 0)
      .map(item => ({ id: item.id, messageId: item.messageId, attachments: item.attachments }));
    const hasAttachments = promptAttachments.length > 0 || currentAttachments.length > 0 || followUpAttachments.length > 0;
    if (hasAttachments) {
      // 损坏/不可读分片只能由人工恢复后重新加载。新附件或新一轮不能把它
      // 直接覆盖成一份“成功”分片，否则隔离备份和 fail-closed 都失去意义。
      assertTaskAttachmentsAvailable(task);
    }
    if (!hasAttachments) {
      // 损坏/不可读分片没有新附件时保留原文件，避免把隔离出来的内容覆盖成空分片。
      if (task.attachmentsCorrupt === true || task.attachmentsLoadFailed === true) return;
      if (task.attachmentsStored === true || fs.existsSync(filePath)) {
        // 删除是候选提交的一部分：EPERM/EBUSY 必须向上抛，交由事务回滚并拒绝提交，
        // 不能忽略后把索引改成“无附件”而磁盘仍留着旧分片。
        removeTaskStoreFile(filePath);
      }
      task.attachmentsStored = false;
      task.attachmentsDirty = false;
      task.attachmentsCorrupt = false;
      task.attachmentsCorruptBackup = '';
      task.attachmentsLoadFailed = false;
      task._attachmentsShardUnreadable = false;
      return;
    }
    // 跟进附件提交后不可修改，按队列 ID 跟踪新增、移除和提升。
    const promptFollowUpMessageId = task.followUpAttachmentBinding?.messageId || '';
    const currentFollowUpMessageId = task.promotedFollowUp?.messageId
      || (currentAttachments.length > 0 ? promptFollowUpMessageId : '');
    const signature = `${taskAttachmentsSignature(task)}:${currentFollowUpMessageId}:${promptFollowUpMessageId}:${followUpAttachments.map(item => item.id).join(',')}`;
    if (task.attachmentsDirty !== true
      && task.attachmentsStored === true
      && task.attachmentsSignature === signature
      && fs.existsSync(filePath)) {
      return;
    }
    writeJsonAtomic(filePath, {
      promptAttachments,
      currentAttachments,
      ...(currentFollowUpMessageId ? { currentFollowUpMessageId } : {}),
      ...(promptFollowUpMessageId ? { promptFollowUpMessageId } : {}),
      ...(followUpAttachments.length ? { followUpAttachments } : {}),
    }, { durable });
    task.attachmentsStored = true;
    task.attachmentsDirty = false;
    task.attachmentsSignature = signature;
    task.attachmentsCorrupt = false;
    task.attachmentsCorruptBackup = '';
    task.attachmentsLoadFailed = false;
    task._attachmentsShardUnreadable = false;
  }

  function restoreQueuedFollowUpAttachments(task) {
    if (!task.followUps.length) return false;
    // 旧索引没有数量字段：用户消息仍保留附件描述，不能把缺失的内容当成无附件。
    const shard = task.attachmentsStored ? readJsonShard(taskAttachmentStorePath(task.id)).value : null;
    const byFollowUp = new Map((Array.isArray(shard?.followUpAttachments) ? shard.followUpAttachments : [])
      .map(item => [item?.id, item]));
    const failed = [];
    for (const item of task.followUps) {
      const count = item.attachmentCount ?? Math.max(item.attachments.length,
        byFollowUp.get(item.id)?.attachments?.length || 0,
        findTaskMessage(task, item.messageId)?.attachments?.length || 0);
      if (!count) continue;
      const entry = byFollowUp.get(item.id);
      const stored = entry ? normalizeStoredTaskAttachments(entry.attachments) : item.attachments;
      if (stored.length === count && (!entry?.messageId || entry.messageId === item.messageId)
        && (!item.attachmentDigest || followUpAttachmentDigest(stored) === item.attachmentDigest)
        && (task.providerId !== 'zcode' || stored.every(isSupportedZcodeAttachment))) {
        item.attachments = stored;
      } else {
        failed.push(item);
      }
    }
    if (!failed.length) return false;
    const reason = '控制台重启后无法恢复排队消息的附件，消息未发送，请重新添加附件后发送';
    for (const item of failed) {
      const message = findTaskMessage(task, item.messageId);
      if (message) Object.assign(message, { status: 'error', error: reason });
    }
    task.followUps = task.followUps.filter(item => !failed.includes(item));
    task.messagesDirty = true;
    addTaskEvent(task, 'error', reason);
    return true;
  }

  function deleteTaskMessageStore(taskId) {
    const filePath = taskMessageStorePath(taskId);
    if (filePath) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // 分片清理失败不影响任务删除
      }
    }
    const attachmentPath = taskAttachmentStorePath(taskId);
    if (attachmentPath) {
      try {
        fs.rmSync(attachmentPath, { force: true });
      } catch {
        // 附件分片清理失败不影响任务删除
      }
    }
  }

  // 删除/裁剪会话时按 zcodeTaskId 引用计数回收状态目录；分叉会话共享目录，不能误删。
  function cleanupTaskZcodeState(task = {}) {
    if (!task || task.providerId !== 'zcode' || !task.zcodeTaskId) return;
    const shared = Array.from(tasks.values()).some(other => (
      other.id !== task.id && other.zcodeTaskId && other.zcodeTaskId === task.zcodeTaskId
    ));
    if (shared) return;
    const stateDir = path.join(getBundledZcodeStateRoot(zcodeStateRootOptions()), 'tasks', String(task.zcodeTaskId));
    if (!fs.existsSync(stateDir)) return;
    try {
      fs.rmSync(stateDir, { recursive: true, force: true });
      logger.info?.(`[agent-workbench] 已回收任务 ${task.id} 的 ZCode 状态目录`);
    } catch (error) {
      logger.warn?.(`[agent-workbench] 回收任务 ${task.id} 的 ZCode 状态目录失败: ${error.message}`);
    }
  }

  // 兼容旧版单文件（活动+归档混在 sessions.json）与新版双文件：
  // 同一 id 以 updatedAt 较新的记录为准，避免迁移/中断留下两份状态时互相覆盖。
  function mergeStoredTaskArrays(activeStored, archivedStored) {
    const merged = new Map();
    for (const item of [...activeStored, ...archivedStored]) {
      const id = String(item?.id || '').trim();
      if (!id) continue;
      const existing = merged.get(id);
      const nextStamp = String(item?.updatedAt || item?.createdAt || '');
      const prevStamp = String(existing?.updatedAt || existing?.createdAt || '');
      if (!existing || nextStamp >= prevStamp) merged.set(id, item);
    }
    return Array.from(merged.values());
  }

  function writeTasksStore({ strict = false, allowClosed = false } = {}) {
    // 关闭后的旧实例不允许再写；shutdown 内部显式 flush 通过 allowClosed 放行。
    if (storeWritesClosed && !allowClosed) return false;
    if (strict && protectedStorePaths.size) {
      throw new Error('Agent 存储含有因备份失败而受保护的文件，无法同步落盘');
    }
    refreshQueuePositions();
    const sorted = selectTasksForStorage(Array.from(tasks.values()))
      .sort((left, right) => String(right.updatedAt || right.createdAt || '')
        .localeCompare(String(left.updatedAt || left.createdAt || '')));
    const serializeForStore = task => {
      materializeTaskMessages(task);
      materializeTaskAttachments(task);
      return serializeTask(task, {
        includeMessages: false,
        includeSecrets: true,
        includeMessageStore: true,
        omitAttachments: true,
      });
    };
    const activePayload = sorted
      .filter(task => task.archived !== true)
      .map(serializeForStore);
    const archivedPayload = sorted
      .filter(task => task.archived === true)
      .map(serializeForStore);
    const archivedJson = JSON.stringify(archivedPayload);
    // 归档文件只在其内容变化时重写；活动会话高频事件不会反复序列化整个归档集合
    if (!protectedStorePaths.has(archiveStorePath) && archivedJson !== lastArchivedStoreJson) {
      writeJsonAtomic(archiveStorePath, archivedPayload);
      lastArchivedStoreJson = archivedJson;
    }
    if (!protectedStorePaths.has(sessionStorePath)) {
      writeJsonAtomic(sessionStorePath, activePayload);
    }
  }

  function restoreTasks({ strict = false } = {}) {
    const activeResult = readStoredTaskArray(sessionStorePath);
    const archivedResult = readStoredTaskArray(archiveStorePath);
    if (strict && (activeResult.error || archivedResult.error)) throw activeResult.error || archivedResult.error;
    if (activeResult.error) {
      quarantineCorruptFile(sessionStorePath, activeResult.error, '活动任务存储');
    }
    if (archivedResult.error) {
      quarantineCorruptFile(archiveStorePath, archivedResult.error, '归档任务存储');
    }
    const activeStored = activeResult.items;
    const archivedStored = archivedResult.items;
    // 旧版任务元数据可能把 customApi.apiKey 明文落盘。这里对完整存储先做同步脱敏，
    // 再按保留窗口恢复；窗口外的旧记录也不能把明文继续留在文件里。
    const stripStoredSecrets = items => {
      let changed = 0;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (!String(item?.customApi?.apiKey || '').trim()) continue;
        item.customApi = {
          ...(item.customApi && typeof item.customApi === 'object' ? item.customApi : {}),
          apiKey: '',
        };
        changed += 1;
      }
      return changed;
    };
    const activeSecretCount = stripStoredSecrets(activeStored);
    const archivedSecretCount = stripStoredSecrets(archivedStored);
    lastArchivedStoreJson = JSON.stringify(archivedStored);
    if (activeSecretCount || archivedSecretCount) {
      try {
        if (activeSecretCount) writeJsonAtomic(sessionStorePath, activeStored);
        if (archivedSecretCount) writeJsonAtomic(archiveStorePath, archivedStored);
        logger.info?.(`[agent-workbench] 已清除 ${activeSecretCount + archivedSecretCount} 条旧任务记录中的明文 API Key`);
      } catch (error) {
        if (strict) throw error;
        // 强制下一次 persist 重新写归档，避免归档脱敏失败后被去重逻辑跳过
        lastArchivedStoreJson = '';
        logger.warn?.(`[agent-workbench] 清除旧任务明文 API Key 失败：${error.message}`);
      }
    }
    const stored = mergeStoredTaskArrays(activeStored, archivedStored);
    // 供启动孤儿分片清理使用：只有两份索引都成功解析时才允许删除任何分片；
    // 引用集合包含未进入保留窗口的旧记录，避免把“暂时没加载”的历史分片当孤儿。
    const storeReadable = !activeResult.error && !archivedResult.error;
    const referencedTaskIds = new Set(stored.map(item => String(item?.id || '').trim()).filter(Boolean));
    // 仅当两份索引都真实存在、都成功解析且至少解析出一条任务记录时才允许孤儿分片清理：
    // 任一份缺失（哪怕另一份有记录）都可能是首次启动、迁移中或某份索引刚被清空，
    // 此时未被加载的分片仍可能是唯一数据。
    const canSweepOrphanShards = storeReadable
      && !activeResult.missing
      && !archivedResult.missing
      && referencedTaskIds.size > 0;
    if (!stored.length) return { storeReadable, referencedTaskIds, canSweepOrphanShards };
    let needsMessageMigration = false;
    let needsAttachmentMigration = false;
    let followUpCleanupNeeded = false;
    let controlCommandLostPersistNeeded = false;
    let legacyImportUpgradeNeeded = false;
    const config = getConfig();
    const resolveStoredWorkspace = item => {
      const requestedId = String(item?.workspaceId || '').trim();
      try {
        return { workspace: resolveAgentWorkspace(requestedId, currentWorkspaceOptions()), missing: false };
      } catch (error) {
        if (!requestedId) throw error;
        // 自定义项目被删除后不能把历史任务静默改绑到第一个工作区：
        // 保留原目录描述，标记 degraded，禁止自动执行，等用户显式重绑。
        return {
          workspace: {
            id: normalizeSingleLine(requestedId, 60) || 'missing-workspace',
            label: normalizeSingleLine(item?.workspaceLabel || '原工作目录不可用', 80),
            path: String(item?.workspacePath || ''),
            instructions: '',
            custom: true,
            missing: true,
          },
          missing: true,
          error,
        };
      }
    };
    for (const item of selectTasksForStorage(stored.filter(item => isSafeTaskStoreId(String(item?.id || '').trim())))) {
      const id = String(item?.id || '').trim();
      // 除文件名安全字符外，Windows 保留设备名（CON/NUL/COM1…）也不能作为分片 id
      if (!isSafeTaskStoreId(id)) continue;
      let workspace;
      let workspaceMissing = false;
      let workspaceMissingError = null;
      let opencodeSessionId = '';
      let zcodeSessionId = '';
      let zcodeStateTaskId = '';
      let model = '';
      let agent = '';
      let modelProviderId = '';
      let variant = '';
      let customApi;
      // 3.2.7 及更早的导入记录没有 imported 字段，但保存了原会话 ID：
      // 必须按导入处理并清空运行时 ID，否则会继续驱动被导入的原始会话。
      const legacyImport = item.imported !== true
        && /^agent-import-/.test(id)
        && Boolean(item.opencodeSessionId || item.zcodeSessionId || item.zcodeTaskId);
      const importedTask = item.imported === true || legacyImport;
      // 只有“非导入任务”和“明确标记 importRuntimeIsolated 的新版导入任务”可以保留本地运行时 ID；
      // 旧导入记录即便后来生成了 ID，也无法证明属于本地会话，统一清空更安全。
      const preserveRuntimeIds = importedTask !== true
        || (item.imported === true && item.importRuntimeIsolated === true);
      if (legacyImport) legacyImportUpgradeNeeded = true;
      try {
        const resolvedWorkspace = resolveStoredWorkspace(item);
        workspace = resolvedWorkspace.workspace;
        workspaceMissing = resolvedWorkspace.missing === true;
        workspaceMissingError = resolvedWorkspace.error || null;
        if (preserveRuntimeIds) {
          opencodeSessionId = normalizeOpenCodeSessionId(item.opencodeSessionId);
          zcodeSessionId = normalizeSingleLine(item.zcodeSessionId, 120);
          if (/^zcode-[a-z0-9-]{1,80}$/.test(String(item.zcodeTaskId || ''))) zcodeStateTaskId = String(item.zcodeTaskId);
        }
        model = normalizeModel(item.model);
        agent = normalizeOpenCodeAgent(item.agent, isWriteMode(item.mode) ? 'build' : 'plan');
        modelProviderId = normalizeModelProviderId(item.modelProviderId);
        variant = normalizeModelVariant(item.variant);
        customApi = normalizeCustomAgentApi(item.customApi);
        // 新版落盘不再保存明文 key：旧任务先从当前 Agent 自定义 API 配置补回；
        // 地址不一致时保持空 key，下一轮会明确报缺少密钥，而不是静默使用错误渠道。
        if (customApi.enabled && !customApi.apiKey
          && config.customApi?.enabled === true && config.customApi.apiKey
          && (!customApi.baseApi || customApi.baseApi === config.customApi.baseApi)) {
          customApi.apiKey = config.customApi.apiKey;
        }
      } catch {
        continue;
      }
      const storedWorktreeDirectory = String(item.worktree?.directory || '').trim();
      const worktree = storedWorktreeDirectory ? {
        name: normalizeSingleLine(item.worktree?.name || path.basename(storedWorktreeDirectory), 120),
        branch: normalizeSingleLine(item.worktree?.branch || '', 200),
        directory: path.resolve(storedWorktreeDirectory),
        baseWorkspaceId: workspace.id,
      } : null;
      const wasPending = item.status === 'pending';
      const wasRunning = item.status === 'running';
      const interrupted = wasRunning;
      const storedControlCommand = normalizeStoredControlCommand(item.zcodeControl);
      // pending 且带有控制命令标记、但快照不完整：旧版本只存了 kind/label。
      // 这种情况不能降级成普通轮次，否则会把上一轮 prompt 当成新问题重放。
      const controlCommandLost = wasPending && Boolean(item.zcodeControl) && !storedControlCommand;
      const restoredInterrupted = interrupted || controlCommandLost;
      const restoredUsage = normalizeUsage(item.usage);
      // 已上报基线：新记录直接恢复；旧记录没有该字段时按当前累计值兜底，
      // 避免升级/重启后把历史用量再报一次（ZCode 按轮记账，不依赖这个基线）
      const restoredUsageReported = normalizeUsageReported(item.usageReported)
        || (normalizeProviderId(item.providerId) === 'opencode' ? normalizeUsageReported(restoredUsage) : undefined);
      // 逐条记账的去重键：旧记录没有该字段时为空集合，首次续聊会把历史消息按请求补记一遍
      // （与旧版「累计增量」口径不同，但不会重复：旧记录本来就没有逐条记录）。
      const restoredUsageMessageIds = (Array.isArray(item.usageReportedMessageIds) ? item.usageReportedMessageIds : [])
        .map(entry => String(entry || '').trim())
        .filter(Boolean)
        .slice(-AGENT_USAGE_LOGGED_MESSAGE_LIMIT);
      const loadedMessages = Array.isArray(item.messages)
        ? assignMissingMessageIds(item.messages, id).slice(-AGENT_MESSAGE_LIMIT).map(serializeAgentMessage)
        : [];
      if (Array.isArray(item.messages)) needsMessageMigration = true;
      const storedMessagePath = taskMessageStorePath(id);
      const messagesStored = item.messagesStored === true
        || (!Array.isArray(item.messages) && Boolean(storedMessagePath) && fs.existsSync(storedMessagePath));
      const hasPromptInlineAttachments = Object.hasOwn(item, 'promptAttachments');
      const hasCurrentInlineAttachments = wasPending && Object.hasOwn(item, 'currentAttachments');
      const hasInlineAttachments = hasPromptInlineAttachments || hasCurrentInlineAttachments;
      let storedPromptAttachments = [];
      let storedCurrentAttachments = [];
      let inlineAttachmentsError = null;
      try {
        if (hasPromptInlineAttachments) {
          if (!Array.isArray(item.promptAttachments)) throw new Error('promptAttachments 不是数组');
          storedPromptAttachments = normalizeTaskAttachments(item.promptAttachments);
        }
        if (hasCurrentInlineAttachments) {
          if (!Array.isArray(item.currentAttachments)) throw new Error('currentAttachments 不是数组');
          storedCurrentAttachments = normalizeTaskAttachments(item.currentAttachments);
        }
      } catch (error) {
        // 旧内联附件是唯一副本时必须 fail closed，不能静默变成纯文本任务。
        inlineAttachmentsError = error;
        storedPromptAttachments = [];
        storedCurrentAttachments = [];
      }
      const attachmentsStored = item.attachmentsStored === true;
      const task = {
        id,
        opencodeSessionId,
        zcodeSessionId,
        zcodeTaskId: zcodeStateTaskId,
        zcodeGoal: normalizeZcodeGoal(item.zcodeGoal),
        zcodeCheckpoints: normalizeZcodeCheckpointList(item.zcodeCheckpoints),
        zcodeSessionUsage: normalizeZcodeSessionUsage(item.zcodeSessionUsage),
        zcodeStateRefreshedAt: normalizeIsoTimestamp(item.zcodeStateRefreshedAt),
        controlCommand: storedControlCommand,
        forkedFromTaskId: normalizeSingleLine(item.forkedFromTaskId || '', 120),
        forkedFromSessionId: normalizeSingleLine(item.forkedFromSessionId || '', 120),
        lastRewindAt: normalizeIsoTimestamp(item.lastRewindAt),
        lastForkAt: normalizeIsoTimestamp(item.lastForkAt),
        title: normalizeSingleLine(item.title || 'Agent 会话', 80),
        titleCustom: item.titleCustom === true,
        imported: importedTask,
        importedFrom: importedTask ? normalizeAgentImportSource(item) : undefined,
        // 恢复历史任务时保留真实供应商（未知值回退 opencode），不能把 zcode 记录改写成 opencode
        providerId: normalizeProviderId(item.providerId),
        providerLabel: PROVIDER_DEFINITIONS[normalizeProviderId(item.providerId)]?.label || PROVIDER_DEFINITIONS.opencode.label,
        workspaceId: workspace.id,
        workspaceLabel: workspace.label,
        workspacePath: worktree?.directory || workspace.path || String(item.workspacePath || ''),
        workspaceMissing,
        projectInstructions: workspaceMissing ? '' : getWorkspaceInstructions(workspace.id),
        worktree,
        agent,
        mode: normalizeMode(item.mode),
        model,
        modelProviderId,
        variant,
        customApi,
        archived: item.archived === true,
        pinned: item.pinned === true,
        allowNetwork: item.allowNetwork === true,
        allowAllDirectories: item.allowAllDirectories === true,
        allowTerminal: item.allowTerminal === true,
        pendingPermissions: [],
        pendingQuestions: [],
        currentAttachments: storedCurrentAttachments,
        promptAttachments: storedPromptAttachments,
        attachmentsStored,
        attachmentsLoadFailed: item.attachmentsLoadFailed === true || inlineAttachmentsError !== null,
        attachmentsCorrupt: item.attachmentsCorrupt === true,
        // 旧版内嵌附件数组视为已加载并标记脏，下一次持久化迁移到附件分片；
        // 新版只存标志时保持懒加载，等重试/续跑前再读。
        attachmentsLoaded: !attachmentsStored || hasInlineAttachments,
        attachmentsDirty: inlineAttachmentsError === null && hasInlineAttachments
          && (storedPromptAttachments.length > 0 || storedCurrentAttachments.length > 0),
        // 旧记录没有该字段时按状态推断；显式 false（例如带 currentAttachments
        // 的导入任务）必须被尊重，否则重启后附件会被误丢弃。
        attachmentsCurrentDropped: item.attachmentsCurrentDropped === true
          || (item.attachmentsCurrentDropped !== false && !wasPending),
        promotedFollowUp: (wasPending || wasRunning) ? normalizeFollowUpBinding(item.promotedFollowUp) : null,
        followUpAttachmentBinding: normalizeFollowUpBinding(item.followUpAttachmentBinding || item.promotedFollowUp),
        prompt: normalizePrompt(item.prompt),
        currentPrompt: normalizePrompt(item.prompt),
        promptPreview: normalizeSingleLine(item.promptPreview || item.prompt, 180),
         turnCount: Math.max(0, Number(item.turnCount || 0)),
         messages: loadedMessages,
         messagesLoaded: Array.isArray(item.messages),
         messagesStored,
         messagesSignature: String(item.messagesSignature || ''),
         messageCount: Math.max(0, Number(item.messageCount ?? loadedMessages.length)),
         messagesWindowStart: Math.max(0, Number(item.messageCount ?? loadedMessages.length) - loadedMessages.length),
         // 旧版主文件内嵌 messages 属于待迁移的新数据：分片损坏时也要保留下来再重建
         messagesDirty: Array.isArray(item.messages),
         followUpCount: Math.max(0, Number(item.followUpCount || 0)),
         toolCallCount: Math.max(0, Number(item.toolCallCount || 0)),
         followUps: normalizeAgentFollowUps(item.pendingFollowUps),
         followUpDelivery: normalizeAgentDelivery(item.followUpDelivery),
         followUpRevision: 0,
         followUpClosing: false,
         openCodePromptAdmitted: false,
         writeConfirmed: item.writeConfirmed === true,
        timeoutMs: clampInteger(item.timeoutMs, config.timeoutMs, 60000, config.timeoutMs),
        tokenBudget: clampInteger(item.tokenBudget, config.taskTokenBudget, 0, 100000000),
        costBudget: clampNumber(item.costBudget, config.taskCostBudget, 0, 1000000),
        budgetExceeded: item.budgetExceeded === true,
        status: workspaceMissing ? 'error' : (controlCommandLost ? 'interrupted' : (wasPending ? 'pending' : (interrupted ? 'interrupted' : String(item.status || 'success')))),
        stage: workspaceMissing ? 'workspace_missing' : (controlCommandLost ? 'control_command_lost' : (interrupted ? 'interrupted' : String(item.stage || ''))),
        queuedAt: workspaceMissing || controlCommandLost ? '' : (wasPending ? (item.queuedAt || item.updatedAt || item.createdAt || new Date().toISOString()) : ''),
        queuePosition: 0,
        resumeCount: Math.max(0, Number(item.resumeCount || 0)),
        priority: normalizeAgentPriority(item.priority),
        retryCount: Math.max(0, Number(item.retryCount || 0)),
        todo: normalizeTodoItems(item.todo),
        workflowRuns: normalizeZcodeWorkflowRuns(item.workflowRuns),
        createdAt: item.createdAt || new Date().toISOString(),
        startedAt: item.startedAt || '',
        finishedAt: workspaceMissing || restoredInterrupted ? new Date().toISOString() : (item.finishedAt || ''),
        updatedAt: workspaceMissing || restoredInterrupted ? new Date().toISOString() : (item.updatedAt || item.createdAt || new Date().toISOString()),
        outputText: '',
        stderrText: redactAgentText(item.stderrText || ''),
        appServerCloseFailed: item.appServerCloseFailed === true,
        appServerStateRetained: typeof item.appServerStateRetained === 'boolean' ? item.appServerStateRetained : undefined,
        ...(item.appServerCloseErrorCode
          ? { _appServerCloseErrorCode: normalizeSingleLine(item.appServerCloseErrorCode, 120) }
          : {}),
        // 重启时被本地标记为中断/工作区缺失/命令丢失的任务，错误码属于新终态，不能沿用旧值
        errorCode: workspaceMissing || controlCommandLost || interrupted
          ? ''
          : normalizeSingleLine(item.errorCode || '', 120),
        error: workspaceMissing
          ? `原工作目录“${workspace.label}”不存在或已从项目列表移除，已停止自动执行；请重新选择工作区后再继续${workspaceMissingError?.message ? `（${workspaceMissingError.message}）` : ''}`
          : (controlCommandLost
            ? '控制台重启时发现排队中的 ZCode 会话操作缺少可恢复命令，本任务已中断；请重新发起该操作。'
            : (interrupted ? '控制台重启时本轮任务仍在执行，已标记为中断，可从当前会话继续' : redactAgentText(item.error || ''))),
        upstreamError: redactAgentText(item.upstreamError || '').slice(0, 2000),
        upstreamErrorDetail: redactAgentText(item.upstreamErrorDetail || '').slice(-8000),
        events: Array.isArray(item.events) ? item.events.slice(-AGENT_EVENT_LIMIT) : [],
        command: Array.isArray(item.command) ? item.command : [],
        cancelRequested: false,
        canceled: item.canceled === true,
        timedOut: item.timedOut === true,
        workspaceChanged: item.workspaceChanged === true,
        gitCheckAvailable: item.gitCheckAvailable === true,
        gitCleanBefore: item.gitCleanBefore === true,
        gitSnapshotBranch: normalizeSingleLine(item.gitSnapshotBranch || '', 160),
        gitSnapshotCommit: /^[0-9a-f]{40}$/.test(String(item.gitSnapshotCommit || '')) ? String(item.gitSnapshotCommit) : '',
        gitBaseline: serializeGitBaseline(item.gitBaseline),
        changedFiles: Array.isArray(item.changedFiles) ? item.changedFiles.slice(0, 300) : [],
        filesChanged: Array.isArray(item.filesChanged) ? item.filesChanged.slice(0, 300) : [],
        diffStat: redactAgentText(item.diffStat || ''),
        diffText: redactAgentText(item.diffText || ''),
        usage: restoredUsage,
        _usageReported: restoredUsageReported,
        _usageReportedMessageIds: new Set(restoredUsageMessageIds),
        contextUsage: Math.max(0, Number(item.contextUsage || 0)),
        contextLimit: Math.max(0, Number(item.contextLimit || 0)),
        lastCompactedAt: item.lastCompactedAt || '',
      };
      task._loadMessages = () => ensureTaskMessagesLoaded(task);
      if (inlineAttachmentsError) {
        addTaskEvent(task, 'error', `旧版内联附件格式无效（${inlineAttachmentsError.message}），已阻止按纯文本重试`);
      }
      if (task.attachmentsDirty) needsAttachmentMigration = true;
      if (wasPending && !controlCommandLost && !strict) addTaskEvent(task, 'info', '控制台重启后已恢复到任务队列');
      if (controlCommandLost) controlCommandLostPersistNeeded = true;
      if (task.followUps.length) ensureTaskMessagesLoaded(task);
      if (recoverStaleAdmittingFollowUps(task)) followUpCleanupNeeded = true;
      if (reconcileRestoredFollowUps(task)) followUpCleanupNeeded = true;
      if (task.status === 'pending' && restoreQueuedFollowUpAttachments(task)) followUpCleanupNeeded = true;
      if (workspaceMissing && !restoredInterrupted
        && failQueuedFollowUps(task, '原工作目录不可用，排队消息未发送')) followUpCleanupNeeded = true;
      if (task.status !== 'pending' && task.promotedFollowUp) {
        settlePromotedFollowUp(task, 'error', '控制台重启后未恢复排队消息的执行');
        followUpCleanupNeeded = true;
      }
      if (restoredInterrupted) {
        addTaskEvent(task, 'warn', task.error);
        // 控制台重启时进程已不在，遗留的 running 工作流按 canceled 收口
        task.workflowRuns = task.workflowRuns.map(run => (
          run?.status === 'running'
            ? { ...run, status: 'canceled', settledAt: task.finishedAt || new Date().toISOString() }
            : run
        ));
        // 重启中断后不会再自动续跑，未发送的排队跟进必须明确收口。
        if (strict) delete task.controlCommand;
        if (failQueuedFollowUps(task, controlCommandLost
          ? '控制台重启时控制命令丢失，排队消息未发送'
          : '控制台重启时任务中断，排队消息未发送')) {
          if (strict) task.messagesDirty = true;
          followUpCleanupNeeded = true;
        }
      }
      tasks.set(task.id, task);
    }
    refreshQueuePositions();
    // 思考回声表自愈：从历史消息重新识别回声模型（内存表随重启丢失）
    reseedReasoningEchoModels([...tasks.values()], isReasoningEchoSuspected, markReasoningEcho);
    // 旧版主文件内嵌 messages：启动后迁移到任务分片，并把主文件瘦身为元数据。
    if (needsMessageMigration || needsAttachmentMigration || followUpCleanupNeeded
      || controlCommandLostPersistNeeded || legacyImportUpgradeNeeded) persistTasks();
    return { storeReadable, referencedTaskIds, canSweepOrphanShards };
  }

  // 跨分片跟进事务可能留下半提交附件/消息，必须先于索引读取和整库恢复重放。
  // 日志损坏或回滚失败时进入只读维护态，不加载任务、不调度，也不自动执行恢复。
  let rolledBackRestore = false;
  try {
    recoverFollowUpRollbackJournal();
  } catch (error) {
    recoveryRequired = true;
    recoveryError = `启动回滚失败：${normalizeSingleLine(error?.message || String(error), 300)}`;
    logger.warn?.(`[agent-workbench] ${recoveryError}；已进入只读维护态`);
  }
  if (!recoveryRequired) {
    // 进程崩溃/强杀不会走任务 finally：恢复任务前再同步清掉可能残留的明文 provider_config。
    // 此时尚未调度任何任务，不会误删正在运行任务的配置。
    try {
      const scrubbed = scrubZcodeTaskProviderConfigs(zcodeStateRootOptions());
      if (scrubbed.removed.length) {
        logger.info?.(`[agent-workbench] 已清理 ${scrubbed.removed.length} 个崩溃残留的 ZCode 明文 provider 配置`);
      }
      if (scrubbed.failed.length) {
        logger.warn?.(`[agent-workbench] ${scrubbed.failed.length} 个 ZCode 明文 provider 配置清理失败（可能被占用）`);
      }
    } catch (error) {
      logger.warn?.(`[agent-workbench] ZCode 明文 provider 配置启动清扫异常：${error.message}`);
    }
    try {
      rolledBackRestore = restoreStorage.recover();
    } catch (error) {
      recoveryRequired = true;
      recoveryError = `启动回滚失败：${normalizeSingleLine(error?.message || String(error), 300)}`;
      logger.warn?.(`[agent-workbench] ${recoveryError}；已进入只读维护态`);
    }
  }
  if (!recoveryRequired) {
    loadReasoningEchoModels();
    const restoreInfo = restoreTasks();
    if (rolledBackRestore && parkRestoredTasks(new Date().toISOString())) flushPendingTaskStore({ force: true });
    // 启动后清理无任务引用的消息/附件分片（删除记录/超出保留窗口后遗留）。
    // 仅在索引存在且至少有一条任务记录、未进入恢复失败维护态时执行，且只删除超过宽限期的孤儿分片。
    if (restoreInfo?.canSweepOrphanShards === true) sweepOrphanTaskShards(restoreInfo.referencedTaskIds);
    sweepStaleTaskStoreTempFiles();
  }

  // 启动清理：回收 ZCode 孤儿状态目录（未被任何任务引用且超 7 天）。延后执行不拖慢启动；
  // 仍被任务记录引用的目录保留（旧任务还能续接），删除失败只记日志
  let startupSweep = null;
  let startupSweepTimer = null;
  // 测试可禁用 30s 启动清扫：临时工作区不需要（也不应）执行 Git 分支/ZCode 目录回收
  if (options.disableStartupSweep !== true) {
    startupSweepTimer = setTimeout(() => {
      // 恢复/快照期间清理会按旧任务集合删除状态目录和 Git 分支：维护期间必须跳过
      if (backupMaintenance || recoveryRequired || shuttingDown) return;
      const keepTaskIds = new Set(Array.from(tasks.values()).map(task => task.zcodeTaskId).filter(Boolean));
      const stateSweep = cleanupZcodeStateDirs({ ...zcodeStateRootOptions(), keepTaskIds })
        .then(cleaned => {
          if (cleaned.removed.length) logger.info?.(`[agent-workbench] 已清理 ${cleaned.removed.length} 个 ZCode 孤儿状态目录`);
          if (cleaned.failed.length) logger.warn?.(`[agent-workbench] ${cleaned.failed.length} 个 ZCode 状态目录清理失败（可能被占用）`);
        })
        .catch(error => logger.warn?.(`[agent-workbench] ZCode 状态目录清理异常：${error.message}`));
      // 回收孤儿 Git 快照分支：agent-snapshot/<taskId> 对应的任务已不在记录中（被清理/删除）时删除分支
      const sweepSnapshotBranches = async workspacePath => {
        const list = await runCapturedProcess('git', ['branch', '--list', 'agent-snapshot/*', '--format=%(refname:short)'], {
          cwd: workspacePath,
          timeoutMs: 10000,
          outputLimit: 20000,
        }).catch(() => null);
        if (!list || list.code !== 0) return 0;
        let removed = 0;
        for (const raw of String(list.stdout || '').split('\n')) {
          const branch = raw.trim();
          const taskId = branch.replace(/^agent-snapshot\//, '');
          if (!taskId || tasks.has(taskId)) continue;
          const del = await runCapturedProcess('git', ['branch', '-D', branch], {
            cwd: workspacePath,
            timeoutMs: 10000,
            outputLimit: 2000,
          }).catch(() => null);
          if (del && del.code === 0) removed += 1;
        }
        return removed;
      };
      const snapshotSweep = (async () => {
        try {
          for (const workspace of getAgentWorkspaceOptions(currentWorkspaceOptions())) {
            if (shuttingDown || backupMaintenance || recoveryRequired) break;
            const removed = await sweepSnapshotBranches(workspace.path).catch(() => 0);
            if (removed) logger.info?.(`[agent-workbench] 已回收 ${removed} 个孤儿 Git 快照分支（${workspace.label}）`);
            // 分支回收期间可能已开始恢复：后续工作区不能再按旧任务集合删除分支
            if (shuttingDown || backupMaintenance || recoveryRequired) break;
          }
        } catch (error) {
          logger.warn?.(`[agent-workbench] Git 快照分支回收异常：${error.message}`);
        }
      })();
      startupSweep = Promise.allSettled([stateSweep, snapshotSweep]).finally(() => { startupSweep = null; });
    }, 30_000);
    startupSweepTimer.unref?.();
  }

  function collectTasks(options = {}) {
    const activeOnly = options.activeOnly === true;
    const query = normalizeSingleLine(options.query || '', 200).toLowerCase();
    const status = normalizeSingleLine(options.status || '', 40).toLowerCase();
    const provider = ['opencode', 'zcode'].includes(String(options.provider || '').toLowerCase())
      ? String(options.provider).toLowerCase()
      : '';
    const workspaceFilter = normalizeSingleLine(options.workspace || '', 60);
    const includeArchived = options.includeArchived === true;
    // 搜索会按需加载消息分片：限制单次查询扫描的任务数，元数据命中的任务不消耗配额。
    // 同一查询的后续刷新复用同一预算对象，不能每 10s 又拿到全新名额。
    const scanBudget = options.messageScanBudget && typeof options.messageScanBudget === 'object'
      ? options.messageScanBudget
      : { remaining: query ? AGENT_SEARCH_MESSAGE_SCAN_LIMIT : 0, scanned: 0, limited: false };
    // 搜索预算优先扫最近更新的会话，避免先扫描最老的 120 个分片而漏掉最近的正文匹配
    const sourceTasks = Array.from(tasks.values())
      .sort((left, right) => String(right.updatedAt || right.createdAt || '')
        .localeCompare(String(left.updatedAt || left.createdAt || '')));
    return sourceTasks
      .filter(task => includeArchived || task.archived !== true)
      .filter(task => !status || task.status === status)
      .filter(task => !provider || task.providerId === provider)
      .filter(task => !workspaceFilter || task.workspaceId === workspaceFilter)
      .filter(task => {
        if (!query) return true;
        const metaText = `${task.title || ''} ${task.prompt || ''} ${task.workspaceLabel || ''} ${task.model || ''}`.toLowerCase();
        if (metaText.includes(query)) return true;
        const matchesLoadedMessages = () => ensureTaskMessagesLoaded(task).some(message => (
          `${message?.content || ''} ${message?.reasoning || ''} ${message?.error || ''}`.toLowerCase().includes(query)
        ));
        // 已加载的任务不再消耗扫描预算：分页 total 复用同一批已加载分片，
        // 避免统计结果比实际列表少。
        if (task.messagesLoaded !== false) return matchesLoadedMessages();
        if (scanBudget.remaining <= 0) {
          scanBudget.limited = true;
          return false;
        }
        scanBudget.remaining -= 1;
        scanBudget.scanned = Math.max(0, Number(scanBudget.scanned || 0)) + 1;
        return matchesLoadedMessages();
      })
      .filter(task => !activeOnly || task.status === 'pending' || task.status === 'running')
      .sort((left, right) => Number(right.pinned === true) - Number(left.pinned === true)
        || String(right.updatedAt || right.createdAt || '').localeCompare(String(left.updatedAt || left.createdAt || '')));
  }

  function listTasks(options = {}) {
    const limit = clampInteger(options.limit, AGENT_TASK_LIST_DEFAULT, 1, getTaskListLimitMax());
    const all = collectTasks(options);
    const sorted = all.slice(0, limit);
    const requestedTaskId = String(options.taskId || '').trim();
    // 选中的会话可能因分页/搜索/归档过滤落在结果之外：直接从任务表补进结果，
    // 避免前端在筛选条件下静默把打开中的会话切回列表首项。
    const requestedTask = requestedTaskId
      ? (all.find(task => task.id === requestedTaskId) || tasks.get(requestedTaskId) || null)
      : null;
    if (requestedTask && !sorted.includes(requestedTask)) sorted.push(requestedTask);
    const detailedTaskId = requestedTask ? requestedTask.id : sorted[0]?.id || '';
    const items = sorted.map(task => {
      const selected = task.id === detailedTaskId;
      return serializeTaskForClient(task, { includeMessages: selected, includeDetails: selected });
    });
    if (options.withMeta !== true) return items;
    // 选中的会话可能被追加在 limit 之外，不能用 items.length 和 total 比较；
    // 只统计真正属于匹配集合的已展示行，避免恰好 limit+1 时误报“没有更多”。
    const matchingIds = new Set(all.map(task => task.id));
    const displayedMatching = sorted.reduce((sum, task) => sum + (matchingIds.has(task.id) ? 1 : 0), 0);
    return {
      items,
      total: all.length,
      hasMore: all.length > displayedMatching,
    };
  }

  function buildUsageStats() {
    assertReadEntryAvailable();
    activeAgentPricing = getPricingConfig({ coreConfig: ConfigControl?.get?.('coreConfig') || {} });
    const allTasks = Array.from(tasks.values());
    const usage = allTasks.reduce((sum, task) => {
      const cost = estimateAgentUsageCost(task);
      return {
        input: sum.input + Number(task.usage?.input || 0),
        output: sum.output + Number(task.usage?.output || 0),
        total: sum.total + Number(task.usage?.total || 0),
        cost: sum.cost + Number(cost?.total || 0),
        currency: cost?.currency || sum.currency,
      };
    }, { input: 0, output: 0, total: 0, cost: 0, currency: '' });
    return {
      taskCount: allTasks.length,
      activeTaskCount: allTasks.filter(task => ['pending', 'running'].includes(task.status)).length,
      completedTaskCount: allTasks.filter(task => task.status === 'success').length,
      failedTaskCount: allTasks.filter(task => task.status === 'error').length,
      archivedTaskCount: allTasks.filter(task => task.archived === true).length,
      turnCount: allTasks.reduce((sum, task) => sum + Number(task.turnCount || 0), 0),
      toolCallCount: allTasks.reduce((sum, task) => sum + Math.max(
        // 懒加载只装了最近 40 条：已持久化的全量工具调用数不能被窗口值盖小
        Math.max(0, Number(task.toolCallCount || 0)),
        task.messagesLoaded === false
          ? 0
          : (Array.isArray(task.messages)
            ? task.messages.reduce((inner, message) => inner + (Array.isArray(message.tools) ? message.tools.length : 0), 0)
            : 0),
      ), 0),
      changedFileCount: allTasks.reduce((sum, task) => sum + (Array.isArray(task.changedFiles) ? task.changedFiles.length : 0), 0),
      elapsedMs: allTasks.reduce((sum, task) => sum + getTaskElapsedMs(task), 0),
      usage,
    };
  }

  function archiveTask(taskId = '', archived = true) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    assertSessionCommandIdle(task);
    assertTaskNotCompacting(task, '会话正在压缩上下文，暂时不能归档');
    if (task.status === 'running' || task.status === 'pending') throw createHttpError(409, '执行中的会话不能归档', 'AGENT_SESSION_BUSY');
    task.archived = archived === true;
    task.updatedAt = new Date().toISOString();
    addTaskEvent(task, 'info', task.archived ? '会话已归档' : '会话已恢复到会话列表');
    persistTasks();
    emitWorkbenchUpdate('task', { task: serializeTaskForClient(task, { includeMessages: true }) });
    return { task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  function setTaskPinned(taskId = '', pinned = true) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    const next = pinned !== false;
    if (task.pinned === next) return { task: serializeTaskForClient(task, { includeMessages: true }), unchanged: true };
    task.pinned = next;
    addTaskEvent(task, 'info', next ? '会话已置顶' : '会话已取消置顶');
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return { task: serializeTaskForClient(task, { includeMessages: true }), unchanged: false };
  }

  // 排队优先级：只对 pending 任务生效，调整后重新计算队列位置并立即触发调度
  function setTaskPriority(taskId = '', priority = '') {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    if (task.status !== 'pending') {
      throw createHttpError(409, '只有排队中的会话可以调整优先级', 'AGENT_TASK_NOT_PENDING');
    }
    const nextPriority = normalizeAgentPriority(priority);
    if (task.priority === nextPriority) {
      return { task: serializeTaskForClient(task, { includeMessages: true }), unchanged: true };
    }
    const labels = { high: '高', normal: '普通', low: '低' };
    task.priority = nextPriority;
    task.updatedAt = new Date().toISOString();
    addTaskEvent(task, 'info', `排队优先级已调整为「${labels[nextPriority]}」`);
    refreshQueuePositions();
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    scheduleTaskDispatch();
    return { task: serializeTaskForClient(task, { includeMessages: true }), unchanged: false };
  }

  // 停止所有排队/运行中的会话：用于一键清空队列和中断并发任务
  async function stopAllTasks(options = {}) {
    if (options.confirmed !== true) {
      throw createHttpError(428, '停止全部任务需要确认', 'AGENT_STOP_ALL_CONFIRMATION_REQUIRED');
    }
    const active = Array.from(tasks.values()).filter(task => task.status === 'pending' || task.status === 'running');
    const canceled = [];
    const failed = [];
    for (const task of active) {
      try {
        await cancelTask(task.id);
        canceled.push(task.id);
      } catch (error) {
        failed.push({ id: task.id, reason: normalizeSingleLine(error?.message || '取消失败', 120) });
      }
    }
    return { success: true, canceled, failed };
  }

  // 批量管理：归档/取消归档/删除多会话。执行中的会话会被跳过并回报原因
  async function batchManageTasks(options = {}) {
    const action = String(options.action || '').trim().toLowerCase();
    if (!['archive', 'unarchive', 'delete'].includes(action)) {
      throw createHttpError(400, '不支持的批量操作', 'AGENT_BATCH_ACTION_INVALID');
    }
    if (action === 'delete' && options.confirmed !== true) {
      throw createHttpError(428, '批量删除会话需要确认', 'AGENT_BATCH_DELETE_CONFIRMATION_REQUIRED');
    }
    const requested = Array.isArray(options.taskIds) ? options.taskIds : [];
    const ids = [...new Set(requested.map(id => String(id || '').trim()).filter(Boolean))].slice(0, 200);
    if (!ids.length) throw createHttpError(400, '请选择要操作的会话', 'AGENT_BATCH_IDS_REQUIRED');
    const done = [];
    const skipped = [];
    const deletedTasks = [];
    // 共享 zcodeTaskId 的分叉兄弟可能只有一个带关闭失败标记：删除前按状态目录汇总保护，
    // 只要同组任一任务仍在保留状态目录，所有同组任务都只删记录、不删目录。
    const retainedStateTaskIds = new Set();
    const collectRetainedState = task => {
      if (action !== 'delete' || !task || task.providerId !== 'zcode' || !task.zcodeTaskId) return;
      if (isAppServerStateRetained(task)) retainedStateTaskIds.add(String(task.zcodeTaskId));
    };
    if (action === 'delete') for (const task of tasks.values()) collectRetainedState(task);
    for (const taskId of ids) {
      const task = tasks.get(taskId);
      if (!task) {
        skipped.push({ id: taskId, reason: '会话不存在' });
        continue;
      }
      if (task.sessionCommandInFlight === true) {
        skipped.push({ id: taskId, reason: '会话正在执行 Command，已跳过' });
        continue;
      }
      if (task.compacting === true) {
        skipped.push({ id: taskId, reason: '会话正在压缩上下文，已跳过' });
        continue;
      }
      if (action === 'delete' && isAppServerStateRetained(task) && options.force !== true) {
        skipped.push({ id: taskId, reason: 'ZCode app-server 未确认关闭，需确认旧进程退出后使用 force 删除' });
        continue;
      }
      if (task.status === 'running' || task.status === 'pending') {
        skipped.push({ id: taskId, reason: '执行中的会话已跳过' });
        continue;
      }
      try {
        if (action === 'archive' || action === 'unarchive') {
          archiveTask(taskId, action === 'archive');
        } else {
          await withSessionDeletion(task, async () => {
            const deleteSnapshot = snapshotTaskCreationState(task);
            if (task.opencodeSessionId) {
              // 与单条删除一致：DELETE /session/{id}，directory 由 requestDirectoryOpenCode 附加
              await invokeTaskOpenCode(task, `/session/${encodeURIComponent(task.opencodeSessionId)}`, { method: 'DELETE', timeoutMs: 8000 })
                .catch(error => {
                  logger.warn?.(`[agent-workbench] 批量删除时清理 OpenCode 会话失败，仍删除本地记录: ${error.message}`);
                });
            }
            assertTaskCreationTargetValid(deleteSnapshot, '删除会话');
            collectRetainedState(task);
            tasks.delete(task.id);
            clearTaskFollowUpRetry(task);
            if (task._deletedMessageIds instanceof Set) task._deletedMessageIds.clear();
            deletedTasks.push({ task });
            emitWorkbenchUpdate('task_removed', { taskId: task.id });
          });
        }
        done.push(taskId);
      } catch (error) {
        skipped.push({ id: taskId, reason: normalizeSingleLine(error?.message || '操作失败', 120) });
      }
    }
    if (deletedTasks.length) {
      // 先把删除后的索引同步落盘，成功后再回收消息/附件分片与 ZCode 状态目录
      const indexPersisted = persistTaskIndexBeforeShardRemoval('批量删除会话');
      if (indexPersisted) {
        for (const { task } of deletedTasks) {
          const stateTaskId = String(task.zcodeTaskId || '');
          // 同组任一任务保留状态目录，或删除后仍有同目录任务存在，都不能回收共享目录
          const sharedWithRetained = stateTaskId
            && Array.from(tasks.values()).some(other => other.id !== task.id && other.zcodeTaskId === stateTaskId);
          if (stateTaskId && (retainedStateTaskIds.has(stateTaskId) || sharedWithRetained)) {
            logger.warn?.(`[agent-workbench] 任务 ${task.id} 的 ZCode 状态目录仍被同组任务保留/引用，已保留状态目录`);
          } else {
            cleanupTaskZcodeState(task);
          }
          deleteTaskMessageStore(task.id);
        }
      } else {
        persistTasks();
      }
    } else if (done.length) {
      persistTasks();
    }
    pruneTasks();
    return { action, done, skipped };
  }

  function exportTask(taskId = '') {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    // 导出文件必须是自包含的：懒加载任务不能只导出 attachmentsStored 标志，
    // 否则导入后会静默丢掉全部附件。
    ensureTaskAttachmentsLoaded(task);
    assertTaskAttachmentsAvailable(task);
    const allMessages = readAllTaskMessages(task).map(serializeAgentMessage);
    const exported = serializeTask(task, { includeMessages: false, includeSecrets: true, omitAttachments: false });
    // 导出内容直接携带附件 data URL，不再引用外部附件分片；导入端也只按内联
    // 数组恢复，标记为 false 可避免消费者误以为还需要读取分片。
    exported.attachmentsStored = false;
    // 导出接口复用完整序列化，但不把内部关闭错误码暴露给下载文件。
    delete exported.appServerCloseErrorCode;
    const result = {
      format: 'crystelf-agent-session',
      version: 2,
      exportedAt: new Date().toISOString(),
      omittedMessageCount: allMessages.length,
      task: { ...exported, messages: [], messageCount: 0 },
    };
    // 预留外层 success、计数和分隔符的空间，导出的 JSON 仍可经原有入口导入。
    let bytes = Buffer.byteLength(JSON.stringify(result)) + 128;
    if (bytes > WEB_CONSOLE_REQUEST_BODY_MAX_BYTES) {
      throw createHttpError(413, '会话附件和元数据超过导入上限，无法生成可重新导入的文件', 'AGENT_EXPORT_TOO_LARGE');
    }
    for (let index = allMessages.length - 1; index >= 0; index -= 1) {
      bytes += Buffer.byteLength(JSON.stringify(allMessages[index])) + 1;
      if (bytes > WEB_CONSOLE_REQUEST_BODY_MAX_BYTES) break;
      result.task.messages.push(allMessages[index]);
    }
    result.task.messages.reverse();
    result.task.messageCount = result.task.messages.length;
    result.omittedMessageCount -= result.task.messageCount;
    return result;
  }

  function importTask(payload = {}) {
    const source = payload.task && typeof payload.task === 'object' ? payload.task : payload;
    // 导入来源的任务 id 只用于校验：历史导出可能来自其他系统，保留设备名（CON/NUL/COM1…）
    // 或非法字符时直接 400，而不是静默生成新 id 后让分片写到 Windows 设备路径。
    const sourceTaskId = String(source.id || '').trim();
    if (sourceTaskId && !isSafeTaskStoreId(sourceTaskId)) {
      throw createHttpError(400, '导入会话的任务 ID 使用了系统保留名称或非法字符，无法安全保存', 'AGENT_TASK_ID_UNSAFE');
    }
    const workspace = resolveAgentWorkspace(source.workspaceId, currentWorkspaceOptions());
    const createdAt = new Date().toISOString();
    const providerId = ['opencode', 'zcode'].includes(String(source.providerId || '').toLowerCase())
      ? String(source.providerId).toLowerCase()
      : 'opencode';
    let promptAttachments = [];
    let currentAttachments = [];
    try {
      const parseImportedAttachments = (value, label) => {
        if (value !== undefined && !Array.isArray(value)) {
          throw new Error(`${label} 不是数组`);
        }
        if (Array.isArray(value) && value.length > AGENT_ATTACHMENT_LIMIT) {
          throw new Error(`${label} 超过 ${AGENT_ATTACHMENT_LIMIT} 个`);
        }
        return normalizeTaskAttachments(value || []);
      };
      promptAttachments = parseImportedAttachments(source.promptAttachments, 'promptAttachments');
      currentAttachments = parseImportedAttachments(source.currentAttachments, 'currentAttachments');
      const totalAttachmentBytes = [...promptAttachments, ...currentAttachments]
        .reduce((sum, item) => sum + Math.max(0, Number(item.size || 0)), 0);
      if (totalAttachmentBytes > AGENT_ATTACHMENT_TOTAL_BYTES_LIMIT) {
        throw new Error('附件总大小超过限制');
      }
    } catch (error) {
      // 导入来源不受信任：非法/超限附件不能静默归一成空数组，否则用户会
      // 看到“导入成功”但附件全部丢失。
      throw createHttpError(
        400,
        `导入会话的附件无效：${error?.message || error || '格式错误'}`,
        'AGENT_IMPORT_ATTACHMENTS_INVALID',
      );
    }
    const importedFrom = normalizeAgentImportSource(source);
    const importedMessages = Array.isArray(source.messages)
      ? assignMissingMessageIds(source.messages, 'import').slice(-AGENT_MESSAGE_STORE_LIMIT).map(serializeAgentMessage)
      : [];
    const task = {
      id: `agent-import-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      opencodeSessionId: '',
      zcodeSessionId: '',
      zcodeTaskId: '',
      imported: true,
      importedFrom,
      importRuntimeIsolated: true,
      title: normalizeSingleLine(source.title || '导入的 Agent 会话', 80),
      providerId, providerLabel: PROVIDER_DEFINITIONS[providerId]?.label || PROVIDER_DEFINITIONS.opencode.label,
      workspaceId: workspace.id, workspaceLabel: workspace.label, workspacePath: workspace.path,
      projectInstructions: getWorkspaceInstructions(workspace.id),
      worktree: null, agent: normalizeOpenCodeAgent(source.agent, 'plan'), mode: normalizeMode(source.mode),
      model: normalizeModel(source.model), modelProviderId: normalizeModelProviderId(source.modelProviderId),
      variant: normalizeModelVariant(source.variant),
      customApi: normalizeCustomAgentApi({}), allowNetwork: source.allowNetwork === true,
      allowAllDirectories: source.allowAllDirectories === true, allowTerminal: false,
      pendingPermissions: [], pendingQuestions: [], currentAttachments,
      promptAttachments, attachmentsStored: false, attachmentsLoaded: true,
      attachmentsDirty: promptAttachments.length > 0 || currentAttachments.length > 0,
      // 显式 false 会被 restore 尊重，保证导出的 currentAttachments 跨重启仍可恢复。
      attachmentsCurrentDropped: false,
      followUps: [], followUpCount: 0, followUpRevision: 0, followUpClosing: false,
      prompt: normalizePrompt(source.prompt), currentPrompt: '', promptPreview: normalizeSingleLine(source.promptPreview || source.prompt, 180),
      turnCount: Math.max(0, Number(source.turnCount || 0)),
      messages: importedMessages,
      messagesStored: false,
      messagesDirty: true,
      messagesWindowStart: 0,
      messageCount: importedMessages.length,
      writeConfirmed: false, timeoutMs: clampInteger(source.timeoutMs, getConfig().timeoutMs, 60000, 7200000),
      tokenBudget: clampInteger(source.tokenBudget, getConfig().taskTokenBudget, 0, 100000000),
      costBudget: clampNumber(source.costBudget, getConfig().taskCostBudget, 0, 1000000),
      budgetExceeded: false,
      status: 'success', stage: 'imported', queuedAt: '', queuePosition: 0, resumeCount: 0,
      priority: normalizeAgentPriority(source.priority), retryCount: 0, createdAt, startedAt: source.startedAt || '',
      finishedAt: source.finishedAt || createdAt, updatedAt: createdAt, outputText: redactAgentText(source.outputText || ''),
      stderrText: redactAgentText(source.stderrText || ''), error: redactAgentText(source.error || ''), events: [], command: [],
      cancelRequested: false, canceled: false, timedOut: false, workspaceChanged: false, gitCheckAvailable: false,
      gitCleanBefore: false,
      changedFiles: Array.isArray(source.changedFiles)
        ? source.changedFiles.filter(item => item && typeof item === 'object').slice(0, 300).map(item => ({ ...item }))
        : [],
      filesChanged: Array.isArray(source.filesChanged)
        ? source.filesChanged.filter(item => item && typeof item === 'object').slice(0, 300).map(item => ({ ...item }))
        : [],
      diffStat: redactAgentText(source.diffStat || ''),
      diffText: redactAgentText(source.diffText || ''),
      archived: false, pinned: source.pinned === true, usage: normalizeUsage(source.usage),
      contextUsage: Math.max(0, Number(source.contextUsage || 0)),
      contextLimit: Math.max(0, Number(source.contextLimit || 0)),
      lastCompactedAt: source.lastCompactedAt || '',
    };
    tasks.set(task.id, task);
    try {
      // 导入接口返回 201 前必须同步提交索引：只排防抖落盘会在随后强杀/崩溃时
      // 丢掉用户刚看到“导入成功”的会话。
      persistAtomicTaskCandidate(task);
      pruneTasks();
    } catch (error) {
      tasks.delete(task.id);
      const failure = createHttpError(
        503,
        `导入会话保存失败，未写入任务库：${error?.message || error}`,
        'AGENT_IMPORT_STORE_FAILED',
      );
      failure.cause = error;
      throw failure;
    }
    emitTaskUpdate(task, 'task', true);
    return serializeTaskForClient(task, { includeMessages: true });
  }

  function snapshotAgentData(targetDir) {
    assertOutsideBackupMaintenance();
    backupMaintenance = true;
    try {
      // No await between flushing the debounce and copying the five stores.
      flushPendingTaskStore();
      return copyAgentBackupSnapshot(backupStorePaths, targetDir);
    } finally {
      backupMaintenance = false;
      if (tasksStoreDirty) persistTasks();
    }
  }

  function parkRestoredTasks(now) {
    let count = 0;
    for (const task of tasks.values()) {
      if (task.status !== 'pending') continue;
      count += 1;
      task.status = 'interrupted';
      task.stage = 'restored_pending';
      task.queuedAt = '';
      task.finishedAt = now;
      task.updatedAt = now;
      task.error = '会话数据已从备份恢复；该任务在备份时处于排队状态，未自动执行，请确认后手动继续。';
      delete task.controlCommand;
      task.currentAttachments = [];
      task.attachmentsCurrentDropped = true;
      addTaskEvent(task, 'warn', task.error);
      settlePromotedFollowUp(task, 'error', '会话数据从备份恢复后任务未自动执行，排队消息未发送');
      if (failQueuedFollowUps(task, '会话数据从备份恢复后任务未自动执行，排队消息未发送')) {
        task.messagesDirty = true;
      }
    }
    return count;
  }

  let restoreInFlight = null;
  function restoreFromAgentBackup(payload = {}) {
    const operation = replaceAgentBackupStores(payload);
    if (!restoreInFlight) {
      restoreInFlight = operation;
      const clear = () => { restoreInFlight = null; };
      operation.then(clear, clear);
    }
    return operation;
  }

  async function replaceAgentBackupStores(payload) {
    assertOutsideBackupMaintenance();
    const suppliedSource = String(payload.sourceDir || '').trim();
    if (!suppliedSource) throw createHttpError(400, '备份中的 Agent 数据目录不存在', 'AGENT_BACKUP_SOURCE_MISSING');
    const sourceDir = path.resolve(suppliedSource);
    validateAgentBackup(sourceDir);
    if (fs.existsSync(path.dirname(sessionStorePath))
      && isSamePath(fs.realpathSync(sourceDir), fs.realpathSync(path.dirname(sessionStorePath)))) {
      throw createHttpError(400, '不能从当前 Agent 数据目录恢复', 'AGENT_BACKUP_SOURCE_INVALID');
    }
    const active = Array.from(tasks.values())
      .some(task => task.status === 'running' || task.status === 'pending' || task.compacting === true);
    if (active || inFlightMutations || runningTasks.size || runtimeStartupInFlight.size || startupSweep) {
      throw createHttpError(409, '仍有 Agent 任务或操作正在进行，请在工作台空闲后重试', 'AGENT_BACKUP_TASKS_ACTIVE');
    }
    // 恢复会关闭 OpenCode 运行时并清理任务状态；活动终端不能被静默杀掉。
    const runningTerminalCount = Array.from(terminals.values()).filter(terminal => terminal.status === 'running').length;
    if (runningTerminalCount > 0 || terminalReservations > 0) {
      throw createHttpError(
        409,
        `仍有 ${Math.max(runningTerminalCount, terminalReservations)} 个终端正在运行，请先关闭终端再恢复会话数据`,
        'AGENT_BACKUP_TERMINALS_ACTIVE',
      );
    }

    backupMaintenance = true;
    // 启动清扫可能还在 30s 计时中：恢复开始前取消，避免它按旧任务集合清理状态目录/Git 分支
    clearTimeout(startupSweepTimer);
    let previous;
    let safetyDir;
    let parkedPendingCount;
    const now = new Date().toISOString();
    try {
      await closeOpenCodeRuntimes();
      // Revalidate immediately before the synchronous copy, including after runtime shutdown.
      const inspected = validateAgentBackup(sourceDir);
      flushPendingTaskStore();
      safetyDir = restoreStorage.saveSafetyCopy(String(payload.safetyDir || '').trim());
      previous = {
        tasks: new Map(tasks),
        archivedJson: lastArchivedStoreJson,
        protectedPaths: [...protectedStorePaths],
        warnings: [...storageWarnings],
        echo: [...reasoningEchoModels],
      };
      restoreStorage.begin(sourceDir, inspected);
      tasks.clear();
      protectedStorePaths.clear();
      lastArchivedStoreJson = null;
      loadReasoningEchoModels({ strict: true });
      restoreTasks({ strict: true });
      parkedPendingCount = parkRestoredTasks(now);
      flushPendingTaskStore({ force: true });
      restoreStorage.commit();
    } catch (error) {
      let rollbackError = null;
      if (previous) {
        try {
          restoreStorage.rollback();
        } catch (caught) {
          rollbackError = caught;
        }
        // 无论磁盘回滚是否成功，都必须把内存快照恢复回去：
        // 否则任务表已被 tasks.clear() 清空，控制台会变成空库且所有写操作 409。
        tasks.clear();
        for (const [id, task] of previous.tasks) tasks.set(id, task);
        lastArchivedStoreJson = previous.archivedJson;
        protectedStorePaths.clear();
        for (const file of previous.protectedPaths) protectedStorePaths.add(file);
        storageWarnings.splice(0, storageWarnings.length, ...previous.warnings);
        reasoningEchoModels.clear();
        for (const key of previous.echo) reasoningEchoModels.add(key);
        echoStoreDirty = false;
        tasksStoreDirty = false;
      }
      if (rollbackError) {
        // 磁盘可能处于半恢复状态：停止后续写入（finally 也不再落盘），
        // 避免把刚恢复的旧内存快照覆盖到半恢复的分片上；两个错误都抛给调用方审计。
        recoveryRequired = true;
        recoveryError = `数据恢复回滚失败：${normalizeSingleLine(
          `${error?.message || error}；${rollbackError?.message || rollbackError}`,
          300,
        )}`;
      }
      // 无论抛错还是成功，恢复都应清空旧事件缓存；回滚失败时还要停掉剩余定时器/事件流，
      // 避免半恢复状态继续发起投递或等待重试。
      resetWorkbenchRuntimeAfterRestoreFailure({ fatal: Boolean(rollbackError) });
      if (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'Agent 数据恢复与回滚失败，已停止写入并保留恢复日志；内存任务快照已恢复',
        );
      }
      throw error;
    } finally {
      backupMaintenance = false;
      // 回滚失败时磁盘不可信，禁止在这里把旧内存快照写回半恢复的存储
      if (!recoveryRequired && tasksStoreDirty) persistTasks();
    }

    resetWorkbenchRuntimeAfterRestoreFailure();
    const previousTaskCount = previous.tasks.size;
    emitWorkbenchUpdate('reloaded', { reason: 'agent_data_restored', time: now, taskCount: tasks.size, previousTaskCount, parkedPendingCount });
    return { success: true, taskCount: tasks.size, previousTaskCount, parkedPendingCount, safetyDir, sourceDir };
  }

  // 恢复/回滚失败后清理运行时资源：事件/增量缓存一律丢弃；recoveryRequired 下
  // 磁盘不可信且禁止写入，必须停掉事件流、调度器与跟进重试定时器，避免半恢复状态继续活动。
  function resetWorkbenchRuntimeAfterRestoreFailure({ fatal = false } = {}) {
    messageSearchBudgets.clear();
    for (const pending of streamDeltaBuffers.values()) clearTimeout(pending.timer);
    streamDeltaBuffers.clear();
    for (const timer of streamTimers.values()) clearTimeout(timer);
    streamTimers.clear();
    streamEventHistory.length = 0;
    streamEventHistoryBytes = 0;
    if (!fatal) return;
    closeEventStreams();
    clearTimeout(dispatchTimer);
    dispatchTimer = null;
    for (const task of tasks.values()) {
      clearTaskFollowUpRetry(task);
      task.followUpAbort?.abort?.();
      task.followUpAbort = null;
    }
  }

  // 孤儿分片清理：任务记录已从任务库消失（删除/裁剪/历史遗留）时，其消息/附件分片无人引用。
  // 安全边界：索引不可读、恢复失败维护态、受保护存储或 24h 内新分片一律跳过，绝不误删待恢复数据。
  // 原子写崩溃后可能留下 <store>.tmp-<uuid>。启动时只清理超过 1 小时的
  // 残留，避免误删同目录下尚未完成的写入。
  function sweepStaleTaskStoreTempFiles() {
    if (recoveryRequired || shuttingDown || protectedStorePaths.size) return 0;
    const cutoff = Date.now() - 60 * 60 * 1000;
    let removed = 0;
    for (const dir of [path.dirname(sessionStorePath), messageStoreDir, attachmentStoreDir]) {
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!/\.tmp-[A-Za-z0-9-]+$/.test(name)) continue;
        const filePath = path.join(dir, name);
        try {
          const stat = fs.lstatSync(filePath);
          if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
          fs.rmSync(filePath, { force: true });
          removed += 1;
        } catch {
          // 单个临时文件清理失败不影响启动。
        }
      }
    }
    if (removed) logger.info?.(`[agent-workbench] 已清理 ${removed} 个崩溃残留的任务存储临时文件`);
    return removed;
  }

  function sweepOrphanTaskShards(referencedTaskIds) {
    if (recoveryRequired || shuttingDown || protectedStorePaths.size) return 0;
    const keep = new Set(referencedTaskIds || []);
    for (const task of tasks.values()) keep.add(task.id);
    let removed = 0;
    for (const dir of [messageStoreDir, attachmentStoreDir]) {
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        // 只处理严格命名的任务分片，不触碰 .corrupt-* / tmp / 其它杂项
        if (!/^[A-Za-z0-9_-]{1,120}\.json$/.test(name)) continue;
        const taskId = name.slice(0, -'.json'.length);
        if (keep.has(taskId)) continue;
        const filePath = path.join(dir, name);
        try {
          const stat = fs.statSync(filePath);
          if (Date.now() - stat.mtimeMs < AGENT_ORPHAN_SHARD_MIN_AGE_MS) continue;
          fs.rmSync(filePath, { force: true });
          removed += 1;
        } catch {
          // 单个分片清理失败不影响启动
        }
      }
    }
    if (removed) logger.info?.(`[agent-workbench] 已清理 ${removed} 个无任务引用的孤儿分片`);
    return removed;
  }

  function pruneTasks() {
    const retained = selectRetainedAgentTasks(Array.from(tasks.values()), getTaskStoreLimits());
    const retainedIds = new Set(retained.map(task => task.id));
    const pruned = [];
    for (const task of Array.from(tasks.values())) {
      if (retainedIds.has(task.id)) continue;
      // 压缩中与运行/排队/关闭失败一样不能从内存或索引里消失
      if (!isProtectedFromRetention(task)) {
        tasks.delete(task.id);
        clearTaskFollowUpRetry(task);
        if (task._deletedMessageIds instanceof Set) task._deletedMessageIds.clear();
        pruned.push(task);
      }
    }
    if (pruned.length) {
      // 先写索引再删分片，避免崩溃后任务从索引复活但历史已空
      const indexPersisted = persistTaskIndexBeforeShardRemoval('裁剪会话');
      if (indexPersisted) {
        for (const task of pruned) {
          cleanupTaskZcodeState(task);
          deleteTaskMessageStore(task.id);
        }
      } else {
        persistTasks();
      }
    } else {
      persistTasks();
    }
  }

  function refreshQueuePositions() {
    const queued = Array.from(tasks.values())
      .filter(task => task.status === 'pending')
      .sort((left, right) => getAgentPriorityWeight(left.priority) - getAgentPriorityWeight(right.priority)
        || String(left.queuedAt || left.createdAt || '').localeCompare(String(right.queuedAt || right.createdAt || '')));
    queued.forEach((task, index) => {
      task.queuePosition = index + 1;
    });
    for (const task of tasks.values()) {
      if (task.status !== 'pending') task.queuePosition = 0;
    }
  }

  function settlePromotedFollowUp(task, status, error = '') {
    if (!task.promotedFollowUp) return;
    const message = findTaskMessage(task, task.promotedFollowUp.messageId);
    if (message) {
      Object.assign(message, { status, error });
      task.messagesDirty = true;
    }
    delete task.promotedFollowUp;
  }

  function failQueuedTask(task, error) {
    delete task.child;
    // 本次 force 重试/恢复已结束，瞬态 bypass 不能留给下一次重试；关闭失败标记仍保留
    delete task.appServerForceBypass;
    // 兜底释放 setup 与主执行 try 之间抛错留下的运行时租约
    if (task._attachedRuntime) {
      task._attachedRuntime.activeTaskIds.delete(task.id);
      task._attachedRuntime.lastUsedAt = Date.now();
      scheduleWorkspaceRuntimeCleanup(task._attachedRuntime);
      delete task._attachedRuntime;
    }
    delete task.openCodeServer;
    task.currentAttachments = [];
    task.attachmentsDirty = true;
    task.attachmentsCurrentDropped = true;
    // 取消期间 setup/prompt 阶段的网络错误会走到调度器 catch：按取消收口，不能记成失败
    const canceled = task.cancelRequested === true || task.canceled === true;
    task.status = canceled ? 'canceled' : 'error';
    task.stage = canceled ? 'canceled' : 'error';
    task.canceled = canceled;
    task.error = canceled ? '任务已取消' : normalizeSingleLine(error?.message || String(error), 1000);
    if (!canceled && error?.code) task.errorCode = error.code;
    settlePromotedFollowUp(task, canceled ? 'canceled' : 'error', task.error);
    task.finishedAt = new Date().toISOString();
    task.updatedAt = task.finishedAt;
    addTaskEvent(task, canceled ? 'warn' : 'error', task.error);
    // 懒加载任务先合并消息分片，再追加本轮失败消息；否则 trimTaskMessages 会用分片覆盖掉新消息
    ensureTaskMessagesLoaded(task);
    task.messages = Array.isArray(task.messages) ? task.messages : [];
    task.messages.push({
      id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      role: 'assistant',
      content: '',
      createdAt: task.startedAt || task.updatedAt,
      finishedAt: task.finishedAt,
      elapsedMs: getTaskElapsedMs(task),
      mode: task.mode,
      status: canceled ? 'canceled' : 'error',
      error: task.error,
      stderrText: task.stderrText,
    });
    trimTaskMessages(task);
    if (Array.isArray(task.followUps) && task.followUps.length) {
      failQueuedFollowUps(task, `任务异常终止，排队消息未发送：${task.error}`, canceled);
    }
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    const logMessage = `[agent-workbench] 任务${canceled ? '取消' : '失败'} ${task.id}: ${error.stack || error.message}`;
    if (canceled) logger.warn?.(logMessage);
    else logger.error?.(logMessage);
  }

  function getDirectoryKey(directory = '') {
    const value = String(directory || '').trim();
    return value ? getComparablePath(resolveExistingDirectory(value) || value) : '';
  }

  function getTaskRunDirectoryKey(task = {}) {
    if (task.worktree) return getDirectoryKey(task.worktree.directory || task.workspacePath);
    try {
      return getDirectoryKey(resolveAgentWorkspace(task.workspaceId, currentWorkspaceOptions()).path);
    } catch {
      return getDirectoryKey(task.workspacePath);
    }
  }

  function reserveTaskDirectory(task, { reuseOwn = false } = {}) {
    const key = getTaskRunDirectoryKey(task);
    if (!key) return () => {};
    const current = directoryReservations.get(key);
    if (reuseOwn && current?.task === task) return () => {};
    if (current || [...tasks.values()].some(item => item !== task && (
      item.status === 'running' || item.compacting === true || item.sessionCommandInFlight === true
    ) && getTaskRunDirectoryKey(item) === key)) {
      throw createHttpError(409, '同一工作目录已有任务或会话操作在执行', 'AGENT_WORKSPACE_BUSY');
    }
    const reservation = { task };
    directoryReservations.set(key, reservation);
    return () => {
      if (directoryReservations.get(key) === reservation) {
        directoryReservations.delete(key);
        scheduleTaskDispatch();
      }
    };
  }

  function findActiveTaskInDirectory(directory = '', excludeTaskId = '') {
    const key = getDirectoryKey(directory);
    if (!key) return null;
    const owner = directoryReservations.get(key)?.task;
    if (owner && owner.id !== excludeTaskId) return owner;
    return Array.from(tasks.values()).find(task => (
      task.id !== excludeTaskId
      && (['pending', 'running'].includes(task.status) || task.compacting === true || task.sessionCommandInFlight === true)
      && getTaskRunDirectoryKey(task) === key
    )) || null;
  }

  async function dispatchTaskQueue() {
    if (backupMaintenance || recoveryRequired || shuttingDown) return;
    refreshQueuePositions();
    // 先拒绝不可执行的轮次，即使并发槽已满或共享目录当前也有任务在跑。
    for (const task of tasks.values()) {
      if (task.status !== 'pending' || !getZcodeRetainedStateBlocker(task, true)) continue;
      try {
        assertZcodeDispatchState(task);
      } catch (error) {
        failQueuedTask(task, error);
      }
    }
    const config = getConfig();
    const zcodeLimit = Math.max(1, Number(config.zcodeMaxConcurrent) || 1);
    // 「最大并发」只约束 OpenCode：ZCode 任务由「ZCode 并发」独立放行。
    // 否则 zcodeMaxConcurrent（上限 3）永远被 maxConcurrentTasks（上限 2）压制成 2，设置形同虚设。
    // OpenCode 另有运行时池上限（maxOpenCodeRuntimes）兜底，放开总闸不会让它的进程数失控。
    const openCodeLimit = Math.max(1, Number(config.maxConcurrentTasks) || 1);
    let runningOpenCodeCount = Array.from(tasks.values())
      .filter(task => task.providerId !== 'zcode' && task.status === 'running').length;
    let runningZcodeCount = Array.from(tasks.values())
      .filter(task => task.providerId === 'zcode' && (task.status === 'running' || task.compacting === true)).length;
    // 同一个工作目录只允许一个 Agent 任务写入：不同 provider/终端/Git 操作共享工作树时，
    // 并发写入会互相覆盖。不同目录仍可并发；worktree 任务按 worktree 目录单独计算。
    const runningWorkspaceDirs = new Set(
      Array.from(tasks.values())
        .filter(task => task.status === 'running' || task.compacting === true || task.sessionCommandInFlight === true)
        .map(getTaskRunDirectoryKey)
        .filter(Boolean),
    );
    for (const key of directoryReservations.keys()) runningWorkspaceDirs.add(key);
    // 两个闸门各自独立：逐个放行直到没有任务能通过任一闸门，不能再用单一计数器判断
    for (;;) {
      // 分叉会话与父会话共享 ZCode 状态目录（sqlite 会话库）；同一目录同时跑两个进程会抢锁，
      // 这里按状态目录互斥，不同目录仍可并发到 zcodeMaxConcurrent
      const runningZcodeStateIds = new Set(Array.from(tasks.values())
        .filter(task => (task.status === 'running' || task.compacting === true) && task.providerId === 'zcode' && task.zcodeTaskId)
        .map(task => task.zcodeTaskId));
      const nextTask = Array.from(tasks.values())
        .filter(task => task.status === 'pending')
        .filter(task => (task.providerId === 'zcode'
          ? runningZcodeCount < zcodeLimit
          : runningOpenCodeCount < openCodeLimit))
        .filter(task => task.compacting !== true && task.sessionCommandInFlight !== true && !sessionDeletes.has(task))
        .filter(task => !(task.providerId === 'zcode' && task.zcodeTaskId && runningZcodeStateIds.has(task.zcodeTaskId)))
        .filter(task => {
          const directoryKey = getTaskRunDirectoryKey(task);
          return !directoryKey || !runningWorkspaceDirs.has(directoryKey);
        })
        .sort((left, right) => getAgentPriorityWeight(left.priority) - getAgentPriorityWeight(right.priority)
          || String(left.queuedAt || left.createdAt || '').localeCompare(String(right.queuedAt || right.createdAt || '')))[0];
      if (!nextTask) break;
      if (nextTask.providerId === 'zcode') runningZcodeCount += 1;
      else runningOpenCodeCount += 1;
      const nextDirectoryKey = getTaskRunDirectoryKey(nextTask);
      if (nextDirectoryKey) runningWorkspaceDirs.add(nextDirectoryKey);
      const releaseDirectory = reserveTaskDirectory(nextTask);
      const execution = runTask(nextTask)
        .catch(error => failQueuedTask(nextTask, error))
        .finally(() => {
          // force 重试/恢复的瞬态 bypass 只对本次入队有效，运行结束（成功/失败/取消）即失效；
          // 关闭失败保护标记是否解除只由 app-server 真实结果决定。
          delete nextTask.appServerForceBypass;
          releaseDirectory();
          runningTasks.delete(execution);
          scheduleTaskDispatch();
        });
      runningTasks.add(execution);
    }
    refreshQueuePositions();
    persistTasks();
  }

  function scheduleTaskDispatch() {
    if (shuttingDown || backupMaintenance || recoveryRequired || dispatchTimer) return;
    dispatchTimer = setTimeout(() => {
      dispatchTimer = null;
      dispatchTaskQueue().catch(error => logger.error?.(`[agent-workbench] 任务队列调度失败: ${error.stack || error.message}`));
    }, 0);
    dispatchTimer.unref?.();
  }

  async function probeProvider(providerId, force = false) {
    const id = normalizeProviderId(providerId);
    const cached = providerProbeCache.get(id);
    const cacheTtl = cached?.value?.available === false ? PROVIDER_PROBE_FAILURE_TTL_MS : PROVIDER_PROBE_TTL_MS;
    if (!force && cached && Date.now() - cached.checkedAtMs < cacheTtl) return cached.value;
    if (id === 'zcode') {
      // ZCode 探测不跑 --version：产物是仓库内文件，存在性 + manifest + Node 版本即可判定
      const resolved = resolveBundledZcodeCommand({});
      const nodeUnsupported = Boolean(resolved) && resolved.nodeSupported === false;
      const value = {
        ...PROVIDER_DEFINITIONS.zcode,
        available: Boolean(resolved) && !nodeUnsupported,
        version: resolved?.version || '',
        source: '插件内置',
        error: !resolved
          ? 'ZCode 运行时产物不完整（缺 zcode.cjs / manifest / 供应商配置）：检查数据目录 agent-cli-runtime/zcode 与仓库 resources/zcode-runtime，或运行 node scripts/build-zcode-runtime.mjs 重新构建'
          : (nodeUnsupported ? `宿主 Node ${process.versions.node} 过低（要求 ${resolved.nodeRequirement}），请升级 Node 后重启 Yunzai` : ''),
        checkedAt: new Date().toISOString(),
      };
      providerProbeCache.set(id, { checkedAtMs: Date.now(), value });
      return value;
    }
    const usePrivateRuntime = id === 'opencode' && Boolean(resolveBundledOpenCodeCommand({ rootPath: Path.root }));
    const processEnv = buildAgentProcessEnv(process.env, {
      fallbackRoot: Path.data,
      forcePrivateRuntime: usePrivateRuntime,
    });
    const executable = resolveAgentProviderCommand(id, { env: processEnv });
    let result = await runCapturedProcess(executable.command, [...executable.baseArgs, '--version'], {
      timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
      outputLimit: 4000,
      env: processEnv,
    }).catch(error => ({ code: -1, error, stdout: '', stderr: '' }));
    const probeFailure = `${result.error?.message || ''}\n${result.stderr || ''}\n${result.stdout || ''}`;
    if (id === 'opencode' && usePrivateRuntime && result.code !== 0 && isBundledOpenCodeBootstrapError(probeFailure)) {
      const bootstrapResult = await bootstrapBundledOpenCode(processEnv);
      if (bootstrapResult?.code === 0) {
        result = await runCapturedProcess(executable.command, [...executable.baseArgs, '--version'], {
          timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
          outputLimit: 4000,
          env: processEnv,
        }).catch(error => ({ code: -1, error, stdout: '', stderr: '' }));
      } else if (bootstrapResult) {
        result.bootstrapError = normalizeSingleLine(
          bootstrapResult.error?.message || bootstrapResult.stderr || bootstrapResult.stdout || '运行文件自动补全失败',
          300,
        );
      }
    }
    const version = normalizeSingleLine(result.stdout || result.stderr, 120);
    const available = result.code === 0;
    const value = {
      ...PROVIDER_DEFINITIONS[id],
      available,
      version: available ? version : '',
      source: executable.source === 'plugin'
        ? '插件内置'
        : (executable.source === 'PATH' ? '系统 PATH' : '系统安装'),
      error: available ? '' : normalizeSingleLine(result.bootstrapError || result.error?.message || result.stderr || 'CLI 无法启动', 300),
      checkedAt: new Date().toISOString(),
    };
    providerProbeCache.set(id, { checkedAtMs: Date.now(), value });
    return value;
  }

  async function bootstrapBundledOpenCode(processEnv) {
    const existing = providerBootstrapInFlight.get('opencode');
    if (existing) return await existing;
    const bootstrap = resolveBundledOpenCodeBootstrapCommand({ rootPath: Path.root });
    if (!bootstrap) return null;
    const task = runCapturedProcess(bootstrap.command, bootstrap.args, {
      cwd: bootstrap.cwd,
      env: processEnv,
      timeoutMs: PROVIDER_BOOTSTRAP_TIMEOUT_MS,
      outputLimit: 8000,
    }).finally(() => {
      providerBootstrapInFlight.delete('opencode');
    });
    providerBootstrapInFlight.set('opencode', task);
    logger.mark?.('[agent-workbench] 检测到 OpenCode 运行文件缺失，正在自动补全。');
    return await task;
  }

  async function getProviderSnapshots(force = false) {
    return await Promise.all(Object.keys(PROVIDER_DEFINITIONS).map(id => probeProvider(id, force)));
  }

  // 插件目录相对 file-browser 根（process.cwd()）的前缀：198 上为 plugins/crystelf-plugin，cwd 即插件目录时为空串
  function toPluginFilePrefix() {
    try {
      const relative = path.relative(process.cwd(), Path.root).replace(/\\/g, '/').replace(/\/+$/, '');
      return relative === '' || relative.startsWith('..') ? '' : relative;
    } catch {
      return '';
    }
  }

  // ZCode skills / 自定义命令列表：只读扫描工作区，不调用模型；按目录缓存 30 秒
  async function listZcodeCapabilities(workspaceId = '', options = {}) {
    assertReadEntryAvailable();
    const taskId = normalizeSingleLine(options.taskId || '', 120);
    const task = taskId ? tasks.get(taskId) : null;
    const workspace = task ? null : resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    const workspacePath = task?.workspacePath || workspace?.path || '';
    if (!workspacePath) {
      throw createHttpError(404, '未找到该工作目录', 'AGENT_WORKSPACE_NOT_FOUND');
    }
    const resolvedWorkspaceId = task?.workspaceId || workspace?.id || workspaceId;
    const cacheKey = getComparablePath(workspacePath);
    const force = options.force === true;
    const cached = zcodeCapabilityCache.get(cacheKey);
    if (!force && cached && Date.now() - cached.checkedAtMs < 30000) {
      return { ...cached.value, cached: true };
    }
    if (zcodeCapabilityInflight.has(cacheKey)) return await zcodeCapabilityInflight.get(cacheKey);
    const promise = (async () => {
      try {
        const result = await listBundledZcodeCapabilities({
          workspaceDir: workspacePath,
          httpProxy: getConfig().httpProxy,
        });
        const value = {
          success: true,
          workspaceId: resolvedWorkspaceId,
          workspacePath,
          cached: false,
          ...result,
        };
        zcodeCapabilityCache.set(cacheKey, { checkedAtMs: Date.now(), value });
        // 防止长期使用后缓存目录无限增长
        if (zcodeCapabilityCache.size > 20) {
          const oldest = [...zcodeCapabilityCache.entries()].sort((left, right) => left[1].checkedAtMs - right[1].checkedAtMs)[0];
          if (oldest) zcodeCapabilityCache.delete(oldest[0]);
        }
        return value;
      } catch (error) {
        throw createHttpError(
          error.code === 'AGENT_ZCODE_RUNTIME_MISSING' || error.code === 'AGENT_ZCODE_NODE_UNSUPPORTED' ? 409 : 500,
          error.message || '读取 ZCode 技能与命令失败',
          error.code || 'AGENT_ZCODE_CAPABILITIES_FAILED',
        );
      }
    })().finally(() => {
      if (zcodeCapabilityInflight.get(cacheKey) === promise) zcodeCapabilityInflight.delete(cacheKey);
    });
    zcodeCapabilityInflight.set(cacheKey, promise);
    return await promise;
  }

  // ZCode MCP 真实握手：通过 app-server 的 mcp/list（connect 模式）启动服务器并完成
  // initialize / tools/list，返回真实连接状态与工具数；不再只看命令是否存在或 URL 是否可达。
  async function testZcodeMcpServer(payload = {}) {
    const name = normalizeSingleLine(payload?.name || 'MCP', 180);
    const config = payload?.config && typeof payload.config === 'object' ? payload.config : {};
    const type = ['stdio', 'sse', 'http'].includes(String(payload?.type || config.type || '').toLowerCase())
      ? String(payload?.type || config.type || '').toLowerCase()
      : 'stdio';
    const startedAt = Date.now();
    const selectedTask = payload?.taskId ? tasks.get(String(payload.taskId)) : null;
    const workspace = resolveAgentWorkspace(selectedTask?.workspaceId || payload?.workspaceId || '', currentWorkspaceOptions());
    const workspaceDir = selectedTask?.workspacePath || workspace.path;
    const protocolServers = buildZcodeProtocolMcpServers({ mcpServers: { [name]: { ...config, type } } });
    if (!protocolServers.length) {
      return {
        success: true,
        ok: false,
        type,
        name,
        latencyMs: Date.now() - startedAt,
        error: type === 'stdio' ? 'stdio 服务器缺少启动命令' : 'URL 必须是 http 或 https 地址',
      };
    }
    try {
      const result = await inspectBundledZcodeMcp({
        workspaceDir,
        mcpServers: { mcpServers: { [name]: { ...config, type } } },
        mode: 'connect',
        timeoutMs: 30000,
        httpProxy: getConfig().httpProxy,
        ...zcodeStateRootOptions(),
      });
      const status = result.statuses.find(item => item.name === name) || null;
      return {
        success: true,
        ok: status?.status === 'connected',
        type: status?.transport || type,
        name,
        status: status?.status || 'unknown',
        toolCount: status?.toolCount || 0,
        failureKind: status?.failureKind || '',
        authorizationUrl: status?.authorizationUrl || '',
        latencyMs: Date.now() - startedAt,
        error: status?.error || (status ? '' : 'app-server 没有返回该 MCP 服务器状态'),
      };
    } catch (error) {
      return {
        success: true,
        ok: false,
        type,
        name,
        latencyMs: Date.now() - startedAt,
        error: normalizeSingleLine(error?.message || 'MCP 握手失败', 500),
        code: error?.code || '',
      };
    }
  }

  // ZCode 运行状态：通过 app-server 查询 MCP 实时状态、工作流列表/运行历史、子 Agent 与会话投影。
  // 任务执行仍是 -p 一次性子进程；这里只做只读查询，避免把任务链路改为常驻服务。
  function resolveZcodeTaskSessionDb(task = {}) {
    if (!task?.zcodeTaskId) return '';
    return path.join(getBundledZcodeStateRoot(zcodeStateRootOptions()), 'tasks', String(task.zcodeTaskId), 'zcode-sessions.sqlite');
  }

  function resolveOpenCodeSessionDbCandidates() {
    return [
      path.join(Path.data, 'agent-cli-runtime', 'data', 'opencode', 'opencode.db'),
      process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db') : '',
      path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db'),
    ].filter(Boolean);
  }

  // 仅在返回给前端的响应副本上挂载轻量交错时间线（ZCode 服务/CLI 与 OpenCode 三后端通用），
  // 不修改 task.messages、不写入分片/索引落盘；数据库不可用时返回原数组走前端兜底渲染。
  function attachAgentTimelinesToMessages(task, messages) {
    // 时间线只是界面展示的附加字段：任何读取/归属异常都必须静默退回原 messages，
    // 绝不能影响任务查询接口与灵晶桥（QQ/微信）的 listTasks 轮询。
    try {
      if (!Array.isArray(messages) || !messages.length || !messages.some(message => message?.role === 'assistant')) {
        return messages;
      }
      if (task?.providerId === 'zcode') {
        if (!task.zcodeTaskId || !task.zcodeSessionId) return messages;
        const dbPath = resolveZcodeTaskSessionDb(task);
        if (!dbPath) return messages;
        const parts = readZcodeSessionPartsCached({ dbPath, sessionId: task.zcodeSessionId });
        if (!parts || !parts.length) return messages;
        const timelines = buildZcodeAssistantTimelines(messages, parts);
        if (!timelines.size) return messages;
        return messages.map((message, index) => (
          timelines.has(index) ? { ...message, timeline: timelines.get(index) } : message
        ));
      }
      if (task?.providerId === 'opencode') {
        if (!task.opencodeSessionId) return messages;
        const parts = readOpenCodeSessionPartsCached({
          candidatePaths: resolveOpenCodeSessionDbCandidates(),
          sessionId: task.opencodeSessionId,
        });
        if (!parts || !parts.length) return messages;
        const timelines = buildOpenCodeAssistantTimelines(messages, parts);
        if (!timelines.size) return messages;
        return messages.map((message, index) => {
          const entry = timelines.get(index);
          if (!entry) return message;
          return {
            ...message,
            timeline: entry.timeline,
            ...(entry.includesText ? { timelineIncludesText: true } : {}),
          };
        });
      }
      return messages;
    } catch {
      return messages;
    }
  }

  function serializeTaskForClient(task, options = {}) {
    const result = serializeTask(task, options);
    if (options.includeMessages === true && Array.isArray(result?.messages)) {
      const enriched = attachAgentTimelinesToMessages(task, result.messages);
      if (enriched !== result.messages) return { ...result, messages: enriched };
    }
    return result;
  }

  function isZcodeTaskBusy(task = {}) {
    return task.status === 'running' || task.status === 'pending' || task.compacting === true;
  }

  // 分叉任务与父任务共享 zcodeTaskId（同一 sqlite 状态目录）：任何同目录任务运行/排队/压缩时，
  // 读取、撤销权限或清理目录都会与它抢锁，必须按状态目录而不是单个任务判断。
  function hasBusyZcodeStateTask(task = {}, excludeTaskId = '') {
    if (!task?.zcodeTaskId) return false;
    return Array.from(tasks.values()).some(item => (
      item.id !== excludeTaskId
      && item.providerId === 'zcode'
      && item.zcodeTaskId === task.zcodeTaskId
      && isZcodeTaskBusy(item)
    ));
  }

  // session/app-server 回调的归属校验：任务对象、轮次令牌都对上，且同一 zcodeTaskId
  // 没有其他运行/排队/压缩中的兄弟任务，才允许旧连接执行 finalize 清理。
  function isZcodeTaskSessionCurrent(task = {}, roundToken = undefined) {
    if (!task || tasks.get(task.id) !== task) return false;
    if (roundToken !== undefined && task._appServerRoundToken !== roundToken) return false;
    return !hasBusyZcodeStateTask(task, task.id);
  }

  function mapZcodeInspectError(error) {
    const message = normalizeSingleLine(error?.message || '读取 ZCode 运行状态失败', 800);
    if (['AGENT_ZCODE_RUNTIME_MISSING', 'AGENT_ZCODE_NODE_UNSUPPORTED', 'AGENT_ZCODE_WORKSPACE_INVALID', 'AGENT_ZCODE_SESSION_DB_MISSING', 'AGENT_ZCODE_SESSION_ID_REQUIRED'].includes(error?.code)) {
      return createHttpError(409, message, error.code);
    }
    if (/SQLITE_BUSY|database is locked|database table is locked/i.test(message)) {
      return createHttpError(409, 'ZCode 会话库被占用（任务可能仍在运行），请等本轮结束后重试', 'AGENT_ZCODE_SESSION_DB_BUSY');
    }
    return createHttpError(500, message, error?.code || 'AGENT_ZCODE_INSPECT_FAILED');
  }

  // 与路由 isAgentWorkbenchInspectMutation 保持同一判定：inspect 里也有写分支，
  // 维护/关闭期间必须拒绝；纯读分支仍按只读入口放行。
  function isZcodeInspectMutation(payload = {}) {
    const action = String(payload?.action || 'all');
    const operation = String(payload?.operation || '');
    if (action === 'mcp') {
      // 只有空 operation + mode:'status' 是纯读取；connect（含缺省）会启动
      // app-server/MCP 进程并可能等待 OAuth，维护期间也必须按写操作拒绝。
      if (operation) return true;
      return String(payload?.mode || 'connect') !== 'status';
    }
    if (action === 'workflow') return operation === 'delete' || operation === 'move';
    if (action === 'permissions') return operation === 'revoke';
    return false;
  }

  async function inspectZcodeRuntime(payload = {}) {
    const assertInspectAvailable = () => {
      if (isZcodeInspectMutation(payload)) assertOutsideBackupMaintenance();
      else assertReadEntryAvailable();
    };
    assertInspectAvailable();
    const action = ['all', 'mcp', 'workflows', 'workflow', 'subagents', 'session', 'permissions'].includes(String(payload.action || ''))
      ? String(payload.action)
      : 'all';
    const selectedTask = payload.taskId ? tasks.get(String(payload.taskId)) : null;
    if (payload.taskId && !selectedTask) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    const workspace = resolveAgentWorkspace(selectedTask?.workspaceId || payload.workspaceId || '', currentWorkspaceOptions());
    const workspaceDir = selectedTask?.workspacePath || workspace.path;
    const config = getConfig();
    const common = {
      workspaceDir,
      httpProxy: config.httpProxy,
      timeoutMs: Math.max(5000, Math.min(60000, Number(payload.timeoutMs) || 30000)),
      // app-server 检查池/RPC 必须落在同一个 ZCode 状态根（测试可注入），
      // 否则 inspect/disconnect 会操作默认根下的另一个 pool。
      ...zcodeStateRootOptions(),
    };
    try {
      if (action === 'all') {
        const dbPath = resolveZcodeTaskSessionDb(selectedTask);
        // MCP 连接可能启动服务器并等待 OAuth，拆到独立 action，避免拖慢工作流/会话结果。
        const result = await inspectBundledZcodeOverview({
          ...common,
          sessionId: selectedTask?.zcodeSessionId || '',
          sessionDbPath: dbPath && fs.existsSync(dbPath) ? dbPath : '',
          limit: payload.limit,
          messageLimit: payload.messageLimit,
        });
        return { success: true, action, taskId: selectedTask?.id || '', ...result };
      }
      if (action === 'mcp') {
        if (payload.operation === 'disconnect') {
          if (payload.confirmed !== true) {
            throw createHttpError(428, '断开 ZCode MCP 连接需要确认', 'AGENT_ZCODE_MCP_CONFIRM_REQUIRED');
          }
          // 入口断言与真正关闭之间可能已进入维护/关闭：启动前再确认，避免关停后又拉起 app-server。
          assertInspectAvailable();
          const dbPath = resolveZcodeTaskSessionDb(selectedTask);
          const result = await disconnectZcodeAppServerPool({
            workspaceDir: common.workspaceDir,
            sessionDbPath: dbPath && fs.existsSync(dbPath) ? dbPath : '',
            ...zcodeStateRootOptions(),
          });
          return {
            success: true,
            action,
            operation: 'disconnect',
            taskId: selectedTask?.id || '',
            supported: true,
            statuses: [],
            closed: result.closed,
          };
        }
        try {
          // mcp/list 的 connect 模式会启动 app-server：真正外呼前再检查维护/关闭。
          if (isZcodeInspectMutation(payload)) assertInspectAvailable();
          const dbPath = resolveZcodeTaskSessionDb(selectedTask);
          const result = await inspectBundledZcodeMcp({
            ...common,
            sessionDbPath: dbPath && fs.existsSync(dbPath) ? dbPath : '',
            mcpServers: config.zcodeMcpServers,
            mode: payload.mode === 'status' ? 'status' : 'connect',
          });
          return { success: true, action, taskId: selectedTask?.id || '', supported: true, ...result };
        } catch (error) {
          if (error?.code !== 'AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED') throw error;
          return {
            success: true,
            action,
            taskId: selectedTask?.id || '',
            supported: false,
            mode: payload.mode === 'status' ? 'status' : 'connect',
            statuses: [],
            error: normalizeSingleLine(error.message || '当前 ZCode 运行时不支持 mcp/list', 500),
          };
        }
      }
      if (action === 'workflows') {
        const dbPath = resolveZcodeTaskSessionDb(selectedTask);
        const result = await inspectBundledZcodeWorkflows({
          ...common,
          sessionDbPath: dbPath && fs.existsSync(dbPath) ? dbPath : '',
          limit: payload.limit,
        });
        return { success: true, action, taskId: selectedTask?.id || '', ...result };
      }
      if (action === 'workflow') {
        const operation = ['get', 'delete', 'move', 'runs'].includes(String(payload.operation || ''))
          ? String(payload.operation)
          : 'get';
        if ((operation === 'delete' || operation === 'move') && payload.confirmed !== true) {
          throw createHttpError(428, '管理工作流需要确认', 'AGENT_ZCODE_WORKFLOW_CONFIRM_REQUIRED');
        }
        if (operation === 'get') {
          const result = await getBundledZcodeWorkflow({
            ...common,
            name: payload.name,
            scope: payload.scope,
          });
          return { success: true, action, operation, taskId: selectedTask?.id || '', ...result };
        }
        // delete/move 会写 ZCode 工作流目录：外呼前再确认维护/关闭状态。
        assertInspectAvailable();
        const result = await manageBundledZcodeWorkflow({
          ...common,
          action: operation,
          name: payload.name,
          scope: payload.scope,
          limit: payload.limit,
          meta: payload.meta,
        });
        return { success: true, action, operation, taskId: selectedTask?.id || '', ...result };
      }
      if (action === 'permissions') {
        if (!selectedTask?.zcodeSessionId) {
          throw createHttpError(409, '当前会话还没有 ZCode 会话 ID，先执行一轮任务后再查看权限规则', 'AGENT_ZCODE_SESSION_ID_REQUIRED');
        }
        const dbPath = resolveZcodeTaskSessionDb(selectedTask);
        if (!dbPath || !fs.existsSync(dbPath)) {
          throw createHttpError(409, 'ZCode 会话库不存在或已被清理，无法读取权限规则', 'AGENT_ZCODE_SESSION_DB_MISSING');
        }
        const operation = ['revoke'].includes(String(payload.operation || '')) ? String(payload.operation) : 'read';
        if (operation === 'revoke') {
          if (payload.confirmed !== true) {
            throw createHttpError(428, '撤销 ZCode 权限规则需要确认', 'AGENT_ZCODE_PERMISSION_CONFIRM_REQUIRED');
          }
          if (isZcodeTaskBusy(selectedTask) || hasBusyZcodeStateTask(selectedTask)) {
            throw createHttpError(409, '同一 ZCode 状态目录还有任务在运行、排队或压缩，请等它结束再撤销权限规则', 'AGENT_SESSION_BUSY');
          }
          // 撤销规则会写会话库：启动 app-server/写库前再确认维护状态。
          assertInspectAvailable();
          const result = await revokeZcodePermissionRule({
            dbPath,
            sessionId: selectedTask.zcodeSessionId,
            behavior: payload.behavior,
            toolName: payload.toolName,
            ruleContent: payload.ruleContent,
          });
          if (!result) {
            throw createHttpError(409, 'ZCode 会话库不存在，无法撤销权限规则', 'AGENT_ZCODE_SESSION_DB_MISSING');
          }
          return { success: true, action, operation, taskId: selectedTask.id, ...result };
        }
        const result = await readZcodePermissionRules({
          dbPath,
          sessionId: selectedTask.zcodeSessionId,
        });
        if (!result) {
          throw createHttpError(409, 'ZCode 会话库不存在，无法读取权限规则', 'AGENT_ZCODE_SESSION_DB_MISSING');
        }
        return { success: true, action, operation, taskId: selectedTask.id, ...result };
      }
      if (!selectedTask?.zcodeSessionId) {
        throw createHttpError(409, '当前会话还没有 ZCode 会话 ID，先执行一轮任务后再刷新', 'AGENT_ZCODE_SESSION_ID_REQUIRED');
      }
      const dbPath = resolveZcodeTaskSessionDb(selectedTask);
      if (!dbPath || !fs.existsSync(dbPath)) {
        throw createHttpError(409, 'ZCode 会话库不存在或已被清理，无法读取运行状态', 'AGENT_ZCODE_SESSION_DB_MISSING');
      }
      if (action === 'subagents') {
        const result = await inspectBundledZcodeSubagents({
          ...common,
          sessionId: selectedTask.zcodeSessionId,
          sessionDbPath: dbPath,
        });
        return { success: true, action, taskId: selectedTask.id, ...result };
      }
      const result = await readBundledZcodeSession({
        ...common,
        sessionId: selectedTask.zcodeSessionId,
        sessionDbPath: dbPath,
      });
      return { success: true, action, taskId: selectedTask.id, ...result };
    } catch (error) {
      throw mapZcodeInspectError(error);
    }
  }

  // OpenCode MCP：读取真实状态，并支持连接/断开/OAuth 授权。
  async function requestOpenCodeMcp(payload = {}, pathname = '/mcp', options = {}) {
    const selectedTask = payload.taskId ? tasks.get(String(payload.taskId)) : null;
    if (selectedTask) return await requestTaskOpenCode(selectedTask, pathname, options);
    const workspace = resolveAgentWorkspace(payload.workspaceId || '', currentWorkspaceOptions());
    return await requestWorkspaceOpenCode(workspace.id, pathname, options);
  }

  function normalizeOpenCodeMcpName(value = '') {
    const name = String(value || '').trim();
    if (!name || name.length > 120 || /[/\\]/.test(name) || /[\u0000-\u001f]/.test(name)) {
      throw createHttpError(400, 'MCP 服务器名称无效', 'AGENT_OPENCODE_MCP_NAME_INVALID');
    }
    return name;
  }

  async function manageOpenCodeMcp(payload = {}) {
    const action = ['status', 'connect', 'disconnect', 'auth', 'authenticate'].includes(String(payload.action || ''))
      ? String(payload.action)
      : 'status';
    if (action === 'status') {
      const result = await requestOpenCodeMcp(payload, '/mcp', { timeoutMs: 8000 });
      return { success: true, action, mcp: result && typeof result === 'object' ? result : {} };
    }
    const name = normalizeOpenCodeMcpName(payload.name);
    const encoded = encodeURIComponent(name);
    let result = true;
    if (action === 'connect') {
      result = await requestOpenCodeMcp(payload, `/mcp/${encoded}/connect`, { method: 'POST', timeoutMs: 30000 });
    } else if (action === 'disconnect') {
      result = await requestOpenCodeMcp(payload, `/mcp/${encoded}/disconnect`, { method: 'POST', timeoutMs: 15000 });
    } else if (action === 'auth') {
      result = await requestOpenCodeMcp(payload, `/mcp/${encoded}/auth`, { method: 'POST', timeoutMs: 15000 });
    } else {
      result = await requestOpenCodeMcp(payload, `/mcp/${encoded}/auth/authenticate`, { method: 'POST', timeoutMs: 30000 });
    }
    const mcp = await requestOpenCodeMcp(payload, '/mcp', { timeoutMs: 8000 }).catch(() => null);
    return {
      success: true,
      action,
      name,
      result: result && typeof result === 'object' ? result : {},
      mcp: mcp && typeof mcp === 'object' ? mcp : {},
    };
  }

  // 运行时内置供应商预设：模型列表来自 ZCode 产物 zcode-builtin.json，用于“同步运行时预设”。
  async function listProviderPresets(payload = {}) {
    const now = Date.now();
    const cacheTtlMs = 10 * 60 * 1000;
    if (payload.refresh !== true && providerPresetCache.value && now - providerPresetCache.atMs < cacheTtlMs) {
      return providerPresetCache.value;
    }
    const upstreamUrl = 'https://raw.githubusercontent.com/zai-org/ZCode/main/config/provider/zcode-builtin.json';
    let parsed = null;
    let source = '';
    if (payload.refresh === true) {
      try {
        const remote = await fetchRemoteText(upstreamUrl, {
          proxy: getConfig().httpProxy,
          timeoutMs: 8000,
          headers: {
            Accept: 'application/json',
            ...buildAiUserAgentHeaders(ConfigControl?.get?.('ai') || {}),
          },
        });
        if (remote.ok && remote.text) {
          parsed = JSON.parse(remote.text);
          source = 'upstream-github';
        }
      } catch {
        // 网络/代理不可用时回退到内置运行时预设
        parsed = null;
      }
    }
    const hasRules = value => Array.isArray(value?.config?.providerConfigRules?.templateRules)
      && value.config.providerConfigRules.templateRules.length > 0;
    if (!hasRules(parsed)) {
      parsed = null;
      const resolved = resolveBundledZcodeCommand({});
      if (!resolved?.builtinConfig || !fs.existsSync(resolved.builtinConfig)) {
        throw createHttpError(
          payload.refresh === true ? 502 : 409,
          payload.refresh === true
            ? '无法从上游获取供应商预设，且内置 ZCode 运行时缺失'
            : '内置 ZCode 运行时缺失，无法读取运行时预设',
          'AGENT_ZCODE_RUNTIME_MISSING',
        );
      }
      try {
        parsed = JSON.parse(fs.readFileSync(resolved.builtinConfig, 'utf8'));
        source = resolved.source || 'plugin-zcode-runtime';
      } catch (error) {
        throw createHttpError(500, `读取运行时预设失败：${normalizeSingleLine(error?.message || 'JSON 解析失败', 300)}`, 'AGENT_PROVIDER_PRESETS_INVALID');
      }
    }
    const rules = Array.isArray(parsed?.config?.providerConfigRules?.templateRules)
      ? parsed.config.providerConfigRules.templateRules
      : [];
    const apiTypeMap = {
      'anthropic-messages': 'anthropic',
      'openai-chat-completions': 'openai',
      'openai-responses': 'openai-responses',
    };
    const presets = rules
      .map(rule => {
        const api = rule?.config?.api || {};
        return {
          id: normalizeSingleLine(rule?.templateId || '', 120),
          name: normalizeSingleLine(rule?.templateNameMap?.['zh-CN'] || rule?.templateNameMap?.['en-US'] || rule?.templateId || '', 180),
          baseApi: normalizeSingleLine(api.baseUrl || '', 300),
          protocol: apiTypeMap[String(api.type || '')] || '',
          models: (Array.isArray(rule?.config?.builtinModelIds) ? rule.config.builtinModelIds : [])
            .map(item => normalizeSingleLine(item, 180))
            .filter(Boolean)
            .slice(0, 30),
        };
      })
      .filter(item => item.id && item.name);
    const value = {
      success: true,
      revision: Math.max(0, Number(parsed?.revision) || 0),
      source,
      presets,
    };
    providerPresetCache = { atMs: now, value };
    return value;
  }

  function enforceTaskBudget(task = {}) {
    if (!task || task.budgetExceeded === true || !['running', 'pending'].includes(task.status)) return false;
    if (!Number(task.tokenBudget || 0) && !Number(task.costBudget || 0)) return false;
    activeAgentPricing = getPricingConfig({ coreConfig: ConfigControl?.get?.('coreConfig') || {} });
    const evaluation = evaluateTaskBudget(task, activeAgentPricing);
    if (!evaluation.exceeded) return false;
    const hits = evaluation.hits;
    task.budgetExceeded = true;
    task.budgetExceededAt = new Date().toISOString();
    const atVerify = task.stage === 'verify';
    addTaskEvent(task, 'warn', `任务预算已用尽（${hits.join('，')}）${atVerify ? '' : '，正在停止任务'}`);
    emitTaskUpdate(task, 'task', true);
    if (!atVerify) {
      setTimeout(() => {
        if (!['running', 'pending'].includes(task.status)) return;
        cancelTask(task.id).catch(error => {
          logger.warn?.(`[agent-workbench] 预算超限停止任务失败 ${task.id}: ${error.message}`);
        });
      }, 0);
    }
    return true;
  }

  async function buildPayload(options = {}) {
    // 恢复进行中磁盘/任务表正在切换：主读入口也明确 409，避免整页 200 而任务详情 409；
    // recoveryRequired 下放行只读，并在 payload 里带上需人工处理的标记。
    assertReadEntryAvailable();
    const config = getConfig();
    activeAgentPricing = getPricingConfig({ coreConfig: ConfigControl?.get?.('coreConfig') || {} });
    const publicConfig = {
      ...config,
      // 主对话接入协议：前端思考档位智能按它换算语义（anthropic → thinking 预算）
      apiProtocol: normalizeAiProtocol(String(ConfigControl?.get?.('ai')?.apiProtocol || '')),
      customApi: {
        ...config.customApi,
        apiKey: config.customApi.apiKey ? '已配置' : '',
      },
      modelProviders: maskModelProviderList(config.modelProviders),
      nativeConfig: maskNativeOpenCodeConfig(config.nativeConfig),
    };
    // 入口断言到第一次外呼之间可能已经开始关闭/维护：启动 CLI 探针前再确认一次。
    assertReadEntryAvailable();
    const providers = (await getProviderSnapshots(options.force === true)).map(item => ({
      ...item,
      // 供应商启停状态随快照透出：前端徽章用它区分「可使用/已停用」
      enabled: item.id === 'zcode' ? config.providers?.zcode === true : config.providers?.[item.id] !== false,
    }));
    const workspaces = getAgentWorkspaceOptions(currentWorkspaceOptions()).map(item => ({
      id: item.id,
      label: item.label,
      description: item.description,
      path: item.path,
      custom: item.custom === true,
      directories: Array.isArray(item.directories) ? item.directories : [item.path],
      instructions: item.instructions || '',
    }));
    // 选中运行中任务的详情兜底：事件流可能错过 todo.updated（控制台重启等），补拉一次 OpenCode Todo。
    // 必须在 listTasks 序列化之前完成，否则本次响应带不上
    if (options.taskId) {
      const detailTask = tasks.get(String(options.taskId).trim());
      if (detailTask?.opencodeSessionId && ['pending', 'running'].includes(detailTask.status) && !Array.isArray(detailTask.todo)) {
        // 补拉 Todo 会按需启动 OpenCode runtime：关闭/维护开始后不能再拉起进程。
        assertReadEntryAvailable();
        try {
          detailTask.todo = normalizeTodoItems(await requestTaskOpenCode(
            detailTask,
            `/session/${encodeURIComponent(detailTask.opencodeSessionId)}/todo`,
            { timeoutMs: 5000 },
          ));
        } catch { }
      }
    }
    const taskLimit = clampInteger(options.limit, AGENT_TASK_LIST_DEFAULT, 1, getTaskListLimitMax());
    const taskListOptions = {
      limit: taskLimit,
      taskId: options.taskId,
      query: options.query,
      status: options.status,
      provider: options.provider,
      workspace: options.workspace,
      includeArchived: options.includeArchived === true,
      messageScanBudget: getMessageSearchBudget(
        options.query || '',
        options.status || '',
        options.includeArchived === true,
        options.deepSearch === true,
        { provider: options.provider, workspace: options.workspace },
      ),
    };
    const taskPage = listTasks({ ...taskListOptions, withMeta: true });
    const searchBudget = taskListOptions.messageScanBudget;
    const taskItems = taskPage.items;
    // 选中会话可能被追加在匹配集合之外，展示 total 至少覆盖实际返回的行
    const totalTaskCount = Math.max(taskPage.total, taskItems.length);
    const storeLimits = getTaskStoreLimits();
    return {
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        // 恢复失败后进入只读维护态：前端据此提示人工处理/重启，并禁用写入口
        recoveryRequired,
        recoveryError,
        // 生命周期快照：备份维护/关停失败/关停中时前端锁定写入口，而不是只显示加载失败
        lifecycle: {
          shuttingDown,
          shutdownFailed,
          shutdownError,
          recoveryRequired,
          recoveryError,
          backupMaintenance,
        },
        storageWarnings: storageWarnings.slice(-10),
        // 文件浏览器根是进程 cwd（Yunzai 根），工作台「打开」传的是插件相对路径，前端按此前缀拼接
        pluginFilePrefix: toPluginFilePrefix(),
        config: publicConfig,
        // providers 已在上方按 zcode 默认关闭的语义算好 enabled，这里直接透传
        providers,
        workspaces,
        tasks: taskItems,
        taskPagination: {
          limit: taskLimit,
          total: totalTaskCount,
          hasMore: taskPage.hasMore,
          storedTaskCount: tasks.size,
          maxStoredTasks: storeLimits.maxStoredTasks,
          maxArchivedTasks: storeLimits.maxArchivedTasks,
          searchScanned: Math.max(0, Number(searchBudget.scanned || 0)),
          searchRemaining: Math.max(0, Number(searchBudget.remaining || 0)),
          searchLimited: Boolean(options.query) && searchBudget.limited === true,
        },
        summary: {
          providerCount: providers.length,
          availableProviderCount: providers.filter(item => item.available).length,
          totalTaskCount,
          displayedTaskCount: taskItems.length,
          activeTaskCount: taskItems.filter(item => item.status === 'pending' || item.status === 'running').length,
          runningTaskCount: taskItems.filter(item => item.status === 'running').length,
          queuedTaskCount: taskItems.filter(item => item.status === 'pending').length,
          interruptedTaskCount: taskItems.filter(item => item.status === 'interrupted').length,
          successTaskCount: taskItems.filter(item => item.status === 'success').length,
          failedTaskCount: taskItems.filter(item => item.status === 'error').length,
          archivedTaskCount: buildUsageStats().archivedTaskCount,
        },
        stats: buildUsageStats(),
        safety: {
          readOnlyAgent: 'plan',
          writeAgent: 'build',
          writeEnabled: config.writeEnabled === true,
          networkAccess: config.allowNetwork === true,
          pureMode: true,
          automaticApproval: false,
          directFileWrite: config.writeEnabled === true,
          shellAccess: false,
          terminalApproval: config.allowTerminal === true,
          externalDirectoryAccess: config.allowAllDirectories === true,
        },
      },
    };
  }

  async function saveConfig(payload = {}) {
    const nextConfig = normalizeAgentWorkbenchConfig(payload);
    const currentConfig = getConfig();
    // 设置界面已下线自定义 API：草稿缺省时视为“未变更”，避免保存常规设置把它静默清空；
    // 仍接受显式传入 customApi 的调用方（接口/诊断工具）
    nextConfig.customApi = payload.customApi === undefined
      ? currentConfig.customApi
      : nextConfig.customApi;
    if (payload.customApi !== undefined && !String(payload.customApi?.apiKey || '').trim() && currentConfig.customApi.apiKey) {
      nextConfig.customApi = inheritCustomApiKey(nextConfig.customApi, currentConfig.customApi);
    }
    // 设置页的自定义工作区是 name|directory 文本，只编辑主目录；
    // 按主目录回填已有多源文件夹与稳定 id，避免保存常规设置把项目附加文件夹清掉
    const currentProjectsByPrimary = new Map(
      (Array.isArray(currentConfig.customWorkspaces) ? currentConfig.customWorkspaces : [])
        .map(item => [item.directory, item]),
    );
    // 字段缺失（部分调用方只保存常规设置）视为“未变更”，不能把项目列表清空
    nextConfig.customWorkspaces = payload.customWorkspaces === undefined
      ? currentConfig.customWorkspaces
      : nextConfig.customWorkspaces.map(item => {
        const existing = currentProjectsByPrimary.get(item.directory);
        if (!existing) return item;
        return {
          ...item,
          id: existing.id || item.id,
          directories: Array.isArray(existing.directories) && existing.directories.length
            ? existing.directories
            : item.directories,
        };
      });
    // 供应商列表：前端不带明文密钥，按名称对齐旧条目，apiKey 留空则保留原值。
    // 注意：字段缺失（如“保存设置”草稿不含该字段）视为“本次未变更”，必须保留现有列表，
    // 否则每次保存常规设置都会把已添加的渠道和模型静默清空。
    nextConfig.modelProviders = payload.modelProviders === undefined
      ? currentConfig.modelProviders
      : normalizeModelProviderList(payload.modelProviders, currentConfig.modelProviders);
    nextConfig.nativeConfig = payload.nativeConfig === undefined
      ? currentConfig.nativeConfig
      : mergeMaskedNativeOpenCodeConfig(nextConfig.nativeConfig, currentConfig.nativeConfig);
    const coreConfig = ConfigControl.get('coreConfig') || {};
    await ConfigControl.set('coreConfig', {
      ...coreConfig,
      tools: {
        ...(coreConfig.tools || {}),
        agentWorkbench: nextConfig,
      },
    }, {
      action: 'agent_workbench_save',
      source: 'web_console',
    });
    return await buildPayload({ force: false });
  }

  // 侧栏「自定义目录…」：把新目录追加到自定义工作区（默认只读，需在设置里单独授权写入），目录必须真实存在
  async function addCustomWorkspace(payload = {}) {
    const rawDirectory = String(payload.directory || '').trim();
    if (!rawDirectory) {
      throw createHttpError(400, '请输入自定义工作目录', 'AGENT_CUSTOM_WORKSPACE_REQUIRED');
    }
    const name = normalizeSingleLine(payload.name || '', 40);
    const currentConfig = getConfig();
    const existing = Array.isArray(currentConfig.customWorkspaces) ? currentConfig.customWorkspaces : [];
    const next = normalizeCustomWorkspaceList([...existing, { name, directory: rawDirectory }]);
    const resolved = path.isAbsolute(rawDirectory)
      ? path.resolve(rawDirectory)
      : path.resolve(Path.yunzai || Path.root, rawDirectory);
    const duplicate = existing.find(item => item.directory === resolved);
    if (duplicate) {
      // 已存在：直接返回现有条目，避免重复添加
      return { success: true, workspace: duplicate, data: await buildPayload({ force: false }) };
    }
    if (existing.length >= 5) {
      throw createHttpError(400, '自定义工作区最多 5 个', 'AGENT_CUSTOM_WORKSPACE_LIMIT');
    }
    if (next.length <= existing.length) {
      throw createHttpError(400, '目录不存在、不是文件夹或无法访问', 'AGENT_CUSTOM_WORKSPACE_INVALID');
    }
    const workspace = next[next.length - 1];
    const coreConfig = ConfigControl.get('coreConfig') || {};
    await ConfigControl.set('coreConfig', {
      ...coreConfig,
      tools: {
        ...(coreConfig.tools || {}),
        agentWorkbench: { ...currentConfig, customWorkspaces: next },
      },
    }, {
      action: 'agent_workbench_custom_workspace_add',
      source: 'web_console',
    });
    return { success: true, workspace, data: await buildPayload({ force: false }) };
  }

  // 项目（多源文件夹工作区）：新建/编辑。第一个目录为主工作目录，任务在该目录执行。
  async function saveCustomWorkspaceProject(payload = {}) {
    const requestedName = normalizeSingleLine(payload?.name || '', 40);
    const rawDirectories = Array.isArray(payload?.directories) ? payload.directories : [];
    const directories = [];
    const seen = new Set();
    for (const raw of rawDirectories.slice(0, 6)) {
      const value = String(raw || '').trim();
      if (!value) continue;
      const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(Path.yunzai || Path.root, value);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      let stat = null;
      try { stat = fs.statSync(resolved); } catch { stat = null; }
      if (!stat?.isDirectory()) {
        throw createHttpError(400, `目录不存在或不是文件夹：${value}`, 'AGENT_PROJECT_DIRECTORY_INVALID');
      }
      seen.add(key);
      directories.push(resolved);
    }
    if (!directories.length) {
      throw createHttpError(400, '请至少添加一个源文件夹', 'AGENT_PROJECT_DIRECTORY_REQUIRED');
    }
    const editingId = normalizeSingleLine(payload?.id || '', 60);
    const currentConfig = getConfig();
    const existing = Array.isArray(currentConfig.customWorkspaces) ? currentConfig.customWorkspaces : [];
    const editing = editingId ? existing.find(item => item.id === editingId) : null;
    if (editingId && !editing) {
      throw createHttpError(404, '项目不存在或已被删除', 'AGENT_PROJECT_NOT_FOUND');
    }
    const pathKey = value => (process.platform === 'win32' ? String(value).toLowerCase() : String(value));
    const duplicate = existing.find(item => item.id !== editingId && directories.includes(item.directory));
    if (duplicate) {
      throw createHttpError(409, `主目录已被项目「${duplicate.name || duplicate.id}」使用`, 'AGENT_PROJECT_DIRECTORY_DUPLICATE');
    }
    // 内置工作区（灵晶插件 / Bot 插件目录 / Yunzai 根）已经占用的主目录不能再建项目，
    // 否则 getAgentWorkspaceOptions 会按路径去重把新项目丢掉
    const builtinPaths = new Set(
      getAgentWorkspaceOptions({ ...workspaceOptions, customWorkspaces: [] })
        .map(item => pathKey(item.path)),
    );
    if (builtinPaths.has(pathKey(directories[0]))) {
      throw createHttpError(409, '该目录已被内置工作区使用，请选择其他目录或子目录', 'AGENT_PROJECT_DIRECTORY_BUILTIN');
    }
    if (!editing && existing.length >= 5) {
      throw createHttpError(400, '自定义项目最多 5 个', 'AGENT_PROJECT_LIMIT');
    }
    const primaryDirectory = directories[0];
    const entry = {
      id: editing?.id || workspaceSlugForDirectory(primaryDirectory),
      name: requestedName || path.basename(primaryDirectory),
      directory: primaryDirectory,
      directories,
      instructions: payload?.instructions === undefined
        ? String(editing?.instructions || '').trim()
        : String(payload.instructions || '').trim().slice(0, 20000),
    };
    const nextRaw = editing
      ? existing.map(item => item.id === editingId ? entry : item)
      : [...existing, entry];
    const next = normalizeCustomWorkspaceList(nextRaw);
    const savedProject = next.find(item => item.id === entry.id);
    if (!savedProject) {
      throw createHttpError(400, '项目目录无效或与现有项目重复', 'AGENT_PROJECT_INVALID');
    }
    await ConfigControl.set('coreConfig', {
      ...(ConfigControl.get('coreConfig') || {}),
      tools: {
        ...((ConfigControl.get('coreConfig') || {}).tools || {}),
        agentWorkbench: { ...currentConfig, customWorkspaces: next },
      },
    }, {
      action: editing ? 'agent_workbench_project_update' : 'agent_workbench_project_create',
      source: 'web_console',
    });
    return { success: true, workspace: savedProject, data: await buildPayload({ force: false }) };
  }

  // 删除项目：项目配置移除；该项目下的会话改为归档，历史仍可在「已归档」中查看
  async function deleteCustomWorkspaceProject(payload = {}) {
    const id = normalizeSingleLine(payload?.id || payload?.workspaceId || '', 60);
    if (!id) {
      throw createHttpError(400, '缺少项目 id', 'AGENT_PROJECT_ID_REQUIRED');
    }
    const currentConfig = getConfig();
    const existing = Array.isArray(currentConfig.customWorkspaces) ? currentConfig.customWorkspaces : [];
    if (!existing.some(item => item.id === id)) {
      throw createHttpError(404, '项目不存在或已被删除', 'AGENT_PROJECT_NOT_FOUND');
    }
    const activeTask = Array.from(tasks.values())
      .find(task => task.workspaceId === id && ['pending', 'running'].includes(task.status));
    if (activeTask) {
      throw createHttpError(409, '该项目还有排队或运行中的会话，请先停止后再删除', 'AGENT_PROJECT_TASK_ACTIVE');
    }
    await ConfigControl.set('coreConfig', {
      ...(ConfigControl.get('coreConfig') || {}),
      tools: {
        ...((ConfigControl.get('coreConfig') || {}).tools || {}),
        agentWorkbench: {
          ...currentConfig,
          customWorkspaces: existing.filter(item => item.id !== id),
        },
      },
    }, {
      action: 'agent_workbench_project_delete',
      source: 'web_console',
    });
    let archived = 0;
    const now = new Date().toISOString();
    for (const task of tasks.values()) {
      if (task.workspaceId !== id || task.archived === true) continue;
      task.archived = true;
      task.updatedAt = now;
      archived += 1;
    }
    if (archived > 0) persistTasks();
    return { success: true, archived, data: await buildPayload({ force: false }) };
  }

  // 工作目录选择器：只列目录，不读文件内容；起始路径默认 Yunzai 根目录
  function listWorkspaceDirectories(requestedPath = '') {
    const baseRoot = Path.yunzai || Path.root;
    // Windows 下 Yunzai 根可能被解析成盘符根（D:\），从盘符开始浏览体验太差，
    // 这种情况回退到插件目录作为默认起点
    const defaultRoot = path.dirname(baseRoot) === baseRoot ? Path.root : baseRoot;
    const raw = String(requestedPath || '').trim();
    let current = raw
      ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseRoot, raw))
      : path.resolve(defaultRoot);
    let stat;
    try {
      stat = fs.statSync(current);
    } catch {
      throw createHttpError(400, '目录不存在或无法访问', 'AGENT_WORKSPACE_BROWSE_INVALID');
    }
    if (!stat.isDirectory()) {
      throw createHttpError(400, '所选路径不是文件夹', 'AGENT_WORKSPACE_BROWSE_NOT_DIRECTORY');
    }
    let dirents = [];
    try {
      dirents = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      throw createHttpError(400, '目录无法读取（权限不足）', 'AGENT_WORKSPACE_BROWSE_DENIED');
    }
    const entries = dirents
      .filter(item => item.isDirectory())
      .map(item => ({ name: item.name, path: path.join(current, item.name) }))
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
      .slice(0, 300);
    const shortcutCandidates = [
      { name: '灵晶插件', path: Path.root },
      { name: 'Yunzai 根目录', path: Path.yunzai },
      { name: 'Bot 插件目录', path: Path.yunzai ? path.join(Path.yunzai, 'plugins') : '' },
      { name: '用户目录', path: os.homedir() },
    ];
    if (process.platform === 'win32') {
      for (let code = 65; code <= 90; code += 1) {
        const letter = String.fromCharCode(code);
        const drive = `${letter}:\\`;
        if (fs.existsSync(drive)) shortcutCandidates.push({ name: `${letter} 盘`, path: drive });
      }
    }
    const shortcuts = shortcutCandidates
      .filter(item => item.path && fs.existsSync(item.path))
      .slice(0, 20);
    const parent = path.dirname(current);
    return {
      success: true,
      current: { path: current, name: path.basename(current) || current },
      parent: parent !== current ? parent : '',
      entries,
      shortcuts,
    };
  }

  // 拉取供应商模型列表（管理模型 → 获取模型）：
  // 供应商草稿未必已保存，密钥留空时按名称回退到已保存条目的密钥；
  // 协议只影响请求头（anthropic 用 x-api-key + 版本头），列表端点统一 /v1/models
  async function fetchProviderModels(payload = {}) {
    const name = normalizeSingleLine(payload?.name || '', 40);
    const baseApi = String(payload?.baseApi || '').trim().replace(/\/+$/, '');
    if (!baseApi) {
      throw createHttpError(400, '请先填写 Base URL，再获取模型列表', 'AGENT_PROVIDER_BASE_API_REQUIRED');
    }
    if (!/^https?:\/\/[^\s]+$/i.test(baseApi)) {
      throw createHttpError(400, 'Base URL 必须是 http 或 https 地址', 'AGENT_PROVIDER_BASE_API_INVALID');
    }
    const savedProvider = name
      ? getConfig().modelProviders.find(item => item.name === name)
      : null;
    const apiKey = resolveProviderApiKey(payload, savedProvider, baseApi);
    const apiProtocol = normalizeProviderProtocol(payload?.apiProtocol || savedProvider?.apiProtocol || '');
    // 供应商选「跟随主接口」时按主对话协议决定请求头，否则 Anthropic 主接口会拿到 Bearer 被拒
    const effectiveProtocol = apiProtocol || normalizeAiProtocol(ConfigControl?.get?.('ai')?.apiProtocol || '');
    const timeoutMs = Math.min(30000, Math.max(3000, Number(payload?.timeoutMs) || 15000));
    const requestUrl = buildOpenAiCompatibleUrl(baseApi, '/v1/models');
    const headers = {
      Accept: 'application/json',
      ...buildAiUserAgentHeaders(ConfigControl?.get?.('ai') || {}),
      ...(apiKey
        ? (effectiveProtocol === 'anthropic'
          ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
          : { Authorization: `Bearer ${apiKey}` })
        : {}),
    };
    let response;
    try {
      response = await fetch(requestUrl, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const detail = error?.name === 'TimeoutError' ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）` : (error?.message || '请求失败');
      throw createHttpError(502, `获取模型列表失败：${normalizeSingleLine(detail, 300)}`, 'AGENT_PROVIDER_MODELS_UNREACHABLE');
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      // 错误体可能带供应商提示（余额/权限/地址错误），只保留短摘要，避免把页面撑爆
      let detail = '';
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.error?.message || parsed?.message || parsed?.error || '';
      } catch {
        detail = text;
      }
      detail = normalizeSingleLine(typeof detail === 'string' ? detail : JSON.stringify(detail), 200);
      throw createHttpError(
        response.status === 401 || response.status === 403 ? 401 : 502,
        `获取模型列表失败：HTTP ${response.status}${detail ? `（${detail}）` : ''}`,
        'AGENT_PROVIDER_MODELS_FAILED',
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw createHttpError(502, '获取模型列表失败：接口返回的不是 JSON', 'AGENT_PROVIDER_MODELS_INVALID');
    }
    const models = parseAgentProviderModelList(parsed);
    if (!models.length) {
      throw createHttpError(404, '接口没有返回任何模型，请检查 Base URL 是否指向兼容 /v1/models 的服务', 'AGENT_PROVIDER_MODELS_EMPTY');
    }
    return {
      success: true,
      name,
      requestUrl,
      apiProtocol: effectiveProtocol,
      models,
    };
  }

  // 供应商连接测试模式：普通对话 / 流式响应 / 工具调用。
  const providerTestToolParameters = {
    type: 'object',
    properties: {
      value: { type: 'string', description: 'Value to echo' },
    },
    required: ['value'],
    additionalProperties: false,
  };

  function buildProviderTestBody(protocol, model, mode) {
    const prompt = mode === 'tools'
      ? 'Call the ping tool with value "ok". Do not reply with text.'
      : 'Reply with OK only.';
    const maxTokens = mode === 'tools' ? 96 : mode === 'stream' ? 32 : 0;
    if (protocol === 'anthropic') {
      const body = {
        model,
        ...(maxTokens ? { max_tokens: maxTokens } : { max_tokens: 16 }),
        messages: [{ role: 'user', content: prompt }],
      };
      if (mode === 'stream') body.stream = true;
      if (mode === 'tools') {
        body.tools = [{ name: 'ping', description: 'Echo a value back', input_schema: providerTestToolParameters }];
        body.tool_choice = { type: 'auto' };
      }
      return body;
    }
    if (protocol === 'openai-responses') {
      const body = {
        model,
        input: prompt,
        ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
      };
      if (mode === 'stream') body.stream = true;
      if (mode === 'tools') {
        body.tools = [{ type: 'function', name: 'ping', description: 'Echo a value back', parameters: providerTestToolParameters }];
        body.tool_choice = 'auto';
      }
      return body;
    }
    const body = {
      model,
      messages: [{ role: 'user', content: prompt }],
      stream: mode === 'stream',
    };
    if (maxTokens) body.max_tokens = maxTokens;
    if (mode === 'tools') {
      body.tools = [{ type: 'function', function: { name: 'ping', description: 'Echo a value back', parameters: providerTestToolParameters } }];
      body.tool_choice = 'auto';
    }
    return body;
  }

  function extractProviderPreview(protocol, parsed) {
    const raw = protocol === 'anthropic'
      ? (parsed?.content?.find?.(item => item?.type === 'text')?.text || parsed?.content?.[0]?.text)
      : protocol === 'openai-responses'
        ? (parsed?.output_text || parsed?.output?.find?.(item => item?.type === 'message')?.content?.[0]?.text || parsed?.output?.[0]?.content?.[0]?.text)
        : parsed?.choices?.[0]?.message?.content;
    return normalizeSingleLine(
      typeof raw === 'string' ? raw : JSON.stringify(raw || ''),
      180,
    );
  }

  function extractProviderToolCall(protocol, parsed) {
    if (protocol === 'anthropic') {
      return normalizeSingleLine(parsed?.content?.find?.(item => item?.type === 'tool_use')?.name || '', 120);
    }
    if (protocol === 'openai-responses') {
      const item = parsed?.output?.find?.(entry => entry?.type === 'function_call' || entry?.type === 'tool_call');
      return normalizeSingleLine(item?.name || item?.function?.name || '', 120);
    }
    return normalizeSingleLine(parsed?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name || '', 120);
  }

  // 流式响应只读到首个有效 data 事件就主动断开：验证 SSE 通路，不等待完整回复。
  function extractProviderStreamPreview(protocol, text) {
    const lines = String(text || '').split(/\r?\n/);
    let eventSeen = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let parsed = null;
      try { parsed = JSON.parse(data); } catch { continue; }
      eventSeen = true;
      let value = '';
      if (protocol === 'anthropic') {
        value = parsed?.delta?.text || parsed?.content_block?.text || parsed?.content?.[0]?.text || '';
      } else if (protocol === 'openai-responses') {
        value = parsed?.delta || parsed?.response?.output_text || parsed?.output_text || '';
        if (typeof value !== 'string') value = parsed?.output?.[0]?.content?.[0]?.text || '';
      } else {
        value = parsed?.choices?.[0]?.delta?.content || parsed?.choices?.[0]?.message?.content || parsed?.choices?.[0]?.text || '';
      }
      if (typeof value === 'string' && value.trim()) {
        return { eventSeen: true, preview: normalizeSingleLine(value, 180) };
      }
    }
    return { eventSeen, preview: '' };
  }

  async function readProviderStreamResponse(response, protocol) {
    if (!response.body) return { eventSeen: false, preview: '', error: '接口没有返回可读的流' };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let eventSeen = false;
    let preview = '';
    let readError = '';
    try {
      for (let index = 0; index < 24; index += 1) {
        const { value, done } = await reader.read();
        if (value) raw += decoder.decode(value, { stream: true });
        const extracted = extractProviderStreamPreview(protocol, raw);
        eventSeen = eventSeen || extracted.eventSeen;
        if (extracted.preview) {
          preview = extracted.preview;
          break;
        }
        if (done || raw.length > 4000) break;
      }
    } catch (error) {
      readError = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? '流式读取超时'
        : normalizeSingleLine(error?.message || '流式读取失败', 300);
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    return { eventSeen, preview, error: readError };
  }

  // 供应商连通性测试：验证 Base URL / Key / 协议 / 模型是否匹配。
  // mode=chat 普通对话；mode=stream 验证 SSE；mode=tools 验证模型能否返回工具调用。
  // 失败也返回结构化结果（HTTP 状态、耗时、错误摘要），由管理模型弹窗就地展示。
  async function testProviderConnection(payload = {}) {
    const name = normalizeSingleLine(payload?.name || '', 40);
    const baseApi = String(payload?.baseApi || '').trim().replace(/\/+$/, '');
    if (!baseApi) {
      throw createHttpError(400, '请先填写 Base URL，再测试连接', 'AGENT_PROVIDER_BASE_API_REQUIRED');
    }
    if (!/^https?:\/\/[^\s]+$/i.test(baseApi)) {
      throw createHttpError(400, 'Base URL 必须是 http 或 https 地址', 'AGENT_PROVIDER_BASE_API_INVALID');
    }
    const savedProvider = name
      ? getConfig().modelProviders.find(item => item.name === name)
      : null;
    const apiKey = resolveProviderApiKey(payload, savedProvider, baseApi);
    const apiProtocol = normalizeProviderProtocol(payload?.apiProtocol || savedProvider?.apiProtocol || '');
    const effectiveProtocol = apiProtocol || normalizeAiProtocol(ConfigControl?.get?.('ai')?.apiProtocol || '');
    const payloadModels = Array.isArray(payload?.models) ? payload.models : [];
    const savedModels = Array.isArray(savedProvider?.models) ? savedProvider.models : [];
    const firstModel = payloadModels
      .map(item => (typeof item === 'string' ? item : item?.name))
      .find(Boolean)
      || savedModels
        .map(item => (typeof item === 'string' ? item : item?.name))
        .find(Boolean)
      || '';
    const rawModel = String(payload?.model || firstModel || '').trim();
    if (!rawModel) {
      throw createHttpError(400, '请先添加至少一个模型，再测试连接', 'AGENT_PROVIDER_MODEL_REQUIRED');
    }
    const model = normalizeModel(rawModel);
    const mode = ['chat', 'stream', 'tools'].includes(String(payload?.mode || ''))
      ? String(payload.mode)
      : 'chat';
    const route = effectiveProtocol === 'anthropic'
      ? '/v1/messages'
      : effectiveProtocol === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions';
    const requestUrl = buildOpenAiCompatibleUrl(baseApi, route);
    const timeoutMs = Math.min(30000, Math.max(3000, Number(payload?.timeoutMs) || 15000));
    const headers = {
      'Content-Type': 'application/json',
      Accept: mode === 'stream' ? 'text/event-stream' : 'application/json',
      ...buildAiUserAgentHeaders(ConfigControl?.get?.('ai') || {}),
      ...(apiKey
        ? (effectiveProtocol === 'anthropic'
          ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
          : { Authorization: `Bearer ${apiKey}` })
        : {}),
    };
    const body = buildProviderTestBody(effectiveProtocol, model, mode);
    const startedAt = Date.now();
    let response;
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const detail = error?.name === 'TimeoutError' ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）` : (error?.message || '请求失败');
      return {
        success: true,
        ok: false,
        mode,
        requestUrl,
        protocol: effectiveProtocol,
        model,
        latencyMs: Date.now() - startedAt,
        error: `连接失败：${normalizeSingleLine(detail, 300)}`,
      };
    }
    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let detail = '';
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.error?.message || parsed?.message || parsed?.error || '';
      } catch {
        detail = text;
      }
      detail = normalizeSingleLine(typeof detail === 'string' ? detail : JSON.stringify(detail), 240);
      return {
        success: true,
        ok: false,
        mode,
        status: response.status,
        requestUrl,
        protocol: effectiveProtocol,
        model,
        latencyMs,
        error: `HTTP ${response.status}${detail ? `：${detail}` : ''}`,
      };
    }
    if (mode === 'stream') {
      const streamed = await readProviderStreamResponse(response, effectiveProtocol);
      return {
        success: true,
        ok: streamed.eventSeen,
        mode,
        stream: true,
        status: response.status,
        requestUrl,
        protocol: effectiveProtocol,
        model,
        latencyMs,
        preview: streamed.preview,
        error: streamed.error || (streamed.eventSeen ? '' : '流式接口没有返回有效 data 事件'),
      };
    }
    const text = await response.text().catch(() => '');
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      return {
        success: true,
        ok: false,
        mode,
        status: response.status,
        requestUrl,
        protocol: effectiveProtocol,
        model,
        latencyMs,
        error: '接口返回的不是 JSON',
      };
    }
    if (mode === 'tools') {
      const toolName = extractProviderToolCall(effectiveProtocol, parsed);
      return {
        success: true,
        ok: Boolean(toolName),
        mode,
        status: response.status,
        requestUrl,
        protocol: effectiveProtocol,
        model,
        latencyMs,
        preview: toolName ? `工具调用：${toolName}` : extractProviderPreview(effectiveProtocol, parsed),
        toolCall: toolName,
        error: toolName ? '' : '模型没有返回工具调用（可能不支持工具或只返回了文本）',
      };
    }
    return {
      success: true,
      ok: true,
      mode,
      status: response.status,
      requestUrl,
      protocol: effectiveProtocol,
      model,
      latencyMs,
      preview: extractProviderPreview(effectiveProtocol, parsed),
    };
  }

  function findTaskMessage(task, messageId = '') {
    if (task?.messagesLoaded === false) ensureTaskMessagesLoaded(task);
    return (Array.isArray(task?.messages) ? task.messages : []).find(message => message.id === messageId);
  }

  function clearTaskFollowUpRetry(task) {
    if (!task) return;
    if (task.followUpRetryTimer) {
      clearTimeout(task.followUpRetryTimer);
      task.followUpRetryTimer = null;
    }
    // 主轮可能正在 await 重试窗口：清理/取消时必须唤醒，不能让它一直等
    const resolve = task.followUpRetryResolve;
    task.followUpRetryResolve = null;
    task.followUpRetryPromise = null;
    if (typeof resolve === 'function') resolve();
  }

  // 失败后不能在同一轮 flush 里立刻重试（超时请求可能已被上游受理，会重复投递）；
  // 交给 unref 定时器做有限次延迟重试，任务取消/删除时自然失效。
  // 收尾窗口（followUpClosing）不再阻止安排重试：主轮收尾期间返回的失败也必须延迟重投，
  // 否则 pending 没有定时器，主轮下一轮 flush 会立即重复投递。
  function scheduleTaskFollowUpRetry(task, delayMs = AGENT_FOLLOW_UP_RETRY_DELAY_MS) {
    // 关闭/半恢复状态下不再安排无法执行的重试，避免主轮或定时器反复空转
    if (!task || task.followUpRetryTimer || shuttingDown || recoveryRequired) return;
    if (task.cancelRequested === true) return;
    if (!Array.isArray(task.followUps) || !task.followUps.some(item => item.state === 'pending')) return;
    const delay = Math.max(200, Number(delayMs) || AGENT_FOLLOW_UP_RETRY_DELAY_MS);
    // 主轮通过这个 promise 等待重试窗口结束，而不是忙等定时器；
    // 定时器触发、clearTaskFollowUpRetry、取消/删除任务时都会 resolve。
    task.followUpRetryPromise = new Promise(resolve => {
      task.followUpRetryResolve = resolve;
    });
    const timer = setTimeout(() => {
      if (task.followUpRetryTimer === timer) task.followUpRetryTimer = null;
      const resolve = task.followUpRetryResolve;
      task.followUpRetryResolve = null;
      task.followUpRetryPromise = null;
      if (typeof resolve === 'function') resolve();
      if (tasks.get(task.id) !== task || task.cancelRequested === true || task.followUpClosing === true) return;
      scheduleTaskFollowUpFlush(task).catch(error => {
        logger.warn?.(`[agent-workbench] 重试跟进消息失败: ${error.message}`);
      });
    }, delay);
    timer.unref?.();
    task.followUpRetryTimer = timer;
  }

  async function admitTaskFollowUp(task, followUp, server) {
    if (!server?.url || !task.opencodeSessionId || followUp.state !== 'pending'
      || !task.followUps.includes(followUp)) return false;
    followUp.state = 'admitting';
    followUp.attempts = Math.max(0, Number(followUp.attempts || 0)) + 1;
    // 每次投递独立 AbortController：cancelTask 可以中断在途 POST，避免返回后再标 sent。
    const controller = new AbortController();
    followUp.abortController = controller;
    task.followUpAbort = controller;
    const message = findTaskMessage(task, followUp.messageId);
    if (message) message.status = 'sending';
    task.messagesDirty = true;
    try {
      try {
        persistFollowUpAdmission(task);
      } catch (cause) {
        const error = createHttpError(503, '无法保存投递状态，未发送跟进消息', 'AGENT_FOLLOW_UP_STORE_FAILED');
        error.cause = cause;
        throw error;
      }
      emitTaskUpdate(task, 'task', true);
      if (followUp.attachmentDigest && followUpAttachmentDigest(followUp.attachments || []) !== followUp.attachmentDigest) {
        throw createHttpError(409, '排队消息附件已变化，未发送跟进消息', 'AGENT_FOLLOW_UP_ATTACHMENT_UNAVAILABLE');
      }
      const result = await requestOpenCodeJson(
        server,
        `/api/session/${encodeURIComponent(task.opencodeSessionId)}/prompt`,
        {
          method: 'POST',
          body: buildOpenCodeFollowUpRequest(task, followUp),
          timeoutMs: 10000,
          signal: controller.signal,
        },
      );
      // await 期间可能已取消/被移除/删除：此时不能把消息标成 sent，也不能重新入队。
      // 主轮收尾窗口（followUpClosing）不属于丢弃理由：POST 已成功就必须落账。
      if (tasks.get(task.id) !== task || !isFollowUpDeliveryActive(task, followUp)) return false;
      const admitted = result?.data && typeof result.data === 'object' ? result.data : result;
      followUp.openCodeMessageId = normalizeOpenCodeMessageId(admitted?.id || extractOpenCodeMessageId(JSON.stringify(result)));
      followUp.admittedAt = new Date().toISOString();
      if (message) {
        message.openCodeMessageId = followUp.openCodeMessageId;
        message.status = 'sent';
        message.error = '';
      }
      // 先标 sent 再出队：flush 依赖状态区分“已投递”和“仍停在 admitting”，避免误判为投递结果被丢弃。
      followUp.state = 'sent';
      task.followUps = task.followUps.filter(item => item.id !== followUp.id);
      if (!task.followUps.some(item => item.state === 'pending')) clearTaskFollowUpRetry(task);
      task.followUpRevision = Math.max(0, Number(task.followUpRevision || 0)) + 1;
      task.updatedAt = followUp.admittedAt;
      addTaskEvent(task, 'info', followUp.delivery === 'steer' ? '补充要求已注入当前执行' : '补充要求已加入 OpenCode 队列');
      task.messagesDirty = true;
      saveFollowUpDeliveryState(task);
      emitTaskUpdate(task, 'task', true);
      persistTasks();
      return true;
    } catch (error) {
      // 取消导致的 abort 不是发送失败：cancelTask 已经写好了 canceled 状态与事件。
      // 只有任务被删除/取消或跟进已被撤回才丢弃结果；收尾窗口中的失败仍要回队列并安排延迟重试。
      if (tasks.get(task.id) !== task || !isFollowUpDeliveryActive(task, followUp)) return false;
      const retryPlan = resolveFollowUpRetryPlan(followUp, error);
      followUp.state = retryPlan.retry ? 'pending' : 'failed';
      followUp.error = normalizeSingleLine(error.message, 500);
      if (message) {
        message.status = followUp.state === 'failed' ? 'error' : 'queued';
        message.error = followUp.state === 'failed' ? `跟进消息未送达：${followUp.error}` : '';
      }
      task.updatedAt = new Date().toISOString();
      addTaskEvent(task, followUp.state === 'failed' ? 'error' : 'warn', followUp.state === 'failed'
        ? `跟进消息发送失败：${followUp.error}；为避免重复执行，请确认上游状态后手动重试`
        : `跟进消息暂未送达（连接未建立），将在 ${Math.max(1, Math.round(retryPlan.delayMs / 1000))} 秒后重试（${followUp.error}）`);
      if (followUp.state === 'failed') {
        task.followUps = task.followUps.filter(item => item.id !== followUp.id);
        if (!task.followUps.some(item => item.state === 'pending')) clearTaskFollowUpRetry(task);
      } else {
        scheduleTaskFollowUpRetry(task, retryPlan.delayMs);
      }
      task.messagesDirty = true;
      saveFollowUpDeliveryState(task);
      emitTaskUpdate(task, 'task', true);
      persistTasks();
      return false;
    } finally {
      if (followUp.abortController === controller) delete followUp.abortController;
      if (task.followUpAbort === controller) task.followUpAbort = null;
    }
  }

  // 投递结果未知时禁止自动重投，避免重复执行。
  function recoverStaleAdmittingFollowUps(task) {
    if (!Array.isArray(task?.followUps)) return false;
    const stale = task.followUps.filter(item => item.state === 'admitting');
    if (!stale.length) return false;
    for (const item of stale) {
      item.state = 'failed';
      const message = findTaskMessage(task, item.messageId);
      if (message && message.status !== 'sent') {
        Object.assign(message, { status: 'error', error: '跟进消息投递结果未知，请确认上游状态后手动重试' });
      }
    }
    task.followUps = task.followUps.filter(item => !stale.includes(item));
    task.messagesDirty = true;
    return true;
  }

  // pending 只能与“仍处于 queued 且正文/投递方式一致”的用户消息配对。
  // 崩溃可能留下 sent/sending/error/canceled 或错正文的配对，此时自动重投会重复执行或发错内容。
  function reconcileRestoredFollowUps(task) {
    if (!Array.isArray(task?.followUps) || !task.followUps.length) return false;
    ensureTaskMessagesLoaded(task);
    const inconsistent = [];
    for (const item of task.followUps) {
      if (item.state !== 'pending') continue;
      const message = findTaskMessage(task, item.messageId);
      const matches = message?.role === 'user'
        && message.status === 'queued'
        && String(message.content || '') === redactAgentText(normalizePrompt(item.prompt))
        && normalizeAgentDelivery(message.delivery) === normalizeAgentDelivery(item.delivery);
      if (!matches) inconsistent.push({ item, message });
    }
    if (!inconsistent.length) return false;
    for (const { message } of inconsistent) {
      // sent/canceled/error 已有明确终态，保留事实；sending 与错正文的 queued 必须收敛为 error。
      if (message && !['sent', 'canceled', 'error'].includes(message.status)) {
        Object.assign(message, {
          status: 'error',
          error: '控制台重启后发现跟进消息与队列状态不一致，为避免重复发送已停止自动投递',
        });
      }
    }
    const removed = new Set(inconsistent.map(entry => entry.item));
    task.followUps = task.followUps.filter(item => !removed.has(item));
    task.messagesDirty = true;
    addTaskEvent(task, 'error', '控制台重启后发现跟进消息与队列状态不一致，已停止自动投递，请确认上游状态后重新发送');
    return true;
  }

  function scheduleTaskFollowUpFlush(task) {
    if (!task?.openCodeServer || !task.opencodeSessionId) return Promise.resolve(false);
    // 关闭/半恢复状态：不发起新投递；主轮和定时器都不应再把消息 POST 给不可用的上游
    if (shuttingDown || recoveryRequired) return Promise.resolve(false);
    if (task.followUpFlushPromise) return task.followUpFlushPromise;
    // 失败后已进入延迟重试窗口：这里直接拒绝自发投递，避免主轮空闲或用户新发跟进绕过
    // 1.5s 延迟，把可能已被上游受理的超时请求再执行一次。
    if (task.followUpRetryTimer) return Promise.resolve(false);
    const promise = (async () => {
      let admitted = false;
      if (recoverStaleAdmittingFollowUps(task)) {
        saveFollowUpDeliveryState(task);
        emitTaskUpdate(task, 'task', true);
      }
      while (!task.cancelRequested && !task.followUpClosing && !shuttingDown && !recoveryRequired) {
        const followUp = task.followUps.find(item => item.state === 'pending');
        if (!followUp || !task.openCodeServer?.url || !task.opencodeSessionId) break;
        admitted = await admitTaskFollowUp(task, followUp, task.openCodeServer) || admitted;
        if (followUp.state === 'admitting') {
          if (tasks.get(task.id) === task && recoverStaleAdmittingFollowUps(task)) {
            saveFollowUpDeliveryState(task);
            emitTaskUpdate(task, 'task', true);
          }
          break;
        }
        // 可恢复失败会回到 pending 并安排延迟重试：本轮必须停止，避免立即重复投递。
        if (followUp.state === 'pending') break;
      }
      return admitted;
    })().finally(() => {
      if (task.followUpFlushPromise === promise) delete task.followUpFlushPromise;
    });
    task.followUpFlushPromise = promise;
    return promise;
  }

  // 所有“队列 + 消息终态 + 附件 + 计数”变更先在候选对象上完成，再同步提交分片与索引。
  // 候选不共享消息/事件/附件数组，落盘失败时原任务对象完全不受影响。
  function cloneTaskForAtomicCommit(task, { forNewTurn = false } = {}) {
    const candidate = {
      ...task,
      followUps: (Array.isArray(task.followUps) ? task.followUps : []).map(item => ({
        ...item,
        ...(Array.isArray(item.attachments) ? { attachments: item.attachments.map(attachment => ({ ...attachment })) } : {}),
      })),
      events: Array.isArray(task.events) ? [...task.events] : [],
      messages: (Array.isArray(task.messages) ? task.messages : []).map(message => ({ ...message })),
      promptAttachments: (Array.isArray(task.promptAttachments) ? task.promptAttachments : []).map(item => ({ ...item })),
      currentAttachments: (Array.isArray(task.currentAttachments) ? task.currentAttachments : []).map(item => ({ ...item })),
      ...(task._deletedMessageIds instanceof Set ? { _deletedMessageIds: new Set(task._deletedMessageIds) } : {}),
    };
    candidate._loadMessages = () => ensureTaskMessagesLoaded(candidate);
    if (forNewTurn) {
      // 新一轮提交前不得取消原任务的在途请求/重试定时器；失败时这些运行时句柄必须原样保留。
      candidate.followUpRetryTimer = null;
      candidate.followUpRetryPromise = null;
      candidate.followUpRetryResolve = null;
      candidate.followUpAbort = null;
      candidate.followUpFlushPromise = null;
    }
    return candidate;
  }

  function commitTaskCandidate(task, candidate) {
    for (const key of Object.keys(task)) {
      if (!Object.hasOwn(candidate, key)) delete task[key];
    }
    const { _loadMessages, ...committed } = candidate;
    Object.assign(task, committed);
  }

  function finishNewTurnCandidateCommit(task, candidate) {
    clearTaskFollowUpRetry(task);
    task.followUpAbort?.abort?.();
    commitTaskCandidate(task, candidate);
  }

  function persistAtomicTaskCandidate(candidate, { includeAttachments = true } = {}) {
    try {
      persistFollowUpAdmission(candidate, { includeAttachments });
    } catch (error) {
      if (error?.code === 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE') throw error;
      logger.warn?.(`[agent-workbench] 保存任务状态失败: ${error.message}`);
      const failure = createHttpError(
        503,
        '无法保存任务状态，消息未加入队列，请稍后重试',
        error.code === 'AGENT_FOLLOW_UP_ATTACHMENT_STORE_FAILED'
          ? error.code
          : 'AGENT_FOLLOW_UP_STORE_FAILED',
      );
      failure.cause = error;
      if (error.recoveryRequired === true) failure.recoveryRequired = true;
      throw failure;
    }
  }

  function readOptionalStoreBuffer(filePath) {
    try {
      return fs.readFileSync(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  function isFollowUpJournalEntryPath(filePath, taskId, indexPath) {
    const resolved = path.resolve(String(filePath || ''));
    return resolved === path.resolve(indexPath)
      || resolved === path.resolve(taskMessageStorePath(taskId))
      || resolved === path.resolve(taskAttachmentStorePath(taskId));
  }

  function parseFollowUpRollbackJournal(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.version !== 1
      || value.sessionFile !== path.basename(sessionStorePath)
      || !isSafeTaskStoreId(value.taskId)
      || ![sessionStorePath, archiveStorePath].includes(value.indexPath)
      || !followUpRollbackPhases.has(value.phase)
      || !Array.isArray(value.entries)
      || value.entries.length === 0) {
      throw new Error('跟进事务回滚日志格式无效');
    }
    const seen = new Set();
    for (const entry of value.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || typeof entry.path !== 'string'
        || !isFollowUpJournalEntryPath(entry.path, value.taskId, value.indexPath)
        || seen.has(entry.path)) {
        throw new Error('跟进事务回滚日志路径无效');
      }
      seen.add(entry.path);
      if (entry.before !== null) {
        if (typeof entry.before !== 'string') throw new Error('跟进事务回滚日志缺少 before buffer');
        const decoded = Buffer.from(entry.before, 'base64');
        if (decoded.toString('base64') !== entry.before) throw new Error('跟进事务回滚日志 buffer 无效');
      }
    }
    if (!seen.has(value.indexPath) || !seen.has(taskMessageStorePath(value.taskId))) {
      throw new Error('跟进事务回滚日志缺少索引或消息分片');
    }
    return value;
  }

  function readFollowUpRollbackJournal() {
    let raw;
    try {
      raw = fs.readFileSync(followUpRollbackJournalPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    return parseFollowUpRollbackJournal(JSON.parse(raw));
  }

  function restoreFollowUpJournalEntry(entry) {
    if (entry.before === null) {
      removeTaskStoreFile(entry.path);
      return;
    }
    writeTaskStoreFileAtomic(entry.path, Buffer.from(entry.before, 'base64'), { durable: true });
  }

  function removeFollowUpRollbackJournal() {
    try {
      fs.rmSync(followUpRollbackJournalPath, { force: true });
      return true;
    } catch (error) {
      // committed/rolled-back 都是终态，删除失败只会留下可安全重试的垃圾日志。
      logger.warn?.(`[agent-workbench] 清理跟进事务回滚日志失败：${error.message}`);
      return false;
    }
  }

  function markFollowUpRecoveryRequired(message) {
    recoveryRequired = true;
    recoveryError = normalizeSingleLine(message, 300);
    resetWorkbenchRuntimeAfterRestoreFailure({ fatal: true });
    logger.warn?.(`[agent-workbench] ${recoveryError}；已进入只读维护态`);
  }

  // 启动时先于任务索引读取重放跨分片事务。非终态日志一律按 before buffer 回滚，
  // 因而也能覆盖“写入已完成但尚未更新阶段”的崩溃窗口。
  function recoverFollowUpRollbackJournal() {
    let journal;
    try {
      journal = readFollowUpRollbackJournal();
    } catch (error) {
      const backupPath = quarantineCorruptFile(followUpRollbackJournalPath, error, '跟进事务回滚日志');
      throw new Error(`跟进事务回滚日志无效${backupPath ? `，已隔离到 ${path.basename(backupPath)}` : '，且备份失败'}：${error.message}`);
    }
    if (!journal) return false;
    if (followUpRollbackTerminalPhases.has(journal.phase)) {
      removeFollowUpRollbackJournal();
      return false;
    }
    const errors = [];
    for (const entry of [...journal.entries].reverse()) {
      try {
        restoreFollowUpJournalEntry(entry);
      } catch (error) {
        errors.push(new Error(`回滚 ${entry.path} 失败：${error.message}`, { cause: error }));
      }
    }
    if (errors.length) {
      journal.phase = 'rollback-failed';
      journal.recoveryRequired = true;
      journal.rollbackErrors = errors.map(error => error.message);
      try {
        writeJsonAtomic(followUpRollbackJournalPath, journal, { durable: true });
      } catch (journalError) {
        logger.warn?.(`[agent-workbench] 更新跟进事务回滚失败阶段时日志写入失败：${journalError.message}`);
      }
      throw new AggregateError(errors, `跟进事务回滚未完成，恢复日志保留在 ${path.basename(followUpRollbackJournalPath)}`);
    }
    journal.phase = 'rolled-back';
    journal.recoveryRequired = false;
    delete journal.rollbackErrors;
    // 未持久化“已回滚”终态就不能继续接受新写入，否则下次启动可能回滚后续事务。
    writeJsonAtomic(followUpRollbackJournalPath, journal, { durable: true });
    removeFollowUpRollbackJournal();
    return true;
  }

  // Commit the affected shards before making the follow-up visible in its index.
  // A durable before-image journal makes rollback replayable after a crash or a
  // second filesystem failure; terminal journals are retired on a later startup.
  function persistFollowUpAdmission(task, { includeAttachments = false } = {}) {
    if (recoveryRequired) throw createHttpError(409, 'Agent 数据恢复失败，已进入只读维护态', 'AGENT_RECOVERY_REQUIRED');
    const indexPath = task.archived === true ? archiveStorePath : sessionStorePath;
    const messagePath = taskMessageStorePath(task.id);
    const attachmentPath = taskAttachmentStorePath(task.id);
    if (storeWritesClosed
      || protectedStorePaths.has(indexPath)
      || (includeAttachments && protectedStorePaths.has(attachmentPath))
      || !messagePath
      || !attachmentPath) {
      throw new Error('任务存储不可写');
    }
    let existingJournal;
    try {
      existingJournal = readFollowUpRollbackJournal();
    } catch (error) {
      markFollowUpRecoveryRequired(`跟进事务回滚日志读取失败：${error.message}`);
      throw createHttpError(409, 'Agent 数据恢复失败，已进入只读维护态', 'AGENT_RECOVERY_REQUIRED');
    }
    if (existingJournal && !followUpRollbackTerminalPhases.has(existingJournal.phase)) {
      markFollowUpRecoveryRequired('发现未完成的跟进事务回滚日志，已停止自动写入');
      throw createHttpError(409, 'Agent 数据恢复失败，已进入只读维护态', 'AGENT_RECOVERY_REQUIRED');
    }
    if (existingJournal) removeFollowUpRollbackJournal();

    const stored = readStoredTaskArray(indexPath);
    if (stored.error) throw stored.error;
    const entries = [];
    const addJournalEntry = filePath => {
      const before = readOptionalStoreBuffer(filePath);
      entries.push({ path: filePath, before: before === null ? null : before.toString('base64') });
    };
    if (includeAttachments) addJournalEntry(attachmentPath);
    addJournalEntry(messagePath);
    addJournalEntry(indexPath);
    const journal = {
      version: 1,
      taskId: task.id,
      sessionFile: path.basename(sessionStorePath),
      indexPath,
      phase: 'prepared',
      recoveryRequired: false,
      createdAt: new Date().toISOString(),
      entries,
    };
    // 任何分片变更前先落盘 before buffer；写日志本身失败时不触碰任务存储。
    writeJsonAtomic(followUpRollbackJournalPath, journal, { durable: true });
    const rollback = [];
    function storeShard(filePath, phase, write) {
      journal.phase = phase;
      writeJsonAtomic(followUpRollbackJournalPath, journal, { durable: true });
      write();
      const entry = entries.find(item => item.path === filePath);
      rollback.push(() => restoreFollowUpJournalEntry(entry));
    }
    try {
      if (includeAttachments) {
        try {
          storeShard(attachmentPath, 'attachments', () => materializeTaskAttachments(task, { durable: true }));
          if ((task.followUps || []).some(item => item.attachments?.length) && !task.attachmentsStored) {
            throw new Error('排队消息附件未写入');
          }
        } catch (cause) {
          // 附件损坏导致的拒绝必须保留 409 语义，不能降级成可重试的存储失败。
          if (cause?.code === 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE') throw cause;
          const error = createHttpError(503, '无法保存排队消息的附件', 'AGENT_FOLLOW_UP_ATTACHMENT_STORE_FAILED');
          error.cause = cause;
          throw error;
        }
      }
      storeShard(messagePath, 'messages', () => materializeTaskMessages(task, { durable: true }));
      if (!task.messagesStored || task.messagesDirty) throw new Error('排队消息未写入');
      const entry = serializeTask(task, {
        includeMessages: false,
        includeSecrets: true,
        includeMessageStore: true,
        omitAttachments: true,
      });
      storeShard(indexPath, 'index', () => {
        writeJsonAtomic(indexPath, [entry, ...stored.items.filter(item => item?.id !== task.id)], { durable: true });
        if (indexPath === archiveStorePath) lastArchivedStoreJson = '';
      });
      journal.phase = 'committed';
      journal.recoveryRequired = false;
      writeJsonAtomic(followUpRollbackJournalPath, journal, { durable: true });
      removeFollowUpRollbackJournal();
    } catch (error) {
      const rollbackErrors = [];
      for (const restore of rollback.reverse()) {
        try { restore(); } catch (restoreError) {
          rollbackErrors.push(restoreError);
          logger.warn?.(`[agent-workbench] 回滚跟进分片失败：${restoreError.message}`);
        }
      }
      if (rollbackErrors.length) {
        journal.phase = 'rollback-failed';
        journal.recoveryRequired = true;
        journal.rollbackErrors = rollbackErrors.map(item => item.message);
        try {
          writeJsonAtomic(followUpRollbackJournalPath, journal, { durable: true });
        } catch (journalError) {
          logger.warn?.(`[agent-workbench] 保留跟进事务回滚失败阶段时日志写入失败：${journalError.message}`);
        }
        markFollowUpRecoveryRequired(`跟进事务回滚失败：${rollbackErrors.map(item => item.message).join('；')}`);
        if (error && typeof error === 'object') {
          error.rollbackErrors = rollbackErrors;
          error.recoveryRequired = true;
        }
        throw error;
      }
      journal.phase = 'rolled-back';
      journal.recoveryRequired = false;
      delete journal.rollbackErrors;
      try {
        writeJsonAtomic(followUpRollbackJournalPath, journal, { durable: true });
      } catch (journalError) {
        markFollowUpRecoveryRequired(`跟进事务已回滚但无法记录完成阶段：${journalError.message}`);
        if (error && typeof error === 'object') error.recoveryRequired = true;
        throw error;
      }
      removeFollowUpRollbackJournal();
      throw error;
    }
  }

  function saveFollowUpDeliveryState(task) {
    if (shuttingDown) return;
    try {
      persistFollowUpAdmission(task);
    } catch (error) {
      logger.warn?.(`[agent-workbench] 保存跟进投递状态失败：${error.message}`);
      persistTasks();
    }
  }

  async function enqueueTaskFollowUp(task, payload = {}) {
    if (task.providerId !== 'opencode' && task.providerId !== 'zcode') {
      throw createHttpError(409, '当前 Agent 提供方不支持运行中跟进', 'AGENT_FOLLOW_UP_UNSUPPORTED');
    }
    if (task.followUpClosing === true || task.stage === 'verify' || task.cancelRequested === true
      || (task.providerId === 'zcode' && task.controlCommand)) {
      throw createHttpError(409, '当前任务正在执行会话操作或收尾，请等待完成后再发送', 'AGENT_FOLLOW_UP_CLOSING');
    }
    if (getZcodeRetainedStateBlocker(task)) {
      throw createHttpError(409, 'ZCode app-server 未确认关闭，无法自动发送跟进消息', 'AGENT_ZCODE_STATE_RETAINED');
    }
    const prompt = normalizePrompt(payload.prompt);
    if (prompt.length < 2) throw createHttpError(400, '请输入需要跟进的内容', 'AGENT_PROMPT_REQUIRED');
    const attachments = normalizeTaskAttachments(payload.attachments);
    assertZcodeAttachmentSupport(task.providerId, attachments);
    if (attachments.some(item => /^image\//i.test(item.mime))) {
      const effectiveModel = task.model
        || (task.customApi?.enabled === true ? task.customApi.model : '')
        || normalizeModel(ConfigControl?.get?.('ai')?.modelType || ConfigControl?.get?.('ai')?.workingModel || '');
      assertAgentImageSupport(effectiveModel);
    }
    // app-server 协议没有轮次中 steer 方法（session/send 在运行中会被上游拒绝），
    // ZCode 的跟进统一排队，等本轮结束后自动作为下一轮发送。
    const delivery = task.providerId === 'zcode' ? 'queue' : normalizeAgentDelivery(payload.delivery);
    const createdAt = new Date().toISOString();
    const messageId = `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const followUp = {
      id: `followup-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      messageId,
      prompt,
      attachments,
      ...(attachments.length ? { attachmentDigest: followUpAttachmentDigest(attachments) } : {}),
      delivery,
      state: 'pending',
      attempts: 0,
      createdAt,
      admittedAt: '',
      error: '',
    };
    const currentFollowUps = Array.isArray(task.followUps) ? task.followUps : [];
    // 不静默截断：达到上限时明确拒绝，避免最早一条排队消息被丢弃却仍显示为 queued
    if (currentFollowUps.length >= AGENT_FOLLOW_UP_LIMIT) {
      throw createHttpError(
        429,
        `排队跟进消息已达到上限 ${AGENT_FOLLOW_UP_LIMIT} 条，请等待当前任务完成后再发送`,
        'AGENT_FOLLOW_UP_LIMIT_REACHED',
      );
    }
    ensureTaskMessagesLoaded(task);
    const includeAttachments = attachments.length > 0 || task.attachmentsDirty === true;
    if (includeAttachments) {
      ensureTaskAttachmentsLoaded(task);
      // 新跟进附件会重写附件分片；分片损坏/读取失败时必须先恢复，不能借新消息覆盖。
      assertTaskAttachmentsAvailable(task);
    }
    const candidate = {
      ...task,
      followUps: [...currentFollowUps, followUp],
      followUpDelivery: delivery,
      turnCount: Math.max(0, Number(task.turnCount || 0)) + (task.providerId === 'zcode' ? 0 : 1),
      updatedAt: createdAt,
      events: [...(task.events || [])],
      messages: [...(task.messages || []), {
        id: messageId,
        role: 'user',
        content: prompt,
        createdAt,
        mode: task.mode,
        status: 'queued',
        delivery,
        attachments: attachmentMessageList(attachments),
      }],
      ...(task._deletedMessageIds instanceof Set ? { _deletedMessageIds: new Set(task._deletedMessageIds) } : {}),
    };
    trimTaskMessages(candidate);
    addTaskEvent(candidate, 'info', task.providerId === 'zcode'
      ? '已收到跟进消息，将在本轮结束后自动发送'
      : (delivery === 'steer' ? '已收到立即调整要求' : '已收到排队跟进要求'));
    try {
      persistFollowUpAdmission(candidate, { includeAttachments });
    } catch (error) {
      if (error?.code === 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE') throw error;
      logger.warn?.(`[agent-workbench] 保存排队消息失败: ${error.message}`);
      const failure = createHttpError(503, '无法保存排队消息，消息未加入队列，请稍后重试',
        error.code === 'AGENT_FOLLOW_UP_ATTACHMENT_STORE_FAILED' ? error.code : 'AGENT_FOLLOW_UP_STORE_FAILED');
      failure.cause = error;
      if (error.recoveryRequired === true) failure.recoveryRequired = true;
      throw failure;
    }
    Object.assign(task, candidate);
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    if (task.openCodeServer && task.opencodeSessionId && task.openCodePromptAdmitted === true) {
      await scheduleTaskFollowUpFlush(task);
    }
    return serializeTaskForClient(task, { includeMessages: true });
  }

  // 待发送队列管理：允许在真正投递前编辑/撤回/调序，避免错误指令直接执行。
  function manageTaskFollowUps(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    assertSessionCommandIdle(task);
    if (!['pending', 'running'].includes(task.status)) {
      throw createHttpError(409, '当前任务已结束，待发送队列不可再修改', 'AGENT_FOLLOW_UP_TASK_INACTIVE');
    }
    const candidate = cloneTaskForAtomicCommit(task);
    ensureTaskMessagesLoaded(candidate);
    const followUps = candidate.followUps;
    const action = String(payload.action || '').trim();
    const followUpId = String(payload.followUpId || '').trim();
    let followUpPromptChanged = false;
    const findPending = id => {
      const item = followUps.find(entry => entry.id === id);
      if (!item) throw createHttpError(404, '未找到该排队消息', 'AGENT_FOLLOW_UP_NOT_FOUND');
      if (item.state !== 'pending') {
        throw createHttpError(409, '该消息正在发送，无法修改', 'AGENT_FOLLOW_UP_BUSY');
      }
      return item;
    };

    if (action === 'update') {
      const item = findPending(followUpId);
      const prompt = normalizePrompt(payload.prompt);
      if (prompt.length < 2) throw createHttpError(400, '请输入需要跟进的内容', 'AGENT_PROMPT_REQUIRED');
      const delivery = candidate.providerId === 'zcode' ? 'queue' : normalizeAgentDelivery(payload.delivery || item.delivery);
      followUpPromptChanged = prompt !== item.prompt;
      item.prompt = prompt;
      item.delivery = delivery;
      const message = findTaskMessage(candidate, item.messageId);
      if (message) {
        message.content = prompt;
        message.delivery = delivery;
      }
      // delivery 不参与消息签名，必须显式标脏，确保索引与消息分片同步更新。
      candidate.messagesDirty = true;
      addTaskEvent(candidate, 'info', '已修改待发送的跟进消息');
    } else if (action === 'remove') {
      const item = findPending(followUpId);
      const message = findTaskMessage(candidate, item.messageId);
      if (message) {
        message.status = 'canceled';
        message.error = '已从待发送队列移除';
      }
      candidate.messagesDirty = true;
      candidate.followUps = followUps.filter(entry => entry.id !== item.id);
      addTaskEvent(candidate, 'warn', '已从待发送队列移除一条跟进消息');
    } else if (action === 'reorder') {
      const ids = Array.isArray(payload.followUpIds)
        ? payload.followUpIds.map(value => String(value || '').trim()).filter(Boolean)
        : [];
      const pending = followUps.filter(entry => entry.state === 'pending');
      const pendingIds = pending.map(entry => entry.id);
      if (ids.length !== pendingIds.length || new Set(ids).size !== ids.length || ids.some(id => !pendingIds.includes(id))) {
        throw createHttpError(400, '排队消息顺序与当前队列不一致，请刷新后重试', 'AGENT_FOLLOW_UP_ORDER_INVALID');
      }
      const byId = new Map(pending.map(entry => [entry.id, entry]));
      const reordered = ids.map(id => byId.get(id));
      const others = followUps.filter(entry => entry.state !== 'pending');
      candidate.followUps = [...reordered, ...others];
      addTaskEvent(candidate, 'info', '已调整待发送队列顺序');
    } else {
      throw createHttpError(400, '不支持的排队消息操作', 'AGENT_FOLLOW_UP_ACTION_INVALID');
    }

    candidate.followUpRevision = Math.max(0, Number(candidate.followUpRevision || 0)) + 1;
    candidate.updatedAt = new Date().toISOString();
    persistAtomicTaskCandidate(candidate, { includeAttachments: false });
    commitTaskCandidate(task, candidate);
    recordWebConsoleOperation({
      action: 'agent_workbench_follow_up',
      method: 'TASK',
      path: `agent-workbench:follow-up:${action}`,
      result: 'success',
      statusCode: 200,
      details: {
        taskId: task.id,
        providerId: task.providerId,
        followUpId,
        action,
        // 审计只记录是否修改与长度，不落用户提示词原文
        ...(action === 'update' ? {
          promptLength: normalizePrompt(payload.prompt).length,
          promptChanged: followUpPromptChanged,
        } : {}),
        order: action === 'reorder' && Array.isArray(payload.followUpIds) ? payload.followUpIds.slice(0, 20) : [],
      },
    });
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return serializeTaskForClient(task, { includeMessages: true });
  }

  function failQueuedFollowUps(task, reason = '任务未成功完成，排队消息未发送', canceled = false) {
    if (!task || !Array.isArray(task.followUps) || !task.followUps.length) return false;
    clearTaskFollowUpRetry(task);
    task.followUpAbort?.abort?.();
    task.followUpAbort = null;
    const hadFollowUps = task.followUps.length > 0;
    let changed = false;
    for (const followUp of task.followUps) {
      const message = findTaskMessage(task, followUp.messageId);
      if (!message) continue;
      message.status = canceled ? 'canceled' : 'error';
      message.error = reason;
      changed = true;
    }
    task.followUps = [];
    task.followUpClosing = false;
    if (changed) {
      task.messagesDirty = true;
      addTaskEvent(task, canceled ? 'warn' : 'error', reason);
    }
    return changed || hadFollowUps;
  }

  // 新一轮开始前清空旧队列时，必须先把对应消息落成失败终态；
  // 否则 UI 里的“排队中”消息会在下一次持久化后直接消失。
  function discardQueuedFollowUpsBeforeNewTurn(task, reason) {
    if (!task || !Array.isArray(task.followUps) || !task.followUps.length) return false;
    ensureTaskMessagesLoaded(task);
    return failQueuedFollowUps(task, reason);
  }

  // ZCode 的一轮任务结束后，把最早排队的跟进消息提升为下一轮；这样运行中发送的
  // 补充要求不会丢失，也不会被 app-server 的「A prompt is already running」拒绝。
  function promoteZcodeQueuedFollowUp(task) {
    if (!task || tasks.get(task.id) !== task || task.cancelRequested || task.followUpClosing
      || shuttingDown || recoveryRequired || getZcodeRetainedStateBlocker(task)) return false;
    const followUp = (Array.isArray(task.followUps) ? task.followUps : [])
      .find(item => item.state === 'pending' && String(item.prompt || '').trim());
    if (!followUp) return false;
    // 提升为下一轮会重写附件分片；损坏/读取失败的旧分片必须先恢复。
    ensureTaskAttachmentsLoaded(task);
    if (task.attachmentsLoadFailed === true || task.attachmentsCorrupt === true) return false;
    const candidate = cloneTaskForAtomicCommit(task, { forNewTurn: true });
    candidate.followUps = candidate.followUps.filter(item => item.id !== followUp.id);
    candidate.promotedFollowUp = {
      messageId: followUp.messageId,
      attachmentCount: followUp.attachments?.length || 0,
      digest: followUp.attachmentDigest || '',
    };
    candidate.followUpAttachmentBinding = candidate.promotedFollowUp;
    const queuedAt = new Date().toISOString();
    candidate.prompt = followUp.prompt;
    candidate.currentPrompt = followUp.prompt;
    candidate.promptPreview = normalizeSingleLine(followUp.prompt, 180);
    candidate.currentAttachments = Array.isArray(followUp.attachments) ? followUp.attachments : [];
    candidate.promptAttachments = candidate.currentAttachments;
    candidate.attachmentsStored = false;
    candidate.attachmentsLoaded = true;
    candidate.attachmentsDirty = candidate.currentAttachments.length > 0;
    candidate.attachmentsCurrentDropped = false;
    candidate.status = 'pending';
    candidate.stage = 'pending';
    candidate.followUpClosing = false;
    candidate.cancelRequested = false;
    candidate.canceled = false;
    candidate.timedOut = false;
    candidate.budgetExceeded = false;
    candidate.budgetExceededAt = '';
    candidate.queuedAt = queuedAt;
    candidate.startedAt = '';
    candidate.finishedAt = '';
    candidate.updatedAt = queuedAt;
    candidate.turnCount = Math.max(0, Number(candidate.turnCount || 0)) + 1;
    resetTaskTurnState(candidate);
    addTaskEvent(candidate, 'info', `本轮结束，开始处理排队的跟进消息（第 ${candidate.turnCount} 轮）`);
    try {
      persistFollowUpAdmission(candidate, {
        includeAttachments: candidate.currentAttachments.length > 0 || candidate.followUps.some(item => item.attachments?.length),
      });
    } catch (error) {
      logger.warn?.(`[agent-workbench] 保存排队消息的下一轮失败：${error.message}`);
      return false;
    }
    finishNewTurnCandidateCommit(task, candidate);
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    scheduleTaskDispatch();
    return true;
  }

  // 轮次结束统一收口排队跟进：普通成功轮提升最早一条；维护命令、失败、取消
  // 都把剩余消息落成失败/取消终态，绝不留在队列里等下一次创建时被静默清空。
  function finalizeZcodeQueuedFollowUps(task, control = null) {
    if (!task || !Array.isArray(task.followUps) || !task.followUps.length) return false;
    const promoted = !control && task.status === 'success' && !task.cancelRequested
      ? promoteZcodeQueuedFollowUp(task)
      : false;
    if (promoted) return true;
    if (!Array.isArray(task.followUps) || !task.followUps.length) return false;
    failQueuedFollowUps(
      task,
      task.canceled
        ? '任务已取消，排队消息未发送'
        : control
          ? `ZCode 会话操作${control.label ? `「${control.label}」` : ''}期间排队的消息未发送，请重新发送`
          : getZcodeRetainedStateBlocker(task)
            ? 'ZCode app-server 未确认关闭，排队消息未发送，请确认状态目录已释放后重新发送'
            : task.status === 'success'
              ? '任务收尾期间排队的消息未发送，请重新发送'
              : `任务未成功完成，排队消息未发送${task.error ? `：${task.error}` : ''}`,
      task.canceled === true,
    );
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return true;
  }

  // ZCode 手动/自动压缩：用同一个状态目录和会话 ID 再跑一次 headless 调用，
  // prompt 用上游的 /compact 维护命令。ZCode 会把 /compact 识别为维护命令（model-only），
  // 不会当成普通用户消息写进会话历史。
  function clearAppServerCloseMarker(task) {
    if (task.errorCode === 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED'
      || (task._appServerCloseErrorCode && task.errorCode === task._appServerCloseErrorCode)) {
      delete task.errorCode;
    }
    delete task.appServerCloseFailed;
    delete task.appServerStateRetained;
    delete task._appServerRetainedOwner;
    delete task._appServerCloseErrorCode;
  }

  function handleAppServerSessionClosed(task, owner, { allowUnowned = true } = {}) {
    if (!task || tasks.get(task.id) !== task || !isAppServerStateRetained(task)) return false;
    // 进程退出的确认只能解除它自己的保护。旧版未记录归属的标记仅由当前普通轮次解除。
    if (task._appServerRetainedOwner) {
      if (task._appServerRetainedOwner !== owner) return false;
    } else if (!allowUnowned || hasBusyZcodeStateTask(task, task.id)) {
      return false;
    }
    clearAppServerCloseMarker(task);
    if (owner === undefined || task._appServerRoundToken === owner) delete task.appServerForceBypass;
    addTaskEvent(task, 'success', 'ZCode app-server 已确认关闭，解除状态目录保留保护');
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return true;
  }

  function applyAppServerCloseOutcome(task, result = {}, { owner, allowClear = true } = {}) {
    if (result.appServerCloseFailed === true || result.stateRetained === true) {
      if (result.stateRetained === false) {
        // 当前进程已经退出，不能清除另一个进程留下的保护或普通任务错误。
        handleAppServerSessionClosed(task, owner, { allowUnowned: allowClear });
        if (allowClear && !isAppServerStateRetained(task)
          && (owner === undefined || task._appServerRoundToken === owner)
          && task.errorCode === 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED') delete task.errorCode;
        addTaskEvent(task, 'warn', 'ZCode app-server 关闭调用失败，但本轮进程已确认退出并完成清理');
        return true;
      }
      task.appServerCloseFailed = true;
      task.appServerStateRetained = true;
      task._appServerRetainedOwner = owner;
      // 本次新产生的保留保护不能使用此前批准的 force。
      delete task.appServerForceBypass;
      task._appServerCloseErrorCode = result.errorCode || 'AGENT_ZCODE_APP_SERVER_CLOSE_FAILED';
      task.errorCode = task._appServerCloseErrorCode;
      addTaskEvent(task, 'error', 'ZCode app-server 关闭失败，已保留运行状态；确认旧进程退出前不能重试/删除/清理状态目录');
      return true;
    }
    if (result.ok === true && allowClear) return handleAppServerSessionClosed(task, owner);
    return false;
  }

  async function compactZcodeSession(task, options = {}) {
    if (!task?.zcodeSessionId || !task?.zcodeTaskId) {
      throw createHttpError(409, '该记录还没有可压缩的 ZCode 会话', 'AGENT_ZCODE_SESSION_UNAVAILABLE');
    }
    assertTaskNotCompacting(task, '会话正在压缩，请稍候');
    assertAppServerStateNotRetained(
      task,
      options.force === true,
      '该会话的 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请使用 force 压缩或重启服务',
    );
    const workbenchRuntimeConfig = normalizeAgentWorkbenchConfig(
      ConfigControl?.get?.('coreConfig')?.tools?.agentWorkbench || {},
    );
    const zcodeLimit = Math.max(1, Number(workbenchRuntimeConfig.zcodeMaxConcurrent) || 1);
    const otherActive = Array.from(tasks.values()).filter(item => (
      item.id !== task.id
      && item.providerId === 'zcode'
      && (item.status === 'running' || item.compacting === true)
    )).length;
    if (otherActive >= zcodeLimit) {
      throw createHttpError(409, 'ZCode 并发已满，请等当前任务结束再压缩', 'AGENT_ZCODE_TASK_BUSY');
    }
    // 分叉任务与父任务共享同一个状态目录（sqlite 会话库），压缩也是独立进程；
    // 同目录已有任务在跑/排队时必须拒绝，否则会同时操作会话库。
    if (hasBusyZcodeStateTask(task, task.id)) {
      throw createHttpError(409, '同一 ZCode 状态目录还有任务在运行或排队，请等它结束再压缩', 'AGENT_ZCODE_STATE_BUSY');
    }
    const auto = options.reason === 'auto';
    if ([...tasks.values()].some(item => item !== task && item.providerId === 'zcode'
      && item.zcodeTaskId === task.zcodeTaskId && isAppServerStateRetained(item))) {
      throw createHttpError(409, '同一 ZCode 状态目录尚未确认关闭', 'AGENT_ZCODE_STATE_RETAINED');
    }
    // 手动压缩跟随当前选择的新模型：调用方显式传入模型时以它为准（含自定义渠道 id），
    // 未传时才回落 task.model。先校验格式再预留目录，非法入参直接 400 且不泄漏目录占用。
    const overrideModel = !auto ? normalizeModel(options.model || '') : '';
    const overrideProviderId = overrideModel ? normalizeModelProviderId(options.providerId || '') : '';
    const releaseDirectory = reserveTaskDirectory(task, { reuseOwn: auto });
    // 手动压缩可附带要求（上游 /compact <instructions>），自动压缩保持默认
    const instructions = auto ? '' : normalizePrompt(options.instructions || '', 3000);
    // 压缩标记必须在任何 await 之前置位：两个并发 summarize 都在 resolveTaskWorkspacePath
    // 之后才置位会互相清标志并同时跑压缩进程。任务级 token 用于 finally 归属校验。
    const compactToken = `compact-${Date.now()}-${crypto.randomUUID()}`;
    task._compactToken = compactToken;
    task.compacting = true;
    try {
      addTaskEvent(task, 'info', auto ? '上下文达到阈值，开始自动压缩…' : '正在压缩 ZCode 会话上下文…');
      emitTaskUpdate(task, 'task', true);
      const workspacePath = await resolveTaskWorkspacePath(task);
      if (!auto) assertOutsideBackupMaintenance();
      // await 之后复核：任务仍是当前记录、压缩仍归本次请求所有；否则放弃且不得清别人的标志
      if (tasks.get(task.id) !== task || task._compactToken !== compactToken || (auto && task.cancelRequested)) {
        throw createHttpError(409, '会话状态已变化，压缩已取消', 'AGENT_TASK_STATE_CHANGED');
      }
      const compactModel = overrideModel || task.model;
      const compactProviderId = overrideModel ? overrideProviderId : task.modelProviderId;
      if (overrideModel) {
        // 同步任务记录：后续自动压缩、下一轮发送与上下文上限查询都沿用这个新选型
        task.model = compactModel;
        task.modelProviderId = compactProviderId;
        addTaskEvent(task, 'info', `本次压缩使用模型：${compactModel}${compactProviderId ? `（提供方 ${compactProviderId}）` : ''}`);
      }
      // 压缩连接也可能在新一轮任务启动后才关闭成功；按当前轮次令牌判断归属，
      // 避免迟到的压缩 finalize 删除新轮次的临时配置。
      const compactRoundToken = task._appServerRoundToken;
      // 除任务/轮次令牌外还要确认同一 zcodeTaskId 没有其他运行/排队/压缩任务：
      // 分叉会话共享状态目录时，旧压缩的 finalize 不能删除活跃兄弟任务的文件。
      const isCompactSessionCurrent = () => isZcodeTaskSessionCurrent(task, compactRoundToken);
      const commonCompactOptions = {
        taskId: task.zcodeTaskId,
        resumeSessionId: task.zcodeSessionId,
        ...zcodeStateRootOptions(),
        keepStateOnSuccess: true,
        maxConcurrent: workbenchRuntimeConfig.zcodeMaxConcurrent,
        workspaceDir: workspacePath,
        attachments: [],
        vision: false,
        // 压缩只走模型，不需要文件/终端权限；用 plan 档避免触发写入审批
        permissionMode: 'plan',
        allowFullAccess: false,
        allowTerminal: false,
        aiConfig: ConfigControl?.get?.('ai') || {},
        model: compactModel,
        requestedProviderId: compactProviderId,
        customApi: task.customApi,
        modelProviders: workbenchRuntimeConfig.modelProviders,
        reasoningLevel: resolveZcodeReasoningLevel(task.variant),
        allowNetwork: false,
        timeoutMs: 180000,
      };
      let result = null;
      let appServerResult = null;
      const useNativeCompact = workbenchRuntimeConfig.zcodeRuntimeMode !== 'cli';
      let appServerClosed = false;
      if (useNativeCompact) {
        result = await runZcodeAppServerTask({
          ...commonCompactOptions,
          prompt: '',
          nativeControl: { type: 'compact', instructions },
          isSessionCurrent: isCompactSessionCurrent,
          onSessionClosed: () => {
            appServerClosed = true;
            handleAppServerSessionClosed(task, compactToken, { allowUnowned: false });
          },
        });
        appServerResult = result;
        if (shouldFallbackZcodeAppServerToCli(result, ['AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED'])) {
          addTaskEvent(task, 'warn', 'app-server 压缩能力不可用，已回退到 CLI 运行时');
          result = await invokeCompactZcodeTask({
            ...commonCompactOptions,
            prompt: instructions ? `/compact ${instructions}` : '/compact',
          });
          appServerResult = null;
        }
      } else {
        result = await invokeCompactZcodeTask({
          ...commonCompactOptions,
          prompt: instructions ? `/compact ${instructions}` : '/compact',
        });
      }
      // 只让真实的 app-server 结果更新关闭失败标记；CLI 结果不能清除上一轮保留保护
      if (appServerResult) {
        applyAppServerCloseOutcome(task, appServerResult, { owner: compactToken, allowClear: false });
        if (appServerClosed) handleAppServerSessionClosed(task, compactToken, { allowUnowned: false });
      }
      if (!result?.ok) {
        throw new Error(result?.error || 'ZCode 压缩失败');
      }
      const used = Number(result.contextUsed);
      if (Number.isFinite(used) && used >= 0) task.contextUsage = used;
      const limit = lookupAgentModelContextLimit(task.model || '')
        || Number(result.reportedContextWindow)
        || Number(result.contextWindow)
        || Number(workbenchRuntimeConfig.manualContextLimit)
        || 0;
      if (limit > 0) task.contextLimit = limit;
      task.lastCompactedAt = new Date().toISOString();
      const usageText = Number.isFinite(used) && used >= 0 ? `，当前约 ${used} Token` : '';
      addTaskEvent(task, 'success', `ZCode 会话上下文已压缩${usageText}`);
      return { compacted: true, usage: Number(task.contextUsage || 0), limit: Number(task.contextLimit || 0) };
    } catch (error) {
      addTaskEvent(task, 'warn', `ZCode 上下文压缩失败：${error.message}`);
      throw error;
    } finally {
      releaseDirectory();
      // 只有 token 仍属于本次请求才清除：删除/重置/另一次压缩接管后不能把新状态改为空闲
      if (tasks.get(task.id) === task && task._compactToken === compactToken) {
        delete task._compactToken;
        task.compacting = false;
        task.updatedAt = new Date().toISOString();
        persistTasks();
        emitTaskUpdate(task, 'task', true);
        // 压缩期间可能积压了排队任务/跟进消息：结束后立即重新调度
        scheduleTaskDispatch();
      }
    }
  }

  async function maybeAutoCompactZcodeSession(task) {
    const config = getConfig();
    if (!task?.zcodeSessionId || !task?.zcodeTaskId) return;
    const shouldCompact = shouldAutoCompactZcodeContext({
      enabled: config.autoCompactEnabled,
      usage: task.contextUsage,
      limit: task.contextLimit,
      threshold: config.autoCompactThreshold,
      lastCompactedAt: task.lastCompactedAt,
    });
    if (!shouldCompact) return;
    try {
      await compactZcodeSession(task, { reason: 'auto' });
    } catch (error) {
      logger.warn?.(`[agent-workbench] ZCode 自动压缩失败，将继续本轮任务: ${error.message}`);
    }
  }

  // ZCode 维护命令统一走任务队列：与普通轮次共享并发控制、SSE 事件、取消与收尾逻辑，
  // 区别只在于 prompt 用上游斜杠命令、不落用户消息、不做空响应/写入违规判定。
  function queueZcodeControlCommand(task, options = {}) {
    if (!task || task.providerId !== 'zcode') {
      throw createHttpError(400, '该操作只适用于 ZCode 会话', 'AGENT_ZCODE_CONTROL_UNSUPPORTED');
    }
    if (!task.zcodeSessionId || !task.zcodeTaskId) {
      throw createHttpError(409, '该会话还没有可控制的 ZCode 上下文，请先完成一轮对话', 'AGENT_ZCODE_SESSION_UNAVAILABLE');
    }
    assertTaskNotCompacting(task, '会话正在压缩上下文，请等压缩完成后再操作');
    assertAppServerStateNotRetained(
      task,
      options.force === true,
      '该会话的 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请使用 force 执行该操作或重启服务',
    );
    if (task.status === 'pending' || task.status === 'running') {
      throw createHttpError(409, '会话正在执行，请等待本轮完成后再操作', 'AGENT_SESSION_BUSY');
    }
    const config = getConfig();
    const now = new Date().toISOString();
    const kind = String(options.kind || '').trim();
    if (!['goal', 'rewind', 'fork'].includes(kind)) {
      throw createHttpError(400, '不支持的 ZCode 会话操作', 'AGENT_ZCODE_CONTROL_INVALID');
    }
    const command = String(options.command || '').trim();
    if (!command) {
      throw createHttpError(400, 'ZCode 会话命令不能为空', 'AGENT_ZCODE_CONTROL_COMMAND_REQUIRED');
    }
    assertNoTaskContinuation(task);
    if (options.force === true && isAppServerStateRetained(task)) task.appServerForceBypass = true;
    task.controlCommand = {
      kind,
      command,
      label: normalizeSingleLine(options.label || '正在执行 ZCode 会话操作…', 200),
      checkpointId: String(options.checkpointId || '').slice(0, 160),
      queuedAt: now,
      // 目标命令在写档下会直接继续执行，命令中心只回模型正文；保留动作与目标文本用于兜底状态
      goalAction: kind === 'goal' ? String(options.goalAction || '') : '',
      goalObjective: kind === 'goal' ? normalizePrompt(options.goalObjective || '', 2000) : '',
    };
    task.zcodePendingFork = null;
    task.status = 'pending';
    task.stage = 'pending';
    task.queuedAt = now;
    task.startedAt = '';
    task.finishedAt = '';
    task.updatedAt = now;
    task.timeoutMs = clampInteger(options.timeoutMs, config.timeoutMs, 60000, config.timeoutMs);
    task.cancelRequested = false;
    task.canceled = false;
    task.timedOut = false;
    resetTaskTurnState(task);
    // 维护命令不使用附件；清掉上一轮 currentAttachments 并落持久化标记，
    // 否则 pending 任务重启后会把旧图片当作普通轮次附件重新发送。
    ensureTaskAttachmentsLoaded(task);
    task.currentAttachments = [];
    task.attachmentsDirty = true;
    task.attachmentsCurrentDropped = true;
    // 只有真正触发上游执行的维护命令才计一轮；暂停/清除目标只是会话状态变更
    if (options.countTurn === true) task.turnCount = Math.max(0, Number(task.turnCount || 0)) + 1;
    addTaskEvent(task, 'info', task.controlCommand.label);
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    scheduleTaskDispatch();
    return serializeTaskForClient(task, { includeMessages: true });
  }

  function setZcodeGoal(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    const action = String(payload.action || 'set').trim().toLowerCase();
    if (!['set', 'replace', 'pause', 'resume', 'clear'].includes(action)) {
      throw createHttpError(400, '不支持的会话目标操作', 'AGENT_ZCODE_GOAL_ACTION_INVALID');
    }
    let command = '';
    let label = '';
    if (action === 'set' || action === 'replace') {
      if (payload.confirmed !== true) {
        throw createHttpError(428, '设置会话目标会让 ZCode 自动继续执行，请确认后再提交', 'AGENT_ZCODE_GOAL_CONFIRMATION_REQUIRED');
      }
      const objective = normalizePrompt(payload.objective || '', 2000);
      if (objective.length < 2) {
        throw createHttpError(400, '请输入需要 ZCode 达成的会话目标', 'AGENT_ZCODE_GOAL_REQUIRED');
      }
      command = buildZcodeGoalCommand('set', objective);
      label = task.zcodeGoal ? '正在替换会话目标并继续执行…' : '正在设置会话目标并继续执行…';
    } else if (action === 'pause') {
      command = buildZcodeGoalCommand('pause');
      label = '正在暂停会话目标…';
    } else if (action === 'resume') {
      command = buildZcodeGoalCommand('resume');
      label = '正在恢复会话目标…';
    } else {
      command = buildZcodeGoalCommand('clear');
      label = '正在清除会话目标…';
    }
    return queueZcodeControlCommand(task, {
      kind: 'goal',
      command,
      label,
      goalAction: action,
      goalObjective: action === 'set' || action === 'replace'
        ? normalizePrompt(payload.objective || '', 2000)
        : '',
      timeoutMs: 1800000,
      countTurn: action === 'set' || action === 'replace',
      force: payload.force === true,
    });
  }

  function runZcodeCheckpointAction(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    if (payload.confirmed !== true) {
      throw createHttpError(428, '回退或分叉会覆盖工作区文件，请确认后再提交', 'AGENT_ZCODE_CHECKPOINT_CONFIRMATION_REQUIRED');
    }
    const action = String(payload.action || '').trim().toLowerCase();
    if (!['rewind', 'fork'].includes(action)) {
      throw createHttpError(400, '不支持的检查点操作', 'AGENT_ZCODE_CHECKPOINT_ACTION_INVALID');
    }
    let target;
    let command;
    try {
      target = normalizeZcodeCheckpointTarget(payload.checkpointId || '');
      command = buildZcodeCheckpointCommand(action, target);
    } catch (error) {
      throw createHttpError(400, error.message || '检查点参数不正确', 'AGENT_ZCODE_CHECKPOINT_INVALID');
    }
    const targetLabel = target === 'latest' ? '最新检查点' : target;
    const label = action === 'rewind'
      ? `正在回退工作区到${targetLabel}…`
      : `正在从${targetLabel}分叉会话…`;
    return queueZcodeControlCommand(task, {
      kind: action,
      command,
      label,
      checkpointId: target === 'latest' ? '' : target,
      timeoutMs: 900000,
      countTurn: true,
      force: payload.force === true,
    });
  }

  // 从 ZCode 会话库补齐事件流可能错过的目标、检查点与累计用量。
  // 会话库是只读读取；任务运行中也可以读（WAL），但当前轮未落库的部分仍以事件流为准。
  // persist=false 时仅投影到响应快照，保留运行中任务的值。
  async function refreshZcodeSessionState(taskId = '', options = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    if (task.providerId !== 'zcode') {
      throw createHttpError(400, '该操作只适用于 ZCode 会话', 'AGENT_ZCODE_CONTROL_UNSUPPORTED');
    }
    if (!task.zcodeSessionId || !task.zcodeTaskId) {
      throw createHttpError(409, '该会话还没有 ZCode 上下文，无法读取会话库', 'AGENT_ZCODE_SESSION_UNAVAILABLE');
    }
    const dbPath = resolveZcodeTaskSessionDb(task);
    const sessionId = task.zcodeSessionId;
    const stateTaskId = task.zcodeTaskId;
    const roundToken = task._appServerRoundToken;
    const persist = options.persist !== false;
    const view = persist ? task : takeTaskSnapshot(task);
    const state = await Promise.resolve().then(() => readSessionState({ dbPath, sessionId, messageLimit: 0 })).catch(error => {
      throw createHttpError(500, error.message || '读取 ZCode 会话库失败', error.code || 'AGENT_ZCODE_SESSION_STORE_FAILED');
    });
    if (persist) assertOutsideBackupMaintenance();
    if (persist && (tasks.get(task.id) !== task || task.zcodeTaskId !== stateTaskId
      || task.zcodeSessionId !== sessionId || task._appServerRoundToken !== roundToken)) {
      throw createHttpError(409, '会话状态已变化，请刷新后重试', 'AGENT_TASK_STATE_CHANGED');
    }
    const serializeView = () => serializeTaskForClient(view, { includeMessages: true });
    if (!state) {
      return {
        success: true,
        refreshed: false,
        reason: 'ZCode 会话库不存在或暂不可读（可能已被清理）',
        task: serializeView(),
      };
    }
    // undefined 表示目标读取失败；null 表示会话库中已清除目标。
    if (state.goal !== undefined) view.zcodeGoal = normalizeZcodeGoal(state.goal);
    if (Array.isArray(state.checkpoints) && state.checkpoints.length) {
      view.zcodeCheckpoints = state.checkpoints.reduce(
        (items, checkpoint) => mergeZcodeCheckpoints(items, checkpoint),
        normalizeZcodeCheckpointList(view.zcodeCheckpoints),
      );
    }
    if (state.usage) view.zcodeSessionUsage = normalizeZcodeSessionUsage(state.usage);
    view.zcodeStateRefreshedAt = new Date().toISOString();
    if (persist) {
      if (state.usage) enforceTaskBudget(task);
      persistTasks();
      emitTaskUpdate(task, 'task', true);
    }
    return { success: true, refreshed: true, task: serializeView() };
  }

  function takeTaskSnapshot(task) {
    const snapshot = { ...task };
    if (snapshot.messagesLoaded === false) {
      snapshot.messages = readAllTaskMessages(snapshot, { snapshot: true });
      snapshot.messagesLoaded = true;
    }
    return snapshot;
  }

  // 中途切换模式/模型：ZCode 的权限档与模型是「每次调用」参数，写入任务记录后下一轮生效。
  // 运行中的轮次不允许改，避免收尾判定（写入违规/空响应）与任务记录不一致。
  function updateZcodeSessionConfig(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    if (task.providerId !== 'zcode') {
      throw createHttpError(400, '该操作只适用于 ZCode 会话', 'AGENT_ZCODE_CONTROL_UNSUPPORTED');
    }
    if (!task.zcodeSessionId) {
      throw createHttpError(409, '该会话还没有可切换的 ZCode 上下文，请先完成一轮对话', 'AGENT_ZCODE_SESSION_UNAVAILABLE');
    }
    if (task.status === 'pending' || task.status === 'running') {
      throw createHttpError(409, '会话正在执行，请等待本轮完成后再切换', 'AGENT_SESSION_BUSY');
    }
    const config = getConfig();
    const mode = payload.mode === undefined ? normalizeMode(task.mode) : normalizeMode(payload.mode);
    if (isWriteMode(mode)) {
      if (!config.writeEnabled) {
        throw createHttpError(403, 'Agent 实际修改功能尚未启用', 'AGENT_WRITE_DISABLED');
      }
      if (config.writableWorkspaces[task.workspaceId] !== true) {
        throw createHttpError(403, '所选工作目录没有获得 Agent 写入授权', 'AGENT_WRITE_WORKSPACE_DENIED');
      }
      if (task.writeConfirmed !== true && payload.writeConfirmed !== true) {
        throw createHttpError(428, '切换到实际修改模式需要单独确认写入风险', 'AGENT_WRITE_CONFIRMATION_REQUIRED');
      }
    }
    const model = payload.model === undefined ? normalizeModel(task.model) : normalizeModel(payload.model);
    const modelProviderId = payload.modelProviderId === undefined
      ? normalizeModelProviderId(task.modelProviderId)
      : normalizeModelProviderId(payload.modelProviderId);
    const variant = payload.variant === undefined
      ? normalizeModelVariant(task.variant)
      : normalizeModelVariant(payload.variant);
    task.mode = mode;
    task.model = model;
    task.modelProviderId = modelProviderId;
    task.variant = variant;
    task.agent = isFullAccessMode(mode) ? 'build' : (isWriteMode(mode) ? (task.agent || 'build') : 'plan');
    // 权限标志跟随新档位重置：从完全访问切回只读时必须收回联网/全目录/终端权限
    if (isFullAccessMode(mode)) {
      task.allowNetwork = true;
      task.allowAllDirectories = true;
      task.allowTerminal = true;
    } else if (isWriteMode(mode)) {
      task.allowNetwork = config.allowNetwork === true;
      task.allowAllDirectories = config.allowAllDirectories === true;
      task.allowTerminal = config.allowTerminal === true;
    } else {
      task.allowNetwork = config.allowNetwork === true;
      task.allowAllDirectories = config.allowAllDirectories === true;
      task.allowTerminal = false;
    }
    if (isWriteMode(mode) && payload.writeConfirmed === true) task.writeConfirmed = true;
    task.updatedAt = new Date().toISOString();
    addTaskEvent(task, 'success', `会话运行配置已更新：${getAgentModeLabelForAudit(mode)}${model ? ` · ${model}` : ''}${variant ? ` · 思考 ${variant}` : ''}（下一轮生效）`);
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return serializeTaskForClient(task, { includeMessages: true });
  }

  function getAgentModeLabelForAudit(mode = '') {
    return { analyze: '只读分析', patch: '补丁建议', edit: '实际修改', full: '完全访问' }[normalizeMode(mode)] || '只读分析';
  }

  // 分叉出来的会话与父任务共享 ZCode 状态目录（会话库在里面），但使用新的会话 ID；
  // 控制台侧只保留分叉点之后的对话，原生上下文由上游从检查点复制。
  function createForkedZcodeTask(source, fork) {
    const createdAt = new Date().toISOString();
    const sourceTitle = normalizeSingleLine(source.title || 'Agent 会话', 70);
    const checkpointLabel = fork.checkpointId || '最新检查点';
    const clone = {
      id: `agent-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      opencodeSessionId: '',
      zcodeSessionId: fork.sessionId,
      zcodeTaskId: source.zcodeTaskId,
      zcodeGoal: normalizeZcodeGoal(source.zcodeGoal),
      zcodeCheckpoints: [],
      forkedFromTaskId: source.id,
      forkedFromSessionId: source.zcodeSessionId || '',
      lastRewindAt: '',
      lastForkAt: createdAt,
      title: normalizeSingleLine(`${sourceTitle}（分叉）`, 80),
      providerId: 'zcode',
      providerLabel: source.providerLabel || 'ZCode',
      workspaceId: source.workspaceId,
      workspaceLabel: source.workspaceLabel,
      workspacePath: source.workspacePath,
      projectInstructions: source.projectInstructions || getWorkspaceInstructions(source.workspaceId),
      worktree: source.worktree ? { ...source.worktree } : null,
      agent: source.agent,
      mode: source.mode,
      model: source.model,
      modelProviderId: source.modelProviderId,
      variant: source.variant,
      customApi: source.customApi,
      allowNetwork: source.allowNetwork === true,
      allowAllDirectories: source.allowAllDirectories === true,
      allowTerminal: source.allowTerminal === true,
      pendingPermissions: [],
      pendingQuestions: [],
      currentAttachments: [],
      promptAttachments: [],
      attachmentsStored: false,
      attachmentsLoaded: true,
      attachmentsDirty: false,
      attachmentsCurrentDropped: true,
      prompt: '',
      currentPrompt: '',
      promptPreview: `从「${sourceTitle}」分叉`,
      turnCount: 0,
      workflowRuns: [],
      messages: [{
        id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        role: 'assistant',
        openCodeMessageId: '',
        zcodeSessionId: fork.sessionId,
        content: `已从「${sourceTitle}」的 ${checkpointLabel} 分叉，恢复 ${fork.restoredFileCount || 0} 个文件。\n此后的对话会从这里继续，父会话不受影响。`,
        processSegments: [],
        reasoning: '',
        tools: [],
        createdAt,
        finishedAt: createdAt,
        elapsedMs: 0,
        mode: source.mode,
        status: 'success',
        error: '',
        stderrText: '',
        changedFiles: [],
        diffStat: '',
        diffText: '',
        usage: { input: 0, output: 0, total: 0 },
      }],
      followUps: [],
      followUpDelivery: 'queue',
      followUpRevision: 0,
      followUpClosing: false,
      openCodePromptAdmitted: false,
      writeConfirmed: source.writeConfirmed === true,
      timeoutMs: source.timeoutMs,
      status: 'success',
      stage: 'forked',
      queuedAt: '',
      queuePosition: 0,
      resumeCount: 0,
      priority: source.priority || 'normal',
      retryCount: 0,
      createdAt,
      startedAt: '',
      finishedAt: createdAt,
      updatedAt: createdAt,
      outputText: '',
      stderrText: '',
      error: '',
      events: [],
      command: [],
      cancelRequested: false,
      canceled: false,
      timedOut: false,
      workspaceChanged: false,
      gitCheckAvailable: false,
      gitCleanBefore: false,
      gitBaseline: null,
      changedFiles: [],
      filesChanged: [],
      diffStat: '',
      diffText: '',
      archived: false,
      pinned: false,
      tokenBudget: Math.max(0, Number(source.tokenBudget || 0)),
      costBudget: Math.max(0, Number(source.costBudget || 0)),
      usage: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
      contextUsage: 0,
      contextLimit: source.contextLimit || 0,
      lastCompactedAt: '',
    };
    addTaskEvent(clone, 'success', `从 ${checkpointLabel} 分叉，恢复 ${fork.restoredFileCount || 0} 个文件`);
    tasks.set(clone.id, clone);
    pruneTasks();
    return clone;
  }

  // ZCode 一次性子进程任务：不进 OpenCode 运行时池，事件桥接到工作台流式 UI 与审计后进程自动退出
  async function runZcodeWorkbenchTask(task) {
    // 同一 task 对象会被后续轮次复用：用轮次令牌区分旧连接的后台 finalize，
    // 避免旧轮次关闭成功时删除新轮次刚写入的 provider_config/.env/owner。
    // 旧 controller 即使尚未关闭也属于上一轮，不能让本轮取消误停旧连接。
    delete task._appServerSession;
    const appServerRoundToken = `${Date.now()}-${crypto.randomUUID()}`;
    task._appServerRoundToken = appServerRoundToken;
    // 归属校验同时排除共享 zcodeTaskId 的活跃兄弟任务（分叉），避免旧 finalize 删新文件
    const isAppServerSessionCurrent = () => isZcodeTaskSessionCurrent(task, appServerRoundToken);
    let appServerClosed = false;
    const onAppServerSessionClosed = () => {
      appServerClosed = true;
      const current = isAppServerSessionCurrent();
      if (tasks.get(task.id) === task && task._appServerRoundToken === appServerRoundToken) delete task._appServerSession;
      handleAppServerSessionClosed(task, appServerRoundToken, { allowUnowned: current });
    };
    const config = getConfig();
    // 重启后恢复的待执行任务可能仍是懒加载状态：收尾追加消息前先合并分片
    ensureTaskMessagesLoaded(task);
    ensureTaskAttachmentsLoaded(task);
    assertTaskAttachmentsAvailable(task);
    const control = task.controlCommand && typeof task.controlCommand === 'object' ? task.controlCommand : null;
    const controlIsGoal = control?.kind === 'goal';
    task.openCodePromptAdmitted = false;
    task.outputText = '';
    task.liveOutputText = '';
    task.liveStatus = '';
    task.liveToolCount = 0;
    task.liveToolName = '';
    task.liveTools = [];
    task.liveToolSeq = 0;
    resetLiveTimeline(task);
    task.liveReasoningText = '';
    task.reasoningText = '';
    task.stderrText = '';
    task.error = '';
    task.command = [];
    task.cancelRequested = false;
    task.canceled = false;
    task.timedOut = false;
    task.workspaceChanged = false;
    task.changedFiles = [];
    task.filesChanged = [];
    task.diffStat = '';
    task.gitBaseline = null;
    task.diffText = '';
    task.pendingPermissions = [];
    task.pendingQuestions = [];
    task.status = 'running';
    task.stage = 'precheck';
    task.startedAt = new Date().toISOString();
    task.updatedAt = task.startedAt;
    addTaskEvent(task, 'info', '开始 ZCode 任务安全检查');
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    task.workspacePath = await resolveTaskWorkspacePath(task);
    const beforeGitStatus = await readGitStatus(task.workspacePath);
    task.gitCheckAvailable = beforeGitStatus !== null;
    task.gitCleanBefore = beforeGitStatus === '';
    task.gitBaseline = await captureTaskGitBaseline(task.workspacePath, beforeGitStatus);
    if (isWriteMode(task.mode) && beforeGitStatus === null) {
      addTaskEvent(task, 'warn', '无法读取 Git 状态，将继续执行，但无法自动汇总文件改动');
    } else if (isWriteMode(task.mode) && beforeGitStatus) {
      addTaskEvent(task, 'warn', '工作目录已有未提交修改，将继续执行；请根据备份和任务前后的差异自行核对');
    }
    // 基线缺失/被截断时收尾无法按基线过滤，会把任务开始前就存在的改动也算进本轮。
    // 必须明说，否则「300 个文件已更改」看起来像 agent 干的。
    if (beforeGitStatus !== null && beforeGitStatus !== '' && !task.gitBaseline?.available) {
      addTaskEvent(task, 'warn', '任务基线建立失败：本轮文件改动面板会包含任务开始前就存在的修改，请人工核对');
    } else if (task.gitBaseline?.truncated) {
      addTaskEvent(task, 'warn', `任务基线只覆盖前 ${task.gitBaseline.files.length} 个未提交文件（共 ${task.gitBaseline.totalCount} 个）：超出部分会被算作本轮改动`);
    }
    // 续接轮次先按控制台阈值判断是否需要压缩：ZCode 没有可实时查询的会话状态，
    // 用上一轮落库的 contextUsage/contextLimit 判断；首轮没有会话 ID，不会触发。
    // 维护命令（回退/分叉/暂停目标）本身不产生长上下文，只有设置目标可能触发新一轮执行，才需要压缩
    if (!task.cancelRequested && (!control || controlIsGoal)
      && task.zcodeSessionId && task.zcodeTaskId && Number(task.contextUsage) > 0) {
      assertZcodeDispatchState(task);
      await maybeAutoCompactZcodeSession(task);
    }
    if (task.cancelRequested) {
      task.canceled = true;
      task.status = 'canceled';
      task.stage = 'canceled';
      task.error = '任务已取消';
      task.finishedAt = new Date().toISOString();
      task.updatedAt = task.finishedAt;
      addTaskEvent(task, 'warn', '任务已取消');
      persistTasks();
      emitTaskUpdate(task, 'task', true);
      return;
    }
    // 自动压缩与预检期间可能新增关闭失败标记，执行前必须再次复核。
    assertZcodeDispatchState(task);
    if (task.promotedFollowUp || (task.followUpAttachmentBinding && task.retryCount > 0 && !task.attachmentsCurrentDropped)) {
      requireBoundFollowUpAttachments(task, task.currentAttachments || []);
      // A restart after runtime handoff must park this turn rather than replay it.
      try {
        persistFollowUpAdmission(task, { includeAttachments: (task.currentAttachments || []).length > 0 });
      } catch (cause) {
        const error = createHttpError(503, '无法保存跟进执行状态，未发送跟进消息', 'AGENT_FOLLOW_UP_STORE_FAILED');
        error.cause = cause;
        throw error;
      }
    }
    const workbenchRuntimeConfig = normalizeAgentWorkbenchConfig(ConfigControl?.get?.('coreConfig')?.tools?.agentWorkbench || {});
    const zcodeTaskId = createBundledZcodeTaskId();
    // 只在首回合写入：续接轮次必须保留父回合的 zcodeTaskId（状态目录键），否则 --resume 读不到会话库
    if (!task.zcodeTaskId) task.zcodeTaskId = zcodeTaskId;
    task.stage = 'running';
    task.command = ['zcode', '-p', '[PROMPT]', '--cwd', task.workspacePath];
    addTaskEvent(task, 'info', `正在调用 ${task.providerLabel || 'ZCode'}（${isFullAccessMode(task.mode) ? '完全访问' : isWriteMode(task.mode) ? '受控写入' : '只读'}档）`);
    emitTaskUpdate(task, 'task', true);
    const handleZcodeRuntimeEvent = async event => {
          if (task.promotedFollowUp && !task.cancelRequested
            && ['text', 'reasoning', 'tool_call', 'checkpoint', 'result'].includes(event.type)) {
            settlePromotedFollowUp(task, 'sent');
            saveFollowUpDeliveryState(task);
          }
          if (event.type === 'text_start') {
            // 新的一段正文开始：上一段已定稿，另起一段（段间通常夹着工具调用）
            emitLiveTimelineItems(task, startLiveTimelineTextSegment(task));
            task.liveOutputSegments = Array.isArray(task.liveOutputSegments) ? task.liveOutputSegments : [];
            if (String(task.liveOutputText || '').trim()) {
              task.liveOutputSegments.push(String(task.liveOutputText));
            }
            task.liveOutputText = '';
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, { outputSegments: task.liveOutputSegments, outputText: '' });
            return;
          }
          if (event.type === 'text_end') {
            breakLiveTimelineText(task);
            // 段结束：把当前缓冲归档为独立一段，后续文本属于下一段
            task.liveOutputSegments = Array.isArray(task.liveOutputSegments) ? task.liveOutputSegments : [];
            if (String(task.liveOutputText || '').trim()) {
              task.liveOutputSegments.push(String(task.liveOutputText));
              task.liveOutputText = '';
            }
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, { outputSegments: task.liveOutputSegments, outputText: '' });
            return;
          }
          if (event.type === 'text') {
            // 开始输出正文说明本轮思考已结束；上游若漏发 reasoning_end，这里兜底收起思考条
            emitLiveTimelineItems(task, appendLiveTimelineTextDelta(task, event.text || ''));
            if (task.liveReasoningText) {
              task.liveReasoningText = '';
              emitTaskDelta(task, { liveReasoning: '' });
            }
            task.liveOutputText = appendLimited(task.liveOutputText, event.text || '');
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, { outputText: task.liveOutputText });
            return;
          }
          if (event.type === 'reasoning') {
            emitLiveTimelineItems(task, appendLiveTimelineReasoningDelta(task, event.text || ''));
            task.liveReasoningText = appendLimited(task.liveReasoningText, event.text || '', 4000);
            task.reasoningText = appendLimited(task.reasoningText || '', event.text || '', 20000);
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, { liveReasoning: task.liveReasoningText });
            return;
          }
          if (event.type === 'reasoning_end') {
            // 思考结束：清空推理缓冲，关闭悬浮思考条（后续工具/正文阶段不再显示旧思考）
            emitLiveTimelineItems(task, endLiveTimelineReasoning(task));
            task.liveReasoningText = '';
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, { liveReasoning: '' });
            return;
          }
          if (event.type === 'todo') {
            task.todo = normalizeTodoItems(event.todos);
            task.updatedAt = new Date().toISOString();
            emitTaskUpdate(task, 'task', true);
            persistTasks();
            return;
          }
          if (event.type === 'checkpoint') {
            // 检查点事件带完整 ID 与文件数，是本控制台唯一能拿到的检查点来源
            task.zcodeCheckpoints = mergeZcodeCheckpoints(task.zcodeCheckpoints, event.checkpoint);
            task.updatedAt = new Date().toISOString();
            emitTaskUpdate(task, 'task', false);
            persistTasks();
            return;
          }
          if (event.type === 'goal') {
            task.zcodeGoal = mergeZcodeGoalEvent(task.zcodeGoal, event);
            task.updatedAt = new Date().toISOString();
            emitTaskUpdate(task, 'task', true);
            persistTasks();
            return;
          }
          if (event.type === 'title') {
            const title = normalizeSingleLine(event.title || '', 80);
            if (title && task.titleCustom !== true && event.source !== 'default') {
              task.title = title;
              task.updatedAt = new Date().toISOString();
              addTaskEvent(task, 'info', '已同步 ZCode 会话标题');
              emitTaskUpdate(task, 'task', true);
              persistTasks();
            }
            return;
          }
          if (event.type === 'workflow') {
            const workflow = event.workflow || {};
            task.workflowRuns = mergeZcodeWorkflowEvent(task.workflowRuns, workflow);
            task.updatedAt = new Date().toISOString();
            if (workflow.eventType === 'run-started') {
              addTaskEvent(task, 'info', `动态工作流启动：${workflow.runId || '未知运行'}`);
            } else if (workflow.eventType === 'run-settled') {
              const run = task.workflowRuns.find(item => item.runId === workflow.runId);
              const failed = run?.status === 'error';
              addTaskEvent(task, failed ? 'error' : (run?.status === 'canceled' ? 'warn' : 'success'),
                `动态工作流${failed ? '失败' : run?.status === 'canceled' ? '已停止' : '完成'}：${workflow.runId || '未知运行'}`);
            }
            emitTaskUpdate(task, 'task', true);
            persistTasks();
            return;
          }
          if (event.type === 'rewind') {
            task.lastRewindAt = new Date().toISOString();
            task.lastRewind = {
              checkpointId: String(event.targetCheckpointId || ''),
              scope: String(event.scope || ''),
              strategy: String(event.strategy || ''),
              reason: String(event.reason || ''),
            };
            addTaskEvent(task, 'info', event.targetCheckpointId
              ? `已回退到检查点 ${event.targetCheckpointId}`
              : '已执行工作区回退');
            emitTaskUpdate(task, 'task', true);
            persistTasks();
            return;
          }
          if (event.type === 'forked') {
            // 先暂存，等本轮收尾后再创建控制台侧的会话记录（避免半途失败留下空任务）
            task.zcodePendingFork = {
              sessionId: String(event.forkedSessionId || ''),
              parentSessionId: String(event.parentSessionId || task.zcodeSessionId || ''),
              checkpointId: String(event.targetCheckpointId || ''),
              targetMessageId: String(event.targetMessageId || ''),
              restoredFileCount: Math.max(0, Number(event.restoredFileCount) || 0),
            };
            return;
          }
          if (event.type === 'tool_call') {
            // 进入工具阶段说明本轮思考已结束；若上游漏发 reasoning_end，也在这里兜底收起
            if (task.liveReasoningText) {
              task.liveReasoningText = '';
              emitTaskDelta(task, { liveReasoning: '' });
            }
            const toolCallId = normalizeSingleLine(event.toolCallId || '', 120);
            const existed = Boolean(toolCallId && (task.liveTools || []).some(item => item.id === toolCallId));
            const liveTool = beginZcodeLiveTool(task, event.toolName || '工具', event.input || '', toolCallId);
            emitLiveTimelineItems(task, startLiveTimelineTool(task, liveTool));
            if (!existed) {
              task.liveToolCount = Math.max(0, Number(task.liveToolCount || 0)) + 1;
              addTaskEvent(task, 'info', `调用工具：${event.toolName || '工具'}`);
            }
            task.liveToolName = event.toolName || task.liveToolName || '';
            task.liveStatus = `${describeZcodeToolProgress(event)}（第 ${Math.max(1, Number(task.liveToolCount || 0))} 步）`;
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, {
              liveStatus: task.liveStatus,
              liveTools: task.liveTools.map(serializeZcodeLiveTool),
            });
            persistTasks();
            return;
          }
          if (event.type === 'tool_result') {
            const tool = finishZcodeLiveTool(task, event);
            emitLiveTimelineItems(task, finishLiveTimelineTool(task, tool));
            const toolName = tool.name || task.liveToolName || '工具';
            const durationText = tool.durationMs ? ` · ${Math.round(tool.durationMs)}ms` : '';
            task.liveStatus = `${event.ok === false ? '步骤失败' : '已完成'}：${toolName}${durationText}（第 ${Math.max(1, Number(task.liveToolCount || 0))} 步）`;
            task.updatedAt = new Date().toISOString();
            addTaskEvent(task, event.ok === false ? 'warn' : 'success',
              `工具${event.ok === false ? '失败' : '完成'}：${toolName}${durationText}`);
            // app-server 模式没有 CLI 的 file_edit/command_exec 事件，终端与写文件仍在审计里留痕。
            if (task._appServerSession && ['Bash', 'Write', 'Edit', 'ApplyPatch'].includes(toolName)) {
              recordWebConsoleOperation({
                action: 'agent_workbench_task',
                method: 'TASK',
                path: `agent-workbench:zcode:app-server:${toolName.toLowerCase()}`,
                result: event.ok === false ? 'error' : 'success',
                statusCode: event.ok === false ? 500 : 200,
                durationMs: Math.max(0, Number(tool.durationMs) || 0),
                details: {
                  taskId: task.id,
                  zcodeTaskId,
                  workspaceId: task.workspaceId,
                  mode: task.mode,
                  tool: toolName,
                  input: normalizeSingleLine(String(tool.input || ''), 500),
                },
              });
            }
            emitTaskDelta(task, {
              liveStatus: task.liveStatus,
              liveTools: task.liveTools.map(serializeZcodeLiveTool),
            });
            persistTasks();
            return;
          }
          if (event.type === 'file_edit' || event.type === 'command_exec' || event.type === 'permission_request') {
            const summary = event.type === 'file_edit'
              ? `写入文件：${event.file || '(未知路径)'}`
              : event.type === 'command_exec'
                ? `执行命令：${event.command || '(未知命令)'}`
                : `ZCode 权限请求被拒：${event.toolName || event.reason || '未知工具'}`;
            const progressTarget = event.type === 'file_edit'
              ? (event.file || '(未知路径)')
              : event.type === 'command_exec'
                ? (event.command || '(未知命令)')
                : (event.toolName || event.reason || '未知工具');
            const progressAction = event.type === 'file_edit' ? '正在写入文件' : event.type === 'command_exec' ? '正在执行命令' : '权限被拒';
            task.liveToolCount = Math.max(0, Number(task.liveToolCount || 0)) + 1;
            task.liveToolName = event.toolName || (event.type === 'command_exec' ? 'Bash' : task.liveToolName) || '';
            // 命令可能多行且很长：拼进状态行会被压成一坨，这里只放动作与目标摘要，
            // 完整命令走 liveCommand 由前端用等宽代码块展示（保留换行）
            const targetSummary = event.type === 'command_exec'
              ? normalizeSingleLine(String(progressTarget).trim().split(/\r?\n/)[0] || '', 80)
              : normalizeSingleLine(String(progressTarget), 80);
            task.liveStatus = `${progressAction}：${targetSummary}${event.type === 'command_exec' && String(progressTarget).trim().includes('\n') ? ' …' : ''}（第 ${task.liveToolCount} 步）`;
            task.liveCommand = event.type === 'command_exec' ? String(progressTarget || '').slice(0, 4000) : '';
            const liveToolName = event.toolName || (event.type === 'command_exec' ? 'Bash' : (event.type === 'file_edit' ? 'Write' : '工具'));
            const liveTool = beginZcodeLiveTool(task, liveToolName, progressTarget || '');
            if (event.type === 'permission_request') {
              liveTool.status = 'error';
              liveTool.output = String(event.reason || '权限请求被拒绝').slice(0, 8000);
              liveTool.finishedAt = new Date().toISOString();
            }
            emitLiveTimelineItems(task, startLiveTimelineTool(task, liveTool));
            emitTaskDelta(task, {
              liveStatus: task.liveStatus,
              liveCommand: task.liveCommand,
              liveTools: task.liveTools.map(serializeZcodeLiveTool),
            });
            addTaskEvent(task, event.type === 'permission_request' ? 'warn' : 'info', summary);
            persistTasks();
            emitTaskUpdate(task, event.type === 'permission_request' ? 'permission' : 'task', true);
            // 命令执行与文件写入全量进审计（规格硬性约束）
            recordWebConsoleOperation({
              action: 'agent_workbench_task',
              method: 'TASK',
              path: `agent-workbench:zcode:${event.type}`,
              result: 'success',
              statusCode: 200,
              durationMs: 0,
              details: {
                taskId: task.id,
                zcodeTaskId,
                workspaceId: task.workspaceId,
                mode: task.mode,
                event: summary,
              },
            });
            return;
          }
          if (event.type === 'warn') {
            addTaskEvent(task, 'warn', normalizeSingleLine(event.message || 'ZCode 警告', 300));
            emitTaskUpdate(task);
            return;
          }
          // 实时上下文占用：app-server 事件流不带 projection，由会话层周期性 session/read 后推上来。
          // 只更新占用、不动上限：上限仍以模型库/手动值为准，避免中途把已显示的窗口改小。
          if (event.type === 'context_usage') {
            const liveUsage = Math.max(0, Math.round(Number(event.contextUsed) || 0));
            if (liveUsage > 0 && liveUsage !== Number(task.contextUsage || 0)) {
              task.contextUsage = liveUsage;
              task.updatedAt = new Date().toISOString();
              emitTaskDelta(task, { contextUsage: task.contextUsage });
            }
            return;
          }
          if (event.type === 'error') {
            addTaskEvent(task, 'warn', normalizeSingleLine(event.message || 'ZCode 上报错误', 300));
            emitTaskUpdate(task);
          }
    };

    let result;
    // 只有真正来自 app-server 的结果才允许更新关闭失败标记；CLI 回退结果必须被排除
    let appServerResult = null;
    try {
      // 续接（同一任务下的后续轮次）：复用父任务状态目录并 --resume 会话，模型才能记住之前的上下文
      const resuming = Boolean(task.zcodeSessionId && task.zcodeTaskId);
      const attachments = control ? [] : (Array.isArray(task.currentAttachments) ? task.currentAttachments : []);
      const runtimeOptions = {
        taskId: resuming ? task.zcodeTaskId : zcodeTaskId,
        resumeSessionId: resuming ? task.zcodeSessionId : '',
        ...(zcodeStateRoot ? { stateRoot: zcodeStateRoot } : {}),
        keepStateOnSuccess: true,
        maxConcurrent: workbenchRuntimeConfig.zcodeMaxConcurrent,
        zcodeInstructions: mergeAgentInstructions(
          workbenchRuntimeConfig.zcodeInstructions,
          task.projectInstructions || getWorkspaceInstructions(task.workspaceId),
        ),
        zcodeMcpServers: workbenchRuntimeConfig.zcodeMcpServers,
        enableWorkflow: workbenchRuntimeConfig.zcodeEnableWorkflow === true,
        dynamicWorkflowEnabled: workbenchRuntimeConfig.zcodeEnableWorkflow === true,
        httpProxy: workbenchRuntimeConfig.httpProxy,
        prompt: control?.command || task.prompt,
        workspaceDir: task.workspacePath,
        // 图片附件：运行时落盘后通过 --attach 传给 CLI，并在模型规则里声明 supportsImage
        attachments,
        vision: control ? false : lookupAgentModelVision(task.model) !== false,
        // 回退/分叉/暂停目标只操作会话与工作区，不需要文件/终端权限；设置目标沿用会话权限档
        permissionMode: control && !controlIsGoal
          ? 'plan'
          : (isFullAccessMode(task.mode) ? 'full' : (isWriteMode(task.mode) ? 'build' : 'plan')),
        // 完全访问档二道闸：控制台未开启写入能力时运行时侧直接拒绝
        allowFullAccess: isFullAccessMode(task.mode) && config.writeEnabled === true,
        aiConfig: ConfigControl?.get?.('ai') || {},
        model: task.model,
        requestedProviderId: task.modelProviderId,
        customApi: task.customApi,
        modelProviders: workbenchRuntimeConfig.modelProviders,
        reasoningLevel: resolveZcodeReasoningLevel(task.variant),
        allowNetwork: task.allowNetwork === true,
        allowTerminal: task.allowTerminal === true,
        timeoutMs: task.timeoutMs,
        onEvent: handleZcodeRuntimeEvent,
      };
      const appServerHandlers = {
        onPermissionRequest: item => {
          task.pendingPermissions = [
            ...(Array.isArray(task.pendingPermissions) ? task.pendingPermissions : []).filter(entry => entry.id !== item.id),
            item,
          ].slice(0, AGENT_PERMISSION_LIMIT);
          notifyApprovalRequested(task, item);
          addTaskEvent(task, 'warn', `等待权限审批：${item.action || 'ZCode 工具'}`);
          emitTaskUpdate(task, 'permission', true);
          persistTasks();
        },
        onQuestionRequest: item => {
          const limited = limitAgentQuestionRequest(item);
          task.pendingQuestions = [
            ...(Array.isArray(task.pendingQuestions) ? task.pendingQuestions : []).filter(entry => entry.id !== limited.id),
            limited,
          ].slice(0, AGENT_QUESTION_LIMIT);
          notifyQuestionRequested(task, limited);
          addTaskEvent(task, 'warn', 'ZCode 正在等待你的回答');
          warnAgentQuestionTruncated(task, limited);
          emitTaskUpdate(task, 'question', true);
          persistTasks();
        },
        onPermissionExpired: item => {
          task.pendingPermissions = (Array.isArray(task.pendingPermissions) ? task.pendingPermissions : [])
            .filter(entry => entry.id !== item?.id);
          addTaskEvent(task, 'warn', `权限请求超时，已自动拒绝：${item?.action || 'ZCode 工具'}`);
          emitTaskUpdate(task, 'permission', true);
          persistTasks();
        },
        onQuestionExpired: item => {
          task.pendingQuestions = (Array.isArray(task.pendingQuestions) ? task.pendingQuestions : [])
            .filter(entry => entry.id !== item?.id);
          addTaskEvent(task, 'warn', '问题请求超时，已自动拒绝');
          emitTaskUpdate(task, 'question', true);
          persistTasks();
        },
        onPermissionResolved: payload => {
          const requestId = String(payload?.requestId || '');
          const before = Array.isArray(task.pendingPermissions) ? task.pendingPermissions.length : 0;
          task.pendingPermissions = (Array.isArray(task.pendingPermissions) ? task.pendingPermissions : [])
            .filter(entry => entry.id !== requestId);
          if (before !== task.pendingPermissions.length) {
            addTaskEvent(task, 'info', '权限请求已由其他客户端处理');
            emitTaskUpdate(task, 'permission', true);
            persistTasks();
          }
        },
        onQuestionResolved: payload => {
          const requestId = String(payload?.requestId || '');
          const before = Array.isArray(task.pendingQuestions) ? task.pendingQuestions.length : 0;
          task.pendingQuestions = (Array.isArray(task.pendingQuestions) ? task.pendingQuestions : [])
            .filter(entry => entry.id !== requestId);
          if (before !== task.pendingQuestions.length) {
            addTaskEvent(task, 'info', '问题请求已由其他客户端处理');
            emitTaskUpdate(task, 'question', true);
            persistTasks();
          }
        },
        onSessionCreated: controller => {
          task._appServerSession = controller;
        },
        onSessionClosed: onAppServerSessionClosed,
        // 旧轮次的连接可能在新轮次启动后才关闭成功；归属校验保证只清理自己这一轮的临时文件。
        isSessionCurrent: isAppServerSessionCurrent,
      };
      // app-server 会话运行时：实时权限、AskUserQuestion、停止；附件/维护命令仍走 CLI。
      const useNativeGoal = control?.kind === 'goal'
        && workbenchRuntimeConfig.zcodeRuntimeMode !== 'cli'
        && Boolean(task.zcodeSessionId && task.zcodeTaskId)
        && attachments.length === 0;
      const useNativeFork = control?.kind === 'fork'
        && workbenchRuntimeConfig.zcodeRuntimeMode !== 'cli'
        && Boolean(task.zcodeSessionId && task.zcodeTaskId)
        && attachments.length === 0;
      const nativeAttachmentMode = canUseAppServerAttachments(attachments);
      const useAppServer = workbenchRuntimeConfig.zcodeRuntimeMode !== 'cli'
        && !control
        && (attachments.length === 0 || nativeAttachmentMode);
      if (!control && workbenchRuntimeConfig.zcodeRuntimeMode !== 'cli'
        && attachments.length > 0 && !nativeAttachmentMode) {
        addTaskEvent(task, 'warn', '本轮包含非图片附件：ZCode 只支持 PNG/JPEG/WEBP/GIF 图片，这些附件不会发送，请移除后重试');
      }
      if (useNativeFork) {
        task.command = ['zcode', 'app-server', 'session/fork', '[TARGET]'];
        result = await runZcodeAppServerForkTask({
          ...runtimeOptions,
          targetCheckpointId: control.checkpointId || '',
          onSessionCreated: controller => {
            task._appServerSession = controller;
          },
          onSessionClosed: onAppServerSessionClosed,
          isSessionCurrent: isAppServerSessionCurrent,
        });
        appServerResult = result;
        if (shouldFallbackZcodeAppServerToCli(result, ['AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED'])) {
          addTaskEvent(task, 'warn', 'app-server 分叉能力不可用，已回退到 CLI 运行时');
          task.command = ['zcode', '-p', '[PROMPT]', '--cwd', task.workspacePath];
          result = await invokeRunZcodeTask(runtimeOptions);
          appServerResult = null;
        }
      } else if (useNativeGoal) {
        task.command = ['zcode', 'app-server', 'session/goal', '[GOAL]'];
        result = await runZcodeAppServerTask({
          ...runtimeOptions,
          ...appServerHandlers,
          nativeControl: {
            type: 'goal',
            action: control.goalAction || 'show',
            objective: control.goalObjective || '',
          },
        });
        appServerResult = result;
        if (shouldFallbackZcodeAppServerToCli(result, ['AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED'])) {
          addTaskEvent(task, 'warn', 'app-server 目标管理能力不可用，已回退到 CLI 运行时');
          task.command = ['zcode', '-p', '[PROMPT]', '--cwd', task.workspacePath];
          result = await invokeRunZcodeTask(runtimeOptions);
          appServerResult = null;
        }
      } else if (useAppServer) {
        task.command = ['zcode', 'app-server', 'session/send', '[PROMPT]'];
        result = await runZcodeAppServerTask({
          ...runtimeOptions,
          ...appServerHandlers,
        });
        appServerResult = result;
        const attachmentFallbackCodes = nativeAttachmentMode
          ? ['AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED', 'AGENT_ZCODE_ATTACHMENT_MATERIALIZE_FAILED', 'AGENT_ZCODE_APP_SERVER_INVALID_PARAMS']
          : ['AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED'];
        const attachmentFallback = nativeAttachmentMode
          && ['AGENT_ZCODE_ATTACHMENT_MATERIALIZE_FAILED', 'AGENT_ZCODE_APP_SERVER_INVALID_PARAMS'].includes(result.errorCode);
        if (shouldFallbackZcodeAppServerToCli(result, attachmentFallbackCodes)) {
          addTaskEvent(task, 'warn', attachmentFallback
            ? 'app-server 附件通道不可用，已回退到 CLI 运行时'
            : 'app-server 会话能力不可用，已回退到 CLI 运行时');
          task.command = ['zcode', '-p', '[PROMPT]', '--cwd', task.workspacePath];
          result = await invokeRunZcodeTask(runtimeOptions);
          appServerResult = null;
        }
      } else {
        result = await invokeRunZcodeTask(runtimeOptions);
      }
    } catch (error) {
      // 运行时抛错（缺失/Node 过低/并发满/权限档拒绝）按失败任务收口，不让异常悬在 dispatcher 上
      result = { ok: false, sessionId: '', output: '', filesChanged: [], error: error.message, usage: null, durationMs: 0 };
      task.errorCode = error.code || '';
    }
    if (Array.isArray(result.command) && result.command.length) task.command = result.command;
    if (result?.ok && !task.cancelRequested && task.promotedFollowUp) {
      settlePromotedFollowUp(task, 'sent');
      saveFollowUpDeliveryState(task);
    }
    // CLI 回退成功不得清除上一轮 app-server 关闭失败标记；只有真实 app-server 结果参与判定
    if (appServerResult) {
      applyAppServerCloseOutcome(task, appServerResult, { owner: appServerRoundToken });
      if (appServerClosed) handleAppServerSessionClosed(task, appServerRoundToken, { allowUnowned: false });
    }
    // 保留会话标识与状态目录键：任务下的后续轮次靠它们 --resume 续接上下文
    task.zcodeTaskId = result.taskId || task.zcodeTaskId || '';
    task.zcodeSessionId = result.sessionId || task.zcodeSessionId || '';
    task.upstreamError = redactAgentText(result.upstreamError || '').slice(0, 2000);
    task.upstreamErrorDetail = redactAgentText(result.upstreamErrorDetail || '').slice(-8000);
    if (result.sessionSelectionSynced === true) {
      addTaskEvent(task, 'info', '已把当前模型与思考强度同步到 ZCode 会话');
    }
    // 事件漏收时用运行结果兜底，保证 /fork 必然能建立控制台侧的新会话
    if (control?.kind === 'fork' && !task.zcodePendingFork?.sessionId && result.forkedSessionId) {
      const forkedEvent = (Array.isArray(result.events) ? result.events : []).find(event => event.type === 'forked');
      task.zcodePendingFork = {
        sessionId: String(result.forkedSessionId || ''),
        parentSessionId: String(forkedEvent?.parentSessionId || result.parentSessionId || task.zcodeSessionId || ''),
        checkpointId: String(forkedEvent?.targetCheckpointId || result.targetCheckpointId || ''),
        targetMessageId: String(forkedEvent?.targetMessageId || result.targetMessageId || ''),
        restoredFileCount: Math.max(0, Number(forkedEvent?.restoredFileCount ?? result.restoredFileCount) || 0),
      };
    }
    // 记录 ZCode 实际写入过的文件（含工作目录外），Git 差异看不到这些路径
    if (Array.isArray(result.filesChanged) && result.filesChanged.length) {
      const merged = new Set(Array.isArray(task.filesChanged) ? task.filesChanged : []);
      for (const file of result.filesChanged) {
        const text = String(file || '').trim();
        if (text) merged.add(text);
      }
      task.filesChanged = Array.from(merged).slice(0, 300);
    }
    if (Array.isArray(result.command) && result.command.length) task.command = result.command;
    task.exitCode = result.ok ? 0 : 1;
    task.timedOut = /任务超时/.test(String(result.error || ''));
    // app-server 收尾会从 session/read / turn.completed 返回去重后的最终回复；
    // 流式推送可能重复投递 text_delta，不能直接信任累计的 outputText。
    const finalOutputText = String(result.finalOutput || '').trim();
    if (finalOutputText) task.outputText = finalOutputText;
    else task.outputText = task.outputText || result.output || '';
    const authoritativeSegments = Array.isArray(result.processSegments) && result.processSegments.length
      ? result.processSegments
      : task.liveOutputSegments;
    task.liveOutputSegments = (Array.isArray(authoritativeSegments) ? authoritativeSegments : [])
      .map(item => String(item || '').trim())
      .filter(item => item && item !== finalOutputText);
    // 收尾前把本轮的分段正文固化到消息里：最终回复只保留最后一段，
    // 中间过程（段间夹着工具调用）若不留存，任务结束后就彻底看不到了
    const { finalText, processSegments } = splitFinalOutputSegments(task.outputText, task.liveOutputSegments);
    task.outputText = finalText;
    // 命令中心（/goal）不产生 target 事件：优先从响应文本还原；写档下 goal 会直接继续执行，
    // 响应是模型正文而不是目标摘要，此时按已提交的动作兜底写入状态
    if (control?.kind === 'goal' && result.ok) {
      const parsedGoal = parseZcodeGoalCommandResponse(task.outputText);
      if (parsedGoal !== undefined) {
        // 目标可能包含换行，文本摘要只能还原首行；设置/替换时以提交的原文为准
        task.zcodeGoal = (control.goalAction === 'set' || control.goalAction === 'replace') && control.goalObjective
          ? { ...parsedGoal, objective: control.goalObjective }
          : parsedGoal;
      } else if (control.goalAction === 'clear') {
        task.zcodeGoal = null;
      } else if (control.goalAction === 'pause' || control.goalAction === 'resume') {
        if (task.zcodeGoal) {
          task.zcodeGoal = {
            ...task.zcodeGoal,
            status: control.goalAction === 'pause' ? 'paused' : 'active',
            updatedAt: new Date().toISOString(),
          };
        }
      } else if (control.goalAction === 'set' || control.goalAction === 'replace') {
        task.zcodeGoal = normalizeZcodeGoal({
          objective: control.goalObjective,
          status: 'active',
          tokensUsed: 0,
          tokenBudget: null,
          timeUsedSeconds: 0,
          time: { updated: Date.now() },
        }) || task.zcodeGoal;
      }
    }
    task.liveStatus = '';
    task.liveCommand = '';
    task.liveOutputText = '';
    task.liveOutputSegments = [];
    task.liveToolCount = 0;
    task.liveToolName = '';
    task.liveReasoningText = '';
    task.liveReasoningText = '';
    task.stage = 'verify';
    task.updatedAt = new Date().toISOString();
    emitTaskUpdate(task, 'task', true);
    // 工作区 .env 阻断文件必须交给运行时注册表清理：只有最后一个 ZCode 会话结束、
    // 且内容仍等于运行时创建时的哈希（用户/Agent 未改写）才允许删除。
    // 工作台在这里按 magic 首行直接 rmSync 会绕过兄弟会话/其他状态根，属于误删风险。
    const changeAudit = await readGitChangeAudit(task.workspacePath);
    const perTaskChanges = await filterChangedFilesSinceBaseline(task.workspacePath, task.gitBaseline, changeAudit);
    if (task.providerId === 'zcode' && !isWriteMode(task.mode)) {
      // 只读档上游硬禁写入：根目录 .env 阻断文件是运行时自建的护栏文件，不算模型改动
      perTaskChanges.changedFiles = perTaskChanges.changedFiles.filter(item => String(item?.path || '').replace(/^\.\//, '') !== '.env');
      perTaskChanges.diffStat = perTaskChanges.changedFiles.length ? perTaskChanges.diffStat : '';
      perTaskChanges.diffText = perTaskChanges.changedFiles.length ? perTaskChanges.diffText : '';
    }
    task.workspaceChanged = beforeGitStatus !== null && changeAudit.available && perTaskChanges.changedFiles.length > 0 && beforeGitStatus !== changeAudit.status;
    task.changedFiles = perTaskChanges.changedFiles;
    task.diffStat = perTaskChanges.diffStat;
    task.diffText = perTaskChanges.diffText;
    task.usage = result.usage && typeof result.usage === 'object'
      ? normalizeUsage(result.usage)
      : { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 };
    enforceTaskBudget(task);
    // 上下文占用：优先用上游 projection 的 contextUsed（真实「当前上下文已用」）；
    // usage.input 是累计消耗，直接当占用会把 30 万累计值塞进 20 万窗口而顶满进度条
    const reportedContextUsed = Number.isFinite(Number(result.contextUsed))
      ? Math.max(0, Number(result.contextUsed))
      : null;
    task.contextUsage = reportedContextUsed ?? Math.max(0, Number(result.usage?.input || 0));
    // 上下文上限：模型库（models.dev）真实窗口 → 上游 projection → 运行时兜底值 → 手动容量
    const zcodeModelLimit = lookupAgentModelContextLimit(task.model || '');
    task.contextLimit = Math.max(0, Number(
      zcodeModelLimit || result.reportedContextWindow || result.contextWindow || config.manualContextLimit || 0,
    ));

    // 写入档任务收尾：Git 快照留档（plumbing，不触碰工作树），写坏可一键回滚。
    // 回退/分叉本身是恢复工作区，不再为这类维护命令创建快照
    if ((!control || controlIsGoal) && isWriteMode(task.mode) && changeAudit.available && task.workspaceChanged) {
      const snapshot = await createAgentGitSnapshot(task.workspacePath, task.id, task.title || task.promptPreview || '');
      if (snapshot) {
        task.gitSnapshotBranch = snapshot.branch;
        task.gitSnapshotCommit = snapshot.commit;
        addTaskEvent(task, 'success', `已创建 Git 快照分支 ${snapshot.branch}，写坏可在任务面板回滚`);
      } else {
        addTaskEvent(task, 'warn', 'Git 快照创建失败：如需留档请在 Git 面板手动提交');
      }
    }

    const missingFork = control?.kind === 'fork' && !task.zcodePendingFork?.sessionId;
    const writeViolation = !control && !isWriteMode(task.mode) && task.workspaceChanged;
    const emptyResponse = !control && !String(task.outputText || '').trim() && !task.changedFiles.length;
    // 失败轮可能需要异步读 SQLite。期间保持 running/verify，禁止重试、删除或开启新一轮。
    if (task.cancelRequested || task.timedOut || !result.ok || missingFork || writeViolation || emptyResponse) {
      await loadMissingZcodeTurnUsage(task, resolveZcodeTaskSessionDb(task), testHooks.readZcodeLastTurnUsage || readZcodeLastTurnUsage);
    }
    task.finishedAt = new Date().toISOString();
    task.updatedAt = task.finishedAt;
    if (task.cancelRequested) {
      task.canceled = true;
      task.status = 'canceled';
      task.stage = 'canceled';
      task.error = '任务已取消';
      addTaskEvent(task, 'warn', '任务已取消');
    } else if (task.timedOut) {
      task.status = 'error';
      task.stage = 'timeout';
      task.error = normalizeSingleLine(result.error, 1000);
      addTaskEvent(task, 'error', task.error);
    } else if (!result.ok) {
      task.status = 'error';
      task.stage = 'error';
      task.error = normalizeSingleLine(result.error || 'ZCode 任务失败', 1000);
      addTaskEvent(task, 'error', task.error);
    } else if (missingFork) {
      task.status = 'error';
      task.stage = 'error';
      task.error = 'ZCode 未返回分叉会话 ID，分叉可能未完成，请检查 ZCode 检查点状态';
      addTaskEvent(task, 'error', task.error);
    } else if (writeViolation) {
      task.status = 'error';
      task.stage = 'write_violation';
      task.error = '只读任务意外改变了 Git 工作区，请立即人工检查';
      addTaskEvent(task, 'error', task.error);
    } else if (emptyResponse) {
      task.status = 'error';
      task.stage = 'llm_empty';
      task.error = '模型返回了空响应（LLM 故障）：整轮未生成任何文本与文件改动，请检查模型/服务商状态后重试';
      addTaskEvent(task, 'error', task.error);
    } else if (control) {
      task.status = 'success';
      task.stage = 'complete';
      addTaskEvent(task, 'success', `${control.label || 'ZCode 会话操作'}完成`);
    } else if (isWriteMode(task.mode)) {
      task.status = 'success';
      task.stage = 'complete';
      // Git 差异只能看到 workspace 仓库内的改动；ZCode 的 file_edit 事件能看到工作目录外
      //（例如同机其他插件）的写入，避免已经改完却提示"未检测到文件变更"
      const outsideChangeCount = Array.isArray(result.filesChanged) ? result.filesChanged.length : 0;
      addTaskEvent(task, task.changedFiles.length || outsideChangeCount ? 'success' : 'warn',
        task.changedFiles.length
          ? `代码修改任务完成，共变更 ${task.changedFiles.length} 个文件`
          : outsideChangeCount
            ? `代码修改任务完成，工作目录外变更 ${outsideChangeCount} 个文件`
            : '写入任务完成（未检测到文件变更）');
    } else {
      task.status = 'success';
      task.stage = 'complete';
      addTaskEvent(task, 'success', '只读 Agent 任务完成');
    }
    settlePromotedFollowUp(task, task.status === 'canceled' ? 'canceled' : 'error', task.error);
    reportZcodeTurnUsage(task, { stage: task.status === 'success' ? 'success' : 'error', error: task.error });

    // 进程结束后仍停在 running 的工作流按终态收口，避免卡片一直转圈。
    // 上游会等工作流 settle 才退出，成功任务里残留的 running 基本是事件丢失。
    if (Array.isArray(task.workflowRuns) && task.workflowRuns.length) {
      const endStatus = task.status === 'success' ? 'settled' : (task.status === 'canceled' ? 'canceled' : 'error');
      task.workflowRuns = task.workflowRuns.map(run => (
        run?.status === 'running'
          ? { ...run, status: endStatus, settledAt: task.finishedAt || new Date().toISOString() }
          : run
      ));
    }
    const zcodeTools = finalizeZcodeLiveTools(task);
    finalizeLiveTimelineItems(task);
    // 维护命令可能没有任何文本输出（例如清除目标），不强行插入空气泡
    if (!control || String(task.outputText || '').trim()) {
      const assistantMessage = {
        id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        role: 'assistant',
        openCodeMessageId: '',
        zcodeSessionId: task.zcodeSessionId,
        content: task.outputText,
        processSegments,
        reasoning: task.reasoningText || '',
        tools: zcodeTools,
        createdAt: task.startedAt,
        finishedAt: task.finishedAt,
        elapsedMs: getTaskElapsedMs(task),
        mode: task.mode,
        status: task.status,
        error: task.error,
        upstreamErrorDetail: task.upstreamErrorDetail,
        stderrText: task.stderrText,
        changedFiles: task.changedFiles,
        diffStat: task.diffStat,
        diffText: '',
        events: Array.isArray(task.events) ? task.events.slice(-AGENT_EVENT_LIMIT) : [],
        usage: task.usage,
      };
      // 运行中排队但尚未开始的跟进消息已经在 messages 末尾；本轮助手回复要插到它前面，
      // 否则界面会显示成「用户跟进 → 上一轮回复 → 本轮回复」。
      const queuedIndex = task.messages.findIndex(message => message?.role === 'user'
        && message?.status === 'queued'
        && message?.delivery === 'queue');
      if (queuedIndex >= 0) task.messages.splice(queuedIndex, 0, assistantMessage);
      else task.messages.push(assistantMessage);
    }
    task.liveTools = [];
    task.liveTimeline = [];
    task.liveToolName = '';
    task.liveToolCount = 0;
    // 本轮附件已消费：保留 promptAttachments 供重试，currentAttachments 不留在主存储里
    task.currentAttachments = [];
    task.attachmentsDirty = true;
    task.attachmentsCurrentDropped = true;
    trimTaskMessages(task);
    // 分叉成功：用原生返回的分叉会话 ID 建控制台记录（与父任务共享状态目录，才能 --resume 到同一个会话库）
    let forkedTask = null;
    if (control?.kind === 'fork' && task.status === 'success' && task.zcodePendingFork?.sessionId) {
      task.lastForkAt = new Date().toISOString();
      forkedTask = createForkedZcodeTask(task, task.zcodePendingFork);
    }
    delete task.controlCommand;
    delete task.zcodePendingFork;
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    if (forkedTask) {
      addTaskEvent(task, 'success', `已分叉为新会话「${forkedTask.title}」`);
      emitWorkbenchUpdate('task_forked', {
        sourceTaskId: task.id,
        task: serializeTaskForClient(forkedTask, { includeMessages: true }),
      });
      // 父任务事件补上分叉提示后再推一次，会话列表与详情都能看到
      emitTaskUpdate(task, 'task', true);
    }
    recordWebConsoleOperation({
      action: 'agent_workbench_task',
      method: 'TASK',
      path: 'agent-workbench:task',
      result: task.status === 'success' ? 'success' : 'error',
      statusCode: task.status === 'success' ? 200 : 500,
      durationMs: getTaskElapsedMs(task),
      details: {
        taskId: task.id,
        providerId: 'zcode',
        zcodeTaskId,
        workspaceId: task.workspaceId,
        mode: task.mode,
        model: task.model,
        status: task.status,
        timedOut: task.timedOut,
        canceled: task.canceled,
        workspaceChanged: task.workspaceChanged,
        changedFiles: task.changedFiles.length,
      },
    });
    // 先处理队列，成功提升的 pending 任务仍受保留策略保护。
    finalizeZcodeQueuedFollowUps(task, control);
    pruneTasks();
  }

  async function runTask(task) {
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    if (task.workspaceMissing === true) {
      throw createHttpError(409, '原工作目录不可用，已拒绝执行；请重新绑定工作区', 'AGENT_WORKSPACE_MISSING');
    }
    if (task.providerId === 'zcode') {
      return await runZcodeWorkbenchTask(task);
    }
    // 重启后恢复的待执行任务可能仍是懒加载状态：收尾追加消息前先合并分片
    ensureTaskMessagesLoaded(task);
    ensureTaskAttachmentsLoaded(task);
    assertTaskAttachmentsAvailable(task);
    task.openCodePromptAdmitted = false;
    task.outputText = '';
    task.liveOutputText = '';
    task.liveStatus = '';
    task.liveToolCount = 0;
    task.liveToolName = '';
    task.liveReasoningText = '';
    task.reasoningText = '';
    task.stderrText = '';
    task.error = '';
    task.command = [];
    task.cancelRequested = false;
    task.canceled = false;
    task.timedOut = false;
    task.workspaceChanged = false;
    task.changedFiles = [];
    task.filesChanged = [];
    task.diffStat = '';    task.gitBaseline = null;
    task.diffText = '';
    task.pendingPermissions = [];
    task.pendingQuestions = [];
    task.status = 'running';
    task.stage = 'precheck';
    task.startedAt = new Date().toISOString();
    task.updatedAt = task.startedAt;
    resetLiveTimeline(task);
    task._openCodePartTypes = {};
    addTaskEvent(task, 'info', isWriteMode(task.mode) ? '开始写入安全检查' : '开始只读安全检查');
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    task.workspacePath = await resolveTaskWorkspacePath(task);
    const beforeGitStatus = await readGitStatus(task.workspacePath);
    task.gitCheckAvailable = beforeGitStatus !== null;
    task.gitCleanBefore = beforeGitStatus === '';    task.gitBaseline = await captureTaskGitBaseline(task.workspacePath, beforeGitStatus);
    if (isWriteMode(task.mode) && beforeGitStatus === null) {
      addTaskEvent(task, 'warn', '无法读取 Git 状态，将继续执行，但无法自动汇总文件改动');
    } else if (isWriteMode(task.mode) && beforeGitStatus) {
      addTaskEvent(task, 'warn', '工作目录已有未提交修改，将继续执行；请根据备份和任务前后的差异自行核对');
    }
    // 基线缺失/被截断时收尾无法按基线过滤，会把任务开始前就存在的改动也算进本轮。
    // 必须明说，否则「300 个文件已更改」看起来像 agent 干的。
    if (beforeGitStatus !== null && beforeGitStatus !== '' && !task.gitBaseline?.available) {
      addTaskEvent(task, 'warn', '任务基线建立失败：本轮文件改动面板会包含任务开始前就存在的修改，请人工核对');
    } else if (task.gitBaseline?.truncated) {
      addTaskEvent(task, 'warn', `任务基线只覆盖前 ${task.gitBaseline.files.length} 个未提交文件（共 ${task.gitBaseline.totalCount} 个）：超出部分会被算作本轮改动`);
    }
    if (task.cancelRequested) {
      task.canceled = true;
      task.status = 'canceled';
      task.stage = 'canceled';
      task.error = '任务已取消';
      task.finishedAt = new Date().toISOString();
      task.updatedAt = task.finishedAt;
      addTaskEvent(task, 'warn', '任务已取消');
      persistTasks();
      return;
    }
    const getRuntime = testHooks.getDirectoryRuntime || getDirectoryRuntime;
    let processEnv = testHooks.getDirectoryRuntime ? { ...process.env } : buildAgentProcessEnv();
    let commandModel = task.model;
    // 工作台运行时配置在任务启动与池键计算两处共用（供应商列表参与池键）
    const workbenchRuntimeConfig = normalizeAgentWorkbenchConfig(ConfigControl?.get?.('coreConfig')?.tools?.agentWorkbench || {});
    if (task.providerId === 'opencode' && !testHooks.getDirectoryRuntime && resolveBundledOpenCodeCommand({ rootPath: Path.root })) {
      const bundledRuntime = buildBundledOpenCodeEnvironment({
        aiConfig: ConfigControl?.get?.('ai') || {},
        model: task.model,
        requestedProviderId: task.modelProviderId,
        modelProviders: workbenchRuntimeConfig.modelProviders,
        customVariantValue: task.variant,
        writeMode: isWriteMode(task.mode),
        fullAccess: isFullAccessMode(task.mode),
        customApi: task.customApi,
        allowNetwork: task.allowNetwork === true,
        allowAllDirectories: task.allowAllDirectories === true,
        allowTerminal: task.allowTerminal === true,
        nativeConfig: workbenchRuntimeConfig.nativeConfig,
        httpProxy: workbenchRuntimeConfig.httpProxy,
        projectInstructions: task.projectInstructions || getWorkspaceInstructions(task.workspaceId),
      });
      processEnv = buildAgentProcessEnv(bundledRuntime.env, {
        fallbackRoot: bundledRuntime.runtimeRoot,
      });
      processEnv.OPENCODE_CONFIG_CONTENT = bundledRuntime.env.OPENCODE_CONFIG_CONTENT;
      commandModel = task.model
        ? (task.modelProviderId ? `${task.modelProviderId}/${task.model}` : getBundledOpenCodeModelRef(task.model))
        : '';
    }
    let attachedServer = null;
    let attachedRuntime = null;
    // 取消信号覆盖运行时启动/会话创建等 setup 阶段：提前创建，cancelTask 才能中断 setup 请求。
    // setup 失败时必须释放 activeTaskIds 租约并归还运行时 idle 计时，否则任务 id 会永久占住运行时。
    const requestAbort = new AbortController();
    task.openCodeRequestAbort = requestAbort;
    const throwIfTaskCanceled = () => {
      if (!task.cancelRequested) return;
      const canceledError = new Error('任务已取消');
      canceledError.name = 'AbortError';
      canceledError.code = 'AGENT_TASK_CANCELED';
      throw canceledError;
    };
    const releaseOpenCodeSetupFailure = async () => {
      delete task.openCodeServer;
      delete task.openCodeRequestAbort;
      task.pendingPermissions = [];
      task.pendingQuestions = [];
      if (attachedRuntime) {
        attachedRuntime.activeTaskIds.delete(task.id);
        attachedRuntime.lastUsedAt = Date.now();
        scheduleWorkspaceRuntimeCleanup(attachedRuntime);
        delete task._attachedRuntime;
      } else if (attachedServer) {
        await stopAttachedOpenCodeServer(attachedServer).catch(() => false);
      }
    };
    const openCodeQuery = `?directory=${encodeURIComponent(task.workspacePath)}`;
    const opencodeAgent = resolveOpenCodeTaskAgent(task);
    // 必须带上任务的供应商 ID：缺失会被默认成 crystelf（主供应商），
    // 选了自定义渠道也会继续走主 API，模型/协议全部落空
    const opencodeModel = commandModel ? buildOpenCodeModelSelection(commandModel, task.modelProviderId) : null;
    let commandSpec = null;
    try {
      throwIfTaskCanceled();
      if (task.providerId === 'opencode') {
        addTaskEvent(task, 'info', '正在连接 OpenCode 受控服务');
        emitTaskUpdate(task);
        task.openCodeRuntimeProfile = getAgentRuntimeProfile(task, ConfigControl?.get?.('ai') || {}, workbenchRuntimeConfig.modelProviders);
        attachedRuntime = await getRuntime(task.workspaceId, task.workspacePath, {
          processEnv,
          profile: task.openCodeRuntimeProfile,
        });
        attachedRuntime.activeTaskIds.add(task.id);
        attachedServer = attachedRuntime.server;
        task.openCodeServer = attachedServer;
        task._attachedRuntime = attachedRuntime;
        throwIfTaskCanceled();
      }
      commandSpec = attachedServer ? null : buildAgentRunCommand({
        providerId: task.providerId,
        workspacePath: task.workspacePath,
        mode: task.mode,
        prompt: task.prompt,
        title: task.title,
        model: commandModel,
        variant: task.variant,
        sessionId: task.opencodeSessionId,
        env: processEnv,
        allowNetwork: task.allowNetwork === true,
        allowAllDirectories: task.allowAllDirectories === true,
        allowTerminal: task.allowTerminal === true,
        fullAccess: isFullAccessMode(task.mode),
      });
      if (attachedServer) {
        if (!task.opencodeSessionId) {
          const session = await requestOpenCodeJson(attachedServer, `/session${openCodeQuery}`, {
            method: 'POST',
            body: { title: task.title, agent: opencodeAgent },
            timeoutMs: 5000,
            signal: requestAbort.signal,
          });
          task.opencodeSessionId = normalizeOpenCodeSessionId(session?.id || '');
        } else {
          await requestOpenCodeJson(attachedServer, `/session/${encodeURIComponent(task.opencodeSessionId)}${openCodeQuery}`, {
            timeoutMs: 5000,
            signal: requestAbort.signal,
          });
        }
        throwIfTaskCanceled();
        task.command = [
          'opencode', 'session.message', '--agent', opencodeAgent, '--dir', task.workspacePath,
          ...(task.variant ? ['--variant', task.variant] : []),
          '[PROMPT]',
        ];
      } else {
        task.command = [path.basename(commandSpec.command), ...commandSpec.args.slice(0, -1), '[PROMPT]'];
      }
    } catch (error) {
      await releaseOpenCodeSetupFailure();
      throw error;
    }
    task.stage = 'running';
    addTaskEvent(task, 'info', `正在调用 ${task.providerLabel}`);

    const previousOpenCodeMessageIds = new Set(
      (Array.isArray(task.messages) ? task.messages : [])
        .filter(message => message?.role === 'assistant')
        .map(message => normalizeOpenCodeMessageId(message.openCodeMessageId))
        .filter(Boolean),
    );
    if (attachedServer && task.opencodeSessionId) {
      const existingMessages = await requestOpenCodeJson(
        attachedServer,
        `/session/${encodeURIComponent(task.opencodeSessionId)}/message${openCodeQuery}&limit=20`,
        { timeoutMs: 3000, signal: requestAbort.signal },
      ).catch(() => []);
      for (const message of Array.isArray(existingMessages) ? existingMessages : []) {
        if (message?.info?.role !== 'assistant') continue;
        const messageId = normalizeOpenCodeMessageId(message?.info?.id || message?.info?.messageID || message?.messageID);
        if (messageId) previousOpenCodeMessageIds.add(messageId);
      }
    }
    let permissionPollBusy = false;
    let nativeEventStreamFailed = false;
    // liveSteps 只在首次（或事件流失效）重建一次；用量回读则每次轮询都做
    let liveStepsReadOnce = false;
    const refreshPendingPermissions = async () => {
      if (!attachedServer || permissionPollBusy) return;
      permissionPollBusy = true;
      try {
        const permissions = await requestOpenCodeJson(attachedServer, `/permission${openCodeQuery}`, { timeoutMs: 1800, signal: requestAbort.signal });
        const next = Array.isArray(permissions) ? permissions.slice(0, AGENT_PERMISSION_LIMIT) : [];
        const previousSet = new Set((task.pendingPermissions || []).map(item => item.id));
        const previousIds = (task.pendingPermissions || []).map(item => item.id).join(',');
        const nextIds = next.map(item => item.id).join(',');
        task.pendingPermissions = next;
        for (const item of next) {
          if (!previousSet.has(item.id)) notifyApprovalRequested(task, item);
        }
        if (previousIds !== nextIds) {
          if (next.length) addTaskEvent(task, 'warn', `等待审批 ${next.length} 项终端操作`);
          emitTaskUpdate(task, 'permission', true);
        }
        if (task.opencodeSessionId && task.status === 'running') {
          // 实时上下文占用：事件流只推文本部件、不带 token 用量，只能周期性回读 messages。
          // 与收尾同一取值口径（最新一条 assistant 的 input tokens），避免两处数字打架。
          const messages = await requestOpenCodeJson(
            attachedServer,
            `/session/${encodeURIComponent(task.opencodeSessionId)}/message${openCodeQuery}&limit=${AGENT_PROGRESS_MESSAGE_LIMIT}`,
            { timeoutMs: 1800, signal: requestAbort.signal },
          );
          const liveContext = extractLatestOpenCodeContext(messages);
          if (liveContext.usage > 0 && liveContext.usage !== Number(task.contextUsage || 0)) {
            task.contextUsage = liveContext.usage;
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, { contextUsage: task.contextUsage });
          }
          // liveSteps 仍只在首次或事件流失效时重建：事件流已在增量维护，
          // 每 5 秒整表覆盖会把刚到的流式增量冲掉。
          if (!liveStepsReadOnce || nativeEventStreamFailed) {
            liveStepsReadOnce = true;
            const { steps: parsedLiveSteps, echo: liveEcho } = parseOpenCodeTurnSteps(
              getLatestOpenCodeAssistantOutput(messages, task.opencodeSessionId, previousOpenCodeMessageIds),
            );
            if (liveEcho) markReasoningEcho(task);
            const liveSteps = parsedLiveSteps
              .filter(step => step.content || step.reasoning || step.tools.length)
              .slice(-20)
              .map(step => ({
                messageId: step.messageId,
                content: step.content,
                reasoning: (step.reasoning || '').slice(-4000),
              }));
            if (liveSteps.length) {
              task.liveSteps = liveSteps;
              const signature = JSON.stringify(liveSteps);
              if (signature !== task.liveStepsSignature) {
                task.liveStepsSignature = signature;
                emitTaskDelta(task, { steps: task.liveSteps });
              }
            }
            // 事件流不可用时的轮询兜底：把分步快照（含工具）同步到实时时间线
            if (nativeEventStreamFailed && rebuildLiveTimelineFromOpenCodeSteps(task, parsedLiveSteps)) {
              emitLiveTimelineItems(task, []);
            }
          }
        }
      } catch (error) {
        if (task.status === 'running') logger.warn?.(`[agent-workbench] 权限队列读取失败: ${error.message}`);
      } finally {
        permissionPollBusy = false;
      }
    };
    const permissionPollTimer = attachedServer
      ? setInterval(() => refreshPendingPermissions().catch(() => {}), AGENT_PROGRESS_POLL_MS)
      : null;
    permissionPollTimer?.unref?.();
    if (attachedServer) await refreshPendingPermissions();
    const nativeEventStream = attachedServer
      ? startOpenCodeEventStream(attachedServer, task.workspacePath, event => {
        const type = String(event?.type || '').toLowerCase();
        const properties = event?.properties && typeof event.properties === 'object' ? event.properties : {};
        const requestId = normalizeSingleLine(properties.id || properties.requestID || properties.requestId || '', 120);
        if (type.includes('permission') && type.includes('asked')) {
          const next = {
            id: requestId,
            action: properties.permission || properties.action || '终端操作',
            resources: properties.patterns || properties.resources || [],
            metadata: properties.metadata || properties,
          };
          if (next.id && !(task.pendingPermissions || []).some(item => item.id === next.id)) {
            task.pendingPermissions = [next, ...(task.pendingPermissions || [])].slice(0, AGENT_PERMISSION_LIMIT);
            notifyApprovalRequested(task, next);
            addTaskEvent(task, 'warn', `OpenCode 请求审批：${next.action}`);
            emitTaskUpdate(task, 'permission', true);
          }
          return;
        }
        if (type.includes('permission') && (type.includes('replied') || type.includes('resolved'))) {
          task.pendingPermissions = (task.pendingPermissions || []).filter(item => item.id !== requestId);
          emitTaskUpdate(task, 'permission', true);
          return;
        }
        if (type.includes('question') && type.includes('asked')) {
          const next = limitAgentQuestionRequest({
            id: requestId,
            questions: Array.isArray(properties.questions) ? properties.questions : [],
          });
          if (next.id && !(task.pendingQuestions || []).some(item => item.id === next.id)) {
            task.pendingQuestions = [next, ...(task.pendingQuestions || [])].slice(0, AGENT_QUESTION_LIMIT);
            notifyQuestionRequested(task, next);
            addTaskEvent(task, 'warn', 'OpenCode 正在等待你的回答');
            warnAgentQuestionTruncated(task, next);
            emitTaskUpdate(task, 'question', true);
          }
          return;
        }
        if (type.includes('question') && (type.includes('replied') || type.includes('rejected'))) {
          task.pendingQuestions = (task.pendingQuestions || []).filter(item => item.id !== requestId);
          emitTaskUpdate(task, 'question', true);
          return;
        }
        // TODO 计划列表：随事件流实时落到任务上（serializeTask 透出给前端主流渲染）
        if (type === 'todo.updated') {
          const todoSessionId = String(properties.sessionID || properties.sessionId || '').trim();
          if (todoSessionId && todoSessionId !== task.opencodeSessionId) return;
          task.todo = normalizeTodoItems(properties.todos);
          emitTaskUpdate(task);
          return;
        }
        if (type === 'crystelf.event_stream_error' || type === 'crystelf.event_stream_closed') {
          nativeEventStreamFailed = true;
          addTaskEvent(task, 'warn', type === 'crystelf.event_stream_closed'
            ? '原生事件流已断开，已切换为低频消息轮询'
            : `原生事件流暂时不可用：${properties.message || '未知错误'}`);
          emitTaskUpdate(task);
          return;
        }
        if (type === 'session.error') {
          const errorSessionId = String(properties.sessionID || properties.sessionId || '').trim();
          const errorName = String(properties.error?.name || '').trim();
          // MessageAbortedError 来自主动取消，由取消链路收尾；sessionID 缺失时不归属到本任务
          if (errorSessionId && errorSessionId === task.opencodeSessionId && errorName !== 'MessageAbortedError') {
            task.openCodeSessionError = describeOpenCodeSessionError(properties.error);
            task.upstreamErrorDetail = describeOpenCodeErrorDetail(properties.error);
            addTaskEvent(task, 'error', `OpenCode 会话错误：${task.openCodeSessionError}`);
            emitTaskUpdate(task);
          }
          return;
        }
        if (type === 'message.updated') {
          // 记录消息角色：part.updated 不带角色，靠这张表过滤用户消息部件（防止安全提示词泄漏进实时输出）
          const info = properties.info && typeof properties.info === 'object'
            ? properties.info
            : (properties.message && typeof properties.message === 'object' ? properties.message : {});
          const messageId = normalizeOpenCodeMessageId(info.id || info.messageID || '');
          const role = String(info.role || '').toLowerCase();
          if (messageId && role) {
            if (!task.openCodeMessageRoles || typeof task.openCodeMessageRoles !== 'object') task.openCodeMessageRoles = {};
            task.openCodeMessageRoles[messageId] = role;
          }
          return;
        }
        if (type === 'message.part.updated' || type === 'message.part.delta') {
          // 1.18.4 的流式增量走 part.updated（part 为累计快照，含 type/messageID）；
          // 兼容旧版纯 delta 事件时退化为追加。按 messageID 分步：text 进正文、reasoning 进思考滚动条
          const part = properties.part && typeof properties.part === 'object' ? properties.part : null;
          const sessionId = String(properties.sessionID || properties.sessionId || part?.sessionID || '').trim();
          if (sessionId && sessionId !== task.opencodeSessionId) return;
          const partId = normalizeSingleLine(part?.id || properties.partID || properties.partId || '', 120);
          if (!task._openCodePartTypes) task._openCodePartTypes = {};
          if (partId && part?.type) task._openCodePartTypes[partId] = String(part.type).toLowerCase();
          let partType = String(
            part?.type || properties.field || (partId ? task._openCodePartTypes[partId] : '') || '',
          ).toLowerCase();
          if (!part && partType !== 'reasoning' && partType !== 'tool') partType = 'text';
          if (part && partType === 'tool') {
            if (part.synthetic === true) return;
            const partMessageId = normalizeOpenCodeMessageId(part?.messageID || properties.messageID || '');
            if (String(task.openCodeMessageRoles?.[partMessageId] || '').toLowerCase() === 'user') return;
            const toolState = part.state && typeof part.state === 'object' ? part.state : {};
            const rawStatus = String(toolState.status || part.status || 'running').toLowerCase();
            const status = rawStatus === 'completed' ? 'completed' : (/error|fail/.test(rawStatus) ? 'error' : 'running');
            const toolId = normalizeSingleLine(part.callID || part.callId || part.id || '', 120) || `oc-${normalizeSingleLine(part.id || '', 120)}`;
            const timeStart = Number(toolState.time?.start || part.time?.start || 0);
            const timeEnd = Number(toolState.time?.end || part.time?.end || 0);
            const liveTool = {
              id: toolId,
              name: normalizeSingleLine(part.tool || part.name || '工具', 120),
              status,
              input: toolInputPreview(toolState.input ?? part.input ?? {}, 4000),
              output: toolInputPreview(toolState.output ?? toolState.error ?? part.output ?? '', 8000),
              images: [],
              startedAt: timeStart > 0 ? new Date(timeStart).toISOString() : new Date().toISOString(),
              finishedAt: status === 'running' ? '' : new Date(timeEnd > 0 ? timeEnd : Date.now()).toISOString(),
              durationMs: timeStart > 0 ? Math.max(0, (timeEnd || Date.now()) - timeStart) : 0,
            };
            if (!Array.isArray(task.liveTools)) task.liveTools = [];
            const existingIndex = task.liveTools.findIndex(item => item.id === toolId);
            if (existingIndex >= 0) task.liveTools[existingIndex] = liveTool;
            else task.liveTools.push(liveTool);
            if (task.liveTools.length > AGENT_MESSAGE_TOOL_LIMIT) task.liveTools = task.liveTools.slice(-AGENT_MESSAGE_TOOL_LIMIT);
            task.updatedAt = new Date().toISOString();
            emitLiveTimelineItems(task, upsertOpenCodeLiveTimelineTool(task, liveTool));
            return;
          }
          if (part && (partType !== 'text' && partType !== 'reasoning')) return;
          if (part && part.synthetic === true) return;
          const messageId = normalizeOpenCodeMessageId(part?.messageID || properties.messageID || '') || 'live';
          // 用户消息部件（内含安全提示词）不属于助手输出
          if (String(task.openCodeMessageRoles?.[messageId] || '').toLowerCase() === 'user') return;
          const text = part ? String(part.text || '') : String(properties.delta || properties.text || '');
          if (!text) return;
          if (!Array.isArray(task.liveSteps)) task.liveSteps = [];
          let step = task.liveSteps.find(item => item.messageId === messageId);
          if (!step) {
            step = { messageId, content: '', reasoning: '', reasoningHead: '', pendingContent: undefined, echoStream: '' };
            task.liveSteps.push(step);
            if (task.liveSteps.length > 20) task.liveSteps = task.liveSteps.slice(-20);
          }
          if (partType === 'reasoning') {
            if (part) {
              step.reasoning = text.slice(-4000);
              step._timelineReasoningFull = text.slice(-16000);
            } else {
              step.reasoning = appendLimited(step.reasoning || '', text, 4000).slice(-4000);
              step._timelineReasoningFull = appendLimited(step._timelineReasoningFull || '', text, 16000);
            }
            // 思考头部指纹（不序列化到前端）：长思考时正文回声剥离靠它匹配开头
            step.reasoningHead = text.slice(0, 4000);
            // reasoning 到达（回声模型是思考结束后批量到达）：剥离缓冲正文，放出正式回答
            if (step.pendingContent !== undefined) {
              const clean = stripReasoningEcho(step.pendingContent, step.reasoningHead || step.reasoning).slice(-12000);
              if (clean !== step.pendingContent.slice(-12000)) markReasoningEcho(task);
              step.content = clean;
              step.echoStream = '';
              step.pendingContent = undefined;
            }
          } else if (isReasoningEchoSuspected(task) && !step.reasoningHead) {
            // 已知回声模型且 reasoning 未到：正文暂扣不进气泡（防思考泄漏），缓冲喂给悬浮思考条
            step.pendingContent = part
              ? String(text || '')
              : appendLimited(step.pendingContent ?? '', text, 12000);
            step.content = '';
            step.echoStream = String(step.pendingContent || '').slice(-12000);
          } else {
            const merged = part ? String(text || '') : appendLimited(step.content, text, 12000);
            step.content = stripReasoningEcho(merged, step.reasoningHead || step.reasoning).slice(-12000);
          }
          const timelineReasoningText = part ? step.reasoning : (step._timelineReasoningFull || step.reasoning);
          const timelineChanged = setOpenCodeLiveTimelinePart(task, {
            messageId,
            partId,
            kind: partType,
            text: partType === 'reasoning' ? timelineReasoningText : step.content,
          });
          // 回声模型思考迟到释放了正文：若该消息只有一个正文条目，同步把清理后的正文刷进去
          if (partType === 'reasoning' && step.content) {
            const prefix = `op:${messageId}:`;
            const textItems = (task.liveTimeline || []).filter(entry => entry?.type === 'text' && entry.key?.startsWith(prefix));
            if (textItems.length === 1) {
              timelineChanged.push(...setOpenCodeLiveTimelinePart(task, {
                messageId,
                partId: textItems[0].key.slice(prefix.length),
                kind: 'text',
                text: step.content,
              }));
            }
          }
          emitLiveTimelineItems(task, timelineChanged);
          task.updatedAt = new Date().toISOString();
          emitTaskDelta(task, { steps: task.liveSteps.slice(-20).map(serializeLiveStepForStream) });
          return;
        }
        if (AGENT_NOISY_EVENT_TYPES.has(type) || type.includes('heartbeat')) return;
        if (type && !type.includes('heartbeat')) {
          const eventDetail = normalizeSingleLine(
            properties.title || properties.name || properties.action || properties.command || properties.path || '',
            220,
          );
          addTaskEvent(task, 'info', `OpenCode：${type}${eventDetail ? ` · ${eventDetail}` : ''}`);
          emitTaskUpdate(task);
        }
      })
      : null;
    task.openCodeEventStream = nativeEventStream;

    let result;
    try {
      if (attachedServer) {
        try {
          await maybeAutoCompactSession(task, attachedServer, openCodeQuery);
          // 压缩可能耗时较久：取消请求要在真正提交 prompt 前再次确认
          throwIfTaskCanceled();
          const promptBody = {
            agent: opencodeAgent,
            ...(opencodeModel ? { model: opencodeModel } : {}),
            ...(task.variant ? { variant: task.variant } : {}),
            parts: [
              {
                type: 'text',
                text: buildSafetyPrompt(task.mode, task.prompt, {
                  fullAccess: isFullAccessMode(task.mode),
                  allowNetwork: task.allowNetwork === true,
                  allowAllDirectories: task.allowAllDirectories === true,
                  allowTerminal: task.allowTerminal === true,
                }),
              },
              ...(Array.isArray(task.currentAttachments) ? task.currentAttachments.map(item => ({
                type: 'file', mime: item.mime, filename: item.name, url: item.url,
              })) : []),
            ],
          };
          await requestOpenCodeJson(
            attachedServer,
            `/session/${encodeURIComponent(task.opencodeSessionId)}/prompt_async${openCodeQuery}`,
            {
              method: 'POST',
              body: promptBody,
              timeoutMs: 10000,
              signal: requestAbort.signal,
            },
          );
          task.openCodePromptAdmitted = true;
          delete task.openCodeSessionError;
          task.stage = 'waiting';
          task.updatedAt = new Date().toISOString();
          addTaskEvent(task, 'info', 'OpenCode 已接收任务，正在异步执行');
          emitTaskUpdate(task, 'task', true);
          await scheduleTaskFollowUpFlush(task);
          while (true) {
            // 关闭/半恢复/取消后不再等待新一轮，也不再处理跟进；收尾按取消或错误状态处理
            if (shuttingDown || recoveryRequired || task.cancelRequested) break;
            const revisionBeforeWait = Math.max(0, Number(task.followUpRevision || 0));
            await waitForOpenCodeSessionIdle(
              attachedServer,
              task.opencodeSessionId,
              task.workspacePath,
              {
                timeoutMs: task.timeoutMs,
                signal: requestAbort.signal,
                onPollFailure: message => {
                  addTaskEvent(task, 'warn', message);
                  emitTaskUpdate(task);
                },
                errorCheck: () => (task.openCodeSessionError ? `OpenCode 会话错误：${task.openCodeSessionError}` : ''),
                completionCheck: async () => {
                  const messages = await requestOpenCodeJson(
                    attachedServer,
                    `/session/${encodeURIComponent(task.opencodeSessionId)}/message${openCodeQuery}&limit=20`,
                    { timeoutMs: 3000, signal: requestAbort.signal },
                  ).catch(() => []);
                  return hasCompletedOpenCodeAssistantTurn(messages, previousOpenCodeMessageIds);
                },
              },
            );
            delete task.openCodeSessionError;
            if (shuttingDown || recoveryRequired || task.cancelRequested) break;
            task.followUpClosing = true;
            await task.followUpFlushPromise?.catch(() => false);
            // 未确认的在途投递需要收口，不能自动重投。
            if (recoverStaleAdmittingFollowUps(task) && !shuttingDown && !recoveryRequired && !task.cancelRequested) {
              saveFollowUpDeliveryState(task);
              emitTaskUpdate(task, 'task', true);
            }
            // 失败后已安排延迟重试：等待定时器触发/队列被清理，再统一 flush；不能忙等或立即重投。
            // 关闭/半恢复/取消时不再等待无法执行的重试（相应 promise 会由清理逻辑 resolve）。
            if (task.followUpRetryPromise && !shuttingDown && !recoveryRequired && !task.cancelRequested) {
              await task.followUpRetryPromise.catch(() => false);
            }
            if (shuttingDown || recoveryRequired || task.cancelRequested) break;
            const hasPendingFollowUps = task.followUps.some(item => item.state === 'pending' || item.state === 'admitting');
            const followUpsChanged = Math.max(0, Number(task.followUpRevision || 0)) !== revisionBeforeWait;
            if (!hasPendingFollowUps && !followUpsChanged) break;
            task.followUpClosing = false;
            await scheduleTaskFollowUpFlush(task);
            // flush 未能消费 pending（运行时已释放/投递被拒）时：能重试就交给延迟重试，
            // 否则结束跟进循环，遗留消息由任务收尾统一标记未发送，绝不在主轮空转。
            if (task.followUps.some(item => item.state === 'pending') && !task.followUpRetryTimer) {
              if (task.openCodeServer?.url && task.opencodeSessionId
                && !task.cancelRequested && !shuttingDown && !recoveryRequired) {
                scheduleTaskFollowUpRetry(task, AGENT_FOLLOW_UP_RETRY_DELAY_MS);
              } else {
                break;
              }
            }
          }
          task.stage = 'verify';
          task.updatedAt = new Date().toISOString();
          emitTaskUpdate(task, 'task', true);
          // 用量口径：分页拉全量消息累计，避免 limit=20 窗口漏掉长会话历史消耗
          const messages = await fetchOpenCodeUsageMessages(attachedServer, task.opencodeSessionId, openCodeQuery);
          task.usage = extractOpenCodeUsage(messages);
          // 逐条记账需要原始消息（收尾在 while 块外，拿不到这里的局部变量）
          task._openCodeUsageMessages = messages;
          enforceTaskBudget(task);
          const latestContext = extractLatestOpenCodeContext(messages);
          task.contextUsage = latestContext.usage;
          // 上下文档位优先用模型库里的真实 context window（此前只能回退到手填容量）
          const modelLimit = lookupAgentModelContextLimit(latestContext.modelId);
          if (modelLimit > 0) task.contextLimit = modelLimit;
          task.outputText = getLatestOpenCodeAssistantOutput(messages, task.opencodeSessionId, previousOpenCodeMessageIds)
            || task.liveOutputText;
          result = { code: 0, stdout: task.outputText, stderr: '', timedOut: false };
        } catch (error) {
          const timedOut = !task.cancelRequested && (error?.name === 'TimeoutError' || /timeout|timed out|超时/i.test(String(error?.message || '')));
          if ((timedOut || task.cancelRequested) && task.opencodeSessionId) {
            await requestOpenCodeJson(
              attachedServer,
              `/session/${encodeURIComponent(task.opencodeSessionId)}/abort${openCodeQuery}`,
              { method: 'POST', timeoutMs: 3000 },
            ).catch(() => false);
          }
          result = {
            code: -1,
            error,
            stdout: task.outputText || task.liveOutputText,
            stderr: timedOut ? 'OpenCode 会话执行超时' : normalizeSingleLine(error?.message || String(error), 1000),
            timedOut,
          };
          task.stderrText = appendLimited(task.stderrText, result.stderr);
          // 失败/取消前也可能已经消耗了 Token：尽力回读一次会话全量用量，
          // 供收尾时按增量记账；失败不阻断收尾。
          if (task.opencodeSessionId) {
            const usageMessages = await fetchOpenCodeUsageMessages(attachedServer, task.opencodeSessionId, openCodeQuery);
            if (usageMessages.length) {
              task.usage = extractOpenCodeUsage(usageMessages);
              task._openCodeUsageMessages = usageMessages;
            }
          }
        } finally {
          delete task.openCodeRequestAbort;
        }
      } else {
        result = await runCapturedProcess(commandSpec.command, commandSpec.args, {
          cwd: task.workspacePath,
          timeoutMs: task.timeoutMs,
          outputLimit: AGENT_OUTPUT_LIMIT,
          env: processEnv,
          onSpawn: child => {
            task.child = child;
          },
          onStdout: chunk => {
            task.outputText = appendLimited(task.outputText, chunk);
            task.updatedAt = new Date().toISOString();
            emitTaskDelta(task, { outputText: task.outputText });
          },
          onStderr: chunk => {
            task.stderrText = appendLimited(task.stderrText, chunk);
            task.updatedAt = new Date().toISOString();
          },
        });
      }
    } finally {
      if (permissionPollTimer) clearInterval(permissionPollTimer);
      task.pendingPermissions = [];
      task.pendingQuestions = [];
      task.currentAttachments = [];
      task.attachmentsDirty = true;
      task.attachmentsCurrentDropped = true;
      task.openCodeEventStream?.controller?.abort?.();
      delete task.openCodeEventStream;
      delete task.openCodeServer;
      delete task.openCodeRequestAbort;
      if (attachedRuntime) {
        attachedRuntime.activeTaskIds.delete(task.id);
        attachedRuntime.lastUsedAt = Date.now();
        scheduleWorkspaceRuntimeCleanup(attachedRuntime);
        delete task._attachedRuntime;
      } else {
        await stopAttachedOpenCodeServer(attachedServer);
      }
    }
    delete task.child;
    task.exitCode = result.code;
    task.timedOut = result.timedOut === true;
    const finalOutput = task.outputText || result.stdout || task.liveOutputText;
    task.liveOutputText = '';
    task.liveStatus = '';
    task.liveToolCount = 0;
    task.liveToolName = '';
    task.liveReasoningText = '';
    task.liveReasoningText = '';
    const detectedSessionId = extractOpenCodeSessionId(finalOutput);
    if (detectedSessionId) task.opencodeSessionId = detectedSessionId;
    const outputError = extractAgentJsonError(finalOutput);
     task.stage = 'verify';
     // 收尾清空跟进队列前先停掉延迟重试定时器，避免任务结束后再触发投递
     clearTaskFollowUpRetry(task);
     for (const followUp of task.followUps) {
       const message = findTaskMessage(task, followUp.messageId);
       if (message) {
         message.status = task.cancelRequested ? 'canceled' : 'error';
         message.error = task.cancelRequested ? '任务已取消，跟进消息未送达' : (followUp.error || '跟进消息未送达');
       }
     }
     task.followUps = [];
    const changeAudit = await readGitChangeAudit(task.workspacePath);
    const perTaskChanges = await filterChangedFilesSinceBaseline(task.workspacePath, task.gitBaseline, changeAudit);
    task.workspaceChanged = beforeGitStatus !== null && changeAudit.available && beforeGitStatus !== changeAudit.status;
    task.changedFiles = perTaskChanges.changedFiles;
    task.diffStat = perTaskChanges.diffStat;
    task.diffText = perTaskChanges.diffText;
    if (perTaskChanges.baselineFiltered && task.gitBaseline?.files?.length) {
      addTaskEvent(task, 'info', `文件改动按任务基线过滤：本轮实际改动 ${perTaskChanges.changedFiles.length} 个文件（工作区共 ${changeAudit.changedFiles.length} 个）`);
    }
    task.finishedAt = new Date().toISOString();
    task.updatedAt = task.finishedAt;

    // 写入档任务收尾：Git 快照留档（plumbing，不触碰工作树），写坏可一键回滚
    if (isWriteMode(task.mode) && changeAudit.available && task.workspaceChanged) {
      const snapshot = await createAgentGitSnapshot(task.workspacePath, task.id, task.title || task.promptPreview || '');
      if (snapshot) {
        task.gitSnapshotBranch = snapshot.branch;
        task.gitSnapshotCommit = snapshot.commit;
        addTaskEvent(task, 'success', `已创建 Git 快照分支 ${snapshot.branch}，写坏可在任务面板回滚`);
      } else {
        addTaskEvent(task, 'warn', 'Git 快照创建失败：如需留档请在 Git 面板手动提交');
      }
    }

    const parsedTurn = parseOpenCodeTurn(finalOutput);
    const { steps: parsedSteps, echo: turnEcho } = parseOpenCodeTurnSteps(finalOutput);
    if (parsedTurn.echo || turnEcho) markReasoningEcho(task);
    // CLI 路径的 task.outputText 是原始 JSONL；收尾字段必须是最终助手正文，
    // 否则 API/导出里会暴露 step-start、reasoning、step-finish 等内部事件。
    const parsedFinalContent = parsedSteps.length
      ? parsedSteps[parsedSteps.length - 1].content
      : parsedTurn.content;
    if (parsedFinalContent) task.outputText = parsedFinalContent;
    const hasStepContent = parsedSteps.some(step => step.content);
    const lastUserMessage = [...(Array.isArray(task.messages) ? task.messages : [])]
      .reverse()
      .find(message => message?.role === 'user');
    const turnHadAttachments = (lastUserMessage?.attachments || []).length > 0;

    // 可复用的“自动重试一轮”逻辑：把失败轮记为一条消息，恢复附件并重新排队
    const scheduleTurnAutoRetry = (eventMessage) => {
      task.retryCount = Math.max(0, Number(task.retryCount || 0)) + 1;
      task.messages.push({
        id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        role: 'assistant',
        openCodeMessageId: parsedTurn.messageId,
        content: '',
        reasoning: parsedTurn.reasoning,
        tools: parsedTurn.tools,
        createdAt: task.startedAt || task.queuedAt || new Date().toISOString(),
        finishedAt: task.finishedAt,
        elapsedMs: getTaskElapsedMs(task),
        mode: task.mode,
        status: 'error',
        error: eventMessage,
        stderrText: task.stderrText,
        changedFiles: [],
        diffStat: '',
        diffText: '',
        usage: task.usage,
      });
      trimTaskMessages(task);
      resetTaskTurnState(task);
      task.currentAttachments = (Array.isArray(task.promptAttachments) ? task.promptAttachments : []).slice(0, AGENT_ATTACHMENT_LIMIT);
      task.attachmentsCurrentDropped = false;
      task.followUpClosing = false;
      task.openCodePromptAdmitted = false;
      task.status = 'pending';
      task.stage = 'pending';
      task.error = '';
      task.queuedAt = new Date().toISOString();
      task.startedAt = '';
      task.finishedAt = '';
      task.updatedAt = task.queuedAt;
      addTaskEvent(task, 'warn', eventMessage);
      persistTasks();
      emitTaskUpdate(task, 'task', true);
      recordWebConsoleOperation({
        action: 'agent_workbench_task',
        method: 'TASK',
        path: 'agent-workbench:task',
        result: 'error',
        statusCode: 500,
        durationMs: getTaskElapsedMs(task),
        details: {
          taskId: task.id,
          providerId: task.providerId,
          workspaceId: task.workspaceId,
          mode: task.mode,
          model: task.model,
          status: 'auto_retry',
          autoRetried: true,
        },
      });
      scheduleTaskDispatch();
    };

    if (task.cancelRequested) {
      task.canceled = true;
      task.status = 'canceled';
      task.stage = 'canceled';
      task.error = '任务已取消';
      addTaskEvent(task, 'warn', '任务已取消');
    } else if (task.timedOut) {
      // 区分"跑满 task.timeoutMs"与"内部请求超时/会话无响应被判定为超时"
      const elapsedMs = getTaskElapsedMs(task);
      const elapsedMin = Math.max(1, Math.round(elapsedMs / 60000));
      const budgetMs = Math.max(0, Number(task.timeoutMs || 0));
      const reachedBudget = budgetMs > 0 && elapsedMs >= budgetMs - 5000;
      task.status = 'error';
      task.stage = 'timeout';
      task.error = reachedBudget
        ? `Agent 执行超时：本轮运行 ${elapsedMin} 分钟未完成，已中止`
        : `OpenCode 会话无响应（本轮运行 ${elapsedMin} 分钟），已中止；多为上游或运行时抖动，可直接重试`;
      addTaskEvent(task, 'error', task.error);
    } else if (result.code !== 0 || outputError) {
      task.status = 'error';
      task.stage = 'error';
      task.error = outputError || normalizeSingleLine(task.stderrText || result.error?.message || `Agent 退出码 ${result.code}`, 1000);
      addTaskEvent(task, 'error', task.error);
    } else if (!isWriteMode(task.mode) && task.workspaceChanged) {
      task.status = 'error';
      task.stage = 'write_violation';
      task.error = '只读任务意外改变了 Git 工作区，请立即人工检查';
      addTaskEvent(task, 'error', task.error);
    } else if (!hasStepContent) {
      // OpenCode 退出码为 0 不代表模型真的回复了：空响应要标成 LLM 故障而不是成功
      const canAutoRetry = !isWriteMode(task.mode)
        && parsedSteps.every(step => step.tools.length === 0)
        && !task.workspaceChanged
        && !turnHadAttachments
        && Number(task.retryCount || 0) < 1;
      if (canAutoRetry) {
        // 只读 + 无工具调用 + 无文件改动 + 无附件：重跑没有任何副作用，自动重试一次自愈瞬时故障
        scheduleTurnAutoRetry(`模型返回了空响应（LLM 故障），已自动重试（第 ${Number(task.retryCount || 0) + 1} 次）`);
        return;
      }
      task.status = 'error';
      task.stage = 'llm_empty';
      task.error = turnHadAttachments
        ? '模型返回了空响应（LLM 故障）：整轮未生成任何文本回复，当前模型可能不支持图片等附件输入，请更换支持视觉的模型后重试'
        : '模型返回了空响应（LLM 故障）：整轮未生成任何文本回复，请检查模型/服务商状态后重试';
      addTaskEvent(task, 'error', task.error);
    } else if (turnHadAttachments
      && !isWriteMode(task.mode)
      && !task.workspaceChanged
      && Number(task.retryCount || 0) < 1
      && /((没有|未能|无法|不能)(看到|查看|识别|读取|接收|获得)[^。\n]{0,16}(图片|图像|照片))|(看不到[^。\n]{0,10}(图片|图像|照片))|(cannot (see|view|read|access)[^.\n]{0,24}(image|photo))|(does not support image)/i.test(parsedSteps.map(step => step.content).join('\n'))) {
      // 免费中转偶发把图片请求路由到不支持视觉的上游：模型报告看不到附件图时自动重试一次
      scheduleTurnAutoRetry(`模型未收到附件图片（可能中转丢图），已自动重试（第 ${Number(task.retryCount || 0) + 1} 次）`);
      return;
    } else {
      task.status = 'success';
      task.stage = 'complete';
      if (isWriteMode(task.mode)) {
        addTaskEvent(task, task.changedFiles.length ? 'success' : 'warn', task.changedFiles.length
          ? `代码修改任务完成，共变更 ${task.changedFiles.length} 个文件`
          : '代码修改任务完成，但没有产生文件改动');
      } else {
        addTaskEvent(task, 'success', '只读 Agent 任务完成');
      }
    }
    // OpenCode 按会话累计增量记账：成功、失败、取消都尝试记一次（无新增 Token 时自动跳过）。
    // 有原始消息时逐条按请求记账；没有则回退到累计增量。
    reportAgentTaskUsage(task, {
      stage: task.status === 'success' ? 'success' : 'error',
      error: task.status === 'success' ? '' : task.error,
      messages: task._openCodeUsageMessages,
    });
    delete task._openCodeUsageMessages;

    if (parsedSteps.length) {
      // 每个助手步骤独立成一条消息（ZCode 式分步展示），聚合信息挂在最后一步
      parsedSteps.forEach((step, index) => {
        const isLast = index === parsedSteps.length - 1;
        task.messages.push({
          id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}-${index}`,
          role: 'assistant',
          openCodeMessageId: step.messageId || parsedTurn.messageId,
          content: step.content,
          reasoning: step.reasoning,
          tools: step.tools,
          createdAt: task.startedAt || task.createdAt || new Date().toISOString(),
          finishedAt: task.finishedAt,
          elapsedMs: isLast ? getTaskElapsedMs(task) : 0,
          mode: task.mode,
          status: isLast ? task.status : 'success',
          error: isLast ? task.error : '',
          stderrText: isLast ? task.stderrText : '',
          changedFiles: isLast ? task.changedFiles : [],
          diffStat: isLast ? task.diffStat : '',
          diffText: '',
          usage: isLast ? task.usage : { input: 0, output: 0, total: 0 },
        });
      });
    } else {
      task.messages.push({
        id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        role: 'assistant',
        openCodeMessageId: parsedTurn.messageId,
        content: parsedTurn.content,
        reasoning: parsedTurn.reasoning,
        tools: parsedTurn.tools,
        createdAt: task.startedAt,
        finishedAt: task.finishedAt,
        elapsedMs: getTaskElapsedMs(task),
        mode: task.mode,
        status: task.status,
        error: task.error,
        upstreamErrorDetail: task.upstreamErrorDetail,
        stderrText: task.stderrText,
        changedFiles: task.changedFiles,
        diffStat: task.diffStat,
        diffText: '',
        usage: task.usage,
      });
    }
    task.liveTimeline = [];
    task.liveSteps = [];
    task._openCodePartTypes = {};
    trimTaskMessages(task);
    persistTasks();
    emitTaskUpdate(task, 'task', true);

    recordWebConsoleOperation({
      action: 'agent_workbench_task',
      method: 'TASK',
      path: 'agent-workbench:task',
      result: task.status === 'success' ? 'success' : 'error',
      statusCode: task.status === 'success' ? 200 : 500,
      durationMs: getTaskElapsedMs(task),
      details: {
        taskId: task.id,
        providerId: task.providerId,
        workspaceId: task.workspaceId,
        mode: task.mode,
        model: task.model,
        status: task.status,
        timedOut: task.timedOut,
        canceled: task.canceled,
        workspaceChanged: task.workspaceChanged,
      },
    });
    pruneTasks();
  }

  async function createTask(payload = {}) {
    const config = getConfig();
    if (!config.enabled) {
      throw createHttpError(403, 'Agent 工作台当前未启用', 'AGENT_WORKBENCH_DISABLED');
    }
    const requestedTaskId = normalizeSingleLine(payload.sessionId || '', 120);
    if (requestedTaskId && !isSafeTaskStoreId(requestedTaskId)) {
      throw createHttpError(400, '会话 ID 使用了系统保留名称或非法字符，无法安全保存消息分片', 'AGENT_TASK_ID_UNSAFE');
    }
    const existingTask = requestedTaskId ? tasks.get(requestedTaskId) : null;
    if (requestedTaskId && !existingTask) {
      throw createHttpError(404, '未找到需要继续的 Agent 会话，请新建会话后重试', 'AGENT_TASK_NOT_FOUND');
    }
    // 竞态基线：后续每个 await 之后都要确认任务仍是同一对象、未被删除/归档/重试/压缩
    const creationSnapshot = snapshotTaskCreationState(existingTask);
    // 压缩与普通轮次共用同一会话/状态目录：压缩期间拒绝新消息（含运行中跟进），
    // 避免压缩进程和任务进程同时操作 sqlite 会话库
    assertTaskNotCompacting(existingTask, '会话正在压缩上下文，请等压缩完成后再发送');
    if (existingTask && (existingTask.status === 'pending' || existingTask.status === 'running')) {
      if (existingTask.providerId !== 'opencode' && existingTask.providerId !== 'zcode') {
        throw createHttpError(409, '当前 Agent 提供方不支持运行中跟进', 'AGENT_FOLLOW_UP_UNSUPPORTED');
      }
      if (payload.providerId && normalizeProviderId(payload.providerId) !== existingTask.providerId) {
        throw createHttpError(409, '跟进消息必须使用当前会话的 Agent 提供方', 'AGENT_FOLLOW_UP_PROVIDER_MISMATCH');
      }
      if (payload.workspaceId && payload.workspaceId !== existingTask.workspaceId) {
        throw createHttpError(409, '跟进消息必须使用当前会话的工作目录', 'AGENT_SESSION_WORKSPACE_MISMATCH');
      }
      return await enqueueTaskFollowUp(existingTask, payload);
    }
    if (existingTask) {
      // 新一轮会重写或移除附件分片。即使这一轮没有附件，也必须先读取并确认
      // 旧分片可用，否则会把尚未加载的损坏分片当成“无附件”删除/覆盖。
      ensureTaskAttachmentsLoaded(existingTask);
      assertTaskAttachmentsAvailable(existingTask);
    }
    const providerId = existingTask?.providerId || normalizeProviderId(payload.providerId || config.defaultProvider);
    if (config.providers[providerId] === false) {
      throw createHttpError(403, '所选 Agent 提供方已停用', 'AGENT_PROVIDER_DISABLED');
    }
    const probe = typeof testHooks.probeProvider === 'function'
      ? testHooks.probeProvider
      : probeProvider;
    const provider = await probe(providerId, false);
    assertOutsideBackupMaintenance();
    // await 期间会话可能被删除/归档/重试/压缩：不能继续写入旧对象或重新 set 复活
    assertTaskCreationTargetValid(creationSnapshot);
    if (!provider.available) {
      throw createHttpError(409, `${provider.label} 当前不可用：${provider.error || 'CLI 启动失败'}`, 'AGENT_PROVIDER_UNAVAILABLE');
    }
    const workspace = resolveAgentWorkspace(existingTask?.workspaceId || payload.workspaceId, currentWorkspaceOptions());
    if (existingTask && payload.workspaceId && payload.workspaceId !== existingTask.workspaceId) {
      throw createHttpError(409, '同一 Agent 会话不能切换工作目录，请新建会话', 'AGENT_SESSION_WORKSPACE_MISMATCH');
    }
    const prompt = normalizePrompt(payload.prompt);
    if (prompt.length < 2) {
      throw createHttpError(400, '请输入需要 Agent 分析的任务', 'AGENT_PROMPT_REQUIRED');
    }
    const attachments = normalizeTaskAttachments(payload.attachments);
    assertZcodeAttachmentSupport(providerId, attachments);
    if (existingTask && attachments.length > 0) {
      // 新一轮附件会替换附件分片；损坏/读取失败时必须先恢复，不能静默覆盖。
      assertTaskAttachmentsAvailable(existingTask);
    }
    const mode = normalizeMode(payload.mode);
    if (isWriteMode(mode)) {
      if (!config.writeEnabled) {
        throw createHttpError(403, 'Agent 实际修改功能尚未启用', 'AGENT_WRITE_DISABLED');
      }
      if (providerId !== 'opencode' && providerId !== 'zcode') {
        throw createHttpError(400, '实际修改模式当前只支持内置 OpenCode / ZCode', 'AGENT_WRITE_PROVIDER_UNSUPPORTED');
      }
      if (providerId === 'opencode' && !resolveBundledOpenCodeCommand({ rootPath: Path.root })) {
        throw createHttpError(409, '实际修改模式要求插件内置 OpenCode 可用', 'AGENT_WRITE_BUNDLED_REQUIRED');
      }
      if (providerId === 'zcode' && !resolveBundledZcodeCommand({})) {
        throw createHttpError(409, '实际修改模式要求插件内置 ZCode 运行时可用', 'AGENT_WRITE_BUNDLED_REQUIRED');
      }
      if (existingTask?.writeConfirmed !== true && payload.writeConfirmed !== true) {
        throw createHttpError(428, '实际修改任务需要单独确认写入风险', 'AGENT_WRITE_CONFIRMATION_REQUIRED');
      }
      if (config.writableWorkspaces[workspace.id] !== true) {
        throw createHttpError(403, '所选工作目录没有获得 Agent 写入授权', 'AGENT_WRITE_WORKSPACE_DENIED');
      }
    }
    const model = payload.model === undefined ? (existingTask?.model || '') : normalizeModel(payload.model);
    const modelProviderId = payload.modelProviderId === undefined
      ? (existingTask?.modelProviderId || '')
      : normalizeModelProviderId(payload.modelProviderId);
    const variant = payload.variant === undefined
      ? (existingTask?.variant || '')
      : normalizeModelVariant(payload.variant);
    const customApi = existingTask?.customApi || normalizeCustomAgentApi(config.customApi);
    // ZCode 同样支持图片（通过 --attach 落盘传给 CLI），文本模型要提前拦住而不是静默丢图
    if (['opencode', 'zcode'].includes(providerId) && attachments.some(item => /^image\//i.test(item.mime))) {
      // 与 bundledOpenCodeRuntime / bundledZcodeRuntime 的模型回退链保持一致：
      // 任务指定 > 自定义 API > AI 主对话模型
      const effectiveModel = model
        || (customApi.enabled === true ? customApi.model : '')
        || normalizeModel(ConfigControl?.get?.('ai')?.modelType || ConfigControl?.get?.('ai')?.workingModel || '');
      assertAgentImageSupport(effectiveModel);
    }
    const agent = isFullAccessMode(mode)
      ? 'build'
      : normalizeOpenCodeAgent(payload.agent, existingTask?.agent || (isWriteMode(mode) ? 'build' : 'plan'));
    const fullAccess = isFullAccessMode(mode);
    // 允许调用方显式收紧权限（例如聊天自动 Agent 固定只读 + 不联网），但不能借此放宽
    const allowNetwork = fullAccess
      ? true
      : (payload.allowNetwork === false
        ? false
        : (existingTask ? existingTask.allowNetwork === true : config.allowNetwork === true));
    const allowAllDirectories = fullAccess
      ? true
      : (payload.allowAllDirectories === false
        ? false
        : (existingTask
          ? existingTask.allowAllDirectories === true
          : config.allowAllDirectories === true));
    const allowTerminal = fullAccess
      ? true
      : (payload.allowTerminal === false
        ? false
        : (existingTask
          ? existingTask.allowTerminal === true
          : (isWriteMode(mode) && config.allowTerminal === true)));
    const title = existingTask?.title || normalizeSingleLine(payload.title || prompt, 80) || 'Agent 任务';
    let worktree = existingTask?.worktree || null;
    let workspacePath = workspace.path;
    if (existingTask) {
      workspacePath = await resolveTaskWorkspacePath(existingTask);
      // worktree 校验/目录解析同样可能耗时：提交前再校验一次任务归属与状态
      assertTaskCreationTargetValid(creationSnapshot);
    } else if (payload.useWorktree === true) {
      if (payload.worktreeConfirmed !== true) {
        throw createHttpError(428, '创建隔离 Worktree 需要确认', 'AGENT_WORKTREE_CONFIRMATION_REQUIRED');
      }
      worktree = await createWorkspaceWorktree(workspace.id, normalizeSingleLine(payload.worktreeName || title, 120));
      workspacePath = worktree.directory;
    }
    assertOutsideBackupMaintenance();
    const task = existingTask || {
      id: `agent-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      opencodeSessionId: '',
      title,
      titleCustom: false,
      providerId,
      providerLabel: provider.label,
      workspaceId: workspace.id,
      workspaceLabel: workspace.label,
      workspacePath,
      projectInstructions: getWorkspaceInstructions(workspace.id),
      worktree,
      agent,
      mode,
      model,
      modelProviderId,
      variant,
      customApi,
      allowNetwork,
      allowAllDirectories,
      allowTerminal,
      pendingPermissions: [],
      pendingQuestions: [],
      currentAttachments: [],
      promptAttachments: [],
      attachmentsStored: false,
      attachmentsLoaded: true,
      attachmentsDirty: false,
      attachmentsCurrentDropped: false,
      prompt: '',
      promptPreview: '',
      turnCount: 0,
      workflowRuns: [],
      messages: [],
      followUps: [],
      followUpDelivery: 'queue',
      followUpRevision: 0,
      followUpClosing: false,
      openCodePromptAdmitted: false,
      writeConfirmed: false,
      timeoutMs: clampInteger(payload.timeoutMs, config.timeoutMs, 60000, config.timeoutMs),
      tokenBudget: clampInteger(payload.tokenBudget, config.taskTokenBudget, 0, 100000000),
      costBudget: clampNumber(payload.costBudget, config.taskCostBudget, 0, 1000000),
      status: 'pending',
      stage: 'pending',
      queuedAt: new Date().toISOString(),
      queuePosition: 0,
      resumeCount: 0,
      priority: normalizeAgentPriority(payload.priority),
      retryCount: 0,
      createdAt: new Date().toISOString(),
      startedAt: '',
      finishedAt: '',
      updatedAt: new Date().toISOString(),
      outputText: '',
      stderrText: '',
      error: '',
      events: [],
      command: [],
      cancelRequested: false,
      canceled: false,
      timedOut: false,
      workspaceChanged: false,
      gitCheckAvailable: false,
      gitCleanBefore: false,
      changedFiles: [],
      filesChanged: [],
      diffStat: '',
      diffText: '',
      archived: false,
      pinned: false,
      usage: { input: 0, output: 0, total: 0 },
      contextUsage: 0,
      contextLimit: 0,
      lastCompactedAt: '',
    };
    const candidate = cloneTaskForAtomicCommit(task, { forNewTurn: Boolean(existingTask) });
    if (existingTask && payload.force === true && isAppServerStateRetained(candidate)) candidate.appServerForceBypass = true;
    candidate.providerId = providerId;
    candidate.providerLabel = provider.label;
    candidate.workspacePath = workspacePath;
    candidate.projectInstructions = getWorkspaceInstructions(workspace.id);
    candidate.worktree = worktree;
    candidate.agent = agent;
    candidate.mode = mode;
    candidate.model = model;
    candidate.modelProviderId = modelProviderId;
    candidate.variant = variant;
    candidate.customApi = customApi;
    candidate.allowNetwork = allowNetwork;
    candidate.allowAllDirectories = allowAllDirectories;
    candidate.allowTerminal = allowTerminal;
    if (payload.tokenBudget !== undefined) {
      candidate.tokenBudget = clampInteger(payload.tokenBudget, candidate.tokenBudget || config.taskTokenBudget, 0, 100000000);
    } else if (candidate.tokenBudget === undefined) {
      candidate.tokenBudget = config.taskTokenBudget;
    }
    if (payload.costBudget !== undefined) {
      candidate.costBudget = clampNumber(payload.costBudget, candidate.costBudget || config.taskCostBudget, 0, 1000000);
    } else if (candidate.costBudget === undefined) {
      candidate.costBudget = config.taskCostBudget;
    }
    // 新一轮开始：清掉上一次可能残留的维护命令/分叉暂存，避免被 runZcodeWorkbenchTask 优先执行
    delete candidate.controlCommand;
    delete candidate.zcodePendingFork;
    candidate.prompt = prompt;
    if (prompt) {
      candidate.budgetExceeded = false;
      candidate.budgetExceededAt = '';
    }
    candidate.currentPrompt = prompt;
    candidate.promptPreview = normalizeSingleLine(prompt, 180);
    candidate.currentAttachments = attachments;
    delete candidate.followUpAttachmentBinding;
    candidate.promptAttachments = attachments;
    candidate.attachmentsStored = false;
    candidate.attachmentsLoaded = true;
    candidate.attachmentsDirty = attachments.length > 0;
    candidate.attachmentsCurrentDropped = false;
    candidate.archived = false;
    candidate.timeoutMs = clampInteger(payload.timeoutMs, config.timeoutMs, 60000, config.timeoutMs);
    candidate.status = 'pending';
    candidate.stage = 'pending';
    discardQueuedFollowUpsBeforeNewTurn(candidate, '发送新消息前，排队消息未发送');
    candidate.followUps = [];
    candidate.followUpClosing = false;
    candidate.openCodePromptAdmitted = false;
    candidate.queuedAt = new Date().toISOString();
    candidate.queuePosition = 0;
    candidate.priority = normalizeAgentPriority(payload.priority === undefined ? candidate.priority : payload.priority);
    candidate.startedAt = '';
    candidate.finishedAt = '';
    candidate.updatedAt = new Date().toISOString();
    candidate.turnCount = Math.max(0, Number(candidate.turnCount || 0)) + 1;
    resetTaskTurnState(candidate);
    if (isWriteMode(mode) && payload.writeConfirmed === true) candidate.writeConfirmed = true;
    // 懒加载任务先合并分片消息，再追加本轮用户消息；消息终态与附件随同一候选同步提交。
    ensureTaskMessagesLoaded(candidate);
    candidate.messages = Array.isArray(candidate.messages) ? candidate.messages : [];
    candidate.messages.push({
      id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      role: 'user',
      content: prompt,
      createdAt: candidate.updatedAt,
      mode,
      status: 'sent',
      attachments: attachmentMessageList(attachments),
    });
    trimTaskMessages(candidate);
    addTaskEvent(candidate, 'info', existingTask
      ? `已发送第 ${candidate.turnCount} 轮消息`
      : (worktree ? `会话已进入队列，使用隔离 Worktree：${worktree.name}` : '会话已进入队列'));
    persistAtomicTaskCandidate(candidate);
    if (existingTask) finishNewTurnCandidateCommit(task, candidate);
    const committedTask = existingTask ? task : candidate;
    tasks.set(committedTask.id, committedTask);
    persistTasks();
    emitTaskUpdate(committedTask, 'task', true);
    scheduleTaskDispatch();
    return serializeTaskForClient(committedTask, { includeMessages: true });
  }

  function getTask(taskId = '') {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    return serializeTaskForClient(task, { includeMessages: true });
  }

  // 磁盘保存历史前缀，内存窗口保存最新正文和状态。两者在读取和落盘时使用同一合并规则。
  function readAllTaskMessages(task = {}, { snapshot = false } = {}) {
    // 半恢复磁盘不可信：只读当前内存窗口，不读分片、不改任务（导出/分页同样走这里）。
    if (recoveryRequired) {
      return filterDeletedTaskMessages(task, Array.isArray(task.messages) ? task.messages : [])
        .slice(-AGENT_MESSAGE_STORE_LIMIT);
    }
    const filePath = taskMessageStorePath(task.id);
    let stored = [];
    let shardMissing = false;
    // 已确认损坏时不重复读取/隔离：本次只使用内存窗口，原内容在 .corrupt-* 备份里
    if (task.messagesStored === true && filePath
      && !(task.messagesCorrupt === true && task._messagesShardUnreadable === true)) {
      const read = readJsonShard(filePath);
      if (Array.isArray(read.value)) {
        stored = assignMissingMessageIds(read.value, task.id);
      } else if (!read.missing) {
        if (snapshot) task.messagesCorrupt = true;
        else markTaskMessagesCorrupt(task, filePath, read.error || new Error('消息分片不是数组'));
      } else {
        shardMissing = true;
        task.messagesStored = false;
        if (!snapshot && task.messagesLoaded === false) ensureTaskMessagesLoaded(task);
      }
    }
    if (task.messagesLoaded === false) {
      if (shardMissing) task.messageCount = 0;
      return filterDeletedTaskMessages(task, stored.slice(-AGENT_MESSAGE_STORE_LIMIT));
    }
    const messages = filterDeletedTaskMessages(task, Array.isArray(task.messages) ? task.messages : []);
    // 分片缺失：可读条数只剩内存窗口，messageCount 不能继续保留旧分片总数
    if (shardMissing) task.messageCount = messages.length;
    // 分片 + 内存窗口全量合并后按本地 id 去重：删除消息会让窗口起点前移，
    // 且旧分片尚未重写，不能再按 messagesWindowStart 切片，否则会漏掉窗口边界消息。
    const merged = [...filterDeletedTaskMessages(task, stored), ...messages];
    const seen = new Set();
    const retained = [];
    for (let i = merged.length - 1; i >= 0 && retained.length < AGENT_MESSAGE_STORE_LIMIT; i -= 1) {
      const message = merged[i];
      const id = String(message?.id || '');
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      retained.push(message);
    }
    return retained.reverse();
  }

  // 会话消息分页：默认详情只带最近 40 条，更早消息按 before 游标从分片读取。
  // 分片保留窗口由 AGENT_MESSAGE_STORE_LIMIT 控制，读取时不修改内存任务。
  function getTaskMessages(taskId = '', options = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    const limit = clampInteger(options.limit, AGENT_MESSAGE_LIMIT, 1, 100);
    const before = normalizeSingleLine(options.before || '', 160);
    const allMessages = readAllTaskMessages(task);
    let end = allMessages.length;
    if (before) {
      const index = allMessages.findIndex(message => String(message?.id || '') === before);
      if (index < 0) throw createHttpError(409, '历史消息已更新，请刷新会话后重试', 'AGENT_MESSAGE_CURSOR_STALE');
      end = index;
    }
    const start = Math.max(0, end - limit);
    const messages = attachAgentTimelinesToMessages(task, allMessages.slice(start, end).map(serializeAgentMessage));
    return {
      taskId: task.id,
      messages,
      hasMore: start > 0,
      total: allMessages.length,
      before: before || '',
      limit,
    };
  }

  async function getSessionHistory(taskId = '', options = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    if (!task.opencodeSessionId) {
      throw createHttpError(409, '该记录还没有 OpenCode 会话 ID', 'AGENT_NATIVE_SESSION_UNAVAILABLE');
    }
    const limit = clampInteger(options.limit, AGENT_NATIVE_HISTORY_LIMIT, 20, AGENT_NATIVE_HISTORY_LIMIT);
    const result = await requestTaskOpenCode(
      task,
      `/session/${encodeURIComponent(task.opencodeSessionId)}/message?limit=${limit}`,
      { timeoutMs: 15000 },
    );
    const rawMessages = Array.isArray(result)
      ? result
      : (Array.isArray(result?.messages) ? result.messages : []);
    const messages = normalizeOpenCodeHistoryMessages(rawMessages, task, markReasoningEcho);
    return {
      success: true,
      taskId: task.id,
      messages: messages.map(serializeAgentMessage),
      loadedCount: messages.length,
      hasMore: rawMessages.length >= limit,
    };
  }

  async function cancelTask(taskId = '') {
    const id = String(taskId || '').trim();
    const task = tasks.get(id);
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    if (task.status !== 'pending' && task.status !== 'running') {
      return { canceled: false, task: serializeTaskForClient(task, { includeMessages: true }) };
    }
    // 取消后不能保留维护命令/分叉暂存：下一次普通消息会被 runZcodeWorkbenchTask 优先执行旧命令
    delete task.controlCommand;
    delete task.zcodePendingFork;
    // force 重试/恢复的瞬态 bypass 随本次取消结束；保护标记本身保留
    delete task.appServerForceBypass;
    task.followUpClosing = true;
    clearTaskFollowUpRetry(task);
    // 中断在途跟进 POST，避免请求返回后又把消息标成 sent
    task.followUpAbort?.abort?.();
    task.followUpAbort = null;
    for (const followUp of Array.isArray(task.followUps) ? task.followUps : []) {
      const message = findTaskMessage(task, followUp.messageId);
      if (message) {
        message.status = 'canceled';
        message.error = '任务已取消，跟进消息未送达';
      }
    }
    task.followUps = [];
    settlePromotedFollowUp(task, 'canceled', '任务已取消，跟进消息未送达');
    if (task.status === 'pending') {
      task.cancelRequested = true;
      task.canceled = true;
      task.status = 'canceled';
      task.stage = 'canceled';
      task.error = '排队任务已取消';
      task.currentAttachments = [];
      task.attachmentsDirty = true;
      task.attachmentsCurrentDropped = true;
      task.finishedAt = new Date().toISOString();
      task.updatedAt = task.finishedAt;
      addTaskEvent(task, 'warn', task.error);
      persistTasks();
      emitTaskUpdate(task, 'task', true);
      scheduleTaskDispatch();
      return { canceled: true, task: serializeTaskForClient(task, { includeMessages: true }) };
    }
    task.cancelRequested = true;
    task.attachmentsCurrentDropped = true;
    task.updatedAt = new Date().toISOString();
    addTaskEvent(task, 'warn', '正在取消任务');
    // 先中断 setup/prompt 的 HTTP 等待，再尝试通知上游停止；否则冷启动阶段
    // 的取消会被后面的 abort 请求拖到 prompt 已经提交之后。
    task.openCodeRequestAbort?.abort?.();
    if (task.providerId === 'zcode' && task._appServerSession?.stop) {
      await task._appServerSession.stop().catch(error => {
        logger.warn?.(`[agent-workbench] 停止 ZCode app-server 任务失败: ${error.message}`);
      });
    } else if (task.providerId === 'zcode' && task.zcodeTaskId) {
      await abortZcodeTask(task.zcodeTaskId).catch(error => {
        logger.warn?.(`[agent-workbench] 中止 ZCode 任务失败: ${error.message}`);
      });
    }
    if (task.child && !task.child.killed) task.child.kill('SIGTERM');
    if (task.openCodeServer && task.opencodeSessionId) {
      const query = `?directory=${encodeURIComponent(task.workspacePath)}`;
      await requestOpenCodeJson(
        task.openCodeServer,
        `/session/${encodeURIComponent(task.opencodeSessionId)}/abort${query}`,
        { method: 'POST', timeoutMs: 3000 },
      ).catch(error => {
        logger.warn?.(`[agent-workbench] 中止 OpenCode 会话失败: ${error.message}`);
      });
    }
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return { canceled: true, task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  function resumeTask(taskId = '', options = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    assertSessionCommandIdle(task);
    assertTaskNotCompacting(task, '会话正在压缩上下文，请等压缩完成后再恢复');
    assertNoTaskContinuation(task);
    if (isAppServerStateRetained(task) && options.force !== true && task.appServerForceBypass !== true) {
      throw createHttpError(
        409,
        '上一轮 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请使用 force 恢复或重启服务',
        'AGENT_ZCODE_STATE_RETAINED',
      );
    }
    if (task.status === 'pending' || task.status === 'running') {
      throw createHttpError(409, '当前 Agent 会话仍在执行', 'AGENT_SESSION_BUSY');
    }
    if (task.workspaceMissing === true) {
      throw createHttpError(409, '原工作目录不可用，请重新绑定工作区后再恢复任务', 'AGENT_WORKSPACE_MISSING');
    }
    if (task.status !== 'interrupted' && task.stage !== 'timeout') {
      throw createHttpError(409, '只有中断或超时的 Agent 任务可以恢复', 'AGENT_TASK_NOT_RESUMABLE');
    }
    const prompt = '继续完成上一轮尚未完成的任务。请先检查当前会话上下文和工作区状态，避免重复修改已经完成的内容。';
    // 恢复会主动丢弃上一轮 currentAttachments；必须先确认旧分片可读，
    // 不能把未加载的损坏分片当成可清理的空分片。
    ensureTaskAttachmentsLoaded(task);
    assertTaskAttachmentsAvailable(task);
    const candidate = cloneTaskForAtomicCommit(task, { forNewTurn: true });
    // 恢复属于新的普通轮次：取消时残留的维护命令不能继续执行
    delete candidate.controlCommand;
    delete candidate.zcodePendingFork;
    // force 恢复不能提前丢弃保护标记：本次运行成功（app-server 正常关闭）才清除；
    // 瞬态 bypass 只让本次入队通过，失败/取消后仍需重新 force。
    if (isAppServerStateRetained(candidate)) candidate.appServerForceBypass = true;
    candidate.prompt = prompt;
    candidate.budgetExceeded = false;
    candidate.budgetExceededAt = '';
    candidate.currentPrompt = prompt;
    candidate.promptPreview = '恢复中断任务并继续执行';
    delete candidate.followUpAttachmentBinding;
    candidate.promptAttachments = [];
    candidate.currentAttachments = [];
    candidate.attachmentsLoaded = true;
    candidate.attachmentsDirty = true;
    candidate.attachmentsCurrentDropped = true;
    candidate.status = 'pending';
    candidate.stage = 'pending';
    discardQueuedFollowUpsBeforeNewTurn(candidate, '恢复任务前，排队消息未发送');
    candidate.followUps = [];
    candidate.followUpClosing = false;
    candidate.openCodePromptAdmitted = false;
    candidate.queuedAt = new Date().toISOString();
    candidate.startedAt = '';
    candidate.finishedAt = '';
    candidate.updatedAt = candidate.queuedAt;
    candidate.error = '';
    candidate.cancelRequested = false;
    candidate.canceled = false;
    candidate.timedOut = false;
    resetTaskTurnState(candidate);
    candidate.resumeCount = Math.max(0, Number(candidate.resumeCount || 0)) + 1;
    candidate.turnCount = Math.max(0, Number(candidate.turnCount || 0)) + 1;
    ensureTaskMessagesLoaded(candidate);
    candidate.messages = Array.isArray(candidate.messages) ? candidate.messages : [];
    candidate.messages.push({
      id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      role: 'user',
      content: '继续中断的任务',
      createdAt: candidate.updatedAt,
      mode: candidate.mode,
      status: 'sent',
      attachments: [],
    });
    trimTaskMessages(candidate);
    addTaskEvent(candidate, 'info', `已恢复中断任务，第 ${candidate.resumeCount} 次恢复`);
    persistAtomicTaskCandidate(candidate);
    finishNewTurnCandidateCommit(task, candidate);
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    scheduleTaskDispatch();
    return { resumed: true, task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  function retryTask(taskId = '', options = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    assertSessionCommandIdle(task);
    assertTaskNotCompacting(task, '会话正在压缩上下文，请等压缩完成后再重试');
    assertNoTaskContinuation(task);
    if (isAppServerStateRetained(task) && options.force !== true && task.appServerForceBypass !== true) {
      throw createHttpError(
        409,
        '上一轮 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请重启服务或使用 force 重试',
        'AGENT_ZCODE_STATE_RETAINED',
      );
    }
    if (task.status === 'pending' || task.status === 'running') throw createHttpError(409, '当前 Agent 会话仍在执行', 'AGENT_SESSION_BUSY');
    if (task.workspaceMissing === true) {
      throw createHttpError(409, '原工作目录不可用，请重新绑定工作区后再重试任务', 'AGENT_WORKSPACE_MISSING');
    }
    if (task.status !== 'error' && task.stage !== 'timeout') throw createHttpError(409, '只有失败或超时任务可以重试', 'AGENT_TASK_NOT_RETRYABLE');
    if (Number(task.retryCount || 0) >= 3) throw createHttpError(409, '本任务已达到最多 3 次重试次数', 'AGENT_RETRY_LIMIT_REACHED');
    const candidate = cloneTaskForAtomicCommit(task, { forNewTurn: true });
    ensureTaskAttachmentsLoaded(candidate);
    if (candidate.attachmentsLoadFailed === true || candidate.attachmentsCorrupt === true) {
      // 候选事务不提交任何任务数据，但把只读失败状态反馈给原任务，避免 API 看似无附件。
      task.attachmentsLoadFailed = true;
      task.attachmentsCorrupt = candidate.attachmentsCorrupt === true;
    }
    assertTaskAttachmentsAvailable(candidate);
    try {
      normalizeTaskAttachments(candidate.promptAttachments || []);
    } catch {
      throw createHttpError(409, '任务附件格式无效，请先恢复附件后再重试', 'AGENT_TASK_ATTACHMENTS_UNAVAILABLE');
    }
    requireBoundFollowUpAttachments(candidate, candidate.promptAttachments || []);
    const prompt = normalizePrompt(candidate.prompt || '');
    if (prompt.length < 2) throw createHttpError(409, '任务没有可重试的请求内容', 'AGENT_RETRY_PROMPT_MISSING');
    // 重试属于新的普通轮次：取消时残留的维护命令不能继续执行
    delete candidate.controlCommand;
    delete candidate.zcodePendingFork;
    // force 重试不能提前删除关闭失败标记：旧进程可能仍活着/预检仍可能失败。
    // 标记保留到本次 app-server 运行成功（正常关闭）才解除；瞬态 bypass 只让本次入队绕过。
    if (isAppServerStateRetained(candidate)) candidate.appServerForceBypass = true;
    candidate.status = 'pending';
    candidate.stage = 'pending';
    discardQueuedFollowUpsBeforeNewTurn(candidate, '重试任务前，排队消息未发送');
    candidate.followUps = [];
    candidate.followUpClosing = false;
    candidate.openCodePromptAdmitted = false;
    candidate.queuedAt = new Date().toISOString();
    candidate.startedAt = '';
    candidate.finishedAt = '';
    candidate.updatedAt = candidate.queuedAt;
    candidate.error = '';
    candidate.cancelRequested = false;
    candidate.canceled = false;
    candidate.timedOut = false;
    candidate.budgetExceeded = false;
    candidate.budgetExceededAt = '';
    resetTaskTurnState(candidate);
    // 重试恢复上一轮提交时的附件（含图片 data URL），否则带图任务重试会变成纯文本假修复
    ensureTaskAttachmentsLoaded(candidate);
    candidate.currentAttachments = (Array.isArray(candidate.promptAttachments) ? candidate.promptAttachments : []).slice(0, AGENT_ATTACHMENT_LIMIT);
    candidate.attachmentsDirty = candidate.currentAttachments.length > 0;
    candidate.attachmentsCurrentDropped = false;
    candidate.retryCount = Math.max(0, Number(candidate.retryCount || 0)) + 1;
    ensureTaskMessagesLoaded(candidate);
    candidate.messages = Array.isArray(candidate.messages) ? candidate.messages : [];
    candidate.messages.push({
      id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      role: 'user',
      content: `重试上一轮任务（第 ${candidate.retryCount} 次）`,
      createdAt: candidate.updatedAt,
      mode: candidate.mode,
      status: 'sent',
      attachments: attachmentMessageList(candidate.currentAttachments),
    });
    trimTaskMessages(candidate);
    addTaskEvent(candidate, 'info', `已加入重试队列，第 ${candidate.retryCount} 次重试`);
    persistAtomicTaskCandidate(candidate);
    finishNewTurnCandidateCommit(task, candidate);
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    scheduleTaskDispatch();
    return { retried: true, task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  function auditApprovalDecision(task, requestId, decision) {
    const item = (Array.isArray(task?.pendingPermissions) ? task.pendingPermissions : [])
      .find(entry => entry.id === requestId);
    recordWebConsoleOperation({
      action: 'agent_workbench_permission',
      method: 'TASK',
      path: 'agent-workbench:permission',
      result: decision === 'reject' ? 'error' : 'success',
      statusCode: decision === 'reject' ? 403 : 200,
      details: {
        taskId: task?.id || '',
        providerId: task?.providerId || '',
        requestId,
        decision,
        resourceCount: Array.isArray(item?.resources) ? item.resources.length : 0,
      },
    });
  }

  function auditQuestionAnswer(task, requestId, answers = [], rejected = false) {
    recordWebConsoleOperation({
      action: 'agent_workbench_question',
      method: 'TASK',
      path: 'agent-workbench:question',
      result: rejected ? 'error' : 'success',
      statusCode: rejected ? 403 : 200,
      details: {
        taskId: task?.id || '',
        providerId: task?.providerId || '',
        requestId,
        rejected,
        answerCount: Array.isArray(answers) ? answers.length : 0,
      },
    });
  }

  async function replyPermission(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    const requestId = normalizeSingleLine(payload.requestId || '', 120);
    if (!/^(?:per|server-)[A-Za-z0-9_-]+$/.test(requestId)) {
      throw createHttpError(400, '权限请求 ID 无效', 'AGENT_PERMISSION_ID_INVALID');
    }
    const reply = ['once', 'always', 'reject'].includes(payload.reply) ? payload.reply : '';
    if (!reply) throw createHttpError(400, '权限审批结果无效', 'AGENT_PERMISSION_REPLY_INVALID');
    const permissionItem = (task.pendingPermissions || []).find(item => item.id === requestId);
    if (!permissionItem) {
      throw createHttpError(404, '没有找到待处理的权限请求', 'AGENT_PERMISSION_NOT_FOUND');
    }
    if (task.status !== 'running') {
      throw createHttpError(409, '权限请求已失效或任务已经结束', 'AGENT_PERMISSION_EXPIRED');
    }
    if (task.providerId === 'zcode' && task._appServerSession?.replyPermission) {
      if (!task._appServerSession.replyPermission(requestId, reply)) {
        throw createHttpError(409, '权限请求已失效或任务已经结束', 'AGENT_PERMISSION_EXPIRED');
      }
      auditApprovalDecision(task, requestId, reply);
      task.pendingPermissions = task.pendingPermissions.filter(item => item.id !== requestId);
      const scopeText = reply === 'always' && task.providerId === 'zcode'
        ? permissionItem.scope === 'session' ? '（本会话）' : permissionItem.scope === 'project' ? '（本项目）' : ''
        : '';
      addTaskEvent(task, reply === 'reject' ? 'warn' : 'success', reply === 'reject' ? '已拒绝 ZCode 工具操作' : `已批准 ZCode 工具操作${scopeText}`);
      emitTaskUpdate(task, 'permission', true);
      return serializeTaskForClient(task, { includeMessages: true });
    }
    if (!task.openCodeServer) {
      throw createHttpError(409, '权限请求已失效或任务已经结束', 'AGENT_PERMISSION_EXPIRED');
    }
    const query = `?directory=${encodeURIComponent(task.workspacePath)}`;
    await requestOpenCodeJson(task.openCodeServer, `/permission/${encodeURIComponent(requestId)}/reply${query}`, {
      method: 'POST',
      body: { reply },
      timeoutMs: 5000,
    });
    auditApprovalDecision(task, requestId, reply);
    task.pendingPermissions = task.pendingPermissions.filter(item => item.id !== requestId);
    addTaskEvent(task, reply === 'reject' ? 'warn' : 'success', reply === 'reject' ? '已拒绝终端操作' : '已批准终端操作');
    emitTaskUpdate(task, 'permission', true);
    return serializeTaskForClient(task, { includeMessages: true });
  }

  async function replyQuestion(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    const requestId = normalizeSingleLine(payload.requestId || '', 120);
    if (!requestId) throw createHttpError(400, '问题请求 ID 无效', 'AGENT_QUESTION_ID_INVALID');
    const questionRequest = (task.pendingQuestions || []).find(item => item.id === requestId);
    if (!questionRequest) {
      throw createHttpError(404, '没有找到待处理的问题请求', 'AGENT_QUESTION_NOT_FOUND');
    }
    if (task.status !== 'running') {
      throw createHttpError(409, '问题请求已失效或任务已经结束', 'AGENT_QUESTION_EXPIRED');
    }
    // 上游超过 20 题/50 选项时，questionRequest 只保留可展示的部分，回答也只覆盖这些题目。
    // ZCode app-server 与 OpenCode 的 /question/:id/reply 是否接受“少于原题数”的答案无法从协议确认，
    // 因此不擅自为被截断的题目补答案，也不修改提交结构；截断数量已通过 pendingQuestions 暴露给前端。
    const answers = resolveAgentQuestionAnswers(questionRequest, payload.answers, payload.optionIds);
    if (!answers.length || answers.some(answer => !answer.length || answer.some(value => !value))) {
      throw createHttpError(400, '请先完成问题回答', 'AGENT_QUESTION_ANSWERS_REQUIRED');
    }
    const answerValidation = validateAgentQuestionAnswers(questionRequest, answers);
    if (!answerValidation.ok) {
      throw createHttpError(400, answerValidation.error, 'AGENT_QUESTION_ANSWERS_INVALID');
    }
    if (task.providerId === 'zcode' && task._appServerSession?.replyQuestion) {
      if (!task._appServerSession.replyQuestion(requestId, answers)) {
        throw createHttpError(409, '问题请求已失效或任务已经结束', 'AGENT_QUESTION_EXPIRED');
      }
      auditQuestionAnswer(task, requestId, answers, false);
      task.pendingQuestions = task.pendingQuestions.filter(item => item.id !== requestId);
      addTaskEvent(task, 'success', '已提交 ZCode 问题回答');
      emitTaskUpdate(task, 'question', true);
      return serializeTaskForClient(task, { includeMessages: true });
    }
    if (!task.openCodeServer) {
      throw createHttpError(409, '问题请求已失效或任务已经结束', 'AGENT_QUESTION_EXPIRED');
    }
    const query = `?directory=${encodeURIComponent(task.workspacePath)}`;
    await requestOpenCodeJson(task.openCodeServer, `/question/${encodeURIComponent(requestId)}/reply${query}`, {
      method: 'POST', body: { answers }, timeoutMs: 5000,
    });
    auditQuestionAnswer(task, requestId, answers, false);
    task.pendingQuestions = task.pendingQuestions.filter(item => item.id !== requestId);
    addTaskEvent(task, 'success', '已提交 OpenCode 问题回答');
    emitTaskUpdate(task, 'question', true);
    return serializeTaskForClient(task, { includeMessages: true });
  }

  async function rejectQuestion(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 任务', 'AGENT_TASK_NOT_FOUND');
    const requestId = normalizeSingleLine(payload.requestId || '', 120);
    if (!requestId || !(task.pendingQuestions || []).some(item => item.id === requestId)) {
      throw createHttpError(404, '没有找到待处理的问题请求', 'AGENT_QUESTION_NOT_FOUND');
    }
    if (task.providerId === 'zcode' && task._appServerSession?.rejectQuestion) {
      if (!task._appServerSession.rejectQuestion(requestId)) {
        throw createHttpError(409, '问题请求已失效或任务已经结束', 'AGENT_QUESTION_EXPIRED');
      }
      auditQuestionAnswer(task, requestId, [], true);
      task.pendingQuestions = task.pendingQuestions.filter(item => item.id !== requestId);
      addTaskEvent(task, 'warn', '已拒绝 ZCode 问题请求');
      emitTaskUpdate(task, 'question', true);
      return serializeTaskForClient(task, { includeMessages: true });
    }
    const query = `?directory=${encodeURIComponent(task.workspacePath)}`;
    await requestOpenCodeJson(task.openCodeServer, `/question/${encodeURIComponent(requestId)}/reject${query}`, {
      method: 'POST', body: {}, timeoutMs: 5000,
    });
    auditQuestionAnswer(task, requestId, [], true);
    task.pendingQuestions = task.pendingQuestions.filter(item => item.id !== requestId);
    addTaskEvent(task, 'warn', '已拒绝 OpenCode 问题请求');
    emitTaskUpdate(task, 'question', true);
    return serializeTaskForClient(task, { includeMessages: true });
  }

  async function readGitWorkspaceState(workspacePath = '') {
    const [statusResult, branchResult, branchListResult] = await Promise.all([
      runCapturedProcess('git', ['-c', 'core.quotepath=false', 'status', '--short'], { cwd: workspacePath, timeoutMs: GIT_STATUS_TIMEOUT_MS, outputLimit: AGENT_DIFF_LIMIT }),
      runCapturedProcess('git', ['branch', '--show-current'], { cwd: workspacePath, timeoutMs: GIT_STATUS_TIMEOUT_MS, outputLimit: 4000 }),
      runCapturedProcess('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: workspacePath, timeoutMs: GIT_STATUS_TIMEOUT_MS, outputLimit: 12000 }),
    ]);
    if (statusResult.code !== 0 || branchResult.code !== 0) {
      return { available: false, error: normalizeSingleLine(statusResult.stderr || branchResult.stderr || '当前目录不是 Git 工作区', 500), branch: '', branches: [], files: [] };
    }
    return {
      available: true,
      error: '',
      branch: normalizeSingleLine(branchResult.stdout, 200),
      branches: String(branchListResult.stdout || '').split(/\r?\n/).map(item => normalizeSingleLine(item, 200)).filter(Boolean).slice(0, 200),
      files: parseGitChangedFiles(String(statusResult.stdout || '')).slice(0, 300),
    };
  }

  function assertGitWriteAccess(task) {
    const config = getConfig();
    if (config.writeEnabled !== true || config.writableWorkspaces?.[task.workspaceId] !== true) {
      throw createHttpError(403, '当前工作目录没有获得 Agent Git 写入授权', 'AGENT_GIT_WRITE_DENIED');
    }
  }

  async function getTaskGitState(taskId = '') {
    assertReadEntryAvailable();
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    const workspacePath = await resolveTaskWorkspacePath(task);
    return { success: true, git: await readGitWorkspaceState(workspacePath) };
  }

  // 新任务草稿页（尚无 taskId）按工作目录读取/切换分支：复用同一套 git 探测与写权限校验。
  async function getWorkspaceGitState(workspaceId = '') {
    assertReadEntryAvailable();
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    return { success: true, workspaceId: workspace.id, git: await readGitWorkspaceState(workspace.path) };
  }

  async function manageWorkspaceGit(workspaceId = '', action = '', payload = {}) {
    if (action !== 'branch') throw createHttpError(400, '不支持的工作目录 Git 操作', 'AGENT_GIT_ACTION_INVALID');
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    const config = getConfig();
    if (config.writeEnabled !== true || config.writableWorkspaces?.[workspace.id] !== true) {
      throw createHttpError(403, '当前工作目录没有获得 Agent Git 写入授权', 'AGENT_GIT_WRITE_DENIED');
    }
    if (payload.confirmed !== true) throw createHttpError(428, '切换或创建分支需要确认', 'AGENT_GIT_BRANCH_CONFIRMATION_REQUIRED');
    const branch = normalizeSingleLine(payload.branch || '', 200);
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) {
      throw createHttpError(400, '分支名称无效', 'AGENT_GIT_BRANCH_INVALID');
    }
    const workspacePath = workspace.path;
    const activeSibling = findActiveTaskInDirectory(workspacePath, '');
    if (activeSibling) {
      throw createHttpError(
        409,
        `同一工作目录还有会话“${activeSibling.title || activeSibling.id}”在排队或运行，请等它结束后再切换分支`,
        'AGENT_WORKSPACE_BUSY',
      );
    }
    const operation = payload.operation === 'create' ? 'create' : 'checkout';
    const args = operation === 'create' ? ['switch', '-c', branch] : ['switch', branch];
    const result = await runCapturedProcess('git', args, { cwd: workspacePath, timeoutMs: 30000, outputLimit: 30000 });
    if (result.code !== 0) throw createHttpError(500, normalizeSingleLine(result.stderr || result.stdout || 'Git 分支操作失败', 1200), 'AGENT_GIT_BRANCH_FAILED');
    return { success: true, workspaceId: workspace.id, git: await readGitWorkspaceState(workspacePath) };
  }

  async function manageTaskGit(taskId = '', action = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    if (task.status === 'running' || task.status === 'pending') throw createHttpError(409, '会话正在执行，暂时不能操作 Git', 'AGENT_SESSION_BUSY');
    // undo 是恢复性操作（撤销 agent 已做的改动），不受写入授权开关限制
    if (action !== 'undo') assertGitWriteAccess(task);
    const workspacePath = await resolveTaskWorkspacePath(task);
    const activeSibling = findActiveTaskInDirectory(workspacePath, task.id);
    if (activeSibling) {
      throw createHttpError(
        409,
        `同一工作目录还有会话“${activeSibling.title || activeSibling.id}”在排队或运行，请等它结束后再操作 Git`,
        'AGENT_WORKSPACE_BUSY',
      );
    }
    const files = normalizeGitFileList(payload.files);
    if (['stage', 'unstage'].includes(action) && !files.length) throw createHttpError(400, '请选择至少一个文件', 'AGENT_GIT_FILES_REQUIRED');
    if (action === 'stage') {
      const result = await runCapturedProcess('git', ['add', '--', ...files], { cwd: workspacePath, timeoutMs: GIT_STATUS_TIMEOUT_MS, outputLimit: 20000 });
      if (result.code !== 0) throw createHttpError(500, normalizeSingleLine(result.stderr || '暂存文件失败', 1000), 'AGENT_GIT_STAGE_FAILED');
    } else if (action === 'unstage') {
      const result = await runCapturedProcess('git', ['restore', '--staged', '--', ...files], { cwd: workspacePath, timeoutMs: GIT_STATUS_TIMEOUT_MS, outputLimit: 20000 });
      if (result.code !== 0) throw createHttpError(500, normalizeSingleLine(result.stderr || '取消暂存失败', 1000), 'AGENT_GIT_UNSTAGE_FAILED');
    } else if (action === 'commit') {
      if (payload.confirmed !== true) throw createHttpError(428, '提交 Git 需要确认', 'AGENT_GIT_COMMIT_CONFIRMATION_REQUIRED');
      const message = normalizeSingleLine(payload.message || '', 200);
      if (message.length < 2) throw createHttpError(400, '请输入提交说明', 'AGENT_GIT_COMMIT_MESSAGE_REQUIRED');
      const result = await runCapturedProcess('git', ['commit', '-m', message], { cwd: workspacePath, timeoutMs: 30000, outputLimit: 30000 });
      if (result.code !== 0) throw createHttpError(500, normalizeSingleLine(result.stderr || result.stdout || 'Git 提交失败', 1200), 'AGENT_GIT_COMMIT_FAILED');
      addTaskEvent(task, 'success', `Git 提交完成：${message}`);
    } else if (action === 'branch') {
      if (payload.confirmed !== true) throw createHttpError(428, '切换或创建分支需要确认', 'AGENT_GIT_BRANCH_CONFIRMATION_REQUIRED');
      const branch = normalizeSingleLine(payload.branch || '', 200);
      if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) throw createHttpError(400, '分支名称无效', 'AGENT_GIT_BRANCH_INVALID');
      const operation = payload.operation === 'create' ? 'create' : 'checkout';
      const args = operation === 'create' ? ['switch', '-c', branch] : ['switch', branch];
      const result = await runCapturedProcess('git', args, { cwd: workspacePath, timeoutMs: 30000, outputLimit: 30000 });
      if (result.code !== 0) throw createHttpError(500, normalizeSingleLine(result.stderr || result.stdout || 'Git 分支操作失败', 1200), 'AGENT_GIT_BRANCH_FAILED');
      addTaskEvent(task, 'success', `${operation === 'create' ? '创建并切换' : '切换'}分支：${branch}`);
    } else if (action === 'undo') {
      // 基线撤销：把本任务改动的文件恢复为任务开始时的内容（agent 新建的文件删除）
      if (payload.confirmed !== true) throw createHttpError(428, '回滚任务改动需要确认', 'AGENT_GIT_UNDO_CONFIRMATION_REQUIRED');
      if (['pending', 'running', 'queued'].includes(task.status)) throw createHttpError(409, '任务执行中不能回滚，等它结束', 'AGENT_TASK_RUNNING');
      const undo = await undoAgentTaskChanges(task, workspacePath);
      addTaskEvent(task, 'success', `已回滚任务改动：恢复 ${undo.restored} 个文件、删除 ${undo.removed} 个（共 ${undo.total} 个改动文件）${undo.failed?.length ? `；${undo.failed.length} 个删除失败（文件被占用，可稍后手动删除：${undo.failed.join('、')}）` : ''}`);
    } else {
      throw createHttpError(400, '不支持的 Git 操作', 'AGENT_GIT_ACTION_INVALID');
    }
    const audit = await readGitChangeAudit(workspacePath);
    task.workspaceChanged = audit.available && audit.changedFiles.length > 0;
    task.changedFiles = audit.changedFiles;
    task.diffStat = audit.diffStat;
    task.diffText = audit.diffText;
    task.updatedAt = new Date().toISOString();
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return { success: true, git: await readGitWorkspaceState(workspacePath), task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  async function buildNativePayload(workspaceId = '', taskId = '') {
    assertReadEntryAvailable();
    const selectedTask = tasks.get(String(taskId || '').trim()) || null;
    const workspace = resolveAgentWorkspace(selectedTask?.workspaceId || workspaceId, currentWorkspaceOptions());
    const query = pathName => (selectedTask
      ? requestTaskOpenCode(selectedTask, pathName, { timeoutMs: 8000 })
      : requestWorkspaceOpenCode(workspace.id, pathName, { timeoutMs: 8000 }))
      .catch(error => ({ __error: error.message }));
    const sessionQuery = suffix => selectedTask?.opencodeSessionId
      ? query(`/session/${encodeURIComponent(selectedTask.opencodeSessionId)}${suffix}`)
      : Promise.resolve([]);
    const worktreeQuery = requestWorkspaceOpenCode(workspace.id, '/experimental/worktree', { timeoutMs: 10000 })
      .catch(error => ({ __error: error.message }));
    const gitQuery = readGitWorkspaceState(selectedTask?.workspacePath || workspace.path).catch(error => ({ available: false, error: error.message, branch: '', branches: [], files: [] }));
    const [providerResult, agentsResult, skillsResult, commandsResult, mcpResult, lspResult, formatterResult, ptyResult, worktreeResult, todoResult, childrenResult, gitResult] = await Promise.all([
      query('/provider'), query('/agent'), query('/skill'), query('/command'), query('/mcp'), query('/lsp'), query('/formatter'), query('/pty'),
      worktreeQuery, sessionQuery('/todo'), sessionQuery('/children'), gitQuery,
    ]);
    const providers = Array.isArray(providerResult?.all) ? providerResult.all.map(provider => ({
      id: normalizeSingleLine(provider.id, 120),
      name: normalizeSingleLine(provider.name || provider.id, 180),
      source: normalizeSingleLine(provider.source || '', 40),
      connected: Array.isArray(providerResult.connected) && providerResult.connected.includes(provider.id),
      models: Object.values(provider.models || {}).slice(0, 300).map(model => ({
        id: normalizeSingleLine(model?.id || '', 180),
        name: normalizeSingleLine(model?.name || model?.id || '', 180),
        providerId: normalizeSingleLine(model?.providerID || provider.id, 120),
        family: normalizeSingleLine(model?.family || '', 120),
        status: normalizeSingleLine(model?.status || '', 40),
        context: Math.max(0, Number(model?.limit?.context || 0)),
        output: Math.max(0, Number(model?.limit?.output || 0)),
        attachment: model?.capabilities?.attachment === true,
        reasoning: model?.capabilities?.reasoning === true,
        toolcall: model?.capabilities?.toolcall === true,
        variants: Object.keys(model?.variants && typeof model.variants === 'object' ? model.variants : {})
          .map(value => normalizeSingleLine(value, 80))
          .filter(Boolean),
      })),
    })) : [];
    const skills = Array.isArray(skillsResult) ? skillsResult.slice(0, 200).map(skill => ({
      name: normalizeSingleLine(skill.name || '', 180),
      description: redactAgentText(skill.description || '').slice(0, 1000),
      location: redactAgentText(skill.location || '').slice(0, 500),
    })) : [];
    const commands = Array.isArray(commandsResult) ? commandsResult.slice(0, 300).map(command => ({
      name: normalizeSingleLine(command.name || '', 180),
      description: redactAgentText(command.description || '').slice(0, 1000),
      source: normalizeSingleLine(command.source || 'command', 40),
      agent: normalizeSingleLine(command.agent || '', 120),
      model: normalizeSingleLine(command.model || '', 180),
      hints: Array.isArray(command.hints) ? command.hints.slice(0, 20).map(value => normalizeSingleLine(value, 300)) : [],
    })) : [];
    const mcp = mcpResult && !mcpResult.__error && typeof mcpResult === 'object'
      ? Object.entries(mcpResult).slice(0, 100).map(([name, status]) => ({
        name: normalizeSingleLine(name, 180),
        status: normalizeSingleLine(status?.status || status?.type || 'unknown', 80),
        error: redactAgentText(status?.error || status?.message || '').slice(0, 1000),
        authorizationUrl: normalizeSingleLine(status?.authorizationUrl || status?.authUrl || '', 2000),
      }))
      : [];
    const agents = Array.isArray(agentsResult) ? agentsResult.slice(0, 100).map(agent => ({
      name: normalizeOpenCodeAgent(agent?.name || ''),
      description: redactAgentText(agent?.description || '').slice(0, 1000),
      mode: normalizeSingleLine(agent?.mode || '', 40),
      native: agent?.native === true,
      hidden: agent?.hidden === true,
      model: agent?.model ? {
        providerId: normalizeSingleLine(agent.model.providerID || '', 120),
        modelId: normalizeSingleLine(agent.model.modelID || '', 180),
      } : null,
    })).filter(agent => agent.name && !agent.hidden) : [];
    const knownWorktrees = new Map(Array.from(tasks.values())
      .filter(task => task.workspaceId === workspace.id && task.worktree?.directory)
      .map(task => [getComparablePath(task.worktree.directory), task.worktree]));
    const worktrees = Array.isArray(worktreeResult) ? worktreeResult.slice(0, 100).map(directory => {
      const resolved = resolveExistingDirectory(directory) || path.resolve(String(directory || ''));
      const known = knownWorktrees.get(getComparablePath(resolved));
      return {
        name: known?.name || path.basename(resolved),
        branch: known?.branch || '',
        directory: resolved,
        activeTaskCount: Array.from(tasks.values()).filter(task => task.worktree?.directory && isSamePath(task.worktree.directory, resolved)).length,
      };
    }) : [];
    const todos = Array.isArray(todoResult) ? todoResult.slice(0, 100).map(item => ({
      content: redactAgentText(item?.content || '').slice(0, 1000),
      status: normalizeSingleLine(item?.status || 'pending', 40),
      priority: normalizeSingleLine(item?.priority || 'medium', 40),
    })) : [];
    const children = Array.isArray(childrenResult) ? childrenResult.slice(0, 100).map(item => ({
      id: normalizeOpenCodeSessionId(item?.id || ''),
      title: normalizeSingleLine(item?.title || '子会话', 180),
      agent: normalizeOpenCodeAgent(item?.agent || ''),
      directory: redactAgentText(item?.directory || '').slice(0, 500),
      updatedAt: Number(item?.time?.updated || 0),
    })) : [];
    return {
      success: true,
      data: {
        generatedAt: new Date().toISOString(),
        workspace: {
          id: workspace.id,
          label: workspace.label,
          path: selectedTask?.workspacePath || workspace.path,
          basePath: workspace.path,
          isolated: Boolean(selectedTask?.worktree),
        },
        selectedTaskId: selectedTask?.id || '',
        providers,
        defaults: providerResult?.default || {},
        agents,
        skills,
        commands,
        mcp,
        worktrees,
        todos,
        children,
        git: gitResult,
        lsp: Array.isArray(lspResult) ? lspResult.slice(0, 100) : [],
        formatters: Array.isArray(formatterResult) ? formatterResult.slice(0, 100) : [],
        terminals: listTerminals(workspace.id),
        nativePtys: Array.isArray(ptyResult) ? ptyResult.slice(0, AGENT_TERMINAL_LIMIT) : [],
        errors: [providerResult, agentsResult, skillsResult, commandsResult, mcpResult, lspResult, formatterResult, ptyResult, worktreeResult, todoResult, childrenResult, gitResult]
          .filter(item => item?.__error).map(item => item.__error),
      },
    };
  }

  async function resolveSessionSummaryModel(task, payload = {}) {
    const requestedModel = normalizeModel(payload.modelId || '');
    const requestedProvider = normalizeModelProviderId(payload.providerId || '');
    if (requestedModel) {
      return buildOpenCodeModelSelection(requestedModel, requestedProvider);
    }
    const taskSelection = buildOpenCodeModelSelection(task.model, task.modelProviderId);
    if (taskSelection) return taskSelection;
    const messageResult = await invokeTaskOpenCode(
      task,
      `/session/${encodeURIComponent(task.opencodeSessionId)}/message?limit=20`,
      { timeoutMs: 10000 },
    ).catch(() => []);
    const messages = Array.isArray(messageResult) ? messageResult : (Array.isArray(messageResult?.messages) ? messageResult.messages : []);
    for (const message of [...messages].reverse()) {
      const info = message?.info || message || {};
      const model = info.model || {};
      const providerId = normalizeSingleLine(info.providerID || info.providerId || model.providerID || model.providerId || '', 120);
      const modelId = normalizeSingleLine(info.modelID || info.modelId || model.modelID || model.modelId || model.id || '', 180);
      if (providerId && modelId) return buildOpenCodeModelSelection(modelId, providerId);
    }
    const config = getConfig();
    const configuredSelection = buildAgentDefaultModelSelection({
      customApi: task.customApi?.enabled === true ? task.customApi : config.customApi,
      aiConfig: ConfigControl?.get?.('ai') || {},
    });
    if (configuredSelection) return configuredSelection;
    const providerResult = await invokeTaskOpenCode(task, '/provider', { timeoutMs: 10000 }).catch(() => null);
    const providers = Array.isArray(providerResult?.all) ? providerResult.all : [];
    const connected = new Set(Array.isArray(providerResult?.connected) ? providerResult.connected : []);
    const orderedProviders = [...providers].sort((left, right) => Number(connected.has(right?.id)) - Number(connected.has(left?.id)));
    for (const provider of orderedProviders) {
      const model = Object.values(provider?.models || {}).find(item => item?.id);
      if (provider?.id && model?.id) return buildOpenCodeModelSelection(model.id, provider.id);
    }
    return null;
  }

  async function readSessionContextState(task) {
    const config = getConfig();
    if (!task?.opencodeSessionId) {
      const reportedLimit = Math.max(0, Number(task?.contextLimit || 0));
      const manualLimit = Math.max(0, Number(config.manualContextLimit || 0));
      return { usage: 0, limit: reportedLimit || manualLimit, manual: !reportedLimit && manualLimit > 0 };
    }
    const messageResult = await invokeTaskOpenCode(
      task,
      `/session/${encodeURIComponent(task.opencodeSessionId)}/message?limit=20`,
      { timeoutMs: 10000 },
    );
    const messages = Array.isArray(messageResult)
      ? messageResult
      : (Array.isArray(messageResult?.messages) ? messageResult.messages : []);
    const latest = extractLatestOpenCodeContext(messages);
    let limit = Math.max(0, Number(task.contextLimit || 0));
    const providerId = latest.modelProviderId || task.modelProviderId;
    const modelId = latest.modelId || task.model;
    if (!limit && providerId && modelId) {
      const providerResult = await invokeTaskOpenCode(task, '/provider', { timeoutMs: 10000 }).catch(() => null);
      const provider = Array.isArray(providerResult?.all)
        ? providerResult.all.find(item => String(item?.id || '') === providerId)
        : null;
      const model = provider?.models && typeof provider.models === 'object'
        ? Object.values(provider.models).find(item => String(item?.id || '') === modelId)
          || provider.models[modelId]
        : null;
      limit = Math.max(0, Number(model?.limit?.context || 0));
    }
    let manual = false;
    if (!limit && config.manualContextLimit > 0) {
      limit = config.manualContextLimit;
      manual = true;
    }
    return { usage: latest.usage, limit, manual };
  }

  // OpenCode 的 summarize 在 resolveSessionSummaryModel/runSessionSummarize 之间有多个 await：
  // 若只在 await 之后才置 task.compacting，并发请求会同时通过检查并互相清标志。
  // 这里在进入第一个 await 之前原子占位，token 用于 await 后归属复核；finally 只能清自己的 token。
  function beginOpenCodeCompaction(task, { auto = false } = {}) {
    if (!task || tasks.get(task.id) !== task) {
      throw createHttpError(409, '会话记录已变化，压缩已取消', 'AGENT_TASK_STATE_CHANGED');
    }
    if (task.compacting === true || task._compactToken) {
      throw createHttpError(409, '会话正在压缩，请稍候', 'AGENT_SESSION_COMPACTING');
    }
    const releaseDirectory = reserveTaskDirectory(task, { reuseOwn: auto });
    const token = { releaseDirectory };
    task._compactToken = token;
    task.compacting = true;
    return token;
  }

  function assertOpenCodeCompactionCurrent(task, token) {
    if (!task || tasks.get(task.id) !== task || task._compactToken !== token) {
      throw createHttpError(409, '会话状态已变化，压缩已取消', 'AGENT_TASK_STATE_CHANGED');
    }
  }

  function releaseOpenCodeCompaction(task, token) {
    token?.releaseDirectory?.();
    if (!task || task._compactToken !== token) return false;
    delete task._compactToken;
    task.compacting = false;
    task.updatedAt = new Date().toISOString();
    return true;
  }

  // OpenCode 的 /summarize 是异步的：接口立即返回，压缩轮在后台执行。
  // 这里 POST 后等待压缩消息真正落库，再回读上下文用量，避免 UI 一直显示旧容量。
  async function runSessionSummarize(task, request, { startedUsage = null, timeoutMs = 180000, modelSelection = null } = {}) {
    const beforeUsage = startedUsage ?? Number(task.contextUsage?.total ?? task.contextUsage ?? 0);
    const sessionPath = `/session/${encodeURIComponent(task.opencodeSessionId)}`;
    const beforeMessages = await request(`${sessionPath}/message?limit=200`, { timeoutMs: 10000 })
      .then(value => (Array.isArray(value) ? value : (value?.messages || [])))
      .catch(() => []);
    const beforeIds = new Set(beforeMessages.map(message => (message?.info || message || {}).id).filter(Boolean));
    // 压缩是一整轮 LLM 调用：部分环境下该 POST 同步阻塞到压缩完成（实测可达 20s+），
    // 超时必须给足，否则慢上游必然失败
    await request(`${sessionPath}/summarize`, {
      method: 'POST',
      body: modelSelection
        ? { providerID: modelSelection.providerID, modelID: modelSelection.modelID, auto: false }
        : { auto: true },
      timeoutMs: 120000,
    });
    const startedAt = Date.now();
    let compacted = false;
    while (Date.now() - startedAt < timeoutMs) {
      await waitForAbortableDelay(2000);
      const messages = await request(`${sessionPath}/message?limit=200`, { timeoutMs: 10000 })
        .then(value => (Array.isArray(value) ? value : (value?.messages || [])))
        .catch(() => []);
      const compactedNow = messages.some(message => {
        const info = message?.info || message || {};
        return (info.summary === true || String(info.mode || info.agent || '') === 'compaction')
          && !beforeIds.has(info.id);
      });
      const statuses = await request('/session/status', { timeoutMs: 10000 }).catch(() => null);
      const statusType = String(statuses?.[task.opencodeSessionId]?.type || '').toLowerCase();
      if (compactedNow && statusType !== 'busy' && statusType !== 'retry') {
        compacted = true;
        break;
      }
      if (!compactedNow && statusType === 'idle' && Date.now() - startedAt > 10000 && beforeMessages.length) {
        // 状态已空闲但没有新增压缩消息：可能上游不支持该标记，视为完成以兼容旧版本
        compacted = true;
        break;
      }
    }
    if (!compacted) throw new Error('压缩超时：OpenCode 未在限定时间内完成上下文压缩');
    const after = await readSessionContextState(task).catch(() => ({ usage: beforeUsage, limit: task.contextLimit, manual: false }));
    task.contextUsage = after.usage;
    if (after.manual !== true) task.contextLimit = after.limit;
    task.lastCompactedAt = new Date().toISOString();
    // 压缩本身也是一次 LLM 消耗：回读会话累计用量并按增量补记
    const usageMessages = await request(`${sessionPath}/message?limit=200`, { timeoutMs: 10000 })
      .then(value => (Array.isArray(value) ? value : (value?.messages || [])))
      .catch(() => []);
    if (usageMessages.length) task.usage = extractOpenCodeUsage(usageMessages);
    enforceTaskBudget(task);
    reportAgentTaskUsage(task, { stage: 'success', messages: usageMessages });
    return { usageBefore: beforeUsage, usageAfter: task.contextUsage };
  }

  async function maybeAutoCompactSession(task, server, openCodeQuery) {
    const config = getConfig();
    if (!config.autoCompactEnabled || !task?.opencodeSessionId || !server) return;
    // 已有压缩（手动或另一个自动压缩）在进行时本轮直接跳过，不能抢同一会话。
    if (task.compacting === true) return;
    let compactToken = '';
    try {
      const state = await readSessionContextState(task);
      task.contextUsage = state.usage;
      if (state.manual !== true) task.contextLimit = state.limit;
      emitTaskUpdate(task);
      if (!state.limit || state.usage < (state.limit * config.autoCompactThreshold) / 100) return;
      addTaskEvent(task, 'info', `上下文已使用 ${state.usage}/${state.limit} Token，开始自动压缩`);
      emitTaskUpdate(task, 'task', true);
      // 占位必须先于 resolve 的 await：否则并发的自动/手动 summarize 会同时通过检查。
      compactToken = beginOpenCodeCompaction(task, { auto: true });
      const modelSelection = await resolveSessionSummaryModel(task, {
        modelId: config.compactModel,
        providerId: config.compactProviderId,
      });
      assertOpenCodeCompactionCurrent(task, compactToken);
      emitTaskUpdate(task, 'task', true);
      try {
        await runSessionSummarize(task, (pathname, options = {}) => requestOpenCodeJson(
          server,
          `${pathname}${pathname.includes('?') ? '&' : '?'}${openCodeQuery.slice(1)}`,
          options,
        ), { startedUsage: state.usage, timeoutMs: 180000, modelSelection });
      } finally {
        // 只有 token 仍归本次自动压缩时才释放，不能清掉接管后的新压缩状态。
        releaseOpenCodeCompaction(task, compactToken);
      }
      addTaskEvent(task, 'success', `上下文压缩完成，当前约 ${Number(task.contextUsage?.total ?? task.contextUsage ?? 0)} Token`);
      persistTasks();
      emitTaskUpdate(task, 'task', true);
    } catch (error) {
      // 另一个压缩（手动/自动）已占位：本轮不是错误，等它结束即可。
      if (error?.code === 'AGENT_SESSION_COMPACTING') return;
      addTaskEvent(task, 'warn', `自动压缩上下文失败，将继续本轮任务：${error.message}`);
      persistTasks();
      emitTaskUpdate(task, 'task', true);
    } finally {
      if (compactToken) releaseOpenCodeCompaction(task, compactToken);
    }
  }

  // 会话分支是独立任务：浅拷贝会继承原任务的瞬态删除集合、延迟重试定时器/promise
  // 与在途跟进 AbortController，必须逐个清除，否则分支会误删消息或触发原任务的定时器。
  function buildForkedTaskClone(task, session) {
    const createdAt = new Date().toISOString();
    const clone = {
      ...task,
      id: `agent-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      opencodeSessionId: normalizeOpenCodeSessionId(session?.id || ''),
      title: normalizeSingleLine(`${task.title} - 分支`, 80),
      messages: (Array.isArray(task.messages) ? task.messages : []).map(message => ({
        ...message,
        tools: Array.isArray(message.tools) ? message.tools.map(tool => ({ ...tool })) : [],
      })),
      messagesStored: false,
      messagesDirty: true,
      messagesWindowStart: 0,
      // 克隆已复制消息数组：必须标成已加载，不能继承懒加载标记，否则新分支永远不会落盘消息
      messagesLoaded: true,
      // 压缩是源任务的瞬时状态：分支从空闲状态开始，否则会被永久当作“压缩中”拒绝管理
      compacting: false,
      // 分支是全新分片：不能继承原任务的损坏标记/备份路径/签名，否则新分支会被误判损坏
      messagesCorrupt: false,
      messagesCorruptBackup: '',
      _messagesShardUnreadable: false,
      messagesSignature: '',
      // 附件同样属于新任务：必须把源任务的懒加载/损坏标记重置，并让新的
      // 分片在第一次持久化时按新任务 id 重新物化，不能指向源任务分片。
      promptAttachments: (Array.isArray(task.promptAttachments) ? task.promptAttachments : []).map(item => ({ ...item })),
      currentAttachments: (Array.isArray(task.currentAttachments) ? task.currentAttachments : []).map(item => ({ ...item })),
      attachmentsStored: false,
      attachmentsLoaded: true,
      attachmentsDirty: (Array.isArray(task.promptAttachments) && task.promptAttachments.length > 0)
        || (Array.isArray(task.currentAttachments) && task.currentAttachments.length > 0),
      attachmentsCorrupt: false,
      attachmentsCorruptBackup: '',
      attachmentsLoadFailed: false,
      attachmentsSignature: '',
      _attachmentsShardUnreadable: false,
      messageCount: Array.isArray(task.messages) ? task.messages.length : 0,
      pendingPermissions: [], pendingQuestions: [], status: 'success', stage: 'forked',
      // 分支是全新会话：排队跟进/收尾标记/修订号与已提交通知都必须清空，
      // 避免异常残留的“幽灵队列”被持久化后在新分支里继续投递。
      followUps: [], followUpClosing: false, followUpRevision: 0, openCodePromptAdmitted: false,
      createdAt, updatedAt: createdAt, startedAt: '', finishedAt: createdAt,
      outputText: '', stderrText: '', error: '', events: [], command: [],
      cancelRequested: false, canceled: false, timedOut: false,
    };
    delete clone._deletedMessageIds;
    delete clone.followUpRetryTimer;
    delete clone.followUpRetryPromise;
    delete clone.followUpRetryResolve;
    delete clone.followUpAbort;
    delete clone.followUpFlushPromise;
    delete clone.sessionCommandInFlight;
    return clone;
  }

  async function manageSession(taskId = '', action = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    // Command 在途时不允许删除/改名/删除消息/分叉/压缩等管理动作，避免与同一状态目录竞争
    assertSessionCommandIdle(task);
    assertTaskNotCompacting(task, '会话正在压缩上下文，暂时不能管理');
    // 分叉复制的是消息历史与附件：必须先完成懒加载，否则克隆只会拿到空窗口
    // 或继承源任务的附件损坏标记/指向不存在的新 id 分片。
    if (action === 'delete-message' || action === 'fork') ensureTaskMessagesLoaded(task);
    if (action === 'fork') {
      ensureTaskAttachmentsLoaded(task);
      assertTaskAttachmentsAvailable(task);
    }
    if (task.status === 'running' || task.status === 'pending') {
      throw createHttpError(409, '会话正在执行，暂时不能管理', 'AGENT_SESSION_BUSY');
    }
    const queryPath = suffix => `/session/${encodeURIComponent(task.opencodeSessionId)}${suffix}`;
    if (action === 'delete-message') {
      if (payload.confirmed !== true) {
        throw createHttpError(428, '删除消息需要确认', 'AGENT_MESSAGE_DELETE_CONFIRMATION_REQUIRED');
      }
      if (!task.opencodeSessionId) {
        throw createHttpError(409, '该记录还没有 OpenCode 会话 ID', 'AGENT_NATIVE_SESSION_UNAVAILABLE');
      }
      const messageId = normalizeOpenCodeMessageId(payload.messageId);
      if (!messageId) throw createHttpError(400, '缺少需要删除的消息 ID', 'AGENT_MESSAGE_DELETE_ID_REQUIRED');
      await requestTaskOpenCode(
        task,
        `${queryPath(`/message/${encodeURIComponent(messageId)}`)}`,
        { method: 'DELETE', timeoutMs: 10000 },
      );
      // 内存只保留最近 40 条：删除较早消息时必须同时记录删除集合，靠读取/落盘统一过滤，
      // 否则 materialize 用“分片前缀 + 内存窗口”重建时会把被删旧消息写回来。
      const removedInWindow = removeTaskMessageLocally(task, messageId);
      task.updatedAt = new Date().toISOString();
      addTaskEvent(task, 'success', removedInWindow > 0 ? '已删除所选 OpenCode 消息' : '已删除所选 OpenCode 消息（历史分片将在下次保存时同步）');
      persistTasks();
      emitTaskUpdate(task, 'task', true);
      return { success: true, messageRemoved: true, messageId, task: serializeTaskForClient(task, { includeMessages: true }) };
    }
    if (action === 'rename') {
      const title = normalizeSingleLine(payload.title || '', 80);
      if (!title) throw createHttpError(400, '请输入会话名称', 'AGENT_SESSION_TITLE_REQUIRED');
      if (task.opencodeSessionId) {
        await invokeTaskOpenCode(task, queryPath(''), { method: 'PATCH', body: { title }, timeoutMs: 8000 });
      }
      task.title = title;
      task.titleCustom = true;
      task.updatedAt = new Date().toISOString();
      addTaskEvent(task, 'success', '会话名称已更新');
      persistTasks();
      emitTaskUpdate(task, 'task', true);
      return { task: serializeTaskForClient(task, { includeMessages: true }) };
    }
    if (action === 'delete') {
      if (payload.confirmed !== true) throw createHttpError(428, '删除会话需要确认', 'AGENT_SESSION_DELETE_CONFIRMATION_REQUIRED');
      // app-server 未确认关闭时状态目录可能仍被旧进程占用：默认拒绝删除，确认旧进程退出后可 force
      assertAppServerStateNotRetained(
        task,
        payload.force === true,
        '该会话的 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请使用 force 删除或重启服务',
      );
      return await withSessionDeletion(task, async () => {
        // DELETE 期间用户/调度器可能重试、恢复、压缩或归档：await 后必须复核同一对象与状态，
        // 不能把已经重新排队/被替换的任务直接删掉并清理分片/状态目录。
        const deleteSnapshot = snapshotTaskCreationState(task);
        if (task.opencodeSessionId) {
          await invokeTaskOpenCode(task, queryPath(''), { method: 'DELETE', timeoutMs: 8000 }).catch(error => {
            logger.warn?.(`[agent-workbench] 删除 OpenCode 会话失败，将保留本地记录: ${error.message}`);
            throw error;
          });
        }
        try {
          assertTaskCreationTargetValid(deleteSnapshot, '删除会话');
        } catch (error) {
          // 上游会话已删除但本地记录已被并发操作更新：保留本地记录，交给用户刷新后重试
          logger.warn?.(`[agent-workbench] 删除会话期间状态已变化，已保留本地记录: ${error.message}`);
          throw error;
        }
        // 持久化标记按“状态目录是否仍被保留”判断：settled(false) 不再需要保护目录
        const retainedAppServerState = isAppServerStateRetained(task);
        tasks.delete(task.id);
        // 删除任务时一并清理延迟重试/瞬态删除集合，避免定时器或旧状态残留到其他任务引用
        clearTaskFollowUpRetry(task);
        if (task._deletedMessageIds instanceof Set) task._deletedMessageIds.clear();
        // 先同步写索引，成功后再删消息分片/回收状态目录：避免崩溃后任务从索引复活但历史为空
        const indexPersisted = persistTaskIndexBeforeShardRemoval('删除会话');
        if (indexPersisted) {
          // force 删除时仍不主动删可能被旧进程占用的 ZCode 状态目录，交给启动清扫/人工处理
          if (!retainedAppServerState) cleanupTaskZcodeState(task);
          else logger.warn?.(`[agent-workbench] 任务 ${task.id} 的 ZCode app-server 状态仍可能被占用，已保留状态目录`);
          deleteTaskMessageStore(task.id);
        } else {
          persistTasks();
        }
        emitWorkbenchUpdate('task_removed', { taskId: task.id });
        return { removed: true, taskId: task.id };
      });
    }
    // ZCode 没有 OpenCode 的 summarize 接口，压缩走运行时自己的 /compact 维护命令
    if (action === 'summarize') assertNoTaskContinuation(task);
    if (action === 'summarize' && task.providerId === 'zcode') {
      assertAppServerStateNotRetained(
        task,
        payload.force === true,
        '该会话的 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；确认旧进程已退出后请使用 force 压缩或重启服务',
      );
      const compacted = await compactZcodeSession(task, {
        reason: 'manual',
        instructions: payload.instructions,
        force: payload.force === true,
        model: payload.modelId,
        providerId: payload.providerId,
      });
      return { success: true, ...compacted, task: serializeTaskForClient(task, { includeMessages: true }) };
    }
    if (!task.opencodeSessionId) throw createHttpError(409, '该记录还没有 OpenCode 会话 ID', 'AGENT_NATIVE_SESSION_UNAVAILABLE');
    if (action === 'fork') {
      const messageId = normalizeOpenCodeMessageId(payload.messageId);
      const session = await requestTaskOpenCode(task, queryPath('/fork'), {
        method: 'POST', body: messageId ? { messageID: messageId } : {}, timeoutMs: 10000,
      });
      const clone = buildForkedTaskClone(task, session);
      addTaskEvent(clone, 'success', `已从“${task.title}”创建会话分支`);
      tasks.set(clone.id, clone);
      pruneTasks();
      emitTaskUpdate(clone, 'task', true);
      return { task: serializeTaskForClient(clone, { includeMessages: true }) };
    }
    if (action === 'summarize') {
      if (task.compacting) throw createHttpError(409, '会话正在压缩，请稍候', 'AGENT_SESSION_COMPACTING');
      // 占位必须先于 resolveSessionSummaryModel 的 await：两个并发 summarize 只能有一个进入压缩。
      const compactToken = beginOpenCodeCompaction(task);
      try {
        const modelSelection = await resolveSessionSummaryModel(task, payload);
        assertOutsideBackupMaintenance();
        assertOpenCodeCompactionCurrent(task, compactToken);
        addTaskEvent(task, 'info', '正在压缩上下文，请稍候...');
        emitTaskUpdate(task, 'task', true);
        await runSessionSummarize(task, (pathname, options = {}) => invokeTaskOpenCode(task, pathname, options), {
          timeoutMs: 180000,
          modelSelection,
        });
        addTaskEvent(task, 'success', modelSelection
          ? `OpenCode 会话上下文已压缩，当前约 ${Number(task.contextUsage?.total ?? task.contextUsage ?? 0)} Token`
          : `OpenCode 会话上下文已压缩（使用默认模型），当前约 ${Number(task.contextUsage?.total ?? task.contextUsage ?? 0)} Token`);
      } finally {
        // 只有 token 仍属于本次请求才释放：任务被删除/替换或另一个压缩接管后不能改新状态。
        if (releaseOpenCodeCompaction(task, compactToken) && tasks.get(task.id) === task) {
          persistTasks();
          emitTaskUpdate(task, 'task', true);
          // 压缩期间被拒绝的新轮次/跟进可能仍在队列里，结束后重新调度
          scheduleTaskDispatch();
        }
      }
    } else if (action === 'revert') {
      const messageId = normalizeOpenCodeMessageId(payload.messageId);
      if (!messageId) throw createHttpError(400, '缺少可撤销的消息 ID', 'AGENT_REVERT_MESSAGE_REQUIRED');
      await requestTaskOpenCode(task, queryPath('/revert'), {
        method: 'POST', body: { messageID: messageId }, timeoutMs: 15000,
      });
      addTaskEvent(task, 'warn', '已撤销所选 OpenCode 消息及其文件改动');
    } else if (action === 'unrevert') {
      await requestTaskOpenCode(task, queryPath('/unrevert'), { method: 'POST', body: {}, timeoutMs: 15000 });
      addTaskEvent(task, 'success', '已恢复此前撤销的 OpenCode 消息');
    } else {
      throw createHttpError(400, '不支持的会话操作', 'AGENT_SESSION_ACTION_INVALID');
    }
    task.updatedAt = new Date().toISOString();
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return { task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  async function getSessionDiff(taskId = '') {
    assertReadEntryAvailable();
    const task = tasks.get(String(taskId || '').trim());
    if (!task?.opencodeSessionId) throw createHttpError(404, '该会话没有可读取的 OpenCode Diff', 'AGENT_SESSION_DIFF_UNAVAILABLE');
    const [sessionDiffs, workspaceDiffs] = await Promise.all([
      requestTaskOpenCode(task, `/session/${encodeURIComponent(task.opencodeSessionId)}/diff`, { timeoutMs: 10000 }).catch(() => []),
      requestTaskOpenCode(task, '/vcs/diff?mode=git&context=6', { timeoutMs: 10000 }).catch(() => []),
    ]);
    const normalizedSessionDiffs = Array.isArray(sessionDiffs) ? sessionDiffs.slice(0, 300) : [];
    const normalizedWorkspaceDiffs = Array.isArray(workspaceDiffs) ? workspaceDiffs.slice(0, 300) : [];
    return {
      success: true,
      diffs: normalizedWorkspaceDiffs.length ? normalizedWorkspaceDiffs : normalizedSessionDiffs,
      sessionDiffs: normalizedSessionDiffs,
      workspaceDiffs: normalizedWorkspaceDiffs,
    };
  }

  async function restoreSessionDiffFile(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    if (task.status === 'running' || task.status === 'pending') {
      throw createHttpError(409, '会话正在执行，暂时不能恢复文件', 'AGENT_SESSION_BUSY');
    }
    if (payload.confirmed !== true) {
      throw createHttpError(428, '恢复文件需要确认', 'AGENT_DIFF_RESTORE_CONFIRMATION_REQUIRED');
    }
    const file = String(payload.file || '').replace(/\\/g, '/').trim();
    if (!file || path.posix.isAbsolute(file) || file.split('/').includes('..')) {
      throw createHttpError(400, '文件路径无效', 'AGENT_DIFF_FILE_INVALID');
    }
    const diffs = await requestTaskOpenCode(task, '/vcs/diff?mode=git&context=3', { timeoutMs: 10000 });
    const diff = Array.isArray(diffs) ? diffs.find(item => String(item?.file || item?.path || '').replace(/\\/g, '/') === file) : null;
    if (!diff) throw createHttpError(404, '该文件不在当前 Git Diff 中', 'AGENT_DIFF_FILE_NOT_FOUND');
    if (diff.status === 'added') {
      throw createHttpError(409, '新增文件不会自动删除，请在文件管理器中人工核对', 'AGENT_DIFF_ADDED_FILE_UNSUPPORTED');
    }
    const workspacePath = await resolveTaskWorkspacePath(task);
    const activeSibling = findActiveTaskInDirectory(workspacePath, task.id);
    if (activeSibling) {
      throw createHttpError(
        409,
        `同一工作目录还有会话“${activeSibling.title || activeSibling.id}”在排队或运行，请等它结束后再恢复文件`,
        'AGENT_WORKSPACE_BUSY',
      );
    }
    const result = await runCapturedProcess('git', ['restore', '--source=HEAD', '--staged', '--worktree', '--', file], {
      cwd: workspacePath,
      timeoutMs: GIT_STATUS_TIMEOUT_MS,
      outputLimit: 20000,
    });
    if (result.code !== 0) {
      throw createHttpError(500, normalizeSingleLine(result.stderr || 'Git 恢复失败', 1000), 'AGENT_DIFF_RESTORE_FAILED');
    }
    const audit = await readGitChangeAudit(workspacePath);
    task.workspaceChanged = audit.changedFiles.length > 0;
    task.changedFiles = audit.changedFiles;
    task.diffStat = audit.diffStat;
    task.diffText = audit.diffText;
    task.updatedAt = new Date().toISOString();
    addTaskEvent(task, 'success', `已恢复文件：${file}`);
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return { success: true, file, task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  async function manageWorktree(workspaceId = '', action = '', payload = {}) {
    const workspace = resolveAgentWorkspace(workspaceId, currentWorkspaceOptions());
    if (action === 'create') {
      if (payload.confirmed !== true) throw createHttpError(428, '创建 Worktree 需要确认', 'AGENT_WORKTREE_CONFIRMATION_REQUIRED');
      return { success: true, worktree: await createWorkspaceWorktree(workspace.id, payload.name) };
    }
    const available = await listWorkspaceWorktrees(workspace.id);
    const requested = resolveExistingDirectory(payload.directory || '');
    const directory = requested && available.find(item => isSamePath(item, requested));
    if (!directory) throw createHttpError(404, '没有找到该 OpenCode Worktree', 'AGENT_WORKTREE_NOT_FOUND');
    if (!['reset', 'remove'].includes(action)) {
      throw createHttpError(400, '不支持的 Worktree 操作', 'AGENT_WORKTREE_ACTION_INVALID');
    }
    if (payload.confirmed !== true) {
      throw createHttpError(428, `${action === 'reset' ? '重置' : '删除'} Worktree 需要确认`, 'AGENT_WORKTREE_CONFIRMATION_REQUIRED');
    }
    if (action === 'remove') {
      const referenced = Array.from(tasks.values()).filter(task => task.worktree?.directory && isSamePath(task.worktree.directory, directory));
      if (referenced.length) {
        throw createHttpError(409, `仍有 ${referenced.length} 个会话使用该 Worktree，请先删除对应会话`, 'AGENT_WORKTREE_IN_USE');
      }
    }
    if (action === 'reset') {
      const active = findActiveTaskInDirectory(directory);
      if (active) {
        throw createHttpError(
          409,
          `该 Worktree 还有会话“${active.title || active.id}”在排队或运行，请等它结束后再重置`,
          'AGENT_WORKTREE_BUSY',
        );
      }
    }
    const endpoint = action === 'reset' ? '/experimental/worktree/reset' : '/experimental/worktree';
    const result = await requestWorkspaceOpenCode(workspace.id, endpoint, {
      method: action === 'reset' ? 'POST' : 'DELETE',
      body: { directory },
      timeoutMs: 30000,
    });
    return { success: true, action, directory, result };
  }

  // 懒加载任务的内存里只有最近 40 条：命令消息必须在合并分片之后再追加，
  // 否则随后 trimTaskMessages 的 _loadMessages 会用分片窗口整体替换数组，刚追加的消息被覆盖丢失。
  function appendSessionCommandMessages(task, payload = {}) {
    const { command, argumentsText, response, parsed, commandUsage, startedAt, finishedAt } = payload;
    ensureTaskMessagesLoaded(task);
    task.messages = Array.isArray(task.messages) ? task.messages : [];
    task.messages.push({
      id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      role: 'user', content: `/${command}${argumentsText ? ` ${argumentsText}` : ''}`,
      createdAt: startedAt, mode: task.mode, status: 'sent', attachments: [],
    });
    task.messages.push({
      id: `message-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      role: 'assistant', openCodeMessageId: normalizeOpenCodeMessageId(response?.info?.id || parsed.messageId),
      content: parsed.content, reasoning: parsed.reasoning, tools: parsed.tools,
      createdAt: startedAt, finishedAt, elapsedMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
      mode: task.mode, status: 'success', error: '', stderrText: '', changedFiles: [], diffStat: '', diffText: '',
      usage: commandUsage,
    });
    trimTaskMessages(task);
  }

  // 同一会话的 /command 必须串行：先占位再 await 上游命令列表，否则并发请求会同时通过
  // 任务状态检查并重复提交。标记挂在任务对象上，成功/异常/提前返回都由 finally 释放。
  function runSessionCommandExclusive(task, run) {
    if (!task) throw createHttpError(404, '未找到 Agent 会话', 'AGENT_TASK_NOT_FOUND');
    if (task.sessionCommandInFlight === true) {
      throw createHttpError(409, '该会话已有一条 Command 正在执行，请等待完成后再试', 'AGENT_SESSION_COMMAND_IN_FLIGHT');
    }
    task.sessionCommandInFlight = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (task.sessionCommandInFlight === true) task.sessionCommandInFlight = false;
    };
    try {
      const result = run();
      if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release);
      release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  async function executeSessionCommand(taskId = '', payload = {}) {
    const task = tasks.get(String(taskId || '').trim());
    if (!task?.opencodeSessionId) throw createHttpError(404, '该会话还不能执行 OpenCode Command', 'AGENT_SESSION_COMMAND_UNAVAILABLE');
    assertSessionCommandIdle(task);
    assertTaskNotCompacting(task);
    assertNoTaskContinuation(task);
    if (task.status === 'running' || task.status === 'pending') {
      throw createHttpError(409, '会话正在执行，请等待当前任务完成', 'AGENT_SESSION_BUSY');
    }
    const releaseDirectory = reserveTaskDirectory(task);
    return await runSessionCommandExclusive(task, async () => {
      const command = normalizeSingleLine(payload.command || '', 180);
      const argumentsText = normalizePrompt(payload.arguments || '', 3000);
      if (!command) throw createHttpError(400, '请选择需要执行的 Command', 'AGENT_COMMAND_REQUIRED');
      const commands = await invokeTaskOpenCode(task, '/command', { timeoutMs: 8000 });
      assertOutsideBackupMaintenance();
      if (tasks.get(task.id) !== task || task.compacting === true || !task.opencodeSessionId
        || task.status === 'pending' || task.status === 'running') {
        throw createHttpError(409, '会话状态已变化，Command 已取消', 'AGENT_TASK_STATE_CHANGED');
      }
      const definition = Array.isArray(commands) ? commands.find(item => item?.name === command) : null;
      if (!definition) throw createHttpError(404, '该 Command 不存在或已经失效', 'AGENT_COMMAND_NOT_FOUND');
      task.agent = normalizeOpenCodeAgent(payload.agent, task.agent || definition.agent || (isWriteMode(task.mode) ? 'build' : 'plan'));
      if (payload.model !== undefined) task.model = normalizeModel(payload.model);
      if (payload.modelProviderId !== undefined) task.modelProviderId = normalizeModelProviderId(payload.modelProviderId);
      const modelSelection = buildOpenCodeModelSelection(task.model, task.modelProviderId);
      const startedAt = new Date().toISOString();
      task.status = 'running';
      task.stage = 'command';
      task.cancelRequested = false;
      task.canceled = false;
      task.error = '';
      task.finishedAt = '';
      const controller = new AbortController();
      task.openCodeRequestAbort = controller;
      task.startedAt = startedAt;
      task.updatedAt = startedAt;
      addTaskEvent(task, 'info', `正在执行 Command：/${command}`);
      emitTaskUpdate(task, 'task', true);
      try {
        const response = await invokeTaskOpenCode(task, `/session/${encodeURIComponent(task.opencodeSessionId)}/command`, {
          method: 'POST',
          body: {
            command,
            arguments: argumentsText,
            agent: task.agent,
            ...(modelSelection ? { model: `${modelSelection.providerID}/${modelSelection.modelID}` } : {}),
            parts: [],
          },
          timeoutMs: task.timeoutMs,
          signal: controller.signal,
        });
        if (task.cancelRequested) throw createHttpError(409, 'Command 已取消', 'AGENT_COMMAND_CANCELED');
        const userCreatedAt = startedAt;
        const finishedAt = new Date().toISOString();
        const parsed = parseOpenCodeTurn(openCodePartsToJsonl(response?.parts, task.opencodeSessionId));
        const commandUsage = normalizeUsage(response?.info?.tokens || response?.info?.usage);
        task.usage = {
          input: Number(task.usage?.input || 0) + commandUsage.input,
          output: Number(task.usage?.output || 0) + commandUsage.output,
          total: Number(task.usage?.total || 0) + commandUsage.total,
          cacheRead: Number(task.usage?.cacheRead || 0) + Number(commandUsage.cacheRead || 0),
          cacheWrite: Number(task.usage?.cacheWrite || 0) + Number(commandUsage.cacheWrite || 0),
        };
        enforceTaskBudget(task);
        // 斜杠命令就是一次模型请求：把上游返回的单条消息按请求记账（命令本身不返回全量会话消息）
        const commandMessageId = normalizeOpenCodeMessageId(response?.info?.id || parsed.messageId);
        reportAgentTaskUsage(task, {
          stage: 'success',
          messages: commandMessageId
            ? [{ info: { id: commandMessageId, role: 'assistant' }, usage: commandUsage }]
            : null,
        });
        appendSessionCommandMessages(task, {
          command,
          argumentsText,
          response,
          parsed,
          commandUsage,
          startedAt: userCreatedAt,
          finishedAt,
        });
        task.turnCount = Math.max(0, Number(task.turnCount || 0)) + 1;
        task.status = 'success';
        task.stage = 'complete';
        task.finishedAt = finishedAt;
        task.updatedAt = finishedAt;
        addTaskEvent(task, 'success', `Command /${command} 执行完成`);
        persistTasks();
        emitTaskUpdate(task, 'task', true);
        return { success: true, task: serializeTaskForClient(task, { includeMessages: true }) };
      } catch (error) {
        task.canceled = task.cancelRequested === true;
        task.status = task.canceled ? 'canceled' : 'error';
        task.stage = task.status;
        task.error = task.canceled ? 'Command 已取消' : normalizeSingleLine(error?.message || String(error), 1000);
        task.finishedAt = new Date().toISOString();
        task.updatedAt = task.finishedAt;
        addTaskEvent(task, 'error', task.error);
        persistTasks();
        emitTaskUpdate(task, 'task', true);
        throw error;
      } finally {
        if (task.openCodeRequestAbort === controller) delete task.openCodeRequestAbort;
      }
    }).finally(releaseDirectory);
  }

  async function backgroundSession(taskId = '') {
    const task = tasks.get(String(taskId || '').trim());
    if (!task?.opencodeSessionId) throw createHttpError(404, '该会话没有可转入后台的子 Agent', 'AGENT_SESSION_BACKGROUND_UNAVAILABLE');
    const result = await requestTaskOpenCode(task, `/experimental/session/${encodeURIComponent(task.opencodeSessionId)}/background`, {
      method: 'POST', body: {}, timeoutMs: 10000,
    });
    addTaskEvent(task, result === true ? 'success' : 'warn', result === true ? '已将阻塞中的子 Agent 转入后台' : '当前没有可转入后台的子 Agent');
    persistTasks();
    emitTaskUpdate(task, 'task', true);
    return { success: true, backgrounded: result === true, task: serializeTaskForClient(task, { includeMessages: true }) };
  }

  async function searchWorkspace(payload = {}) {
    assertReadEntryAvailable();
    const task = tasks.get(String(payload.taskId || '').trim()) || null;
    const workspace = resolveAgentWorkspace(task?.workspaceId || payload.workspaceId, currentWorkspaceOptions());
    const query = normalizeSingleLine(payload.query || '', 300);
    if (!query) throw createHttpError(400, '请输入搜索内容', 'AGENT_SEARCH_QUERY_REQUIRED');
    const type = ['text', 'symbol'].includes(payload.type) ? payload.type : 'file';
    const pathname = type === 'text'
      ? `/find?pattern=${encodeURIComponent(query)}`
      : type === 'symbol'
        ? `/find/symbol?query=${encodeURIComponent(query)}`
        : `/find/file?query=${encodeURIComponent(query)}&limit=100`;
    const result = task
      ? await requestTaskOpenCode(task, pathname, { timeoutMs: 12000 })
      : await requestWorkspaceOpenCode(workspace.id, pathname, { timeoutMs: 12000 });
    return { success: true, type, results: Array.isArray(result) ? result.slice(0, 200) : [] };
  }

  async function createTerminal(payload = {}) {
    const config = getConfig();
    if (!config.allowTerminal) throw createHttpError(403, '请先在 Agent 设置中开启受控终端', 'AGENT_TERMINAL_DISABLED');
    if (payload.confirmed !== true) throw createHttpError(428, '首次创建终端需要确认', 'AGENT_TERMINAL_CONFIRMATION_REQUIRED');
    const workspace = resolveAgentWorkspace(payload.workspaceId, currentWorkspaceOptions());
    const activeCount = Array.from(terminals.values()).filter(item => item.status === 'running').length;
    if (activeCount + terminalReservations >= AGENT_TERMINAL_LIMIT) throw createHttpError(409, '终端数量已达到上限', 'AGENT_TERMINAL_LIMIT');
    const command = normalizeSingleLine(payload.command || (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash'), 300);
    const args = Array.isArray(payload.args) ? payload.args.slice(0, 20).map(value => normalizeSingleLine(value, 500)) : [];
    // 先占位再 await：并发创建时两个请求不能都通过“当前数量 < 上限”的检查。
    terminalReservations += 1;
    let reservationReleased = false;
    const releaseReservation = () => {
      if (reservationReleased) return;
      reservationReleased = true;
      terminalReservations = Math.max(0, terminalReservations - 1);
      if (runtime) {
        runtime.terminalReservations -= 1;
        scheduleWorkspaceRuntimeCleanup(runtime);
      }
    };
    let pty;
    let runtime;
    let token;
    let socket;
    try {
      const selectedRuntime = await getWorkspaceRuntime(workspace.id);
      if (selectedRuntime.closing) throw createHttpError(409, 'OpenCode 运行时正在关闭，请重试', 'AGENT_RUNTIME_IN_USE');
      runtime = selectedRuntime;
      runtime.terminalReservations = (runtime.terminalReservations || 0) + 1;
      runtime.lastUsedAt = Date.now();
      pty = await requestOpenCodeJson(runtime.server, `/pty?directory=${encodeURIComponent(workspace.path)}`, {
        method: 'POST', body: { command, args, cwd: workspace.path, title: normalizeSingleLine(payload.title || 'Agent 终端', 80) }, timeoutMs: 10000,
      });
      token = await requestOpenCodeJson(runtime.server, `/pty/${encodeURIComponent(pty.id)}/connect-token?directory=${encodeURIComponent(workspace.path)}`, {
        method: 'POST',
        timeoutMs: 5000,
        headers: {
          origin: runtime.server.url,
          'x-opencode-ticket': '1',
        },
      });
      const wsUrl = `${runtime.server.url.replace(/^http/i, 'ws')}/pty/${encodeURIComponent(pty.id)}/connect?ticket=${encodeURIComponent(token.ticket)}&directory=${encodeURIComponent(workspace.path)}`;
      socket = new WebSocket(wsUrl, { headers: { origin: runtime.server.url } });
    } catch (error) {
      if (pty?.id && runtime) {
        await requestOpenCodeJson(runtime.server, `/pty/${encodeURIComponent(pty.id)}?directory=${encodeURIComponent(workspace.path)}`, {
          method: 'DELETE', timeoutMs: 5000,
        }).catch(() => false);
      }
      releaseReservation();
      throw error;
    }
    const now = new Date().toISOString();
    const terminal = {
      id: pty.id, workspaceId: workspace.id, runtime,
      directory: workspace.path, title: pty.title || 'Agent 终端', command: pty.command || command,
      cwd: pty.cwd || workspace.path, status: pty.status || 'running', pid: pty.pid || 0, exitCode: pty.exitCode,
      output: '', socket, createdAt: now, updatedAt: now,
    };
    terminals.set(terminal.id, terminal);
    releaseReservation();
    recordWebConsoleOperation({
      action: 'agent_workbench_terminal',
      method: 'TASK',
      path: 'agent-workbench:terminal:create',
      result: 'success',
      statusCode: 200,
      details: {
        workspaceId: workspace.id,
        terminalId: terminal.id,
        argumentCount: args.length,
      },
    });
    socket.addEventListener('message', event => {
      Promise.resolve(event.data instanceof Blob ? event.data.text() : event.data).then(value => {
        const text = typeof value === 'string'
          ? value
          : Buffer.from(value instanceof ArrayBuffer ? value : String(value)).toString('utf8');
        terminal.output = appendLimited(terminal.output, normalizeTerminalOutput(text), AGENT_TERMINAL_OUTPUT_LIMIT);
        terminal.updatedAt = new Date().toISOString();
        emitWorkbenchUpdate('terminal', { workspaceId: workspace.id, terminals: listTerminals(workspace.id) });
      }).catch(() => {});
    });
    socket.addEventListener('close', () => {
      terminal.status = 'exited';
      terminal.updatedAt = new Date().toISOString();
      emitWorkbenchUpdate('terminal', { workspaceId: workspace.id, terminals: listTerminals(workspace.id) });
    });
    socket.addEventListener('error', () => {
      terminal.output = appendLimited(terminal.output, '\n[终端连接异常]\n', AGENT_TERMINAL_OUTPUT_LIMIT);
      emitWorkbenchUpdate('terminal', { workspaceId: workspace.id, terminals: listTerminals(workspace.id) });
    });
    emitWorkbenchUpdate('terminal', { workspaceId: workspace.id, terminals: listTerminals(workspace.id) });
    return serializeTerminal(terminal);
  }

  async function sendTerminalInput(terminalId = '', payload = {}) {
    const terminal = terminals.get(String(terminalId || '').trim());
    if (!terminal || terminal.status !== 'running') throw createHttpError(404, '终端不存在或已经退出', 'AGENT_TERMINAL_NOT_FOUND');
    const input = String(payload.input || '').replace(/\u0000/g, '').slice(0, 8000);
    if (!input) throw createHttpError(400, '请输入终端内容', 'AGENT_TERMINAL_INPUT_REQUIRED');
    if (terminal.socket.readyState !== WebSocket.OPEN) throw createHttpError(409, '终端连接尚未就绪', 'AGENT_TERMINAL_NOT_READY');
    terminal.socket.send(input);
    recordWebConsoleOperation({
      action: 'agent_workbench_terminal',
      method: 'TASK',
      path: 'agent-workbench:terminal:input',
      result: 'success',
      statusCode: 200,
      details: {
        workspaceId: terminal.workspaceId,
        terminalId: terminal.id,
        inputBytes: Buffer.byteLength(input),
      },
    });
    terminal.updatedAt = new Date().toISOString();
    return serializeTerminal(terminal);
  }

  async function resizeTerminal(terminalId = '', payload = {}) {
    const terminal = terminals.get(String(terminalId || '').trim());
    if (!terminal) throw createHttpError(404, '终端不存在', 'AGENT_TERMINAL_NOT_FOUND');
    const rows = clampInteger(payload.rows, 30, 4, 200);
    const cols = clampInteger(payload.cols, 100, 20, 400);
    if (terminal.status !== 'running' || terminal.runtime.closing) {
      throw createHttpError(409, '终端已经退出或运行时正在关闭', 'AGENT_TERMINAL_NOT_READY');
    }
    await requestOpenCodeJson(terminal.runtime.server, `/pty/${encodeURIComponent(terminal.id)}?directory=${encodeURIComponent(terminal.directory)}`, {
      method: 'PUT', body: { size: { rows, cols } }, timeoutMs: 5000,
    });
    return serializeTerminal(terminal);
  }

  async function closeTerminal(terminalId = '') {
    const terminal = terminals.get(String(terminalId || '').trim());
    if (!terminal) throw createHttpError(404, '终端不存在', 'AGENT_TERMINAL_NOT_FOUND');
    let upstreamError = null;
    if (terminal.status === 'running' && !terminal.runtime.closing) {
      // 上游 DELETE 失败不能让终端永久占用名额：本地连接仍必须关闭并置 exited。
      // 错误只记录 warning，不掩盖，也不影响本地状态收口。
      await requestOpenCodeJson(terminal.runtime.server, `/pty/${encodeURIComponent(terminal.id)}?directory=${encodeURIComponent(terminal.directory)}`, {
        method: 'DELETE', timeoutMs: 5000,
      }).catch(error => {
        upstreamError = error;
      });
    }
    terminal.socket?.close?.();
    terminal.status = 'exited';
    terminal.updatedAt = new Date().toISOString();
    if (upstreamError) {
      logger.warn?.(`[agent-workbench] 关闭终端上游会话失败，已本地释放 ${terminal.id}：${upstreamError.message}`);
    }
    recordWebConsoleOperation({
      action: 'agent_workbench_terminal',
      method: 'TASK',
      path: 'agent-workbench:terminal:close',
      result: 'success',
      statusCode: 200,
      details: { workspaceId: terminal.workspaceId, terminalId: terminal.id },
    });
    emitWorkbenchUpdate('terminal', { workspaceId: terminal.workspaceId, terminals: listTerminals(terminal.workspaceId) });
    return serializeTerminal(terminal);
  }

  // 手动压缩与 /command 不是调度器任务（不在 runningTasks 里）：关闭时有界等待它们收口，
  // 避免关闭 runtime 后仍有进程在操作会话库/PTY。
  async function waitForForegroundTaskOperations(timeoutMs = 8000) {
    const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 8000);
    const busyTasks = () => Array.from(tasks.values()).filter(task => (
      task.compacting === true || task.sessionCommandInFlight === true
    ));
    while (Date.now() < deadline) {
      if (!busyTasks().length) return { timedOut: false, pending: 0 };
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 100);
        timer.unref?.();
      });
    }
    const pending = busyTasks().length;
    return { timedOut: pending > 0, pending };
  }

  // HTTP drain 与 onStopping 并行：慢 mutation 可能在最终 flush 之后才改任务/删状态。
  // 关闭前有界等待所有 guardMutation/guardRead 收口，超时后保留实例供重试。
  async function waitForInFlightMutations(timeoutMs = mutationDrainTimeoutMs) {
    const deadline = Date.now() + Math.max(50, Number(timeoutMs) || mutationDrainTimeoutMs);
    while (Date.now() < deadline) {
      if (inFlightMutations <= 0) return { timedOut: false, pending: 0 };
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 50);
        timer.unref?.();
      });
    }
    return { timedOut: inFlightMutations > 0, pending: inFlightMutations };
  }

  function shutdownForLifecycle() {
    if (shutdownCompleted) return Promise.resolve();
    if (shutdownInFlight) return shutdownInFlight;
    shuttingDown = true;
    storeWritesClosed = true;
    clearTimeout(tasksStoreWriteTimer);
    tasksStoreWriteTimer = null;
    shutdownFailed = false;
    shutdownError = '';
    clearTimeout(startupSweepTimer);
    shutdownInFlight = finishLifecycleShutdown().finally(() => { shutdownInFlight = null; });
    return shutdownInFlight;
  }

  async function finishLifecycleShutdown() {
    try {
      await restoreInFlight?.catch(() => {});
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
      closeEventStreams();
      await stopAllTasks({ confirmed: true });
      await Promise.allSettled(runtimeStartupInFlight.values());
      await closeOpenCodeRuntimes();
      await Promise.allSettled(runningTasks);
      const drained = await waitForInFlightMutations(mutationDrainTimeoutMs);
      if (drained.timedOut) {
        throw createHttpError(503, `关闭时仍有 ${drained.pending} 个在途操作`, 'AGENT_WORKBENCH_SHUTDOWN_BUSY');
      }
      const foreground = await waitForForegroundTaskOperations(8000);
      if (foreground.timedOut) {
        throw createHttpError(503, `关闭时仍有 ${foreground.pending} 个压缩或 Command 操作`, 'AGENT_WORKBENCH_SHUTDOWN_BUSY');
      }
      let closeError;
      try {
        const flushed = await flushAppServerCloses(5000);
        if (flushed?.timeout || Number(flushed?.pending) > 0) {
          closeError = createHttpError(503, `仍有 ${Number(flushed.pending) || 0} 个 ZCode app-server 连接未确认关闭`, 'AGENT_WORKBENCH_SHUTDOWN_PENDING_CLOSE');
        }
      } catch (error) {
        closeError = error;
      }
      await startupSweep;
      // Even on a failed close, keep the retained-state markers on disk.
      try {
        if (!flushPendingTaskStore({ force: true, allowClosed: true })) throw new Error('会话存储不可写');
      } catch (cause) {
        const error = createHttpError(503, `关闭时保存会话记录失败：${cause.message}`, 'AGENT_WORKBENCH_SHUTDOWN_STORE_FAILED');
        error.cause = cause;
        throw error;
      }
      if (closeError) throw closeError;
      shutdownCompleted = true;
    } catch (error) {
      shutdownFailed = true;
      shutdownError = normalizeSingleLine(error?.message || String(error), 300);
      logger.warn?.(`[agent-workbench] 工作台关闭失败，实例保持关闭态，可重试关闭或重启服务：${shutdownError}`);
      throw error;
    } finally {
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
      for (const runtime of workspaceRuntimes.values()) {
        clearWorkspaceRuntimeIdleTimer(runtime);
        clearWorkspaceRuntimeCloseRetry(runtime);
      }
      for (const task of tasks.values()) clearTaskFollowUpRetry(task);
      for (const timer of streamTimers.values()) clearTimeout(timer);
      streamTimers.clear();
      for (const pending of streamDeltaBuffers.values()) clearTimeout(pending.timer);
      streamDeltaBuffers.clear();
    }
  }

  // 进程退出钩子只能同步执行：直接给子进程发终止信号。
  function shutdownOpenCodeSync() {
    for (const terminal of terminals.values()) {
      try { terminal.socket?.close?.(); } catch { /* ignore */ }
    }
    const servers = new Set(attachedOpenCodeServers.values());
    for (const task of tasks.values()) {
      if (task?.openCodeServer) servers.add(task.openCodeServer);
    }
    for (const server of servers) {
      try {
        if (server?.child && server.child.exitCode === null && !server.child.killed) {
          server.child.kill('SIGTERM');
        }
      } catch { /* 退出阶段忽略终止失败 */ }
    }
  }

  async function closeOpenCodeRuntimes() {
    const runtimes = Array.from(workspaceRuntimes.values());
    const activeTasks = Array.from(tasks.values())
      .filter(task => task.providerId === 'opencode' && (task.status === 'running' || task.status === 'pending'));
    const taskServers = activeTasks
      .filter(task => task.openCodeServer?.child?.exitCode === null)
      .map(task => ({ task, server: task.openCodeServer }));
    const servers = new Map();
    const addServer = server => {
      if (!server) return;
      const key = server.child?.pid || server.url || server;
      if (!servers.has(key)) servers.set(key, server);
    };
    runtimes.forEach(runtime => addServer(runtime.server));
    attachedOpenCodeServers.forEach(addServer);
    taskServers.forEach(item => addServer(item.server));
    let closedTerminalCount = 0;
    let canceledTaskCount = 0;
    for (const task of activeTasks) {
      // 排队中的任务不能只置 cancelRequested：runTask 启动时会重置该标记并照常执行。
      // 走 cancelTask 做终态转换，确保它不会在关闭服务后又被调度起来。
      if (task.status === 'pending') {
        try {
          const canceled = await cancelTask(task.id);
          if (canceled?.canceled) canceledTaskCount += 1;
        } catch (error) {
          logger.warn?.(`[agent-workbench] 关闭 OpenCode 服务时取消排队任务失败: ${error.message}`);
        }
        continue;
      }
      if (task.status !== 'running') continue;
      task.cancelRequested = true;
      task.updatedAt = new Date().toISOString();
      addTaskEvent(task, 'warn', '已关闭 OpenCode 服务，当前 Agent 任务已取消');
      task.openCodeRequestAbort?.abort?.();
      task.openCodeEventStream?.controller?.abort?.();
      canceledTaskCount += 1;
      emitTaskUpdate(task, 'task', true);
    }
    if (canceledTaskCount) persistTasks();
    for (const runtime of runtimes) {
      const workspaceTerminals = Array.from(terminals.values())
        .filter(terminal => terminal.runtime === runtime && terminal.status === 'running');
      for (const terminal of workspaceTerminals) {
        const endpoint = `/pty/${encodeURIComponent(terminal.id)}?directory=${encodeURIComponent(terminal.directory)}`;
        await requestOpenCodeJson(runtime.server, endpoint, { method: 'DELETE', timeoutMs: 3000 }).catch(() => false);
        terminal.socket?.close?.();
        terminal.status = 'exited';
        terminal.updatedAt = new Date().toISOString();
        closedTerminalCount += 1;
      }
      await closeWorkspaceRuntime(runtime);
    }
    const runtimeServers = new Set(runtimes.map(runtime => runtime.server));
    for (const server of servers.values()) {
      if (runtimeServers.has(server)) continue;
      await stopAttachedOpenCodeServer(server);
    }
    const messageParts = [];
    if (servers.size) messageParts.push(`已关闭 ${servers.size} 个 OpenCode 后台服务`);
    if (canceledTaskCount) messageParts.push(`已取消 ${canceledTaskCount} 个 OpenCode Agent 任务`);
    return {
      success: true,
      closedCount: servers.size,
      closedTerminalCount,
      canceledTaskCount,
      message: messageParts.join('，') || '当前没有运行中的 OpenCode 后台服务',
    };
  }

  // force 清理时保留可能仍被旧进程占用的目录：逐目录删除，跳过 excluded 任务的 zcodeTaskId。
  // shouldStop 用于删除重试期间复核任务状态：一旦有任务开始新一轮（retry/resume/create），
  // 立即停止后续删除并返回部分结果，不能继续删掉正在写入的状态目录。
  async function cleanupZcodeStateDirsExcluding(excludedTaskIds = new Set(), shouldStop = null) {
    const tasksDir = path.join(getBundledZcodeStateRoot(zcodeStateRootOptions()), 'tasks');
    const result = { removed: [], failed: [], aborted: false };
    if (!fs.existsSync(tasksDir)) return result;
    for (const entry of fs.readdirSync(tasksDir)) {
      if (excludedTaskIds.has(entry)) continue;
      if (shouldStop?.()) {
        result.aborted = true;
        break;
      }
      const full = path.join(tasksDir, entry);
      try {
        const stat = fs.statSync(full);
        if (!stat.isDirectory()) continue;
        let lastError = null;
        // 与 runtime 清理一致的 Windows 占用重试窗口（单目录最多 8s）
        const deadline = Date.now() + 8000;
        for (;;) {
          // 重试等待期间任务可能已被 retry/resume/create 重新占用：删除前先复核。
          if (shouldStop?.()) {
            result.aborted = true;
            break;
          }
          try {
            fs.rmSync(full, { recursive: true, force: true });
            lastError = fs.existsSync(full) ? new Error('目录删除失败（文件被系统临时占用）') : null;
          } catch (error) {
            lastError = error;
          }
          if (!lastError || Date.now() > deadline) break;
          await new Promise(resolve => setTimeout(resolve, 800));
        }
        if (result.aborted) break;
        if (lastError) throw lastError;
        result.removed.push(entry);
        // 删除完成后再次复核：此时新轮次可能刚刚开始，必须停止后续删除与任务重置。
        if (shouldStop?.()) {
          result.aborted = true;
          break;
        }
      } catch (error) {
        result.failed.push({ taskId: entry, error: error.message });
      }
    }
    return result;
  }

  // 手动清理 ZCode 会话状态目录（设置面板触发）：删除全部，含仍被任务记录引用的——
  // 清理后任务记录会重置 ZCode 会话标识，下一轮从全新会话开始；任务记录、输出与 Git 审计都保留
  async function clearZcodeState(options = {}) {
    const force = options?.force === true;
    // 运行/排队/压缩中的 ZCode 任务（含共享状态目录的分叉任务）正在使用 sqlite 会话库：
    // 直接删除会让运行进程写到半删除目录，必须等它们结束（force 也不绕过）
    const commandTasks = Array.from(tasks.values()).filter(task => task.sessionCommandInFlight === true);
    if (commandTasks.length) {
      throw createHttpError(
        409,
        `还有 ${commandTasks.length} 个会话正在执行 Command，请等它们结束后再清理会话状态`,
        'AGENT_SESSION_COMMAND_IN_FLIGHT',
      );
    }
    const retainedCloseTasks = Array.from(tasks.values())
      .filter(task => task.providerId === 'zcode' && isAppServerStateRetained(task));
    // 普通清理遇到关闭失败标记直接 409 并给出可执行提示；force 只清理确认无标记的目录，
    // 标记任务的目录保留，绝不删除仍可能被旧进程占用的状态目录。
    if (retainedCloseTasks.length && !force) {
      throw createHttpError(
        409,
        `还有 ${retainedCloseTasks.length} 个 ZCode app-server 未确认关闭，状态目录可能仍被旧进程占用；请确认旧进程退出或重启服务后重试，或使用 force 仅清理未标记目录`,
        'AGENT_ZCODE_STATE_RETAINED',
      );
    }
    const busyTasks = Array.from(tasks.values())
      .filter(task => task.providerId === 'zcode' && isZcodeTaskBusy(task));
    if (busyTasks.length) {
      throw createHttpError(
        409,
        `还有 ${busyTasks.length} 个 ZCode 任务正在运行、排队或压缩，请等它们结束后再清理会话状态`,
        'AGENT_ZCODE_STATE_BUSY',
      );
    }
    const protectedStateTaskIds = new Set(force
      ? retainedCloseTasks.map(task => String(task.zcodeTaskId || '')).filter(Boolean)
      : []);
    // 清理会在 Windows 文件占用重试里停留数秒：期间 retry/resume/create 可能把任务改回
    // pending/running 或重新挂上 _appServerSession。先快照状态，删除每个目录前后复核；
    // 一旦出现新一轮活动立即停止剩余删除，并且不重置该任务的会话标识/controlCommand。
    const cleanupBaseline = new Map();
    for (const task of tasks.values()) {
      cleanupBaseline.set(task.id, {
        task,
        zcodeTaskId: String(task.zcodeTaskId || ''),
        busy: task.status === 'pending' || task.status === 'running'
          || task.compacting === true || task.sessionCommandInFlight === true
          || Boolean(task._appServerSession),
      });
    }
    const taskStartedNewRound = task => {
      if (!task) return false;
      const baseline = cleanupBaseline.get(task.id);
      const busyNow = task.status === 'pending' || task.status === 'running'
        || task.compacting === true || task.sessionCommandInFlight === true
        || Boolean(task._appServerSession);
      // 新任务只有在已经开始新轮次时才需要中止；快照时就空闲/忙碌的非 ZCode 任务不影响清理。
      if (!baseline) return busyNow;
      // 任务对象被替换、状态目录键被重写都视为新一轮，不能清空新状态。
      if (baseline.task !== task) return true;
      if (baseline.zcodeTaskId && task.zcodeTaskId && baseline.zcodeTaskId !== String(task.zcodeTaskId)) return true;
      return busyNow && baseline.busy !== true;
    };
    const stoppedTasks = new Map();
    const findNewRoundTask = () => {
      let first = null;
      for (const task of tasks.values()) {
        if (!taskStartedNewRound(task)) continue;
        stoppedTasks.set(task.id, task);
        if (!first) first = task;
      }
      return first;
    };
    const result = await cleanupZcodeStateDirsExcluding(
      protectedStateTaskIds,
      () => Boolean(findNewRoundTask()),
    );
    const failedIds = new Set((Array.isArray(result.failed) ? result.failed : []).map(item => String(item?.taskId || '')));
    const removedIds = new Set((Array.isArray(result.removed) ? result.removed : []).map(item => String(item || '')));
    const zcodeTasksDir = path.join(getBundledZcodeStateRoot(zcodeStateRootOptions()), 'tasks');
    const resetTasks = [];
    for (const task of tasks.values()) {
      if (task.providerId !== 'zcode' || !task.zcodeTaskId) continue;
      // 重置前逐任务复核：已开始新一轮的任务保留会话标识/controlCommand，绝不覆盖新状态。
      if (taskStartedNewRound(task)) {
        findNewRoundTask();
        continue;
      }
      // 删除失败的目录保留会话标识，避免把仍可续接的会话误标成全新会话；
      // 目录已不存在（此前手工清理/迁移）时也应重置，否则下一次仍会尝试 --resume 失效会话。
      if (failedIds.has(task.zcodeTaskId)) continue;
      if (!removedIds.has(task.zcodeTaskId)
        && fs.existsSync(path.join(zcodeTasksDir, task.zcodeTaskId))) continue;
      task.zcodeSessionId = '';
      task.zcodeTaskId = '';
      task.zcodeGoal = null;
      task.zcodeCheckpoints = [];
      task.zcodeSessionUsage = null;
      task.contextUsage = 0;
      task.lastCompactedAt = '';
      task.zcodeStateRefreshedAt = '';
      delete task.controlCommand;
      delete task.zcodePendingFork;
      // 原上下文已删除，interrupted/timeout 任务不能再宣称“从原会话继续”
      if (task.status === 'interrupted' || task.stage === 'timeout') {
        task.status = 'error';
        task.stage = 'session_cleared';
        task.error = 'ZCode 会话状态已清理，原上下文不可恢复；请重新发送任务或新建会话';
      }
      addTaskEvent(task, 'info', 'ZCode 会话状态已清理，下一次发送将开始全新会话');
      resetTasks.push(task);
    }
    if (resetTasks.length) {
      persistTasks();
      for (const task of resetTasks) emitTaskUpdate(task, 'task', true);
    }
    const stoppedTaskList = Array.from(stoppedTasks.values());
    const finalAborted = result.aborted === true || stoppedTaskList.length > 0;
    recordWebConsoleOperation({
      action: 'agent.zcode.state_cleanup',
      result: 'success',
      details: {
        removedCount: result.removed.length,
        failedCount: result.failed.length,
        resetTaskCount: resetTasks.length,
        aborted: finalAborted,
        stoppedTaskCount: stoppedTaskList.length,
      },
    });
    const resetText = resetTasks.length ? `，${resetTasks.length} 个任务将在下一轮开始全新会话` : '';
    const protectedText = protectedStateTaskIds.size
      ? `；${protectedStateTaskIds.size} 个 app-server 未确认关闭的任务目录已保留`
      : '';
    const stoppedText = stoppedTaskList.length
      ? `；检测到 ${stoppedTaskList.length} 个会话已开始新一轮，已停止后续清理并保留其会话标识/控制命令`
      : '';
    const failedText = finalAborted && !result.failed.length
      ? '（任务开始新一轮，清理已停止）'
      : '';
    return {
      success: true,
      aborted: finalAborted,
      abortCode: finalAborted ? 'AGENT_ZCODE_STATE_BUSY' : '',
      removedCount: result.removed.length,
      removed: result.removed,
      failed: result.failed,
      resetTaskCount: resetTasks.length,
      protectedTaskCount: protectedStateTaskIds.size,
      stoppedTaskIds: stoppedTaskList.map(task => task.id),
      stoppedTaskCount: stoppedTaskList.length,
      message: result.failed.length
        ? `已清理 ${result.removed.length} 个${resetText}，${result.failed.length} 个清理失败（文件被临时占用，可稍后重试）${protectedText}${stoppedText}${failedText}`
        : (result.removed.length
          ? `已清理 ${result.removed.length} 个 ZCode 会话状态目录${resetText}${protectedText}${stoppedText}${failedText}`
          : (resetTasks.length
            ? `没有找到可清理的目录${resetText}${protectedText}${stoppedText}`
            : (protectedStateTaskIds.size
              ? `未清理任何目录${protectedText}${stoppedText}`
              : (stoppedText ? `未清理任何目录${stoppedText}` : '当前没有可清理的 ZCode 会话状态目录')))),
    };
  }

  async function listOpenCodeRuntimes() {
    const config = getConfig();
    const now = Date.now();
    const runtimes = Array.from(workspaceRuntimes.values())
      .filter(runtime => runtime.server.child.exitCode === null && runtime.server.child.signalCode == null);
    const items = await Promise.all(runtimes.map(async runtime => {
      const activeTasks = Array.from(runtime.activeTaskIds || [])
        .map(taskId => tasks.get(taskId))
        .filter(Boolean)
        .map(task => ({
          id: task.id,
          title: normalizeSingleLine(task.title || task.promptPreview || 'Agent 任务', 120),
          status: task.status || 'running',
        }));
      const runtimeTerminals = Array.from(terminals.values())
        .filter(terminal => terminal.runtime === runtime && terminal.status === 'running');
      const lastUsedAt = Math.max(0, Number(runtime.lastUsedAt || 0));
      const busy = activeTasks.length > 0 || runtimeTerminals.length > 0;
      const pid = Math.max(0, Number(runtime.server?.child?.pid || 0));
      const resource = await readProcessResource(pid);
      const previous = runtimeResourceSamples.get(pid);
      const sampleAt = Date.now();
      let cpuPercent = resource.cpuPercent;
      if (cpuPercent === null && previous && resource.cpuTimeMs >= previous.cpuTimeMs && sampleAt > previous.sampleAt) {
        const elapsedMs = sampleAt - previous.sampleAt;
        const cpuDeltaMs = resource.cpuTimeMs - previous.cpuTimeMs;
        cpuPercent = (cpuDeltaMs / elapsedMs / Math.max(1, os.cpus().length)) * 100;
      }
      if (pid) runtimeResourceSamples.set(pid, { cpuTimeMs: resource.cpuTimeMs, sampleAt });
      return {
        id: runtime.id || runtime.runtimeKey,
        pid,
        profile: normalizeSingleLine(runtime.profile || 'native', 180),
        workspace: {
          id: runtime.workspace?.id || '',
          label: runtime.workspace?.label || 'OpenCode 运行时',
          path: runtime.workspace?.path || '',
        },
        activeTaskCount: activeTasks.length,
        activeTasks,
        terminalCount: runtimeTerminals.length,
        createdAt: runtime.createdAt || '',
        lastUsedAt: lastUsedAt ? new Date(lastUsedAt).toISOString() : '',
        idleRemainingMs: busy ? null : Math.max(0, config.runtimeIdleTimeoutMs - (now - lastUsedAt)),
        closing: Boolean(runtime.closePromise),
        closeFailed: runtime.closing && !runtime.closePromise,
        memoryBytes: resource.memoryBytes,
        cpuPercent: Number.isFinite(Number(cpuPercent)) ? Math.min(1000, Math.max(0, Number(cpuPercent))) : null,
        threads: resource.threads,
      };
    }));
    const activePids = new Set(items.map(item => item.pid).filter(Boolean));
    runtimeResourceSamples.forEach((_, pid) => {
      if (!activePids.has(pid)) runtimeResourceSamples.delete(pid);
    });
    const totalRuntimeMemoryBytes = items.reduce((total, item) => total + Math.max(0, Number(item.memoryBytes || 0)), 0);
    const totalRuntimeCpuPercent = items.reduce((total, item) => total + Math.max(0, Number(item.cpuPercent || 0)), 0);
    const systemMemoryBytes = Math.max(0, Number(os.totalmem() || 0));
    const systemFreeMemoryBytes = Math.max(0, Number(os.freemem() || 0));
    return {
      success: true,
      generatedAt: new Date().toISOString(),
      limit: config.maxOpenCodeRuntimes,
      idleTimeoutMs: config.runtimeIdleTimeoutMs,
      resource: {
        totalRuntimeMemoryBytes,
        totalRuntimeCpuPercent,
        systemMemoryBytes,
        systemFreeMemoryBytes,
        systemUsedMemoryBytes: Math.max(0, systemMemoryBytes - systemFreeMemoryBytes),
        cpuCount: Math.max(1, os.cpus().length),
      },
      runtimes: items.sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt))),
    };
  }

  async function closeOpenCodeRuntime(runtimeId = '', payload = {}) {
    if (payload.confirmed !== true) {
      throw createHttpError(428, '关闭 OpenCode 运行时需要确认', 'AGENT_RUNTIME_CLOSE_CONFIRMATION_REQUIRED');
    }
    const id = String(runtimeId || '').trim();
    const runtime = Array.from(workspaceRuntimes.values())
      .find(item => (item.id || item.runtimeKey) === id);
    if (!runtime) throw createHttpError(404, 'OpenCode 运行时不存在或已经关闭', 'AGENT_RUNTIME_NOT_FOUND');
    const activeTaskCount = runtime.activeTaskIds?.size || 0;
    const terminalCount = Array.from(terminals.values())
      .filter(terminal => terminal.runtime === runtime && terminal.status === 'running').length;
    if (activeTaskCount || terminalCount || runtime.terminalReservations) {
      throw createHttpError(
        409,
        `该运行时仍有 ${activeTaskCount} 个任务和 ${terminalCount} 个终端正在使用，不能关闭`,
        'AGENT_RUNTIME_IN_USE',
      );
    }
    await closeWorkspaceRuntime(runtime);
    return { success: true, closed: true, runtimeId: id };
  }

  scheduleTaskDispatch();

  // 读取工作区内的图片文件（供回复中 Markdown 相对路径图片渲染）：
  // 仅允许图片扩展名，realpath 解析后必须落在已配置的工作区根内，防目录穿越
  function readAgentWorkspaceImage(pathValue = '') {
    const raw = String(pathValue || '').trim().replace(/^file:\/\//i, '');
    if (!raw || raw.includes('\0')) throw createHttpError(400, '图片路径无效', 'AGENT_IMAGE_PATH_INVALID');
    // 兼容客户端编码差异：容忍残留的 %5C（反斜杠）等，做一次解码与分隔符规范化后逐个尝试
    const candidates = [raw];
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded !== raw) candidates.push(decoded);
    } catch {
      // 含非法百分号序列时忽略解码候选
    }
    candidates.push(...candidates.slice().map(item => item.replace(/\\/g, '/')));
    for (const candidatePath of [...new Set(candidates)]) {
      const ext = path.extname(candidatePath).toLowerCase();
      const mime = AGENT_IMAGE_MIME_BY_EXT[ext];
      if (!mime) continue;
      for (const workspace of getAgentWorkspaceOptions(currentWorkspaceOptions())) {
        let candidate = path.resolve(workspace.path, candidatePath);
        try {
          candidate = fs.realpathSync.native(candidate);
        } catch {
          continue;
        }
        const candidateKey = getComparablePath(candidate);
        const rootKey = getComparablePath(workspace.path);
        if (candidateKey !== rootKey && !candidateKey.startsWith(`${rootKey}${path.sep}`)) continue;
        let fd = -1;
        try {
          // realpath 校验后必须用同一个 fd 完成 fstat/读取，避免检查与打开之间
          // 父目录/文件被替换成符号链接。读取量以 fstat 的 size 为上限。
          fd = fs.openSync(candidate, 'r');
          const stat = fs.fstatSync(fd);
          if (!stat.isFile()) continue;
          if (stat.size > AGENT_WORKSPACE_IMAGE_MAX_BYTES) {
            throw createHttpError(413, '图片超过 10MB，无法展示', 'AGENT_IMAGE_TOO_LARGE');
          }
          const buffer = Buffer.alloc(Number(stat.size || 0));
          let offset = 0;
          while (offset < buffer.length) {
            const bytes = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
            if (bytes <= 0) break;
            offset += bytes;
          }
          if (offset !== buffer.length) continue;
          return { buffer, mime };
        } catch (error) {
          if (error?.statusCode) throw error;
        } finally {
          if (fd >= 0) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
          }
        }
      }
    }
    throw createHttpError(404, '工作区内未找到该图片', 'AGENT_IMAGE_NOT_FOUND');
  }

  // 仅测试使用：清掉所有延迟定时器但不落盘/不关闭进程。
  // 测试删除临时目录后，防抖落盘或启动清扫定时器不能把目录重新创建出来。
  function disposeTimers() {
    clearTimeout(tasksStoreWriteTimer);
    tasksStoreWriteTimer = null;
    tasksStoreDirty = false;
    clearTimeout(dispatchTimer);
    dispatchTimer = null;
    clearTimeout(startupSweepTimer);
    startupSweepTimer = null;
    for (const task of tasks.values()) clearTaskFollowUpRetry(task);
    for (const runtime of workspaceRuntimes.values()) {
      clearWorkspaceRuntimeIdleTimer(runtime);
      clearWorkspaceRuntimeCloseRetry(runtime);
    }
    for (const timer of streamTimers.values()) clearTimeout(timer);
    streamTimers.clear();
    for (const pending of streamDeltaBuffers.values()) clearTimeout(pending.timer);
    streamDeltaBuffers.clear();
  }

  const api = {
    // buildPayload 会启动 CLI 探针并补拉 Todo：计入在途读，关闭前有界等待，
    // 且内部在每次外呼前复核维护/关闭状态。保持 async 入口语义（维护态返回 rejected promise）。
    buildPayload: async (...args) => guardRead(buildPayload)(...args),
    saveConfig: guardMutation(saveConfig),
    configureIntegrations,
    addCustomWorkspace: guardMutation(addCustomWorkspace),
    saveCustomWorkspaceProject: guardMutation(saveCustomWorkspaceProject),
    deleteCustomWorkspaceProject: guardMutation(deleteCustomWorkspaceProject),
    listWorkspaceDirectories,
    createTask: guardMutation(withSessionCreationLock(createTask)),
    batchManageTasks: guardMutation(batchManageTasks),
    readAgentWorkspaceImage,
    getTask: guardRead(getTask),
    getTaskMessages: guardRead(getTaskMessages),
    // 会话历史会访问 OpenCode 运行时，恢复/回滚失败期间继续按写操作拦截，避免半恢复状态触发上游动作
    getSessionHistory: guardMutation(getSessionHistory),
    cancelTask: guardMutation(cancelTask),
    resumeTask: guardMutation(resumeTask),
    retryTask: guardMutation(retryTask),
    replyPermission: guardMutation(replyPermission),
    replyQuestion: guardMutation(replyQuestion),
    rejectQuestion: guardMutation(rejectQuestion),
    manageTaskFollowUps: guardMutation(manageTaskFollowUps),
    buildNativePayload: guardRead(buildNativePayload),
    manageSession: guardMutation(manageSession),
    // 保持原 async 入口语义：维护/关闭态返回 rejected promise，而不是同步 throw。
    getSessionDiff: async (...args) => guardRead(getSessionDiff)(...args),
    getTaskGitState,
    getWorkspaceGitState,
    manageWorkspaceGit: guardMutation(manageWorkspaceGit),
    manageTaskGit: guardMutation(manageTaskGit),
    restoreSessionDiffFile: guardMutation(restoreSessionDiffFile),
    manageWorktree: guardMutation(manageWorktree),
    executeSessionCommand: guardMutation(executeSessionCommand),
    backgroundSession: guardMutation(backgroundSession),
    setZcodeGoal: guardMutation(setZcodeGoal),
    runZcodeCheckpointAction: guardMutation(runZcodeCheckpointAction),
    updateZcodeSessionConfig: guardMutation(updateZcodeSessionConfig),
    refreshZcodeSessionState: async (taskId, options) => (
      options?.persist === false ? guardRead(refreshZcodeSessionState) : guardMutation(refreshZcodeSessionState)
    )(taskId, options),
    listZcodeCapabilities,
    testZcodeMcpServer: guardMutation(testZcodeMcpServer),
    inspectZcodeRuntime,
    manageOpenCodeMcp: guardMutation(manageOpenCodeMcp),
    listProviderPresets,
    searchWorkspace: async (...args) => guardRead(searchWorkspace)(...args),
    createTerminal: guardMutation(createTerminal),
    sendTerminalInput: guardMutation(sendTerminalInput),
    resizeTerminal: guardMutation(resizeTerminal),
    // 关闭终端只做本地上游清理：仍需放行，否则关闭失败后无法释放终端
    closeTerminal,
    closeOpenCodeRuntimes: guardMutation(closeOpenCodeRuntimes),
    shutdownForLifecycle,
    // 供单例/运维判断实例是否仍可复用：关闭失败时 shuttingDown=true 且 shutdownFailed=true，
    // 所有入口都会返回 AGENT_WORKBENCH_SHUTDOWN_FAILED，而不是静默提供半关闭实例。
    getLifecycleState: () => ({
      shuttingDown,
      shutdownFailed,
      shutdownError,
      recoveryRequired,
      recoveryError,
      backupMaintenance,
    }),
    shutdownOpenCodeSync,
    flushPendingTaskStore,
    closeEventStreams,
    listOpenCodeRuntimes,
    closeOpenCodeRuntime: guardMutation(closeOpenCodeRuntime),
    clearZcodeState: guardMutation(clearZcodeState),
    listTerminals,
    subscribeEvents,
    listTasks: guardRead(listTasks),
    buildUsageStats,
    archiveTask: guardMutation(archiveTask),
    setTaskPinned: guardMutation(setTaskPinned),
    setTaskPriority: guardMutation(setTaskPriority),
    stopAllTasks: guardMutation(stopAllTasks),
    exportTask: guardRead(exportTask),
    importTask: guardMutation(importTask),
    restoreFromAgentBackup,
    snapshotAgentData,
    serializeTask,
    probeProvider,
    buildAgentVariantIntelligence,
    buildAgentModelBadges,
    fetchProviderModels,
    testProviderConnection,
  };
  // 仅测试通过 options.exposeInternals===true 注入内部状态机；不暴露给 HTTP 路由，
  // 避免生产调用方误用内部函数。放在不可枚举属性上，序列化/遍历 API 对象时不会带上。
  if (options.exposeInternals === true) {
    Object.defineProperty(api, '__internals', {
      enumerable: false,
      value: {
        tasks,
        enqueueTaskFollowUp,
        admitTaskFollowUp,
        scheduleTaskFollowUpFlush,
        scheduleTaskFollowUpRetry,
        clearTaskFollowUpRetry,
        recoverStaleAdmittingFollowUps,
        discardQueuedFollowUpsBeforeNewTurn,
        finalizeZcodeQueuedFollowUps,
        ensureTaskMessagesLoaded,
        materializeTaskMessages,
        readAllTaskMessages,
        removeTaskMessageLocally,
        appendSessionCommandMessages,
        limitAgentQuestionRequest,
        trimAgentQuestionOptions,
        warnAgentQuestionTruncated,
        buildForkedTaskClone,
        runSessionCommandExclusive,
        applyAppServerCloseOutcome,
        handleAppServerSessionClosed,
        isZcodeTaskSessionCurrent,
        isZcodeInspectMutation,
        isAppServerStateRetained,
        assertAppServerStateNotRetained,
        compactZcodeSession,
        runZcodeWorkbenchTask,
        runTask,
        dispatchTaskQueue,
        hasScheduledTaskDispatch: () => Boolean(dispatchTimer),
        disposeTimers,
        taskMessageStorePath,
      },
    });
  }
  return api;
}

function foldMessagesSignature(hash, value) {
  const text = String(value ?? '');
  let next = hash;
  for (let index = 0; index < text.length; index += 1) {
    next ^= text.charCodeAt(index);
    next = Math.imul(next, 16777619);
  }
  return next >>> 0;
}

function foldMessagesSignatureText(hash, value) {
  const text = String(value ?? '');
  let next = foldMessagesSignature(hash, text.length);
  const head = Math.min(text.length, AGENT_SIGNATURE_FIELD_LIMIT);
  for (let index = 0; index < head; index += 1) {
    next ^= text.charCodeAt(index);
    next = Math.imul(next, 16777619);
  }
  // 超长字段（理论上只可能是工具输出）采样尾部，避免只看长度漏掉尾部变化
  if (text.length > head) {
    for (let index = Math.max(head, text.length - AGENT_SIGNATURE_TAIL_LIMIT); index < text.length; index += 1) {
      next ^= text.charCodeAt(index);
      next = Math.imul(next, 16777619);
    }
  }
  return next >>> 0;
}

// 消息签名同时驱动 SSE 增量下发与消息分片落盘，不能只看最后一条：
// 中间消息状态变化、同长度正文替换、达到条数上限后在排队消息前插入回复（总数/末条不变）
// 都必须被识别，因此正文/思考/错误/工具输入输出按实际内容折叠而不是长度。
export function buildTaskMessagesSignature(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let hash = 2166136261;
  hash = foldMessagesSignature(hash, list.length);
  for (const message of list) {
    hash = foldMessagesSignature(hash, message?.id);
    hash = foldMessagesSignature(hash, message?.role);
    hash = foldMessagesSignature(hash, message?.status);
    hash = foldMessagesSignature(hash, message?.finishedAt || message?.updatedAt || message?.createdAt);
    hash = foldMessagesSignatureText(hash, message?.content);
    hash = foldMessagesSignatureText(hash, message?.reasoning);
    hash = foldMessagesSignatureText(hash, message?.error);
    const tools = Array.isArray(message?.tools) ? message.tools : [];
    hash = foldMessagesSignature(hash, tools.length);
    for (const tool of tools) {
      hash = foldMessagesSignature(hash, tool?.id);
      hash = foldMessagesSignature(hash, tool?.status);
      hash = foldMessagesSignatureText(hash, tool?.input);
      hash = foldMessagesSignatureText(hash, tool?.output);
    }
    hash = foldMessagesSignature(hash, Array.isArray(message?.attachments) ? message.attachments.length : 0);
  }
  return `${list.length}:${hash.toString(36)}`;
}
