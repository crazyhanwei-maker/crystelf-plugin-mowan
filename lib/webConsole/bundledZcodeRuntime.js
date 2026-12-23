// 内置 ZCode 运行时（第二个可选 Agent 后端，接口镜像 bundledOpenCodeRuntime.js）。
// 上游：zai-org/ZCode v3.14.3（定版，不追上游）；产物为 dist/zcode.cjs + provider 资产，
// 由 scripts/build-zcode-runtime.mjs 构建到 Path.data 下的运行时目录（仓库外，天然不进 git）。
//
// 与 OpenCode 运行时的两点结构性差异（调研结论，见 zcode-upstream-research.md）：
// 1. OpenCode 走 `serve` 常驻 HTTP 服务；ZCode 走一次性 `-p --output-format stream-json` 子进程。
// 2. ZCode 不支持经环境变量读 API key，key 只能写入 provider_config.json（明文）。
//    因此 key 的传递收敛为：灵晶配置 → 内存生成每任务配置文件（任务成功后删除），
//    环境变量只传文件路径；key 不进 env、不进日志、不进事件流。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import Path from '../../constants/path.js';
import { normalizeAiProtocol } from '../../modules/openai/protocolAdapter.js';
import { lookupModelContextLimit } from '../ai/modelCatalog.js';
import { resolveModelProviderId } from './modelProviderIdentity.js';
import {
  ZCODE_DEFAULT_MAX_OUTPUT_TOKENS,
  ZCODE_REASONING_LEVELS,
  buildZcodeReasoningMap,
  resolveZcodeReasoningLevel,
} from '../ai/zcodeSession.js';
import { syncZcodeSessionModelSelection } from './zcodeSessionSelection.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';

const ZCODE_VERSION = '3.14.3';
const ZCODE_PROVIDER_ID = 'crystelf-chat';
// 产物 esbuild target=node22；低于该大版本的宿主 Node 无法保证可运行
const ZCODE_NODE_MIN_MAJOR = 22;
// 单行 NDJSON 上限：超过即判定为异常输出，丢弃该行防止刷爆内存
const ZCODE_MAX_LINE_CHARS = 1024 * 1024;
// 聚合上限：最终回复文本与文件变更清单的截断阈值
const ZCODE_MAX_OUTPUT_CHARS = 64 * 1024;
const ZCODE_MAX_FILE_CHANGES = 200;
const ZCODE_MAX_STDERR_CHARS = 8 * 1024;
const ZCODE_DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

// 权限档 → CLI 参数（调研结论：headless 下 `--mode build` 的 ask 无应答面会被全拒，
// 因此"受控写入"由 edit 档承载；yolo 仅在 allowFullAccess 显式开启时可用）。
// disallowTools 在上游是注册级过滤（工具不注册、模型不可见），与权限档双重生效。
const ZCODE_PLAN_DISALLOWED_TOOLS = ['WebSearch', 'Agent', 'Task'];
const ZCODE_BUILD_DISALLOWED_TOOLS = ['Bash', 'WebFetch', 'WebSearch'];
// 无头执行没有 permission client，AskUserQuestion 一调用就报
// “No permission client configured”，提前禁用让 Agent 改用文字向用户提问。
const ZCODE_HEADLESS_DISALLOWED_TOOLS = ['AskUserQuestion'];

// 事件载荷截断阈值：工具入参/结果预览进事件流前先裁剪，防单条刷爆 QQ 消息
const ZCODE_MAX_EVENT_PREVIEW_CHARS = 2 * 1024;
// runZcodeTask 返回值里保留的事件副本上限（实时事件仍逐条回调，不受此限）
const ZCODE_MAX_RETAINED_EVENTS = 1000;

function normalizeText(value = '') {
  return String(value ?? '').trim();
}

function normalizeBaseApi(value = '') {
  return normalizeText(value).replace(/\/+$/, '');
}

// ZCode 与 OpenCode 的 anthropic baseURL 语义一致（上游 model-execution.ts 的归一化同款）：
// 请求打到 {baseURL}/v1/messages，因此 anthropic 协议的地址统一归一成以 /v1 结尾。
function buildAnthropicBase(baseUrl = '') {
  const base = normalizeBaseApi(baseUrl);
  if (!base) return base;
  if (/\/v1$/i.test(base)) return base;
  return `${base}/v1`;
}

function normalizeUserAgent(value = '') {
  return normalizeText(value).replace(/[\r\n]/g, '').slice(0, 200);
}

function normalizeModel(value = '') {
  return normalizeText(value).replace(/[^A-Za-z0-9._:/-]/g, '').slice(0, 160) || 'glm-5.3-flash';
}

// 截断到指定长度并标注，事件流/聚合输出统一走这里
function truncateText(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…[已截断 ${text.length - limit} 字符]`;
}

// 上游 error 是嵌套 cause 链：最外层通常是 "Turn execution failed"，真正的 API 报错在最深一层。
// 面向用户的错误必须取最深的 message，否则只能看到无信息量的通用文案。
function deepestErrorMessage(error, fallback = '') {
  if (error === null || error === undefined) return fallback;
  if (typeof error === 'string') return error.trim() || fallback;
  if (typeof error !== 'object') return String(error);
  let node = error;
  let message = fallback;
  const seen = new Set();
  while (node && typeof node === 'object' && !seen.has(node)) {
    seen.add(node);
    const current = typeof node.message === 'string' ? node.message.trim() : '';
    if (current) message = current;
    node = node.cause;
  }
  return message;
}

// APICallError 的 util.inspect 输出里带 responseBody（单引号包裹的原始 JSON 字符串）。
// 这是排查 403/503 最关键的信息：网关常把真实原因放在 body 里，而不是 message 里。
function decodeEscapedText(value = '') {
  return String(value)
    .replace(/\\(["'\\/bfnrt])/g, (match, char) => ({
      '"': '"', "'": "'", '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
    }[char] ?? char))
    .replace(/\\u([0-9a-fA-F]{4})/g, (match, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractResponseBodyMessage(bodyText = '') {
  try {
    const parsed = JSON.parse(String(bodyText || ''));
    const candidate = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    return typeof candidate === 'string' ? candidate.trim() : '';
  } catch {
    return '';
  }
}

function extractResponseBodyFromStderr(stderrText = '') {
  const text = String(stderrText || '');
  const single = text.match(/responseBody:\s*'([\s\S]*?)'\s*,\s*(?:\n|$|\w|\})/);
  const double = text.match(/responseBody:\s*"([\s\S]*?)"\s*,\s*(?:\n|$|\w|\})/);
  const raw = single?.[1] || double?.[1] || '';
  if (!raw.trim()) return '';
  const decoded = decodeEscapedText(raw).trim();
  try {
    return JSON.stringify(JSON.parse(decoded), null, 2);
  } catch {
    return decoded;
  }
}

function compactErrorText(value, limit = 1600) {
  const lines = String(value || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const kept = [];
  for (const line of lines) {
    if (/^at\s/.test(line)) continue;
    if (/^node:internal/.test(line)) continue;
    if (/^file:\/\//.test(line)) continue;
    if (/^Error:\s*$/.test(line)) continue;
    kept.push(line);
    if (kept.length >= 12) break;
  }
  return truncateText(kept.join('\n'), limit);
}

function collectErrorContext(error) {
  const context = {};
  let node = error;
  const seen = new Set();
  while (node && typeof node === 'object' && !seen.has(node)) {
    seen.add(node);
    const current = node.context && typeof node.context === 'object' ? node.context : {};
    for (const key of ['statusCode', 'statusMessage', 'reason', 'modelId', 'providerId', 'baseURL', 'requestId', 'errorPhase', 'exceptionKind']) {
      if (current[key] !== undefined && current[key] !== null && current[key] !== '') {
        context[key] = current[key];
      }
    }
    node = node.cause;
  }
  return context;
}

// 上游 turn.failed 常只给一句通用文案（如 "Provider authentication failed."），真正的
// 401/403/503 原因在底层错误里。协议 zcodeProtocolErrorDetailSchema 带 detail /
// underlyingErrorMessage / underlyingErrorDetail / code / attribution，这些字段 CLI 与
// app-server 两条链路都要读，否则界面只剩一句没法定位的话。
// 归一为 { message, detail, code, source, hint }：message 取最具体的一层，detail 保留原始
// 细节，hint 是给用户看的可读解释（原文是英文协议报错，直接显示等于没解释）。
export function describeZcodeProtocolError(error, fallback = '') {
  if (error === null || error === undefined) return { message: fallback, detail: '', code: '', source: '', hint: '' };
  if (typeof error !== 'object') {
    const text = String(error).trim();
    return { message: text || fallback, detail: '', code: '', source: '', hint: explainZcodeProtocolError(text) };
  }
  const message = deepestErrorMessage(error, fallback);
  const detail = [
    normalizeText(error.underlyingErrorDetail),
    normalizeText(error.detail),
  ].filter(Boolean).join('\n').trim();
  // underlyingErrorMessage 比外层 message 更接近真实原因（外层多是包装文案）
  const underlying = normalizeText(error.underlyingErrorMessage);
  const source = String(error?.attribution?.source || error?.source || '').trim();
  const effective = underlying || message;
  return {
    message: effective,
    detail,
    code: normalizeText(error.code),
    source,
    hint: explainZcodeProtocolError(effective, normalizeText(error.code)),
  };
}

// 把 ZCode 的英文协议报错翻成用户能据此行动的说明；无法识别时返回空串（保留原文）。
// 重点是 Registry 系列：续接会话的选型指向已不存在的 provider/model 时，上游只丢一句
// "Provider Registry 中不存在 Provider: custom-xxx"，用户完全不知道该做什么。
function explainZcodeProtocolError(message = '', code = '') {
  const text = String(message || '');
  const providerMatch = text.match(/Provider Registry 中不存在 Provider:\s*(\S+)/);
  if (providerMatch) {
    return `会话原先使用的服务商「${providerMatch[1]}」已不在当前配置中（可能来自旧会话或已被移除）。请在输入框的模型选择里重新选定模型后再发；本会话的历史上下文仍在，只是需要重新指定模型。`;
  }
  const modelMatch = text.match(/Provider Registry 中不存在 Model:\s*(\S+)/);
  if (modelMatch) {
    return `模型「${modelMatch[1]}」已不在当前配置中。请在输入框的模型选择里重新选定模型后再发。`;
  }
  if (/Select a model before continuing/i.test(text)) {
    return '会话没有可用的模型选型（供应商配置可能未加载完成）。请重新选择模型后重试；若反复出现，请新建会话。';
  }
  if (/Provider authentication failed|invalid api key|unauthorized/i.test(text) || /provider_not_configured/i.test(code)) {
    return '上游拒绝了 API 密钥：请检查对应服务商的 API Key 是否有效、是否已过期或额度用尽。';
  }
  if (/rate limit|429/i.test(text)) return '触发上游限流，请稍后重试。';
  if (/context.*exceed|too many tokens/i.test(text)) return '上下文超出模型窗口，请压缩会话或新建会话后重试。';
  return '';
}

// 读取本轮 ZCode 运行日志里的最后一条模型失败，补齐 HTTP 状态、模型、供应商与 request id。
// 上游 turn.failed 的 cause 链已带真实报错；日志用于在事件流缺失/被截断时兜底。
export function readZcodeFailureDiagnostics(logDir, startedAtMs) {
  try {
    if (!logDir || !fs.existsSync(logDir)) return null;
    const files = fs.readdirSync(logDir).filter(name => name.endsWith('.jsonl')).sort();
    const file = files[files.length - 1];
    if (!file) return null;
    const lines = fs.readFileSync(path.join(logDir, file), 'utf8').split(/\r?\n/).slice(-800);
    const cutoff = Number(startedAtMs) - 2000;
    let modelFailure = null;
    let turnFailure = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry = null;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const timestamp = Date.parse(entry?.timestamp || '');
      if (Number.isFinite(timestamp) && cutoff > 0 && timestamp < cutoff) continue;
      const context = entry?.context || {};
      if (entry?.event === 'model.request.failed' || entry?.event === 'model.network.failed') {
        modelFailure = {
          statusCode: Number(context.statusCode) || 0,
          statusMessage: String(context.statusMessage || ''),
          reason: String(context.reason || ''),
          modelId: String(context.modelId || ''),
          providerId: String(context.providerId || ''),
          baseURL: String(context.baseURL || ''),
          requestId: String(context.requestId || ''),
        };
      }
      if (entry?.event === 'turn.failed' && entry?.error) {
        turnFailure = {
          message: deepestErrorMessage(entry.error),
          ...collectErrorContext(entry.error),
        };
      }
    }
    const message = turnFailure?.message
      || modelFailure?.statusMessage
      || '';
    if (!message && !modelFailure?.statusCode && !turnFailure?.statusCode) return null;
    return {
      message,
      statusCode: Number(turnFailure?.statusCode || modelFailure?.statusCode) || 0,
      reason: String(turnFailure?.reason || modelFailure?.reason || ''),
      modelId: String(turnFailure?.modelId || modelFailure?.modelId || ''),
      providerId: String(turnFailure?.providerId || modelFailure?.providerId || ''),
      baseURL: String(turnFailure?.baseURL || modelFailure?.baseURL || ''),
      requestId: String(turnFailure?.requestId || modelFailure?.requestId || ''),
    };
  } catch {
    return null;
  }
}

function formatZcodeUpstreamError(diagnostics = null) {
  if (!diagnostics) return '';
  const message = compactErrorText(diagnostics.message, 900);
  const status = Number(diagnostics.statusCode) || 0;
  const headline = status > 0 ? `上游 HTTP ${status}` : '上游模型请求失败';
  const meta = [];
  if (diagnostics.modelId) meta.push(`模型 ${diagnostics.modelId}`);
  if (diagnostics.providerId) meta.push(`供应商 ${diagnostics.providerId}`);
  if (diagnostics.requestId) meta.push(`request ${diagnostics.requestId}`);
  const detail = message && !/^(model request failed\.?|turn execution failed\.?|provider authentication failed\.?|provider request failed\.?)$/i.test(message)
    ? `：${message}`
    : '';
  return `${headline}${detail}${meta.length ? `（${meta.join(' · ')}）` : ''}`;
}

// app-server 链路用：把协议错误 + 运行日志诊断合成一句能定位的上游错误。
// 事件流里的 turn.failed 常只有通用文案（"Provider authentication failed."），
// 真实的 401/403/503 原因在 underlyingErrorMessage / detail 与运行日志里。
export function formatZcodeAppServerUpstreamError(error, logDiagnostics = null) {
  const described = describeZcodeProtocolError(error);
  const diagnostics = {
    ...(logDiagnostics || {}),
    ...(described.message ? { message: described.message } : {}),
    ...(described.code && !logDiagnostics?.code ? { code: described.code } : {}),
  };
  const headline = formatZcodeUpstreamError(diagnostics);
  const extra = [described.source ? `来源 ${described.source}` : '', described.code ? `错误码 ${described.code}` : '']
    .filter(Boolean);
  const detailText = described.detail ? compactErrorText(described.detail, 1200) : '';
  if (!headline) {
    return [described.message, detailText, extra.join(' · ')].filter(Boolean).join('：');
  }
  return [headline, detailText ? `详情：${detailText}` : '', extra.length ? `（${extra.join(' · ')}）` : '']
    .filter(Boolean)
    .join(' ');
}

export function getBundledZcodeRuntimeRoot(options = {}) {
  if (options.runtimeRoot) return path.resolve(options.runtimeRoot);
  // 解析优先级：数据目录副本（便于不换插件就更新产物）→ 仓库内置副本（clone 即用，剔除调试 map）
  const dataRoot = path.join(Path.data, 'agent-cli-runtime', 'zcode');
  if (fs.existsSync(dataRoot)) return dataRoot;
  const bundledRoot = path.join(Path.root, 'resources', 'zcode-runtime');
  if (fs.existsSync(bundledRoot)) return bundledRoot;
  return dataRoot;
}

export function getBundledZcodeStateRoot(options = {}) {
  return path.resolve(options.stateRoot || path.join(Path.data, 'agent-cli-runtime', 'zcode-state'));
}

// MCP OAuth 等共享凭证放在状态根下的 shared 目录：运行状态检查和任务沙箱共用同一份
// credentials.json，但会话库、日志、附件和 personal provider 配置仍按任务隔离。
export function getBundledZcodeSharedDataRoot(options = {}) {
  if (options.sharedDataRoot) return path.resolve(String(options.sharedDataRoot));
  return path.join(getBundledZcodeStateRoot(options), 'shared');
}

// 产物完整性：zcode.cjs + manifest + builtin 供应商配置三者齐备才算可用；
// 任一缺失返回 null，由 Agent 工作台引导构建/下载（与 resolveBundledOpenCodeCommand 同构）。
export function resolveBundledZcodeCommand(options = {}) {
  const runtimeRoot = getBundledZcodeRuntimeRoot(options);
  const entry = path.join(runtimeRoot, 'runtime', 'zcode.cjs');
  const manifestPath = path.join(runtimeRoot, 'manifest.json');
  const builtinConfig = path.join(runtimeRoot, 'runtime', 'provider', 'zcode-builtin.json');
  if (!fs.existsSync(entry) || !fs.existsSync(manifestPath) || !fs.existsSync(builtinConfig)) {
    return null;
  }
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    manifest = null;
  }
  const version = normalizeText(manifest?.version) || ZCODE_VERSION;
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  const nodeSupported = Number.isFinite(nodeMajor) && nodeMajor >= ZCODE_NODE_MIN_MAJOR;
  return {
    command: entry,
    // zcode.cjs 是 CJS bundle，用宿主 Node 执行；baseArgs 为空与 OpenCode 对齐
    baseArgs: [],
    source: 'plugin-zcode-runtime',
    version,
    nodeSupported,
    nodeRequirement: `>=${ZCODE_NODE_MIN_MAJOR}`,
    builtinConfig,
  };
}

// ZCode 状态目录清理。keepStateOnSuccess 会让每个会话链保留状态目录（含 sqlite 会话库，约 0.5-2MB），
// 长期运行会累积。两种模式：
// - orphans（默认）：只删「未被任务引用」且 mtime 超过 maxAgeDays（默认 7 天）的目录——启动时自动调用
// - all：删除全部状态目录——设置面板手动触发，旧任务将无法 --resume 续接（任务记录本身不受影响）
// Windows 下新建的 sqlite 文件可能被 Defender/索引器瞬时占用，与 .env 阻断文件清理同款：3 次重试 + 间隔
export async function cleanupZcodeStateDirs(options = {}) {
  const tasksDir = path.join(getBundledZcodeStateRoot(options), 'tasks');
  const result = { removed: [], failed: [] };
  if (!fs.existsSync(tasksDir)) return result;
  const keep = options.keepTaskIds instanceof Set
    ? options.keepTaskIds
    : new Set(Array.isArray(options.keepTaskIds) ? options.keepTaskIds : []);
  // maxAgeDays 缺省 7 天；显式传 0 表示不设年龄门槛（0 是 falsy，不能用 || 兜底）
  const rawMaxAgeDays = Number(options.maxAgeDays);
  const maxAgeMs = (Number.isFinite(rawMaxAgeDays) ? Math.max(0, rawMaxAgeDays) : 7) * 86400000;
  const deleteAll = options.mode === 'all';
  const now = Date.now();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  for (const entry of fs.readdirSync(tasksDir)) {
    const full = path.join(tasksDir, entry);
    try {
      const stat = fs.statSync(full);
      if (!stat.isDirectory()) continue;
      if (!deleteAll) {
        if (keep.has(entry)) continue;
        if (now - stat.mtimeMs < maxAgeMs) continue;
      }
      let lastError = null;
      // Windows 下刚写入的 sqlite/jsonl 可能被 Defender/索引器短暂持有（delete-pending：文件不可见但阻塞父目录删除）。
      // 按截止时间重试（单目录最多 8s）；仍失败的会在下次启动自动清理时再试，手动按钮也会提示可重试
      const deadline = Date.now() + 8000;
      for (;;) {
        try {
          fs.rmSync(full, { recursive: true, force: true });
          lastError = fs.existsSync(full) ? new Error('目录删除失败（文件被系统临时占用）') : null;
        } catch (error) {
          lastError = error;
        }
        if (!lastError || Date.now() > deadline) break;
        await sleep(800);
      }
      if (lastError) throw lastError;
      result.removed.push(entry);
    } catch (error) {
      result.failed.push({ taskId: entry, error: error.message });
    }
  }
  return result;
}

// 崩溃/强杀不会执行任务 finally：启动时把仍可能残留在任务状态目录里的明文 provider_config 清掉。
// 任务启动时写 runtime-owner.json；清扫只处理 owner 缺失或进程已退出的目录，避免误删其他实例
// 正在运行任务的配置。这里只删配置文件，不删会话库/日志/附件，keepStateOnSuccess 的续接能力不受影响。
const ZCODE_TASK_OWNER_FILE = 'runtime-owner.json';

function zcodeTaskOwnerPath(stateRoot = '') {
  return path.join(String(stateRoot || ''), ZCODE_TASK_OWNER_FILE);
}

function isProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isFinite(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function writeZcodeTaskOwner(stateRoot = '') {
  const filePath = zcodeTaskOwnerPath(stateRoot);
  if (!stateRoot || !filePath) return;
  try {
    fs.writeFileSync(filePath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch {
    // owner 文件只用于启动清扫判定，写失败不影响任务
  }
}

export function clearZcodeTaskOwner(stateRoot = '') {
  const filePath = zcodeTaskOwnerPath(stateRoot);
  if (!stateRoot || !filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // 清理失败不影响任务结果
  }
}

function readZcodeTaskOwner(stateRoot = '') {
  try {
    const value = JSON.parse(fs.readFileSync(zcodeTaskOwnerPath(stateRoot), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

// 同一 stateRoot 可能被多个会话共享：分叉兄弟任务、CLI 回退沿用父任务的 zcodeTaskId，
// 或新轮次与尚未确认退出的 app-server 关闭记录重叠。finalize 删除明文 provider 配置、
// owner 标记和 .env 阻断文件之前，必须先确认该状态目录已没有其他活动会话，
// 否则迟到的清理会把「后来者」仍在使用的文件删掉。
const zcodeStateSessions = new Map();
// 由本进程创建、但仍登记为“我们的”工作区阻断文件（.env/.mcp.json）。
// 注册表按 workspace + kind 记录创建者：创建者先结束时不能删（其他会话仍在使用），
// 最后一个工作区会话结束时由 cleanupWorkspaceBlocks 统一清理。
const zcodeWorkspaceBlocks = new Map();
const ZCODE_WORKSPACE_BLOCK_FILES = Object.freeze({ env: '.env', mcp: '.mcp.json' });
let zcodeStateSessionSeq = 0;

// 注册表键归一：path.resolve 只能消掉相对路径；符号链接与 Windows 大小写差异
// 会让同一目录出现多个键，进而绕过共享清理判断与状态目录互斥。
// 只用于进程内注册表/互斥键，不改变对外返回或写入的文件路径。
export function normalizeZcodePathKey(value = '') {
  const text = normalizeText(value);
  if (!text) return '';
  const resolved = path.resolve(text);
  let current = resolved;
  const missing = [];
  for (let depth = 0; depth < 64; depth += 1) {
    let real = '';
    try {
      real = typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current);
    } catch {
      real = '';
    }
    if (real) {
      const joined = missing.length ? path.join(real, ...missing.reverse()) : real;
      return process.platform === 'win32' ? joined.toLowerCase() : joined;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    // 状态目录/任务目录在注册时可能尚未创建：对最近的已存在祖先取 realpath，
    // 再拼回缺失段，保证注册与后续查询得到同一个键。
    missing.push(path.basename(current));
    current = parent;
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveStateSessionRoot(stateRoot = '') {
  return normalizeZcodePathKey(stateRoot);
}

function workspaceBlockKey(workspaceKey, kind) {
  return `${workspaceKey}\n${kind}`;
}

// 工作区阻断文件的创建者登记：记录创建时内容哈希，清理前必须重新比对。
// 运行期间用户或写档 Agent 可能把真实配置写进 .env/.mcp.json；此时即使登记表
// 认为文件“由我们创建”，也不能删除（否则会丢失用户/Agent 新写入的内容）。
function readWorkspaceBlockHash(filePath = '') {
  if (!filePath) return '';
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * 登记本会话创建的工作区阻断文件（.env / .mcp.json）。
 * blocks 取值：true 表示本次创建（立即读取并记录当前内容哈希）；
 * 对象可传 { content } 或 { contentHash } 精确指定写入内容。
 * 工作区原有文件永远不会进入登记表；无法读取签名时不登记，避免误删。
 * 同一 workspace+kind 只保留一条登记：文件被外部删除后由后来的会话重建时，
 * 若磁盘当前内容确实等于新签名，就更新登记签名。否则最后一个会话结束时会拿
 * 旧哈希比对失败，导致新文件永久残留。
 */
export function markZcodeSessionWorkspaceBlocks(session = null, blocks = {}) {
  if (!session?.workspaceKey || session.released) return false;
  let recorded = false;
  for (const [kind, created] of Object.entries(blocks || {})) {
    const fileName = ZCODE_WORKSPACE_BLOCK_FILES[kind];
    if (!fileName || created === false || created === undefined || created === null) continue;
    let signature = '';
    if (created === true) {
      signature = readWorkspaceBlockHash(path.join(session.workspaceDir, fileName));
    } else if (typeof created === 'object') {
      signature = normalizeText(created.contentHash);
      if (!signature && (typeof created.content === 'string' || Buffer.isBuffer(created.content))) {
        signature = crypto.createHash('sha256').update(created.content).digest('hex');
      }
    }
    if (!signature) continue;
    session.workspaceBlocks = session.workspaceBlocks || {};
    session.workspaceBlocks[kind] = signature;
    const key = workspaceBlockKey(session.workspaceKey, kind);
    const existing = zcodeWorkspaceBlocks.get(key);
    if (existing) {
      if (existing.signature === signature) continue;
      // 旧登记的文件已被删除或改写：只有磁盘当前内容确实等于本次签名时才接管登记，
      // 否则（用户/其他进程写入的真实内容）保留旧登记，清理时哈希不匹配自然不会删除。
      const current = readWorkspaceBlockHash(path.join(session.workspaceDir, fileName));
      if (current !== signature) continue;
      // 接管后仍保持“同一 workspace+kind 一条登记、最后一个会话统一清理”的语义。
      existing.workspaceDir = session.workspaceDir;
      existing.signature = signature;
      existing.sessionToken = session.token;
      existing.createdAt = Date.now();
      recorded = true;
      continue;
    }
    zcodeWorkspaceBlocks.set(key, {
      workspaceDir: session.workspaceDir,
      workspaceKey: session.workspaceKey,
      kind,
      // 只有当前内容仍等于该哈希时才允许删除（避免删掉用户/Agent 改写后的真实内容）。
      signature,
      sessionToken: session.token,
      createdAt: Date.now(),
    });
    recorded = true;
  }
  return recorded;
}

// 仅在确认该工作区已没有其他活动会话时调用：只删除内容仍等于运行时创建内容的阻断文件。
// 文件被改写（哈希不一致）、无法读取或已不存在时：保留文件，仅注销登记。
function cleanupWorkspaceBlocks(workspaceKey = '') {
  if (!workspaceKey) return;
  for (const [key, record] of [...zcodeWorkspaceBlocks]) {
    if (record.workspaceKey !== workspaceKey) continue;
    const fileName = ZCODE_WORKSPACE_BLOCK_FILES[record.kind];
    zcodeWorkspaceBlocks.delete(key);
    if (!fileName || !record.workspaceDir || !record.signature) continue;
    const filePath = path.join(record.workspaceDir, fileName);
    const current = readWorkspaceBlockHash(filePath);
    // current 为空表示文件已不存在或不可读；不可读时同样保留（不删）。
    if (!current || current !== record.signature) continue;
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // 清理失败不影响任务结果；文件内容不是明文 key。
    }
  }
}

function hasOtherSessionsInWorkspaceKey(workspaceKey = '', session = null) {
  if (!workspaceKey) return false;
  for (const sessions of zcodeStateSessions.values()) {
    for (const record of sessions.values()) {
      if (session && record.token === session.token) continue;
      if (record.workspaceKey === workspaceKey) return true;
    }
  }
  return false;
}

/**
 * 注册一个正在使用 stateRoot 的会话（app-server / CLI）。返回的句柄需在会话收尾时
 * 传给 unregisterZcodeStateSession；同一 stateRoot 允许多个句柄并存。
 */
export function registerZcodeStateSession(options = {}) {
  const stateRoot = resolveStateSessionRoot(options.stateRoot);
  if (!stateRoot) return null;
  const workspaceDir = normalizeText(options.workspaceDir) ? path.resolve(options.workspaceDir) : '';
  const record = {
    token: `${normalizeText(options.kind) || 'session'}-${++zcodeStateSessionSeq}-${Date.now().toString(36)}`,
    stateRoot,
    workspaceDir,
    workspaceKey: workspaceDir ? normalizeZcodePathKey(workspaceDir) : '',
    envBlockCreated: options.envBlockCreated === true,
    kind: normalizeText(options.kind),
    createdAt: Date.now(),
    released: false,
  };
  let sessions = zcodeStateSessions.get(stateRoot);
  if (!sessions) {
    sessions = new Map();
    zcodeStateSessions.set(stateRoot, sessions);
  }
  sessions.set(record.token, record);
  const blocks = options.workspaceBlocks && typeof options.workspaceBlocks === 'object'
    ? { ...options.workspaceBlocks }
    : {};
  if (options.envBlockCreated === true) blocks.env = true;
  markZcodeSessionWorkspaceBlocks(record, blocks);
  return record;
}

export function unregisterZcodeStateSession(session = null) {
  if (!session?.stateRoot || !session?.token) return false;
  const sessions = zcodeStateSessions.get(session.stateRoot);
  if (!sessions) return false;
  session.released = true;
  const removed = sessions.delete(session.token);
  if (!sessions.size) zcodeStateSessions.delete(session.stateRoot);
  // 最后一个使用该工作区的会话结束时，清理本进程创建并登记的阻断文件。
  // 创建者先结束、后来者仍存活时这里不会删；登记记录保留到最后一个会话结束。
  if (removed && session.workspaceKey && !hasOtherSessionsInWorkspaceKey(session.workspaceKey, session)) {
    cleanupWorkspaceBlocks(session.workspaceKey);
  }
  return removed;
}

export function countZcodeStateSessions(stateRoot = '') {
  const root = resolveStateSessionRoot(stateRoot);
  return root ? (zcodeStateSessions.get(root)?.size || 0) : 0;
}

// 是否还有别的会话在使用同一 stateRoot（排除传入句柄自身）。
export function hasOtherZcodeStateSessions(stateRoot = '', session = null) {
  const root = resolveStateSessionRoot(stateRoot);
  if (!root) return false;
  const sessions = zcodeStateSessions.get(root);
  if (!sessions?.size) return false;
  for (const record of sessions.values()) {
    if (session && record.token === session.token) continue;
    return true;
  }
  return false;
}

// .env/.mcp.json 属于工作区而不是状态目录：同一工作区里另一个 stateRoot 的会话
// 仍可能依赖这些阻断文件，删除前同样要确认没有别的活动会话。
export function hasOtherZcodeSessionsInWorkspace(workspaceDir = '', session = null) {
  const workspace = normalizeText(workspaceDir);
  if (!workspace) return false;
  return hasOtherSessionsInWorkspaceKey(normalizeZcodePathKey(workspace), session);
}

export function scrubZcodeTaskProviderConfigs(options = {}) {
  const tasksDir = path.join(getBundledZcodeStateRoot(options), 'tasks');
  const result = { removed: [], failed: [] };
  if (!fs.existsSync(tasksDir)) return result;
  for (const entry of fs.readdirSync(tasksDir)) {
    const taskDir = path.join(tasksDir, entry);
    const configPath = path.join(taskDir, 'config', 'provider_config.json');
    try {
      if (!fs.existsSync(configPath)) continue;
      const owner = readZcodeTaskOwner(taskDir);
      if (isProcessAlive(owner?.pid)) continue;
      // ZCode/Windows 可能留下只读属性或短暂占用；先收紧到仅属主可读写，
      // 绝不能为了删除把明文 key 文件放宽成 0666。即使删除暂时失败，也先
      // 把内容覆盖为空；文件本身留给后续启动继续回收。
      try { fs.chmodSync(configPath, 0o600); } catch { /* 属性清理失败仍尝试删除 */ }
      let redacted = false;
      try {
        fs.writeFileSync(configPath, '{}\n', { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(configPath, 0o600); } catch { /* 内容已清空；权限收紧失败不扩大暴露 */ }
        redacted = true;
      } catch {
        // 写失败时继续尝试删除
      }
      try {
        fs.rmSync(configPath, { force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // 删除失败由下方 existsSync 判断；内容已清空时不再视为敏感残留
      }
      if (fs.existsSync(configPath)) {
        if (!redacted) throw new Error('文件仍被占用');
        // Windows delete-pending 期间目录项可能短暂存在，但内容已不是明文配置
        clearZcodeTaskOwner(taskDir);
        result.removed.push(entry);
        continue;
      }
      clearZcodeTaskOwner(taskDir);
      result.removed.push(entry);
    } catch (error) {
      result.failed.push({ taskId: entry, error: error.message });
    }
  }
  return result;
}

// 手动模型规则只写上游 personal 层 schema 明确开放的叶子（manualModelConfigSchema 白名单）。
// 字段完整性为硬约束（decode 失败会让注册表静默降级为空，报 "Select a model before continuing"）：
// - properties 必填（contextWindow 给默认值，vision 可覆盖 inputFormat.supportsImage）
// - optionSpecs.reasoningLevel 与 optionSpecs.maxOutputTokens.max 必填；
//   reasoningLevel 枚举显式声明后，defaultModelSelection.options.reasoningLevel 的校验才有依据
const ZCODE_DEFAULT_CONTEXT_WINDOW = 200000;

function buildManualModelRule(providerId, modelId, options = {}) {
  const contextWindow = Math.max(1, Math.round(Number(options.contextWindow) || ZCODE_DEFAULT_CONTEXT_WINDOW));
  const maxOutputTokens = Math.max(1, Math.round(Number(options.maxOutputTokens) || ZCODE_DEFAULT_MAX_OUTPUT_TOKENS));
  const reasoningLevels = Array.isArray(options.reasoningLevels) && options.reasoningLevels.length
    ? options.reasoningLevels
    : ZCODE_REASONING_LEVELS;
  const reasoningLevelMap = buildZcodeReasoningMap(
    options.reasoningProtocol || 'openai',
    options.reasoningLevel || 'enabled',
    maxOutputTokens,
  );
  // properties 的布尔叶子与 inputFormat 三项都是 decode 必填，缺一个整份配置就作废
  const properties = {
    contextWindow,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: false,
    inputFormat: {
      supportsImage: options.vision === true,
      supportsVideo: false,
      supportsPdf: false,
    },
  };
  return {
    providerId,
    modelId,
    config: {
      enabled: true,
      properties,
      optionSpecs: {
        reasoningLevel: {
          values: [...reasoningLevels],
          map: reasoningLevelMap,
        },
        maxOutputTokens: { max: maxOutputTokens },
      },
    },
  };
}

// 灵晶 AI 配置 → ZCode personal provider 配置（schemaVersion:1，见上游 provider-config-file-codec.ts）。
// 供应商 id 固定 crystelf-chat，与 OpenCode 运行时一致；工作台自定义供应商列表全部声明进去。
export function buildZcodeConfig(aiConfig = {}, requestedModel = '', options = {}) {
  const customApi = options.customApi?.enabled === true ? options.customApi : {};
  const apiSource = Object.keys(customApi).length ? customApi : aiConfig;
  const baseApi = normalizeBaseApi(apiSource.baseApi);
  const apiKey = normalizeText(apiSource.apiKey);
  const requestedProviderId = normalizeText(options.requestedProviderId || '').toLowerCase();
  const allModelProviders = (Array.isArray(options.modelProviders) ? options.modelProviders : [])
    .filter(item => item?.name && item?.baseApi && Array.isArray(item?.models));
  const modelProviders = allModelProviders.filter(item => item.models.length > 0);
  // 前端传的是 resolveModelProviderId() 生成的值，必须按同一套规则换算再匹配；
  // 直接拿它和 name 比对永远不相等，会导致「已切到新渠道」但 defaultModelSelection 仍回落到主供应商。
  // 选中渠道即使模型列表为空也要参与匹配：用户可能刚添加渠道/模型，任务已带着选型启动。
  const selectedCustomProvider = allModelProviders.find(item => {
    const providerName = normalizeText(item.name).toLowerCase();
    return resolveModelProviderId(item) === requestedProviderId || providerName === requestedProviderId;
  });
  if (selectedCustomProvider && !modelProviders.includes(selectedCustomProvider)) {
    modelProviders.push(selectedCustomProvider);
  }
  // 模型优先级：显式传入的模型 > 主接口配置的模型（传了就必须用，避免丢用户选择）
  const model = normalizeModel(
    requestedModel || apiSource.model || apiSource.modelType || aiConfig.modelType || aiConfig.workingModel,
  );
  if (!baseApi) {
    const error = new Error(customApi.enabled === true
      ? 'Agent 自定义 API 地址未配置，无法启动内置 ZCode'
      : 'AI 主对话 API 地址未配置，无法启动内置 ZCode');
    error.code = customApi.enabled === true ? 'AGENT_CUSTOM_API_MISSING' : 'AGENT_CHAT_API_MISSING';
    throw error;
  }
  if (!apiKey) {
    const error = new Error(customApi.enabled === true
      ? 'Agent 自定义 API 密钥未配置，无法启动内置 ZCode'
      : 'AI 主对话 API 密钥未配置，无法启动内置 ZCode');
    error.code = customApi.enabled === true ? 'AGENT_CUSTOM_API_KEY_MISSING' : 'AGENT_CHAT_API_KEY_MISSING';
    throw error;
  }

  // 接入协议跟随主对话 API；anthropic 的地址归一成以 /v1 结尾（见 buildAnthropicBase 注释）。
  // openai-responses 走 /v1/responses：GPT-5.4+ 在 /chat/completions 下不允许
  // function tools 与 reasoning_effort 并存，必须改用 Responses API。
  const protocol = normalizeAiProtocol(apiSource.apiProtocol || aiConfig.apiProtocol);
  const apiType = protocol === 'anthropic'
    ? 'anthropic-messages'
    : protocol === 'openai-responses' ? 'openai-responses' : 'openai-chat-completions';
  const apiConfig = {
    type: apiType,
    baseUrl: protocol === 'anthropic' ? buildAnthropicBase(baseApi) : baseApi,
  };
  const userAgent = normalizeUserAgent(apiSource.userAgent || aiConfig.userAgent);
  if (userAgent) apiConfig.headers = { 'User-Agent': userAgent };

  const defaultProvider = {
    providerId: ZCODE_PROVIDER_ID,
    enabled: true,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey },
      api: apiConfig,
      personalModelIds: [model],
      modelOrder: [model],
    },
  };
  const customRules = modelProviders.reduce((rules, item) => {
    const providerId = resolveModelProviderId(item);
    const providerProtocol = normalizeAiProtocol(item.apiProtocol || apiSource.apiProtocol || aiConfig.apiProtocol);
    const providerModels = item.models
      .map(entry => normalizeModel(typeof entry === 'string' ? entry : entry?.name))
      .filter(Boolean);
    // 任务已选中的模型必须进入该渠道的模型成员列表。只加 manual rule 不加
    // personalModelIds 时，ZCode 会认为 provider 存在但 model 不在 Registry。
    if (selectedCustomProvider && providerId === resolveModelProviderId(selectedCustomProvider)
      && model && !providerModels.includes(model)) {
      providerModels.push(model);
    }
    rules.push({
      providerId,
      enabled: true,
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: normalizeText(item.apiKey) },
        api: {
          type: providerProtocol === 'anthropic'
            ? 'anthropic-messages'
            : providerProtocol === 'openai-responses' ? 'openai-responses' : 'openai-chat-completions',
          baseUrl: providerProtocol === 'anthropic' ? buildAnthropicBase(item.baseApi) : normalizeBaseApi(item.baseApi),
        },
        personalModelIds: providerModels,
        modelOrder: providerModels,
      },
    });
    return rules;
  }, []);

  // 默认模型选择：任务指定自定义供应商时指向它，否则指向主供应商；
  // reasoningLevel 必填（模型声明了枚举时上游校验强制）。enabled = 不注入参数，交给模型默认策略。
  const selectionProvider = selectedCustomProvider
    ? resolveModelProviderId(selectedCustomProvider)
    : ZCODE_PROVIDER_ID;
  const reasoningLevel = resolveZcodeReasoningLevel(options.reasoningLevel);
  const reasoningLevels = ZCODE_REASONING_LEVELS.includes(reasoningLevel)
    ? [...ZCODE_REASONING_LEVELS]
    : [...ZCODE_REASONING_LEVELS, reasoningLevel];
  // 上下文窗口：显式传入 > models.dev 查表 > 固定兜底。
  // 一直用 200K 兜底会让 1M 模型在工作台显示成 200K、进度条被顶满
  const resolvedContextWindow = Math.max(1, Math.round(
    Number(options.contextWindow)
    || lookupModelContextLimit(model)
    || ZCODE_DEFAULT_CONTEXT_WINDOW,
  ));
  // 所有已声明的模型都要建规则：ZCode 的注册表只认带 metadata 的模型，
  // 只给「当前选中模型」建规则时，切到同渠道的其它模型（或续接旧会话）
  // 会因 model-not-found 丢掉 selection，最终报 "Select a model before continuing"
  const declareModelRule = (providerId, modelId, providerProtocol = protocol) => buildManualModelRule(providerId, modelId, {
    contextWindow: Math.max(1, Math.round(
      Number(options.contextWindow) || lookupModelContextLimit(modelId) || ZCODE_DEFAULT_CONTEXT_WINDOW,
    )),
    vision: options.vision,
    maxOutputTokens: options.maxOutputTokens,
    reasoningLevels,
    reasoningLevel,
    // 按协议写入真实参数：responses→reasoning.effort；chat/completions→reasoning_effort；
    // anthropic→thinking.budget_tokens；enabled=空映射（不覆盖请求体）
    reasoningProtocol: providerProtocol,
  });
  const manualRules = [];
  const seenRules = new Set();
  const pushRule = (providerId, modelId, providerProtocol) => {
    const key = `${providerId}\u0000${modelId}`;
    if (!modelId || seenRules.has(key)) return;
    seenRules.add(key);
    manualRules.push(declareModelRule(providerId, modelId, providerProtocol));
  };
  // 主供应商声明的模型 + 各自定义渠道声明的模型
  pushRule(ZCODE_PROVIDER_ID, model, protocol);
  for (const item of modelProviders) {
    const providerId = resolveModelProviderId(item);
    for (const entry of item.models) {
      const providerProtocol = normalizeAiProtocol(item.apiProtocol || apiSource.apiProtocol || aiConfig.apiProtocol);
      pushRule(providerId, normalizeModel(typeof entry === 'string' ? entry : entry?.name), providerProtocol);
    }
  }
  // 兜底：确保当前选中组合一定有规则（selectedCustomProvider 未命中时 selectionProvider 就是主供应商）
  pushRule(selectionProvider, model, selectedCustomProvider
    ? normalizeAiProtocol(selectedCustomProvider.apiProtocol || apiSource.apiProtocol || aiConfig.apiProtocol)
    : protocol);

  return {
    // 模型实际生效的上下文窗口（显式配置 > 模型表 > 默认）：运行时据此回传给工作台做占比提醒
    contextWindow: resolvedContextWindow,
    schemaVersion: 1,
    config: {
      providerOrder: [selectionProvider],
      providerConfigRules: {
        providerRules: [defaultProvider, ...customRules],
      },
      modelConfigRules: {
        // providerModelRules 为必填数组（personal 层 schema strict），无智能规则时给空数组
        providerModelRules: [],
        manualProviderModelRules: manualRules,
      },
      defaultModelSelection: {
        providerId: selectionProvider,
        modelId: model,
        options: { reasoningLevel },
      },
    },
  };
}

function createRuntimeDirectories(stateRoot) {
  const dirs = {
    state: stateRoot,
    home: path.join(stateRoot, 'home'),
    data: path.join(stateRoot, 'data'),
    storage: path.join(stateRoot, 'storage'),
    log: path.join(stateRoot, 'log'),
    config: path.join(stateRoot, 'config'),
  };
  for (const directory of Object.values(dirs)) fs.mkdirSync(directory, { recursive: true });
  return dirs;
}

// 上游不支持 XDG；状态隔离靠这组 ZCODE_* 变量（调研 §3.3 的完整清单）。
// 会话库与日志默认固定在 ~/.zcode 下，必须逐个显式重定向。
// 继承的宿主 env 会剔除 ZCODE_*/OPENCODE_* 命名空间，防止外部变量污染沙箱。
function buildHttpProxyEnv(proxy = '') {
  const value = String(proxy || '').trim();
  if (!value || !/^https?:\/\/[^\s]+$/i.test(value)) return {};
  return {
    // ZCode 的模型请求只读 ZCODE_HTTP_PROXY；标准变量供工具子进程使用
    ZCODE_HTTP_PROXY: value,
    HTTP_PROXY: value,
    HTTPS_PROXY: value,
    http_proxy: value,
    https_proxy: value,
  };
}

export function buildBundledZcodeEnvironment(options = {}) {
  const runtimeRoot = getBundledZcodeRuntimeRoot(options);
  const resolved = resolveBundledZcodeCommand({ ...options, runtimeRoot });
  if (!resolved) {
    const error = new Error('内置 ZCode 运行时缺失或不完整，请先在控制台构建运行时');
    error.code = 'AGENT_ZCODE_RUNTIME_MISSING';
    throw error;
  }
  if (resolved.nodeSupported === false) {
    const error = new Error(`宿主 Node 版本过低（${process.versions.node}），内置 ZCode 要求 Node ${resolved.nodeRequirement}`);
    error.code = 'AGENT_ZCODE_NODE_UNSUPPORTED';
    throw error;
  }
  // per-task 配置目录：personal 配置内含明文 key，任务成功后由 runZcodeTask 删除
  const taskId = normalizeText(options.taskId) || createBundledZcodeTaskId();
  const stateRoot = path.join(getBundledZcodeStateRoot(options), 'tasks', taskId);
  const dirs = createRuntimeDirectories(stateRoot);
  const sharedDataRoot = getBundledZcodeSharedDataRoot(options);
  fs.mkdirSync(sharedDataRoot, { recursive: true });
  const config = buildZcodeConfig(options.aiConfig, options.model, {
    customApi: options.customApi,
    requestedProviderId: options.requestedProviderId,
    modelProviders: options.modelProviders,
    allowNetwork: options.allowNetwork === true,
    contextWindow: options.contextWindow,
    vision: options.vision,
    maxOutputTokens: options.maxOutputTokens,
    reasoningLevel: options.reasoningLevel,
  });
  const personalConfigPath = path.join(dirs.config, 'provider_config.json');
  // 写盘配置必须严格保持上游 schema（顶层多一个键就可能让解码静默降级）：contextWindow 只做返回值，不落盘
  const { contextWindow: _contextWindowForReturn, ...personalConfig } = config;
  fs.writeFileSync(personalConfigPath, `${JSON.stringify(personalConfig, null, 2)}\n`, { mode: 0o600 });
  // mode 只在创建时生效；已有文件可能沿袭之前的宽松权限，必须显式收紧。
  try {
    fs.chmodSync(personalConfigPath, 0o600);
  } catch (error) {
    try { fs.rmSync(personalConfigPath, { force: true }); } catch { /* best-effort secret cleanup */ }
    const failure = new Error(`无法收紧 ZCode 凭据文件权限，已删除该文件：${error.message}`);
    failure.code = 'AGENT_ZCODE_SECRET_PERMISSION';
    failure.cause = error;
    throw failure;
  }
  // 用户级自定义指令：写入运行时 HOME 的 ~/.zcode/AGENTS.md（上游项目记忆文件，零工作区污染）
  const instructions = String(options.zcodeInstructions || '').trim();
  if (instructions) {
    const agentsDir = path.join(dirs.home, '.zcode');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'AGENTS.md'), `${instructions}\n`, 'utf8');
  }
  const baseEnv = options.env || process.env;
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith('ZCODE_') || key.startsWith('OPENCODE_')) continue;
    env[key] = value;
  }
  env.HOME = dirs.home;
  env.USERPROFILE = dirs.home;
  // 共享 credentials.json（MCP OAuth/ZCode 登录），其余状态仍写入隔离目录
  env.ZCODE_DATA_BASE_DIR = sharedDataRoot;
  env.ZCODE_STORAGE_DIR = dirs.storage;
  env.ZCODE_SESSION_DB_PATH = path.join(stateRoot, 'zcode-sessions.sqlite');
  env.ZCODE_LOG_DIR = dirs.log;
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = resolved.builtinConfig;
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personalConfigPath;
  env.ZCODE_RUNTIME_ENV = 'production';
  Object.assign(env, buildHttpProxyEnv(options.httpProxy));
  // 随包搜索二进制（可选）：rg 缺失只影响搜索类工具，不阻断 -p 主链路
  const rgBinary = path.join(runtimeRoot, 'tools', process.platform === 'win32' ? 'rg.exe' : 'rg');
  if (fs.existsSync(rgBinary)) env.ZCODE_RG_BINARY = rgBinary;
  // 配置和环境全部就绪后再写 owner：初始化中途失败不会留下“存活进程持有”的假标记
  writeZcodeTaskOwner(stateRoot);
  return {
    runtimeRoot,
    stateRoot,
    dirs,
    config,
    env,
    taskId,
    personalConfigPath,
    builtinConfigPath: resolved.builtinConfig,
    runtime: resolved,
  };
}

export function createBundledZcodeTaskId() {
  return `zcode-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

// 能力探测（skills/commands）只需要运行时沙箱 env，不需要模型/provider 配置；
// 单独建一个临时 HOME，避免把真实用户 ~/.zcode 或宿主 ZCODE_* 变量带进列表。
export function buildBundledZcodeCapabilityEnvironment(options = {}) {
  const runtimeRoot = getBundledZcodeRuntimeRoot(options);
  const resolved = resolveBundledZcodeCommand({ ...options, runtimeRoot });
  if (!resolved) {
    const error = new Error('内置 ZCode 运行时缺失或不完整，请先在控制台构建运行时');
    error.code = 'AGENT_ZCODE_RUNTIME_MISSING';
    throw error;
  }
  if (resolved.nodeSupported === false) {
    const error = new Error(`宿主 Node 版本过低（${process.versions.node}），内置 ZCode 要求 Node ${resolved.nodeRequirement}`);
    error.code = 'AGENT_ZCODE_NODE_UNSUPPORTED';
    throw error;
  }
  const stateRoot = options.stateRoot
    ? path.resolve(String(options.stateRoot))
    : path.join(getBundledZcodeStateRoot(options), 'capabilities', `probe-${crypto.randomBytes(6).toString('hex')}`);
  const dirs = createRuntimeDirectories(stateRoot);
  const sharedDataRoot = getBundledZcodeSharedDataRoot(options);
  fs.mkdirSync(sharedDataRoot, { recursive: true });
  const baseEnv = options.env || process.env;
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith('ZCODE_') || key.startsWith('OPENCODE_')) continue;
    env[key] = value;
  }
  env.HOME = dirs.home;
  env.USERPROFILE = dirs.home;
  // 共享 credentials.json（MCP OAuth/ZCode 登录），其余状态仍写入隔离目录
  env.ZCODE_DATA_BASE_DIR = sharedDataRoot;
  env.ZCODE_STORAGE_DIR = dirs.storage;
  env.ZCODE_SESSION_DB_PATH = path.join(stateRoot, 'zcode-sessions.sqlite');
  env.ZCODE_LOG_DIR = dirs.log;
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = resolved.builtinConfig;
  env.ZCODE_RUNTIME_ENV = 'production';
  Object.assign(env, buildHttpProxyEnv(options.httpProxy));
  const rgBinary = path.join(runtimeRoot, 'tools', process.platform === 'win32' ? 'rg.exe' : 'rg');
  if (fs.existsSync(rgBinary)) env.ZCODE_RG_BINARY = rgBinary;
  return {
    runtimeRoot,
    runtime: resolved,
    stateRoot,
    dirs,
    env,
    cleanup: options.keepState === true
      ? () => {}
      : () => {
        try {
          fs.rmSync(stateRoot, { recursive: true, force: true });
        } catch {
          // 临时目录清理失败不影响列表结果
        }
      },
  };
}

function mergeRuntimeOwnerEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  // 先移除宿主环境携带的旧 owner 标记，再写入当前进程身份。
  delete env.CRYSTELF_RUNTIME_OWNER_PID;
  delete env.CRYSTELF_RUNTIME_OWNER_STARTED_AT;
  return { ...env, ...buildRuntimeOwnerEnv() };
}

function runZcodeCliCapture(runtime, args = [], options = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;
    let child = null;
    const finish = payload => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (child) liveZcodeCaptureChildren.delete(child);
      resolve(payload);
    };
    child = spawn(process.execPath, [runtime.command, ...args], {
      cwd: options.cwd,
      env: mergeRuntimeOwnerEnv(options.env),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    // 探测进程同样登记：宿主退出时由退出钩子终止，避免短命进程变孤儿。
    liveZcodeCaptureChildren.add(child);
    trackZcodeChildForGroupCleanup(child);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (stdout.length < 500_000) stdout += String(chunk);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 50_000) stderr += String(chunk);
    });
    child.once('error', error => finish({ code: -1, stdout, stderr, error: error.message, timedOut }));
    child.once('close', code => finish({ code: code ?? -1, stdout, stderr, timedOut }));
    timer = setTimeout(async () => {
      timedOut = true;
      await killZcodeProcessTree(child).catch(() => {});
    }, Math.max(3000, Number(options.timeoutMs) || 20000));
  });
}

// 列出工作区可见的 ZCode skills 与自定义命令；skills/commands 子命令不调用模型。
export async function listBundledZcodeCapabilities(options = {}) {
  const workspaceDir = path.resolve(String(options.workspaceDir || ''));
  if (!workspaceDir || !fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) {
    const error = new Error(`工作目录不存在或不是目录：${workspaceDir}`);
    error.code = 'AGENT_ZCODE_WORKSPACE_INVALID';
    throw error;
  }
  const envInfo = buildBundledZcodeCapabilityEnvironment(options);
  // 能力探测是短生命周期的只读工作区会话：登记后，最后一个任务收尾不会删除探测
  // 仍在使用的 .env/.mcp.json（CLI 会从 --cwd 向上查找 .env）。只登记探测自己的
  // 临时 stateRoot，结束后立即注销，绝不能登记任务 stateRoot，否则任务收尾会因
  // “仍有活动会话”永久保留 provider_config/owner。
  let probeSession = null;
  try {
    probeSession = registerZcodeStateSession({
      stateRoot: envInfo.stateRoot,
      workspaceDir,
      kind: 'capability-probe',
    });
  } catch {
    // 注册失败只失去跨会话阻断保护，不能影响能力列表本身。
    probeSession = null;
  }
  // 两个子命令串行执行，允许其中一个失败时仍返回另一部分结果。
  // 单个探测默认 10 秒、总预算 25 秒，避免面板请求挂到 40 秒以上。
  const totalTimeoutMs = Math.max(5000, Math.min(120000, Number(options.totalTimeoutMs) || 25000));
  const perProbeTimeoutMs = Math.max(3000, Math.min(20000, Number(options.timeoutMs) || 10000));
  const deadline = Date.now() + totalTimeoutMs;
  const run = async args => {
    const remaining = deadline - Date.now();
    if (remaining < 3000) {
      return { code: -1, stdout: '', stderr: '能力探测总超时，已跳过剩余命令', timedOut: true, skipped: true };
    }
    return runZcodeCliCapture(envInfo.runtime, args, {
      cwd: workspaceDir,
      env: envInfo.env,
      timeoutMs: Math.min(perProbeTimeoutMs, remaining),
    });
  };
  const parseProbe = (result, label) => {
    if (result.skipped) throw new Error(`${label} 未执行：能力探测总超时`);
    if (result.timedOut) throw new Error(`${label} 超时`);
    if (result.code !== 0) {
      throw new Error(`${label} 失败：${truncateText(result.stderr || result.stdout || '未知错误', 800)}`);
    }
    try {
      return JSON.parse(result.stdout || '{}');
    } catch {
      throw new Error(`${label} 返回非 JSON：${truncateText(result.stdout || result.stderr, 800)}`);
    }
  };
  try {
    // 两个探测共用同一临时 HOME/会话库，串行执行避免 SQLite 初始化抢锁
    const failed = { skills: false, commands: false };
    const diagnostics = [];
    let skillsDoc = {};
    let commandsDoc = {};
    try {
      skillsDoc = parseProbe(await run(['skills', 'list', '--json', '--cwd', workspaceDir]), 'skills list');
    } catch (error) {
      failed.skills = true;
      diagnostics.push({
        code: 'skills_list_failed',
        message: normalizeText(error?.message, 800),
        severity: 'error',
        path: workspaceDir,
      });
    }
    try {
      commandsDoc = parseProbe(await run(['commands', 'list', '--json', '--cwd', workspaceDir]), 'commands list');
    } catch (error) {
      failed.commands = true;
      diagnostics.push({
        code: 'commands_list_failed',
        message: normalizeText(error?.message, 800),
        severity: 'error',
        path: workspaceDir,
      });
    }
    const skills = (Array.isArray(skillsDoc.skills) ? skillsDoc.skills : [])
      .map(item => ({
        name: normalizeText(item?.name).slice(0, 120),
        qualifiedName: normalizeText(item?.qualifiedName).slice(0, 160),
        description: normalizeText(item?.description).slice(0, 1000),
        whenToUse: normalizeText(item?.whenToUse).slice(0, 1000),
        scope: normalizeText(item?.scope).slice(0, 80),
        source: normalizeText(item?.source).slice(0, 80),
        pluginName: normalizeText(item?.pluginName).slice(0, 120),
        path: normalizeText(item?.path).slice(0, 800),
      }))
      .filter(item => item.name)
      .slice(0, 200);
    const commands = (Array.isArray(commandsDoc.commands) ? commandsDoc.commands : [])
      .map(item => ({
        name: normalizeText(item?.name).slice(0, 120),
        description: normalizeText(item?.description).slice(0, 1000),
        argumentHint: normalizeText(item?.argumentHint).slice(0, 300),
        scope: normalizeText(item?.scope).slice(0, 80),
        source: normalizeText(item?.source).slice(0, 80),
        skills: Array.isArray(item?.skills) ? item.skills.map(value => normalizeText(value)).filter(Boolean).slice(0, 20) : [],
        disableNonInteractive: item?.disableNonInteractive === true,
        path: normalizeText(item?.path).slice(0, 800),
      }))
      .filter(item => item.name)
      .slice(0, 200);
    const cliDiagnostics = [...(Array.isArray(skillsDoc.diagnostics) ? skillsDoc.diagnostics : []), ...(Array.isArray(commandsDoc.diagnostics) ? commandsDoc.diagnostics : [])]
      .slice(0, 30)
      .map(item => ({
        code: normalizeText(item?.code).slice(0, 120),
        message: normalizeText(item?.message).slice(0, 500),
        severity: normalizeText(item?.severity).slice(0, 40),
        path: normalizeText(item?.path).slice(0, 800),
      }));
    return {
      workspace: workspaceDir,
      skills,
      commands,
      diagnostics: [...diagnostics, ...cliDiagnostics].slice(0, 32),
      // partial=true 表示至少一个子命令失败：技能/命令列表仍可用，但可能不完整
      partial: failed.skills || failed.commands,
      failed,
      totalSkills: Number(skillsDoc.totalDiscovered) || skills.length,
      totalCommands: Number(commandsDoc.totalDiscovered) || commands.length,
    };
  } finally {
    unregisterZcodeStateSession(probeSession);
    envInfo.cleanup();
  }
}

// 把任务附件（data URL）落盘成 CLI 可读的图片文件：ZCode 的 -p 只认文本，
// 图片必须通过 --attach <path> 传入，模型才能在 prompt 里看到图。
// 只处理 CLI 明确支持的图片类型；PDF/视频在模型规则里未声明支持，传了也会被丢弃。
const ZCODE_ATTACHMENT_MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export function materializeZcodeAttachments(attachments = [], stateRoot = '') {
  const list = Array.isArray(attachments) ? attachments.slice(0, 5) : [];
  if (!list.length || !stateRoot) return [];
  const dir = path.join(stateRoot, 'attachments');
  const written = [];
  const usedNames = new Set();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return [];
  }
  list.forEach((item, index) => {
    const mime = String(item?.mime || '').toLowerCase().split(';')[0].trim();
    if (!ZCODE_ATTACHMENT_MIME_EXT[mime]) return;
    const match = String(item?.url || '').match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) return;
    let buffer;
    try {
      buffer = Buffer.from(match[2], 'base64');
    } catch {
      return;
    }
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) return;
    const rawName = path.basename(String(item?.name || `attachment-${index + 1}`))
      .replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')
      .slice(0, 60) || `attachment-${index + 1}`;
    const ext = path.extname(rawName).toLowerCase();
    const name = ext ? rawName : `${rawName}${ZCODE_ATTACHMENT_MIME_EXT[mime]}`;
    // 同名附件加序号后缀，避免互相覆盖
    const nameExt = path.extname(name);
    const baseName = nameExt ? name.slice(0, name.length - nameExt.length) : name;
    let finalName = name;
    let suffix = 1;
    while (usedNames.has(finalName.toLowerCase())) {
      finalName = `${baseName}-${suffix}${nameExt}`;
      suffix += 1;
    }
    usedNames.add(finalName.toLowerCase());
    const filePath = path.join(dir, finalName);
    try {
      fs.writeFileSync(filePath, buffer);
      written.push(filePath);
    } catch {
      // 单个附件写入失败不影响其余附件
    }
  });
  return written;
}

// 进程组组长退出后，同组子进程（MCP/工具进程）仍可能存活。POSIX 的进程组 ID
// 等于组长 PID，只有在组长刚退出的短窗口内才能安全地向 -pid 发信号：
// 超过窗口后该 PID/进程组 ID 可能已被系统复用，信号会误伤无关进程。
// Windows 无法按进程组发信号，组长退出后再 taskkill /PID 同样有 PID 复用风险，
// 因此明确不做，只依赖组长存活时的 /T 进程树终止（见文档「已知限制」）。
const ZCODE_GROUP_CLEANUP_WINDOW_MS = 10000;

function markZcodeChildExited(child) {
  if (!child || child.zcodeExitedAt) return;
  child.zcodeExitedAt = Date.now();
}

// 在 spawn 后立即调用：记录组长退出时间，供退出钩子判断是否仍在安全窗口内。
function trackZcodeChildForGroupCleanup(child) {
  if (!child || typeof child.once !== 'function') return child;
  try {
    child.once('exit', () => markZcodeChildExited(child));
  } catch {
    // 记录失败只会让退出后的组清理更保守（跳过），不影响任务。
  }
  return child;
}

function canSignalZcodeGroupAfterExit(child) {
  const exitedAt = Number(child?.zcodeExitedAt);
  return Number.isFinite(exitedAt) && exitedAt > 0 && Date.now() - exitedAt <= ZCODE_GROUP_CLEANUP_WINDOW_MS;
}

// 强杀子进程树：Windows 用 taskkill /T（含 detached 孙进程），Linux 用进程组信号（spawn detached）。
// 上游对 SIGTERM/SIGKILL 的收尾是安全的：文件写入原子化、SQLite WAL 随进程死亡释放锁。
function killZcodeProcessTree(child) {
  return new Promise(resolve => {
    if (!child) {
      resolve(null);
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      // 组长已退出：POSIX 仍在刚退出窗口内尝试组信号，清理残留的同组子进程；
      // Windows 不复用 PID 做 taskkill（风险高于收益，见常量注释）。
      if (process.platform !== 'win32' && canSignalZcodeGroupAfterExit(child)) {
        const pid = Number(child.pid);
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* 进程组已不存在则忽略 */ }
        }
      }
      resolve(child.exitCode ?? null);
      return;
    }
    let settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      resolve(code);
    };
    const guardTimer = setTimeout(() => finish(null), 5000);
    try {
      child.once('exit', code => finish(code));
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.once('exit', () => finish(null));
        killer.once('error', () => finish(null));
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // 进程组已不存在则忽略
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程已退出则忽略
      }
    } catch {
      finish(null);
    }
  });
}

// 宿主进程退出钩子只能同步执行：POSIX 对 detached 进程组发 SIGKILL，
// Windows 用 spawnSync(taskkill /T /F) 终止整棵进程树，避免 CLI 任务变孤儿。
// 导出供隔离检查脚本验证退出钩子的同步终止行为。
export function terminateZcodeCliTaskSync(child) {
  if (!child || !child.pid) return;
  const pid = Number(child.pid);
  const alreadyGone = child.exitCode !== null || child.signalCode !== null;
  if (alreadyGone) {
    // 组长已退出：POSIX 仅在刚退出窗口内对进程组补发 SIGKILL，清理同组 MCP/工具子进程；
    // Windows 的 taskkill 按 PID 查找进程树，PID 复用后可能误杀，明确不做。
    if (process.platform !== 'win32'
      && Number.isInteger(pid) && pid > 0
      && canSignalZcodeGroupAfterExit(child)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* 进程组可能已退出 */ }
    }
    return;
  }
  try {
    if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5000,
        });
      } catch {
        // 回退 child.kill
      }
    } else if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* 进程组可能已退出 */ }
    }
  } finally {
    try { child.kill('SIGKILL'); } catch { /* 进程已退出则忽略 */ }
  }
}

function mapPermissionMode(permissionMode, options = {}) {
  const mode = normalizeText(permissionMode).toLowerCase() || 'plan';
  if (mode === 'plan') {
    return {
      cliMode: 'plan',
      disallowedTools: options.allowNetwork === true
        ? [...ZCODE_HEADLESS_DISALLOWED_TOOLS, ...ZCODE_PLAN_DISALLOWED_TOOLS]
        : [...ZCODE_HEADLESS_DISALLOWED_TOOLS, ...ZCODE_PLAN_DISALLOWED_TOOLS, 'WebFetch'],
    };
  }
  if (mode === 'build') {
    return { cliMode: 'edit', disallowedTools: [...ZCODE_HEADLESS_DISALLOWED_TOOLS, ...ZCODE_BUILD_DISALLOWED_TOOLS] };
  }
  if (mode === 'full') {
    if (options.allowFullAccess !== true) {
      const error = new Error('ZCode 完全权限档未在控制台显式开启，拒绝启动');
      error.code = 'AGENT_ZCODE_FULL_ACCESS_DISABLED';
      throw error;
    }
    return { cliMode: 'yolo', disallowedTools: [...ZCODE_HEADLESS_DISALLOWED_TOOLS] };
  }
  const error = new Error(`不支持的 ZCode 权限档：${mode}（支持 plan/build/full）`);
  error.code = 'AGENT_ZCODE_PERMISSION_MODE_INVALID';
  throw error;
}

// 并发上限 1：运行时模块自身兜底（工作台侧另有任务队列），并发第二个任务直接拒绝
const activeZcodeTasks = new Map();
// 能力探测（skills/commands list）等短命 capture 子进程：不在 activeZcodeTasks 里，
// 但同样可能在宿主退出时残留，退出钩子一并终止（POSIX 进程组 / Windows 进程树）。
const liveZcodeCaptureChildren = new Set();

// 宿主退出时终止所有仍在运行的 CLI 任务与能力探测进程，避免残留孤儿。
if (typeof process.once === 'function') {
  process.once('exit', () => {
    for (const task of activeZcodeTasks.values()) {
      try {
        terminateZcodeCliTaskSync(task.child);
      } catch {
        // Best effort at process exit.
      }
    }
    for (const child of liveZcodeCaptureChildren) {
      try {
        terminateZcodeCliTaskSync(child);
      } catch {
        // Best effort at process exit.
      }
    }
    liveZcodeCaptureChildren.clear();
  });
}

function assertWorkspaceDir(workspaceDir) {
  const workspace = normalizeText(workspaceDir);
  if (!path.isAbsolute(workspace)) {
    const error = new Error('workspaceDir 必须是绝对路径');
    error.code = 'AGENT_ZCODE_WORKSPACE_INVALID';
    throw error;
  }
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    const error = new Error(`workspaceDir 不存在或不是目录：${workspace}`);
    error.code = 'AGENT_ZCODE_WORKSPACE_INVALID';
    throw error;
  }
  return path.resolve(workspace);
}

// 上游 CLI 会从 --cwd 逐级向上查找 .env（override:false）。工作区预置空 .env 阻断向上查找，
// 防止任务读到 Yunzai 根目录等上层配置；工作区已有 .env 时不动（查找本就会停在那里）。
// 内容固定：构建阶段失败兜底清理时据此确认文件仍是运行时创建的内容（被改写则保留）。
const ZCODE_WORKSPACE_ENV_BLOCK_CONTENT = '# crystelf zcode runtime: 阻断 CLI 向上查找 .env\n';
export function ensureWorkspaceEnvBlock(workspaceDir) {
  const envFile = path.join(workspaceDir, '.env');
  if (fs.existsSync(envFile)) return false;
  fs.writeFileSync(envFile, ZCODE_WORKSPACE_ENV_BLOCK_CONTENT, 'utf8');
  return true;
}

// MCP 服务器配置解析：接受 { mcpServers: {...} } 或裸 { 名称: {...} } 形态，空/非法返回 null
export function parseZcodeMcpServers(raw = '') {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const servers = parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object'
      ? parsed.mcpServers
      : parsed;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers) || !Object.keys(servers).length) return null;
    return { mcpServers: servers };
  } catch {
    return null;
  }
}

// 项目级 MCP 服务器：工作区无 .mcp.json 时写入（不覆盖用户已有文件）。
// 创建时返回 { contentHash }，供注册表登记与构建失败兜底清理比对（被改写时不删除）。
function ensureWorkspaceMcpConfig(workspaceDir, zcodeMcpServers) {
  const servers = parseZcodeMcpServers(zcodeMcpServers);
  if (!servers) return false;
  const mcpFile = path.join(workspaceDir, '.mcp.json');
  if (fs.existsSync(mcpFile)) return false;
  const content = `${JSON.stringify(servers, null, 2)}\n`;
  fs.writeFileSync(mcpFile, content, 'utf8');
  return { contentHash: crypto.createHash('sha256').update(content).digest('hex') };
}

function resolveWorkspacePath(workspaceDir, value) {
  const raw = normalizeText(value);
  if (!raw) return '';
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceDir, raw);
}

// stream-json 单行 → onEvent 事件；返回值用于内部聚合（sessionId/filesChanged/文本）
function mapStreamEvent(line, workspaceDir) {
  let event = null;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (!event || typeof event !== 'object') return null;
  const type = event.type;
  if (type === 'result') return { kind: 'result', event };
  if (type === 'session.created') {
    return { kind: 'sessionId', sessionId: String(event.sessionId || '') };
  }
  if (type === 'model.streaming') {
    const payload = event.payload || {};
    // 上游用 text_start / text_end 划分正文段：一轮任务里会有多段（段间夹工具调用），
    // 只透传 text_delta 会把所有段拼成一整坨，前端无法按段折叠
    if (payload.kind === 'text_start') {
      return { kind: 'emit', event: { type: 'text_start' } };
    }
    if (payload.kind === 'text_end') {
      return { kind: 'emit', event: { type: 'text_end' } };
    }
    if (payload.kind === 'text_delta' && payload.delta) {
      return { kind: 'emit', event: { type: 'text', text: truncateText(payload.delta, ZCODE_MAX_EVENT_PREVIEW_CHARS) } };
    }
    if (payload.kind === 'reasoning_delta' && payload.delta) {
      return { kind: 'emit', event: { type: 'reasoning', text: truncateText(payload.delta, ZCODE_MAX_EVENT_PREVIEW_CHARS) } };
    }
    if (payload.kind === 'reasoning_end') {
      return { kind: 'emit', event: { type: 'reasoning_end' } };
    }
    return null;
  }
  if (type === 'tool.updated') {
    const payload = event.payload || {};
    const toolName = String(payload.toolName || '');
    if (payload.kind === 'scheduled') {
      const input = payload.input && typeof payload.input === 'object' ? payload.input : {};
      if (toolName === 'TodoWrite' && Array.isArray(input.todos)) {
        return { kind: 'todo', todos: input.todos };
      }
      if (toolName === 'Write' || toolName === 'Edit') {
        const file = resolveWorkspacePath(workspaceDir, input.file_path || input.path);
        return { kind: 'fileChange', file, emit: { type: 'file_edit', file, toolName } };
      }
      if (toolName === 'Bash') {
        return { kind: 'emit', event: { type: 'command_exec', command: truncateText(input.command, ZCODE_MAX_EVENT_PREVIEW_CHARS) } };
      }
      return {
        kind: 'emit',
        event: { type: 'tool_call', toolName, input: truncateText(JSON.stringify(input), ZCODE_MAX_EVENT_PREVIEW_CHARS) },
      };
    }
    if (payload.kind === 'result' || payload.kind === 'error') {
      const summary = payload.kind === 'error' ? payload.error : payload.result;
      return {
        kind: 'emit',
        event: {
          type: 'tool_result',
          toolName,
          ok: payload.kind !== 'error',
          summary: truncateText(typeof summary === 'string' ? summary : JSON.stringify(summary), ZCODE_MAX_EVENT_PREVIEW_CHARS),
        },
      };
    }
    return null;
  }
  if (type === 'permission.requested') {
    const payload = event.payload || {};
    return {
      kind: 'emit',
      event: { type: 'permission_request', toolName: payload.toolName, reason: truncateText(payload.reason, ZCODE_MAX_EVENT_PREVIEW_CHARS) },
    };
  }
  // 工作区检查点：文件写入成功时上游为每个检查点发一条事件，控制台据此提供 /rewind 与 /fork 的候选列表
  if (type === 'checkpoint.created') {
    const payload = event.payload || {};
    const checkpointId = String(payload.checkpointId || '');
    if (!checkpointId) return null;
    return {
      kind: 'checkpoint',
      checkpoint: {
        id: checkpointId,
        scope: String(payload.scope || ''),
        fileCount: Math.max(0, Number(payload.fileCount) || 0),
        messageId: String(payload.messageId || ''),
        targetMessageId: String(payload.targetMessageId || ''),
        createdAt: Number(event.timestamp) || Date.now(),
      },
    };
  }
  if (type === 'rewind.triggered') {
    const payload = event.payload || {};
    return {
      kind: 'rewind',
      rewind: {
        rewindId: String(payload.rewindId || ''),
        scope: String(payload.scope || ''),
        strategy: String(payload.strategy || ''),
        targetCheckpointId: String(payload.targetCheckpointId || ''),
        targetMessageId: String(payload.targetMessageId || ''),
        reason: String(payload.reason || ''),
        createdAt: Number(event.timestamp) || Date.now(),
      },
    };
  }
  // session.updated 是上游的兜底事件类型：会话分叉与目标变更都从这里透出，按 payload 特征分流
  if (type === 'session.updated') {
    const payload = event.payload || {};
    if (payload.forkedSessionId) {
      return {
        kind: 'forked',
        forkedSessionId: String(payload.forkedSessionId || ''),
        parentSessionId: String(payload.parentSessionId || payload.originalSessionId || ''),
        targetMessageId: String(payload.targetMessageId || ''),
        targetCheckpointId: String(payload.targetCheckpointId || ''),
        restoredFileCount: Math.max(0, Number(payload.restoredFileCount) || 0),
      };
    }
    const action = String(payload.action || '');
    if (payload.target !== undefined || action === 'clear') {
      return { kind: 'goal', action, target: payload.target || null };
    }
  }
  // 动态工作流进度：headless observer 单独写出的 stream-json 事件（不属于 session 事件映射）
  if (type === 'workflow.run.progress') {
    const payload = event.payload || {};
    const runId = String(payload.runId || '');
    if (!runId) return null;
    return {
      kind: 'workflow',
      workflow: {
        runId,
        eventType: String(payload.eventType || ''),
        payload: payload.payload && typeof payload.payload === 'object' ? payload.payload : {},
        timestamp: Number(event.timestamp) || Date.now(),
      },
    };
  }
  if (type === 'turn.failed') {
    const payload = event.payload || {};
    // 取 cause 链最深层：外层通常只有 "Turn execution failed"/"Model request failed"，
    // 真正的 API 报错（HTTP 状态、模型不支持、无可用渠道等）在最深一层。
    const message = deepestErrorMessage(payload.error, 'ZCode 回合失败');
    const context = collectErrorContext(payload.error);
    return { kind: 'turnError', message: truncateText(String(message), ZCODE_MAX_STDERR_CHARS), context };
  }
  return null;
}

// 冷启动竞态特征：注册表尚未加载个人供应商层（配置文件刚落盘、AV/FS 首开延迟），
// 模型选择解析为空。出现该签名时换新任务目录整体重试一次。
const ZCODE_SELECTION_RACE_PATTERN = /Select a model before continuing/;

// 构建阶段（provider_config/AGENTS.md/owner、工作区阻断文件、附件）失败时的兜底清理：
// - 只删除本次确实创建的文件，且仅在没有其他活动会话共享该 stateRoot/工作区时执行；
// - .env/.mcp.json 还要确认内容仍是本次写入的内容（用户/Agent 改写后保留）；
// - 已登记的域名先通过注册表注销，由注册表按 workspace+kind 的最后会话语义清理。
function cleanupFailedZcodeTaskSetup(options = {}) {
  const {
    stateRoot = '',
    workspaceDir = '',
    session = null,
    personalConfigPath = '',
    envBlockCreated = false,
    mcpBlockCreated = false,
  } = options;
  const sharedState = stateRoot ? hasOtherZcodeStateSessions(stateRoot, session) : false;
  const sharedWorkspace = workspaceDir ? hasOtherZcodeSessionsInWorkspace(workspaceDir, session) : false;
  try {
    unregisterZcodeStateSession(session);
  } catch {
    // 注销失败不阻止下面按内容哈希兜底清理。
  }
  if (!sharedState) {
    if (personalConfigPath) {
      try { fs.rmSync(personalConfigPath, { force: true }); } catch { /* ignore */ }
    }
    clearZcodeTaskOwner(stateRoot);
    try {
      fs.rmSync(path.join(stateRoot, 'attachments'), { recursive: true, force: true });
    } catch {
      // 临时附件清理失败不影响原始错误
    }
  }
  // 注册尚未执行（或注册失败）时阻断文件不在注册表里，这里按“本次创建 + 内容未改写”清理。
  if (!sharedWorkspace && workspaceDir) {
    if (envBlockCreated === true) {
      const envPath = path.join(workspaceDir, '.env');
      try {
        if (fs.readFileSync(envPath, 'utf8') === ZCODE_WORKSPACE_ENV_BLOCK_CONTENT) {
          fs.rmSync(envPath, { force: true });
        }
      } catch {
        // 文件不存在/不可读时保留未知内容
      }
    }
    if (mcpBlockCreated && typeof mcpBlockCreated === 'object' && mcpBlockCreated.contentHash) {
      const mcpPath = path.join(workspaceDir, '.mcp.json');
      if (readWorkspaceBlockHash(mcpPath) === mcpBlockCreated.contentHash) {
        try { fs.rmSync(mcpPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }
  return { sharedState, sharedWorkspace };
}

export async function runZcodeTask(options = {}) {
  // 事件实时透传给调用方（控制台据此显示工具进度）；冷启动竞态重试时首轮事件可能已展示，
  // 但竞态发生在模型选择阶段，通常没有 text/tool 事件，实际重复可忽略。
  const first = await runZcodeTaskAttempt(options);
  if (first.ok || !ZCODE_SELECTION_RACE_PATTERN.test(String(first.error || ''))) {
    return first;
  }
  try {
    // 续接运行绝不能删状态目录（里面是要 resume 的会话库）
    if (!options.resumeSessionId) fs.rmSync(first.stateRoot, { recursive: true, force: true });
  } catch {
    // 清理失败不影响重试
  }
  return await runZcodeTaskAttempt(options);
}

async function runZcodeTaskAttempt(options = {}) {
  const prompt = normalizeText(options.prompt);
  if (!prompt) {
    const error = new Error('prompt 不能为空');
    error.code = 'AGENT_ZCODE_PROMPT_EMPTY';
    throw error;
  }
  // 并发池：默认 1（每个 ZCode 进程都吃内存），可配 1-3——聊天侧与控制台任务共享同一个池
  const maxConcurrent = Math.max(1, Math.min(3, Math.round(Number(options.maxConcurrent) || 1)));
  if (activeZcodeTasks.size >= maxConcurrent) {
    const error = new Error(maxConcurrent === 1
      ? '已有 ZCode 任务在运行，请等待完成后再试'
      : `ZCode 并发已满（${maxConcurrent}），请等待有空位后再试`);
    error.code = 'AGENT_ZCODE_TASK_BUSY';
    throw error;
  }
  const workspaceDir = assertWorkspaceDir(options.workspaceDir);
  const permission = mapPermissionMode(options.permissionMode, options);
  const startedAt = Date.now();
  // 图片附件：模型规则必须声明 supportsImage，否则运行时会丢弃 image block；
  // 文件本身通过 --attach 传入（-p 只有文本）
  const imageAttachments = (Array.isArray(options.attachments) ? options.attachments : [])
    .filter(item => /^image\//i.test(String(item?.mime || '')));
  // 先确定 taskId/状态目录：构建中途失败时据此定位并清理已写入的明文配置。
  const taskId = normalizeText(options.taskId) || createBundledZcodeTaskId();
  const plannedStateRoot = path.join(getBundledZcodeStateRoot(options), 'tasks', taskId);
  let bundled;
  let attachmentPaths = [];
  let envBlockCreated = false;
  let mcpBlockCreated = false;
  let cliStateSession = null;
  try {
    // 运行时缺失/Node 版本过低在 buildBundledZcodeEnvironment 内抛可区分错误
    bundled = buildBundledZcodeEnvironment({
      ...options,
      taskId,
      vision: options.vision === true || imageAttachments.length > 0,
    });
    attachmentPaths = materializeZcodeAttachments(imageAttachments, bundled.stateRoot);
    envBlockCreated = ensureWorkspaceEnvBlock(workspaceDir);
    mcpBlockCreated = ensureWorkspaceMcpConfig(workspaceDir, options.zcodeMcpServers);
    // 登记本会话对 stateRoot 的占用：CLI 回退可能与其他分叉/待关闭的 app-server 共享同一状态目录。
    cliStateSession = registerZcodeStateSession({
      stateRoot: bundled.stateRoot,
      workspaceDir,
      kind: 'cli',
      // 工作区阻断文件由注册表按 workspace+kind 记录创建者：创建者先结束不会误删，
      // 最后一个工作区会话结束时统一清理（见 unregisterZcodeStateSession）。
      workspaceBlocks: { env: envBlockCreated, mcp: mcpBlockCreated },
    });
  } catch (error) {
    // 构建阶段可能已写入 provider_config/AGENTS.md/owner/阻断文件：失败时按“本次创建且
    // 未被改写、且没有其他活动会话共享”的条件兜底清理，避免明文 key 残留。
    cleanupFailedZcodeTaskSetup({
      stateRoot: bundled?.stateRoot || plannedStateRoot,
      workspaceDir,
      session: cliStateSession,
      personalConfigPath: bundled?.personalConfigPath || path.join(plannedStateRoot, 'config', 'provider_config.json'),
      envBlockCreated,
      mcpBlockCreated,
      attachmentPaths,
    });
    throw error;
  }
  // 共享状态下只清理本会话独占的文件：同一 stateRoot/工作区还有其他活动会话时，
  // 删除 provider_config/owner 会破坏对方仍在使用的运行环境。
  // .env/.mcp.json 的跨会话清理统一交给状态会话注册表。
  const cleanupSessionArtifacts = () => {
    const sharedState = hasOtherZcodeStateSessions(bundled.stateRoot, cliStateSession);
    const sharedWorkspace = hasOtherZcodeSessionsInWorkspace(workspaceDir, cliStateSession);
    if (sharedState) return { sharedState, sharedWorkspace };
    // personal 配置内含明文 key：无论成功/失败/取消，进程结束后都删除；
    // 会话库、日志和附件按 keepStateOnSuccess 决定是否保留。
    try {
      fs.rmSync(bundled.personalConfigPath, { force: true });
    } catch {
      // 清理失败不影响任务结果
    }
    clearZcodeTaskOwner(bundled.stateRoot);
    return { sharedState, sharedWorkspace };
  };

  const events = [];
  const emitEvent = async event => {
    if (events.length < ZCODE_MAX_RETAINED_EVENTS) events.push(event);
    if (typeof options.onEvent === 'function') {
      await options.onEvent(event);
    }
  };

  // 续接轮次：上游会从会话库恢复上一次的 modelSelection，必须先把它改成任务当前选型，
  // 否则切换模型/思考强度只改 provider 配置不会生效（看起来改了，实际仍用旧档位）。
  // 同步只是尽力而为：宿主 Node < 22.13（node:sqlite 仍受 --experimental-sqlite 限制）
  // 或会话库被占用/损坏时不能让整轮任务失败，降级为警告并沿用会话库里的旧选型。
  let sessionSelectionSynced = false;
  let sessionSelectionSyncWarning = '';
  if (options.resumeSessionId) {
    try {
      sessionSelectionSynced = await syncZcodeSessionModelSelection({
        dbPath: bundled.env.ZCODE_SESSION_DB_PATH,
        sessionId: String(options.resumeSessionId),
        selection: bundled.config?.config?.defaultModelSelection,
      });
    } catch (error) {
      sessionSelectionSyncWarning = error?.message || 'ZCode 会话模型/思考档位同步失败';
      try {
        await emitEvent({
          type: 'warn',
          message: `未能同步会话模型/思考档位：${sessionSelectionSyncWarning}；本轮将沿用会话库中的旧选型`,
          stage: 'session_selection_sync',
        });
      } catch {
        // 事件回调失败不应影响本轮任务
      }
    }
  }

  const args = [
    bundled.runtime.command,
    '-p', prompt,
    '--mode', permission.cliMode,
    '--output-format', 'stream-json',
    '--cwd', workspaceDir,
  ];
  if (options.enableWorkflow === true) args.push('--enable-workflow');
  if (options.resumeSessionId) {
    // 续接既有会话（模型记得上下文）；状态目录必须复用父任务目录，否则读不到会话库
    args.push('--resume', String(options.resumeSessionId));
  }
  for (const attachmentPath of attachmentPaths) {
    args.push('--attach', attachmentPath);
  }
  if (permission.disallowedTools.length > 0) {
    args.push('--disallowedTools', ...permission.disallowedTools);
  }

  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: workspaceDir,
      env: mergeRuntimeOwnerEnv(bundled.env),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    // 记录组长退出时间：宿主退出/超时路径在组长刚退出时仍可清理同组子进程。
    trackZcodeChildForGroupCleanup(child);
  } catch (error) {
    // spawn 同步抛错时主生命周期尚未接管：这里补做会话注册/明文配置/阻断文件清理。
    try {
      cleanupSessionArtifacts();
    } finally {
      unregisterZcodeStateSession(cliStateSession);
    }
    try { fs.rmSync(path.join(bundled.stateRoot, 'attachments'), { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
  const task = {
    taskId,
    child,
    aborted: false,
    timeout: null,
    finished: false,
  };
  activeZcodeTasks.set(taskId, task);

  const finishTask = async payload => {
    if (task.finished) return payload;
    task.finished = true;
    if (task.timeout) clearTimeout(task.timeout);
    activeZcodeTasks.delete(taskId);
    // 附件是 per-turn 临时文件：任务收尾即删，避免在状态目录里留存隐私副本
    if (attachmentPaths.length > 0) {
      try {
        fs.rmSync(path.join(bundled.stateRoot, 'attachments'), { recursive: true, force: true });
      } catch {
        // 清理失败不影响任务结果
      }
    }
    // 共享状态目录/工作区时只做本会话收尾，不删除其他会话仍在使用的明文配置与阻断文件；
    // 最后一个会话结束时才真正清理（见 cleanupSessionArtifacts）。
    try {
      const { sharedState } = cleanupSessionArtifacts();
      if (payload.ok && options.keepStateOnSuccess !== true && !sharedState) {
        // personal 配置内含明文 key：默认成功任务即时删除 per-task 状态目录；
        // keepStateOnSuccess（工作台会话续接）时保留，sqlite 会话库是 --resume 的上下文来源
        // （Windows 下 SQLite WAL 句柄可能晚于 exit 释放，重试几次再放弃）
        for (let attempt = 0; attempt < 3; attempt += 1) {
          // 等待期间同 stateRoot 可能出现新会话（续接/分叉兄弟）：不能删它刚重建的状态目录。
          if (hasOtherZcodeStateSessions(bundled.stateRoot, cliStateSession)) break;
          try {
            fs.rmSync(bundled.stateRoot, { recursive: true, force: true });
            break;
          } catch {
            if (attempt === 2) break;
            await new Promise(resolve => setTimeout(resolve, 300));
          }
        }
      }
    } finally {
      unregisterZcodeStateSession(cliStateSession);
    }
    const result = {
      ...payload,
      taskId,
      sessionId: payload.sessionId || sessionId || '',
      // 实际下发参数（提示词以 [PROMPT] 占位）：工作台据此回显与诊断续接问题
      command: [path.basename(bundled.runtime.command), ...args.map(item => (item === prompt ? '[PROMPT]' : item))],
      stateRoot: bundled.stateRoot,
    };
    await emitEvent({ type: 'done', ...result });
    return result;
  };

  let sessionId = '';
  // /fork 的分叉会话 ID 只出现在事件里（当前进程仍停在父会话），单独收集供控制台建新任务
  let forkedSessionId = '';
  let abortError = '';
  let timeoutError = '';
  let turnErrorMessage = '';
  let turnErrorContext = null;
  const stderrTail = [];
  const filesChanged = [];
  const seenFiles = new Set();
  const textParts = [];
  // 命令中心（/goal 等）只输出一段 pretty JSON，没有 stream-json 事件行；保留原始 stdout 供兜底解析
  const stdoutRawParts = [];
  let stdoutRawLength = 0;
  let resultLine = null;

  const pushStderr = chunk => {
    stderrTail.push(truncateText(chunk, ZCODE_MAX_STDERR_CHARS));
    while (stderrTail.join('').length > ZCODE_MAX_STDERR_CHARS && stderrTail.length > 1) {
      stderrTail.shift();
    }
  };

  const stdoutState = { buffer: '', overflow: false };
  // stdout 行处理是异步的（onEvent 回调可能 await）：用 promise 链串行化，保证事件顺序
  let stdoutChain = Promise.resolve();
  const handleStdoutLine = async line => {
    if (stdoutState.overflow) {
      stdoutState.overflow = false;
      return;
    }
    if (!line) return;
    const mapped = mapStreamEvent(line, workspaceDir);
    if (!mapped) return;
    if (mapped.kind === 'sessionId') {
      sessionId = mapped.sessionId;
      return;
    }
    if (mapped.kind === 'result') {
      resultLine = mapped.event;
      return;
    }
    if (mapped.kind === 'turnError') {
      turnErrorMessage = mapped.message;
      turnErrorContext = mapped.context || null;
      await emitEvent({ type: 'error', message: mapped.message, ...(mapped.context ? { context: mapped.context } : {}) });
      return;
    }
    if (mapped.kind === 'todo') {
      await emitEvent({ type: 'todo', todos: mapped.todos });
      return;
    }
    if (mapped.kind === 'checkpoint') {
      await emitEvent({ type: 'checkpoint', checkpoint: mapped.checkpoint });
      return;
    }
    if (mapped.kind === 'rewind') {
      await emitEvent({ type: 'rewind', ...mapped.rewind });
      return;
    }
    if (mapped.kind === 'forked') {
      forkedSessionId = mapped.forkedSessionId;
      await emitEvent({
        type: 'forked',
        forkedSessionId: mapped.forkedSessionId,
        parentSessionId: mapped.parentSessionId,
        targetMessageId: mapped.targetMessageId,
        targetCheckpointId: mapped.targetCheckpointId,
        restoredFileCount: mapped.restoredFileCount,
      });
      return;
    }
    if (mapped.kind === 'goal') {
      await emitEvent({ type: 'goal', action: mapped.action, target: mapped.target });
      return;
    }
    if (mapped.kind === 'workflow') {
      await emitEvent({ type: 'workflow', workflow: mapped.workflow });
      return;
    }
    if (mapped.kind === 'fileChange') {
      if (mapped.file && !seenFiles.has(mapped.file) && filesChanged.length < ZCODE_MAX_FILE_CHANGES) {
        seenFiles.add(mapped.file);
        filesChanged.push(mapped.file);
      }
      await emitEvent(mapped.emit);
      return;
    }
    if (mapped.kind === 'emit' && mapped.event.type === 'text') {
      if (textParts.join('').length < ZCODE_MAX_OUTPUT_CHARS) textParts.push(mapped.event.text);
    }
    if (mapped.kind === 'emit') {
      await emitEvent(mapped.event);
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (stdoutRawLength < 256 * 1024) {
      const remain = 256 * 1024 - stdoutRawLength;
      const part = String(chunk).slice(0, remain);
      stdoutRawParts.push(part);
      stdoutRawLength += part.length;
    }
    stdoutState.buffer += chunk;
    while (stdoutState.buffer.length > 0) {
      const index = stdoutState.buffer.indexOf('\n');
      if (index < 0) {
        if (stdoutState.buffer.length > ZCODE_MAX_LINE_CHARS) {
          stdoutState.buffer = '';
          stdoutState.overflow = true;
        }
        break;
      }
      const line = stdoutState.buffer.slice(0, index).replace(/\r$/, '');
      stdoutState.buffer = stdoutState.buffer.slice(index + 1);
      stdoutChain = stdoutChain.then(() => handleStdoutLine(line)).catch(() => {});
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', pushStderr);
  // stdout 流结束时排空残 buffer（无换行结尾的最后一行）
  child.stdout.once('end', () => {
    if (!stdoutState.buffer || stdoutState.overflow) return;
    const line = stdoutState.buffer.replace(/\r$/, '');
    stdoutState.buffer = '';
    stdoutChain = stdoutChain.then(() => handleStdoutLine(line)).catch(() => {});
  });

  const timeoutMs = Math.max(1000, Math.round(Number(options.timeoutMs) || ZCODE_DEFAULT_TIMEOUT_MS));
  task.timeout = setTimeout(() => {
    timeoutError = `ZCode 任务超时（${Math.round(timeoutMs / 1000)}s），已强制终止进程树`;
    killZcodeProcessTree(child);
  }, timeoutMs);

  // 用 close 而不是 exit 结算：close 在 stdio 流全部关闭后触发，保证最后一批输出已送达
  const exitPromise = new Promise(resolve => {
    child.once('error', error => resolve({ spawnError: error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const exit = await exitPromise;
  // 先等 stdout 事件链排空（异步 onEvent 可能滞后），再结算任务结果
  await stdoutChain;
  // 命令中心输出（/goal 等）是一整段 {sessionId,response} JSON，不是逐行事件；整段解析兜底
  let commandCenterResponse = '';
  if (!resultLine) {
    try {
      const parsed = JSON.parse(stdoutRawParts.join('').trim());
      if (parsed && typeof parsed === 'object' && typeof parsed.response === 'string') {
        resultLine = {
          type: 'result',
          sessionId: String(parsed.sessionId || ''),
          response: parsed.response,
        };
        commandCenterResponse = parsed.response;
      }
    } catch {
      // 不是命令中心输出（普通 NDJSON/错误输出），保持原有失败判定
    }
  }

  let spawnErrorMessage = exit.spawnError ? String(exit.spawnError.message) : '';
  if (task.aborted) abortError = 'ZCode 任务已被手动中止';
  // turn.failed 即使伴随 result 行也是失败，不能被 exit code 0 掩盖
  const ok = !spawnErrorMessage && !abortError && !timeoutError && !turnErrorMessage && exit.code === 0 && resultLine !== null;
  const stderrText = stderrTail.join('').trim();
  const genericFailurePattern = /^(model request failed|turn execution failed|provider authentication failed|provider request failed|model network request failed)\.?$/i;
  const emptyCompletionPattern = /Model returned no text, no tool calls, and no usage/i;
  const logDiagnostics = !ok ? readZcodeFailureDiagnostics(bundled.env.ZCODE_LOG_DIR, startedAt) : null;
  const messageCandidate = turnErrorMessage && !genericFailurePattern.test(turnErrorMessage)
    ? turnErrorMessage
    : (logDiagnostics?.message || turnErrorMessage || '');
  const diagnostics = (messageCandidate || turnErrorContext?.statusCode || logDiagnostics?.statusCode)
    ? {
      ...(logDiagnostics || {}),
      ...(turnErrorContext || {}),
      ...(messageCandidate ? { message: messageCandidate } : {}),
    }
    : null;
  const rawResponseBody = !ok ? extractResponseBodyFromStderr(stderrText) : '';
  const responseBodyMessage = extractResponseBodyMessage(rawResponseBody);
  // 上游 turn.failed 的 message 经常只写 "Provider authentication failed."，真正的 401/403/503
  // 原因在响应体里（Invalid token / No available channel / ...），能取到 body message 就优先展示。
  const diagnosticMessage = diagnostics?.message || '';
  const effectiveMessage = genericFailurePattern.test(diagnosticMessage)
    ? (responseBodyMessage || diagnosticMessage)
    : (diagnosticMessage || responseBodyMessage);
  const effectiveDiagnostics = (diagnostics || responseBodyMessage)
    ? { ...(diagnostics || {}), ...(effectiveMessage ? { message: effectiveMessage } : {}) }
    : null;
  const upstreamError = !ok ? formatZcodeUpstreamError(effectiveDiagnostics) : '';
  const detailBlocks = [];
  if (!ok && effectiveDiagnostics) detailBlocks.push(JSON.stringify(effectiveDiagnostics, null, 2));
  if (!ok && rawResponseBody) detailBlocks.push(`HTTP 响应体:\n${rawResponseBody}`);
  if (!ok && !upstreamError && stderrText) detailBlocks.push(compactErrorText(stderrText, 4000));
  const upstreamErrorDetail = !ok ? truncateText(detailBlocks.join('\n\n'), 8000) : '';
  const errorParts = [];
  if (upstreamError) errorParts.push(upstreamError);
  for (const part of [spawnErrorMessage, abortError, timeoutError]) {
    if (part && !errorParts.some(existing => existing.includes(part))) errorParts.push(part);
  }
  if (!ok && turnErrorMessage && !genericFailurePattern.test(turnErrorMessage)
    && !upstreamError.includes(turnErrorMessage) && !emptyCompletionPattern.test(turnErrorMessage)) {
    errorParts.push(turnErrorMessage);
  }
  // Registry / 鉴权类报错原文是英文协议文案，附上可读解释用户才知道该做什么
  if (!ok) {
    const hint = explainZcodeProtocolError(turnErrorMessage || upstreamError || '');
    if (hint && !errorParts.some(existing => existing.includes(hint))) errorParts.push(hint);
  }
  if (!ok && errorParts.length === 0) {
    errorParts.push(exit.code === 0
      ? 'ZCode 进程退出但未输出结果行'
      : `ZCode 进程退出码 ${exit.code}${exit.signal ? `（信号 ${exit.signal}）` : ''}`);
  }
  if (!ok && emptyCompletionPattern.test(turnErrorMessage) && !upstreamError) {
    errorParts.push('未从 ZCode 运行日志捕获到具体 API 错误，可能是上游返回了 200 空流或空响应');
  }
  // 已有日志诊断时不再附整段 stderr（通常是一大段重复的 APICallError 堆栈）
  if (!ok && stderrText && !upstreamError) errorParts.push(compactErrorText(stderrText));

  const response = resultLine && typeof resultLine.response === 'string' && resultLine.response.trim()
    ? resultLine.response
    : textParts.join('');
  // 命令中心没有流式事件：把最终文本补发一次，控制台的实时输出块不会空着
  if (ok && commandCenterResponse) {
    await emitEvent({ type: 'text', text: truncateText(commandCenterResponse, ZCODE_MAX_EVENT_PREVIEW_CHARS) });
  }
  // 流事件里的 turn.failed 往往只有通用文案；日志诊断带 HTTP 状态/模型/request id，补发一条给实时界面
  if (!ok && upstreamError && upstreamError !== turnErrorMessage) {
    await emitEvent({ type: 'error', message: upstreamError });
  }
  return await finishTask({
    ok,
    sessionId: resultLine?.sessionId || sessionId,
    // /fork 时当前进程仍停在父会话；分叉出的会话 ID 由事件上报，单独回传给控制台
    forkedSessionId: forkedSessionId || '',
    // 诊断：本轮是否真的把模型/思考档位写回了 ZCode 会话库
    sessionSelectionSynced,
    // 同步失败时保留原因；任务继续执行，但可能沿用旧选型
    sessionSelectionSyncWarning,
    output: truncateText(response, ZCODE_MAX_OUTPUT_CHARS),
    filesChanged: [...filesChanged],
    error: ok ? null : errorParts.join('；') || 'ZCode 任务失败',
    // 结构化上游错误：控制台/聊天侧可直接展示 HTTP 状态、模型与 request id
    upstreamError: upstreamError || '',
    // 原始响应体/诊断（脱敏后由控制台展示在“原始报错”折叠块）
    upstreamErrorDetail: upstreamErrorDetail || '',
    usage: resultLine?.usage || null,
    // 上游 projection 维护了真实上下文占用（contextUsed）与它自己的窗口值：
    // contextUsed 才是「当前上下文已用多少」，usage.input 是累计消耗，不能直接当占用
    contextUsed: Number.isFinite(Number(resultLine?.projection?.contextUsed))
      ? Math.max(0, Number(resultLine.projection.contextUsed))
      : null,
    reportedContextWindow: Number.isFinite(Number(resultLine?.projection?.contextWindow))
      ? Math.max(0, Number(resultLine.projection.contextWindow))
      : 0,
    contextWindow: bundled.config?.contextWindow || ZCODE_DEFAULT_CONTEXT_WINDOW,
    durationMs: Date.now() - startedAt,
    stateRoot: bundled.stateRoot,
    events,
  });
}

export async function abortZcodeTask(taskId) {
  const task = activeZcodeTasks.get(String(taskId || ''));
  if (!task) return false;
  task.aborted = true;
  await killZcodeProcessTree(task.child);
  return true;
}

// 测试/诊断用：当前运行中的任务 id 快照（只读）
export function listActiveZcodeTaskIds() {
  return Array.from(activeZcodeTasks.keys());
}
