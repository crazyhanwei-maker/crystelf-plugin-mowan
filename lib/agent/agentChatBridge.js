// 主人私聊 → Agent 工作台 会话桥（QQ 桥 / 微信 ilink 桥 共用的核心壳）
// 职责：#agent 提交任务、等待完成、回报过程内容（不含思考链）、#agent停止 取消
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import ConfigControlModule from '../config/configControl.js';
import { normalizeAgentWorkbenchConfig, getAgentWorkspaceOptions } from '../webConsole/agentWorkbenchConsole.js';
import { getOrCreateWorkbenchConsole } from '../webConsole/workbenchSingleton.js';
import { buildOpenCodeConfig } from '../webConsole/bundledOpenCodeRuntime.js';
import Path from '../../constants/path.js';

const BRIDGE_STORE_FILE = path.join(Path.data, 'agent-chat-bridge.json');

const DEFAULTS = {
  enabled: false,
  workspaceId: 'plugin',
  mode: 'analyze',
  // Agent 后端：opencode | zcode（#切换agent 全局切换，所有共用本桥的通道一致生效）
  providerId: 'opencode',
  modelProviderId: '',
  pendingQuestionBySender: {},
  pendingPermissionBySender: {},
  sessionBySender: new Map(),
  texts: {},
};

// 桥语气文案（存 data/agent-chat-bridge.json 的 texts 键，改文件后重启生效）。
// 只开放纯展示文案；交互协议类（审批 1/2/3、#回答、「看全文」）写死在代码里不开放，
// 避免改坏交互说明导致提问没人会答、审批卡到超时。
const BRIDGE_TEXT_DEFAULTS = {
  ackSubmitted: '🚀 收到，这就去办（全权限：改文件、联网、执行命令都可以）\n过程中我会随时向你汇报进展\n中途想补充或改主意，直接发消息说就行',
  ackAttachment: '📎 {n} 张图片也会一起带上',
  resultOkHead: '✅ 任务完成',
  resultFailHead: '❌ 任务未成功',
  progressPrefix: '⚙ 进展',
};

// 超长直接回退默认，防止一条话术撑爆聊天消息
const BRIDGE_TEXT_LIMITS = {
  ackSubmitted: 400,
  ackAttachment: 80,
  resultOkHead: 40,
  resultFailHead: 40,
  progressPrefix: 20,
};

// 归一化：换行统一为 \n；单行键（✅/❌/⚙）折叠内部换行；空值/超长回退默认
export function normalizeBridgeTexts(value = {}) {
  const raw = value && typeof value === 'object' ? value : {};
  const texts = {};
  for (const key of Object.keys(BRIDGE_TEXT_DEFAULTS)) {
    // 只接受字符串：数字/布尔/对象一律视为无效配置，回退默认
    let text = typeof raw[key] === 'string' ? raw[key].replace(/\r\n?/g, '\n').trim() : '';
    if (key === 'resultOkHead' || key === 'resultFailHead' || key === 'progressPrefix') {
      text = text.replace(/\n+/g, ' ');
    }
    texts[key] = !text || text.length > (BRIDGE_TEXT_LIMITS[key] || 200)
      ? BRIDGE_TEXT_DEFAULTS[key]
      : text;
  }
  return texts;
}

// 占位符渲染：{n} 之类的 {word} 有值就替换，没提供变量则保留原文，不报错
export function renderBridgeText(text = '', vars = {}) {
  return String(text || '').replace(/\{(\w+)\}/g, (match, name) => (
    vars[name] === undefined || vars[name] === null ? match : String(vars[name])
  ));
}

// 桥任务固定用完全访问模式（主人侧发起，工作目录可写、可联网、可执行终端命令；
// 控制台配置 writeEnabled/writableWorkspaces 需为 true，高危操作仍由 safety prompt 要求先确认）
const BRIDGE_TASK_MODE = 'full';

// 任务标题前缀：用于按发送者归属桥任务（createTask 不透传 source）
const BRIDGE_TITLE_PREFIX = '[桥]';

// 显式“下一条开新会话”标记：resetSession 不能只删锚点——lastTaskId 的回溯会把最近桥任务
// 的会话又续回来，重置等于没生效。置哨兵值后回溯被跳过，任务跟踪时会被真实 taskId 覆盖
const SESSION_FRESH_MARKER = '__fresh__';

// 单次 wait 里最多连续处理的轮数（首轮 + 排队的后续指令），防止无限续跑
const MAX_BRIDGE_TURNS = 6;

let sharedConsole = null;
let consoleRefs = null;

function loadBridgeState() {
  try {
    const raw = JSON.parse(fs.readFileSync(BRIDGE_STORE_FILE, 'utf8'));
    return {
      enabled: raw.enabled === true,
      workspaceId: String(raw.workspaceId || DEFAULTS.workspaceId),
      mode: String(raw.mode || DEFAULTS.mode),
      providerId: ['opencode', 'zcode'].includes(String(raw.providerId || '')) ? String(raw.providerId) : DEFAULTS.providerId,
      model: String(raw.model || ''),
      modelProviderId: String(raw.modelProviderId || ''),
      variant: String(raw.variant || ''),
      pendingQuestionBySender: raw.pendingQuestionBySender && typeof raw.pendingQuestionBySender === 'object' ? raw.pendingQuestionBySender : {},
      pendingPermissionBySender: raw.pendingPermissionBySender && typeof raw.pendingPermissionBySender === 'object' ? raw.pendingPermissionBySender : {},
      sessionBySender: new Map(Object.entries(raw.sessionBySender || {})),
      texts: normalizeBridgeTexts(raw.texts),
    };
  } catch {
    return { ...DEFAULTS, sessionBySender: new Map() };
  }
}

function saveBridgeState(state) {
  try {
    fs.mkdirSync(path.dirname(BRIDGE_STORE_FILE), { recursive: true });
    fs.writeFileSync(BRIDGE_STORE_FILE, JSON.stringify({
      enabled: state.enabled,
      workspaceId: state.workspaceId,
      mode: state.mode,
      providerId: ['opencode', 'zcode'].includes(String(state.providerId || '')) ? String(state.providerId) : DEFAULTS.providerId,
      model: state.model,
      modelProviderId: state.modelProviderId,
      variant: state.variant,
      texts: normalizeBridgeTexts(state.texts),
      pendingQuestionBySender: state.pendingQuestionBySender || {},
      pendingPermissionBySender: state.pendingPermissionBySender || {},
      sessionBySender: Object.fromEntries(state.sessionBySender),
    }, null, 2));
  } catch { }
}

const bridgeState = loadBridgeState();

function getConsole() {
  if (!sharedConsole) {
    let ConfigControl = null;
    try { ConfigControl = ConfigControlModule; } catch { }
    sharedConsole = getOrCreateWorkbenchConsole({
      ConfigControl,
      logger: globalThis.logger || console,
      pluginRoot: Path.root,
      yunzaiRoot: Path.yunzai,
    });
  }
  return sharedConsole;
}

// 诊断/回归用：暴露桥实际使用的 console 实例（应与 server.js 的为同一份）
export function getSharedBridgeConsole() {
  return getConsole();
}

function getLogger() {
  return globalThis.logger || console;
}

async function watchTaskCompletion({ taskId, onProgress, onDone, maxWaitMs = 30 * 60 * 1000 }) {
  const consoleApi = getConsole();
  const startedAt = Date.now();
  let lastStepKey = '';
  const pushed = createProgressState();
  while (Date.now() - startedAt < maxWaitMs) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    let task = null;
    try {
      const items = consoleApi.listTasks({ limit: 50, taskId });
      task = (Array.isArray(items) ? items : items?.tasks || []).find(item => item.id === taskId) || null;
    } catch (error) {
      getLogger()?.warn?.(`[agent-chat-bridge] 查询任务失败：${error.message}`);
      continue;
    }
    if (!task) break;
    const progress = pickBridgeProgress(task, { segmentCursor: pushed.cursor });
    if (progress) {
      if (typeof progress.cursor === 'number') pushed.cursor = progress.cursor;
      if (progress.segment) pushed.pushed.push(progress.segment);
      const isFirst = !lastStepKey;
      if (progress.text && progress.key !== lastStepKey) {
        lastStepKey = progress.key;
        onProgress?.({ text: progress.text.slice(0, 120), first: isFirst });
      }
    }
    if (!['pending', 'running', 'queued'].includes(task.status)) {
      for (const line of collectFinalProgressLines(task, pushed)) {
        onProgress?.({ text: line.slice(0, 120), first: false });
      }
      onDone(enhanceTaskWithMessages(task));
      return task;
    }
  }
  onDone(null);
  return null;
}

// 任务结束后的正文兜底：outputText 为空时从消息列表取最后一条 assistant 正文
function enhanceTaskWithMessages(task = {}) {
  if (String(task.outputText || '').trim() || !Array.isArray(task.messages)) return task;
  const lastAssistant = [...task.messages].reverse().find(message => message.role === 'assistant' && String(message.content || '').trim());
  if (lastAssistant) task.outputText = String(lastAssistant.content).trim();
  return task;
}

// liveSteps/outputText 偶发混入 OpenCode 事件流原文（JSON 行）：过滤并从中提取 step-start 后的文本部件
function extractReadableOutput(raw = '') {
  const text = String(raw || '').trim();
  if (!text) return '';
  const lines = text.split('\n').filter(Boolean);
  const plain = lines.filter(line => !/^\s*\{/.test(line));
  if (plain.length) return plain.join('\n').trim();
  // 全是 JSON 行：尝试从事件部件里恢复文本
  const parts = [];
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      const part = event?.part || event;
      if (part?.type === 'text' && String(part.text || '').trim()) parts.push(String(part.text).trim());
    } catch { }
  }
  return parts.join('\n').trim();
}

// 取第一行可读文本（进度推送只发一行，避免群里刷屏）
function firstReadableLine(raw = '') {
  return String(raw || '').split('\n').map(line => line.trim()).find(Boolean) || '';
}

// 进度行取值：两个后端写的字段完全不同，桥必须都读——
//   OpenCode：liveSteps（每个 message part 一条，key = messageId:steps.length）
//   ZCode    ：outputSegments（定稿的正文段；工具步在 liveStatus 里，但**不推**）
// 只读 liveSteps 时，切到 zcode 后端整轮任务一句进度都不会推（liveSteps 永远是空数组）。
// ZCode 只推正文：liveStatus 是「正在调用 Bash（第 4 步）」这类工具步状态，推到聊天会刷屏，
// 而且它一旦被工具步写上就不再清空，放第一位会把正文段永远挤掉（回归：QQ 只收到工具调用）。
// 最后一段正文先不推：它可能就是收尾结论，由结论推送完整发出；等下一段定稿后它不再是
// "最后一段"，会被补推（options.segmentCursor 记已推段数，调用方按返回的 cursor 推进）。
// 返回 { key, text, segment, cursor }：key 用于去重，segment 是原始段落文本（收尾补推按文本去重）。
export function pickBridgeProgress(task = {}, options = {}) {
  const steps = Array.isArray(task.liveSteps) ? task.liveSteps : [];
  const latestStep = steps[steps.length - 1];
  if (latestStep) {
    const text = firstReadableLine(extractReadableOutput(String(latestStep.content || '')));
    return text ? { key: `${latestStep.messageId || ''}:${steps.length}`, text } : null;
  }
  // ZCode 分支必须限定 running：终态任务的正文是结论，推出去会变成"结论前多一条进度"。
  if (String(task.status || '') !== 'running') return null;
  const segments = Array.isArray(task.outputSegments) ? task.outputSegments : [];
  const cursor = Math.max(0, Math.floor(Number(options.segmentCursor) || 0));
  const pending = segments.slice(0, Math.max(0, segments.length - 1));
  if (cursor >= pending.length) return null;
  const segment = String(pending[cursor] || '').trim();
  return {
    key: `zcode:${cursor}`,
    text: firstReadableLine(extractReadableOutput(segment)),
    segment,
    cursor: cursor + 1,
  };
}

// 本轮的过程正文段（收尾后由消息携带）：结论只保留最后一段，中间段落（段间夹工具调用）
// 存在 assistant 消息的 processSegments 里。运行中暂缓的"最后一段"若最终不是结论，
// 必须在这里补推，否则正文会整段丢失（上游偶发漏发 text_end 时会发生）。
export function pickProcessSegments(task = {}) {
  const messages = Array.isArray(task.messages) ? task.messages : [];
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex === -1) return [];
  return messages
    .slice(lastUserIndex + 1)
    .filter(message => message?.role === 'assistant' && Array.isArray(message.processSegments))
    .flatMap(message => message.processSegments.map(item => String(item || '').trim()))
    .filter(Boolean);
}

// 进度推送状态：cursor 是已推的正文段数；pushed 记已推原文，收尾补推时按文本去重
function createProgressState() {
  return { cursor: 0, pushed: [] };
}

// 收尾补推：把本轮还没推过的过程段补齐（结论正文由 onResultReply 推送，这里不碰）
function collectFinalProgressLines(task = {}, state = createProgressState()) {
  if (['pending', 'running', 'queued'].includes(String(task.status || ''))) return [];
  const lines = [];
  for (const segment of pickProcessSegments(task)) {
    if (state.pushed.includes(segment)) continue;
    state.pushed.push(segment);
    const text = firstReadableLine(extractReadableOutput(segment));
    if (text) lines.push(text);
  }
  return lines;
}

// 结论正文取值：本轮（最后一条 user 消息之后）的所有 assistant 消息。
// 不能只取最后一条——模型常把正文发在倒数第二条、把"已在上面展示"这类收尾放在最后一条，
// 只取最后一条会把实际内容全丢掉；也不能从头拼接——前面轮次的过场话术会混进来。
// 边界判定两条铁律：
//   1. 任何 user 消息都算边界，哪怕内容为空（纯图片/纯附件跟进也算一轮）；
//      否则边界会回退到更早一轮，把上一轮的结论一起拼进本轮总结。
//   2. 完全没有 user 消息时绝不从头拼接（消息分片缺失被重置后会这样），
//      回退到按轮重置的 outputText，并打一条 warn。
// 另有二次防护：运行时迟到同步进来的旧轮次消息（createdAt 早于本轮 startedAt）不计入。
export function pickResultText(task = {}) {
  const messages = Array.isArray(task.messages) ? task.messages : [];
  // 找最后一条 user 消息（显式循环，避免 map+lastIndexOf 的稀疏语义坑）
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex === -1) {
    if (messages.length) {
      getLogger()?.warn?.(`[agent-chat-bridge] 任务 ${task.id || '?'} 的消息里没有用户边界，回退到本轮 outputText`);
    }
    return extractReadableOutput(task.outputText);
  }
  const roundStartedAt = Date.parse(String(task.startedAt || '')) || 0;
  const turnAssistants = messages
    .slice(lastUserIndex + 1)
    .filter(message => message?.role === 'assistant' && String(message.content || '').trim())
    .filter(message => {
      // 时间戳缺失时保守保留；只有明确早于本轮开始的消息才丢弃
      if (!roundStartedAt) return true;
      const at = Date.parse(String(message.createdAt || ''));
      return !Number.isFinite(at) || at >= roundStartedAt;
    })
    .map(message => String(message.content).trim());
  if (turnAssistants.length) {
    // 单条即原样返回；多条用分隔线拼起来（模型把正文和收尾拆成多条消息时内容不丢）
    return turnAssistants.length === 1 ? turnAssistants[0] : turnAssistants.join('\n\n———\n\n');
  }
  return extractReadableOutput(task.outputText);
}

// 上游/运行时抖动导致的失败文案（自动重试一次）：
// - aborted due to timeout / ECONNRESET 等请求级中断
// - "OpenCode 会话无响应" / "状态查询连续失败" 这类会话失联（注意：跑满 30 分钟预算的"执行超时"不在此列，重试也是白等）
const UPSTREAM_TIMEOUT_PATTERN = /aborted due to timeout|ECONNRESET|fetch failed|socket hang up|会话无响应|状态查询连续失败|暂时不可用/i;

export function isRetryableUpstreamFailure(text = '') {
  return UPSTREAM_TIMEOUT_PATTERN.test(String(text || ''));
}

// 任务是否真的动过文件（含工作目录外的写入）。
// changedFiles/workspaceChanged 只能看到 workspace 所在 Git 仓库内的改动；
// ZCode 的 file_edit 事件（"写入文件：..."）能看到任意路径，避免"改了却说没改"。
export function taskHasFileChanges(task = {}) {
  if (Array.isArray(task.changedFiles) && task.changedFiles.length > 0) return true;
  if (Array.isArray(task.filesChanged) && task.filesChanged.length > 0) return true;
  if (task.workspaceChanged === true) return true;
  // 事件按本轮 startedAt 过滤：多轮任务里上一轮写过文件，不代表本轮也在写
  const startedAt = Date.parse(String(task.startedAt || '')) || 0;
  return (Array.isArray(task.events) ? task.events : []).some(event => {
    if (!String(event?.message || '').includes('写入文件：')) return false;
    const at = Date.parse(String(event?.time || '')) || 0;
    return !startedAt || !at || at >= startedAt;
  });
}

// 任务成功后的对话式跟进提示：已动过文件就不再提示"回复执行把方案落地"，
// 否则全权限模式明明已经改完，用户还会被误导以为只是出了方案。
export function buildFollowUpHint(result = {}, actionText = '直接发消息') {
  if (result?.ok !== true) return '';
  const prefix = `💬 10 分钟内${actionText}可继续此任务`;
  return result.modified === true
    ? `${prefix}。`
    : `${prefix}；回复「执行」把上面的方案落地为实际修改。`;
}

export function formatTaskResult(task = {}) {
  const content = pickResultText(task);
  if (task.status === 'success') {
    let text = content || '任务完成，本轮没有文本产出。';
    const usage = Math.max(0, Number(task.contextUsage || 0));
    const limit = Math.max(0, Number(task.contextLimit || 0));
    if (limit > 0 && usage / limit > 0.85) {
      const percent = Math.min(100, Math.round((usage / limit) * 100));
      text += `

⚠ 本轮上下文已用 ${percent}%（接近上限）：模型可能开始遗忘早期细节，建议发 /会话重置 后再开新任务。`;
    }
    return { ok: true, text, modified: taskHasFileChanges(task) };
  }
  if (task.status === 'error') {
    return { ok: false, text: `任务失败：${String(task.error || '未知错误').slice(0, 500)}` };
  }
  if (task.status === 'canceled' || task.status === 'interrupted') {
    return { ok: false, text: '任务已取消或中断。' };
  }
  if (task.status === 'timeout') {
    return { ok: false, text: '任务执行超时。' };
  }
  return { ok: false, text: `任务状态：${task.status || '未知'}` };
}

function renderStepLine(step = {}) {
  const text = String(step.text || '').trim();
  return text ? `${step.first ? '⚙ 开始执行' : '⚙ 进展'}：${text}` : '';
}

// 桥任务载荷（导出以便断言：full 档必须带 mode=full + writeConfirmed，控制台才会放开写入权限）
export function buildBridgeTaskPayload({
  senderKey = 'unknown', prompt = '', title = '', sessionId = '',
  workspaceId = DEFAULTS.workspaceId, model = '', modelProviderId = '', variant = '', attachments = [],
  mode = BRIDGE_TASK_MODE,
} = {}) {
  // 仅显式传 plan 时降为只读；其余（含旧调用方）保持全权限，行为不变
  const taskMode = String(mode || '').toLowerCase() === 'plan' ? 'plan' : BRIDGE_TASK_MODE;
  return {
    // 后端跟随桥状态：#切换agent 切到 zcode 后，同一批 #agent 习惯指令自动走 ZCode（yolo+联网）
    providerId: bridgeState.providerId === 'zcode' ? 'zcode' : 'opencode',
    mode: taskMode,
    ...(taskMode === 'full'
      ? { writeConfirmed: true }
      : { allowNetwork: false, allowAllDirectories: false, allowTerminal: false }),
    workspaceId,
    ...(sessionId ? { sessionId: String(sessionId) } : {}),
    ...(model ? { model } : {}),
    // 自定义供应商（如 lyln）必须连 id 一起透传，否则模型名会套在主对话 API 上而报错
    ...(model && modelProviderId ? { modelProviderId } : {}),
    ...(variant ? { variant } : {}),
    ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
    prompt: String(prompt || '').trim(),
    title: `${BRIDGE_TITLE_PREFIX}${senderKey} ${String(title || '').trim() || '任务'}`.slice(0, 80),
  };
}

// createTask 不透传 source：用标题前缀标记本桥发起的任务
function isBridgeTask(task = {}, senderKey = '') {
  return String(task.title || '').startsWith(BRIDGE_TITLE_PREFIX) && (!senderKey || String(task.title || '').includes(senderKey));
}

// 从任务列表里挑出该通道最近一条桥任务（用于映射缺失时回溯会话，避免上下文断掉）
export function pickLatestBridgeTaskId(tasks = [], senderKey = '') {
  const list = (Array.isArray(tasks) ? tasks : []).filter(task => isBridgeTask(task, senderKey));
  const sorted = list.slice().sort((a, b) => {
    const at = new Date(a.updatedAt || a.createdAt || 0).getTime() || 0;
    const bt = new Date(b.updatedAt || b.createdAt || 0).getTime() || 0;
    return bt - at;
  });
  return String(sorted[0]?.id || '');
}

// 创建主人→Agent 的桥实例（每个消息通道一个）
export function createAgentChatBridge({ senderId, reply, config = {}, consoleApi: injectedApi } = {}) {
  const consoleApi = injectedApi || getConsole();
  const senderKey = String(senderId || 'unknown');
  // 运行态进展：任务执行中收到追问时回报最近一步（内存态，重启丢失可接受）
  const progressState = { running: false, text: '', startedAt: 0, updatedAt: 0, taskId: '' };

  async function isBusy() {
    try {
      const items = consoleApi.listTasks({ limit: 50 });
      const tasks = Array.isArray(items) ? items : items?.tasks || [];
      return tasks.some(task => isBridgeTask(task, senderKey) && ['pending', 'running', 'queued'].includes(task.status));
    } catch {
      return false;
    }
  }

  async function submitTask(promptText, { title = '', sessionId = '', attachments = [], taskMode = '' } = {}) {
    const buildPayload = sid => buildBridgeTaskPayload({
      senderKey,
      prompt: promptText,
      title,
      sessionId: sid,
      // 桥状态优先：#agent工作区 写入的是 bridgeState，调用方传入的 config.workspaceId
      // 只在没有切换记录时兜底，否则命令会被静默覆盖。
      workspaceId: bridgeState.workspaceId || config.workspaceId || DEFAULTS.workspaceId,
      model: bridgeState.model,
      modelProviderId: bridgeState.modelProviderId,
      variant: bridgeState.variant,
      attachments,
      mode: taskMode || config.taskMode,
    });
    try {
      return await consoleApi.createTask(buildPayload(sessionId));
    } catch (error) {
      // 上次会话已被回收：去掉 sessionId 重新开一轮，避免整条指令失败。
      // 置位提示标记：上下文丢了要明说，不能静默开新会话
      if (sessionId && /AGENT_TASK_NOT_FOUND/.test(String(error?.code || error?.message || ''))) {
        contextResetNotice = true;
        return await consoleApi.createTask(buildPayload(''));
      }
      throw error;
    }
  }

  // 会话延续用的任务 id（同一通道的下一轮任务接着上一轮的 OpenCode 会话）
  // 映射缺失时（重启/历史数据/首次部署）从任务列表回溯，避免上下文断掉
  function lastTaskId() {
    const stored = String(bridgeState.sessionBySender.get(senderKey) || '');
    if (stored) {
      // 刚执行过 #新建会话：显式开新会话，跳过回溯（哨兵由下一条任务跟踪时的真实 id 覆盖）
      if (stored === SESSION_FRESH_MARKER) return '';
      return stored;
    }
    try {
      const items = consoleApi.listTasks({ limit: 60 });
      const list = Array.isArray(items) ? items : items?.tasks || [];
      const found = pickLatestBridgeTaskId(list, senderKey);
      if (found) {
        setBridgeSession(senderKey, found);
        getLogger()?.info?.(`[agent-chat-bridge] 回溯到最近桥任务 ${found}（${senderKey}）`);
        return found;
      }
    } catch (error) {
      getLogger()?.warn?.(`[agent-chat-bridge] 回溯最近任务失败：${error.message}`);
    }
    return '';
  }

  let contextResetNotice = false; // 会话失效回退开新会话时置位，提示一次后清除

  // 运行中收到的后续指令：本地排队，本轮结束后立刻在同一会话里接着执行。
  // 不用控制台的运行中跟进（queue 会在收尾窗口被记录却不作答，steer 会把任务打超时）
  const pendingInstructions = [];

  function sendFollowUp(text, attachments = []) {
    const value = String(text || '').trim();
    if (!value || !progressState.running) return { queued: false };
    pendingInstructions.push({ text: value, attachments });
    return { queued: true, position: pendingInstructions.length };
  }

  // 停止：优先取消桥自己跟踪的任务（精确），再退回按标题归属搜索（跨重启/历史任务）。
  // 注意 listTasks 的 activeOnly 只认 pending/running，排队中的任务要取全量列表才看得到
  // /压缩：手动触发会话上下文压缩（summarize）。任务运行中控制台会拒绝
  async function compactSession(taskId = '') {
    const id = String(taskId || progressState.taskId || lastTaskId()).trim();
    if (!id) throw new Error('当前没有可压缩的会话');
    if (progressState.running) throw new Error('任务执行中不能压缩，等本轮结束');
    const items = consoleApi.listTasks({ limit: 50 });
    const list = Array.isArray(items) ? items : items?.tasks || [];
    const target = list.find(item => String(item.id) === id);
    if (!target) throw new Error('任务不存在或已被清理');
    const result = await consoleApi.manageSession(id, 'summarize', {});
    return { id, usage: Number(result?.task?.contextUsage || 0), limit: Number(result?.task?.contextLimit || 0) };
  }

  // 恢复被标记为 interrupted 的任务（服务重启残留），桥重新跟踪直到终态
  async function resumeInterrupted({ onProgressReply, onResultReply, onEventNotice } = {}) {
    const items = consoleApi.listTasks({ limit: 50 });
    const list = Array.isArray(items) ? items : items?.tasks || [];
    const target = list.find(task => isBridgeTask(task, senderKey) && task.status === 'interrupted')
      || list.find(task => isBridgeTask(task, senderKey) && task.stage === 'timeout');
    if (!target) return null;
    await consoleApi.resumeTask(target.id);
    progressState.running = true;
    progressState.text = '';
    progressState.startedAt = Date.now();
    progressState.updatedAt = 0;
    progressState.taskId = String(target.id);
    setBridgeSession(senderKey, target.id);
    try {
      return await trackResumedTask(target, { onProgressReply, onResultReply, onEventNotice });
    } finally {
      progressState.running = false;
    }
  }

  // 恢复任务的跟踪循环：与 runTaskLoop 的轮询段一致，但不重试不重提
  async function trackResumedTask(task, { onProgressReply, onResultReply, onEventNotice }) {
    const startedAt = Date.now();
    let lastCompactedAt = '';
    let lastStepKey = '';
    const pushed = createProgressState();
    while (Date.now() - startedAt < 30 * 60 * 1000) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      const items = consoleApi.listTasks({ limit: 10, taskId: task.id });
      const current = (Array.isArray(items) ? items : items?.tasks || []).find(item => item.id === task.id);
      if (!current) break;
      if (onProgressReply) {
        const progress = pickBridgeProgress(current, { segmentCursor: pushed.cursor });
        if (progress) {
          if (typeof progress.cursor === 'number') pushed.cursor = progress.cursor;
          if (progress.segment) pushed.pushed.push(progress.segment);
          if (progress.text && progress.key !== lastStepKey) {
            lastStepKey = progress.key;
            onProgressReply(`${getBridgeTexts().progressPrefix}：${progress.text.slice(0, 120)}`);
          }
        }
        if (onEventNotice && current.cancelRequested === true) onEventNotice({ type: 'cancel-external', taskId: task.id });
        if (onEventNotice && current.lastCompactedAt && current.lastCompactedAt !== lastCompactedAt) {
          const first = !lastCompactedAt;
          lastCompactedAt = current.lastCompactedAt;
          if (!first) onEventNotice({ type: 'compacted', taskId: task.id });
        }
      }
      if (['pending', 'running', 'queued'].includes(current.status)) continue;
      // 收尾补推：运行中暂缓的最后一段若最终不是结论，在这里补齐
      if (onProgressReply) {
        for (const line of collectFinalProgressLines(current, pushed)) {
          onProgressReply(`${getBridgeTexts().progressPrefix}：${line.slice(0, 120)}`);
        }
      }
      const result = formatTaskResult(current);
      if (typeof onResultReply === 'function') await onResultReply(result, { turn: 0, prompt: String(current.prompt || '') });
      return result;
    }
    return { ok: false, text: '恢复任务跟踪超时（30 分钟）；任务可能仍在后台，可到控制台查看。' };
  }

  // 本通道最近一条可恢复（interrupted/timeout）的桥任务
  function findResumable() {
    const items = consoleApi.listTasks({ limit: 50 });
    const list = Array.isArray(items) ? items : items?.tasks || [];
    const target = list.find(task => isBridgeTask(task, senderKey) && task.status === 'interrupted')
      || list.find(task => isBridgeTask(task, senderKey) && task.stage === 'timeout');
    if (!target) return null;
    return {
      id: String(target.id),
      title: String(target.title || '').replace(`${BRIDGE_TITLE_PREFIX}${senderKey}`, '').trim() || '任务',
      status: String(target.status || ''),
      stage: String(target.stage || ''),
      promptPreview: String(target.promptPreview || '').slice(0, 80),
    };
  }

  // 归档本通道指定任务（从 /任务列表 隐藏），或清掉全部已完成/失败/中断的
  function archiveTasks(taskId = '') {
    const items = consoleApi.listTasks({ limit: 100, includeArchived: false });
    const list = Array.isArray(items) ? items : items?.tasks || [];
    let archived = 0;
    for (const task of list) {
      if (!isBridgeTask(task, senderKey)) continue;
      if (['pending', 'running', 'queued'].includes(task.status)) continue;
      if (taskId && String(task.id) !== String(taskId)) continue;
      try {
        consoleApi.archiveTask(task.id);
        archived += 1;
      } catch { }
    }
    return { archived };
  }

  // 切换本通道的会话锚点到指定任务：之后的新任务会接着那个会话继续（跨任务恢复上下文）
  function switchSession(taskId) {
    const id = String(taskId || '').trim();
    if (!id) throw new Error('缺少要切换的任务 ID');
    if (progressState.running) throw new Error('任务执行中不能切换会话');
    // 校验任务存在且可续（404 在提交时也会再兜底，这里提前给出可读错误）
    const items = consoleApi.listTasks({ limit: 100 });
    const list = Array.isArray(items) ? items : items?.tasks || [];
    const target = list.find(item => String(item.id) === id);
    if (!target) throw new Error('任务不存在或已被清理（超过保留期）');
    if (['pending', 'running', 'queued'].includes(target.status)) throw new Error('该任务仍在执行中，等它结束再切换');
    bridgeState.sessionBySender.set(senderKey, id);
    saveBridgeState(bridgeState);
    progressState.taskId = id;
    pendingInstructions.length = 0;
    return { id, title: String(target.title || '') };
  }

  // 清空本通道的会话锚点：下一条任务从全新会话开始（用户主动要求丢弃上下文）。
  // 置哨兵而非删除，防止 lastTaskId 的回溯逻辑把旧会话又续回来
  function resetSession() {
    bridgeState.sessionBySender.set(senderKey, SESSION_FRESH_MARKER);
    saveBridgeState(bridgeState);
    progressState.taskId = '';
    pendingInstructions.length = 0;
  }

  // 本通道最近的桥任务（含状态/耗时），供 /任务列表 展示
  function listMyTasks(limit = 5) {
    const items = consoleApi.listTasks({ limit: 40 });
    const list = Array.isArray(items) ? items : items?.tasks || [];
    return list
      .filter(task => isBridgeTask(task, senderKey))
      .slice(0, limit)
      .map(task => ({
        id: String(task.id || ''),
        title: String(task.title || '').replace(`${BRIDGE_TITLE_PREFIX}${senderKey}`, '').trim() || '任务',
        status: String(task.status || ''),
        elapsedMs: Math.max(0, Number(task.elapsedMs || 0)),
        updatedAt: String(task.updatedAt || ''),
        contextUsage: Math.max(0, Number(task.contextUsage || 0)),
        contextLimit: Math.max(0, Number(task.contextLimit || 0)),
        queuePosition: Math.max(0, Number(task.queuePosition || 0)),
      }));
  }

  // /进展：即时拉当前任务最新一步（不等 5 秒轮询节拍）
  function latestProgress() {
    const taskId = progressState.taskId || lastTaskId();
    if (!taskId) return { running: false, text: '当前没有可查询的任务。' };
    const items = consoleApi.listTasks({ limit: 10, taskId });
    const current = (Array.isArray(items) ? items : items?.tasks || []).find(item => String(item.id) === String(taskId)) || null;
    if (!current) return { running: false, text: '任务已不在列表中（可能刚结束或被清理）。' };
    const steps = Array.isArray(current.liveSteps) ? current.liveSteps : [];
    const latest = steps[steps.length - 1] || null;
    const firstLine = latest ? extractReadableOutput(String(latest.content || '')).split(String.fromCharCode(10)).map(line => line.trim()).find(Boolean) || '' : '';
    const running = ['pending', 'running', 'queued'].includes(current.status);
    const elapsedSec = Math.max(1, Math.round((Date.now() - (current.startedAt ? new Date(current.startedAt).getTime() : Date.now())) / 1000));
    return {
      running,
      status: String(current.status || ''),
      elapsedSec,
      text: firstLine || '（暂未产生新的步骤）',
      queuePosition: Math.max(0, Number(current.queuePosition || 0)),
    };
  }

  async function cancelActive() {
    const ACTIVE = ['pending', 'running', 'queued'];
    const listAll = () => {
      const items = consoleApi.listTasks({ limit: 50 });
      return Array.isArray(items) ? items : items?.tasks || [];
    };
    try {
      const tracked = progressState.taskId || lastTaskId();
      let targetId = '';
      if (tracked) {
        const found = listAll().find(task => String(task.id) === String(tracked));
        if (found && ACTIVE.includes(found.status)) targetId = found.id;
      }
      if (!targetId) {
        const mine = listAll().find(task => isBridgeTask(task, senderKey) && ACTIVE.includes(task.status));
        targetId = mine ? mine.id : '';
      }
      if (!targetId) {
        getLogger()?.info?.(`[agent-chat-bridge] 停止请求：未找到活动任务（${senderKey}）`);
        return false;
      }
      const result = await consoleApi.cancelTask(targetId);
      const canceled = result?.canceled === true;
      if (canceled) pendingInstructions.length = 0; // 已停止：丢弃本地排队的后续指令
      getLogger()?.info?.(`[agent-chat-bridge] 停止请求：task=${targetId} canceled=${canceled}`);
      return canceled;
    } catch (error) {
      getLogger()?.warn?.(`[agent-chat-bridge] 停止失败：${error.message}`);
      return false;
    }
  }

  async function runTaskWithReport(promptText, { onProgressReply, onResultReply, onQuestionReply, onPermissionReply, onEventNotice, onSubmitted, title = '', attachments = [], timeoutMs = 30 * 60 * 1000, taskMode = '' } = {}) {
    // 同一通道的后续任务接着上一轮的 OpenCode 会话（传 sessionId 即续跑）
    const resumeId = lastTaskId();
    progressState.running = true;
    progressState.text = '';
    progressState.startedAt = Date.now();
    progressState.updatedAt = 0;
    progressState.taskId = '';
    pendingInstructions.length = 0;
    try {
      let text = promptText;
      let result = null;
      // 每轮一个任务；运行中排队的后续指令在上一轮结论发出后立即开下一轮
      let turnAttachments = Array.isArray(attachments) ? attachments : [];
      for (let turn = 0; turn < MAX_BRIDGE_TURNS; turn++) {
        const sessionId = turn === 0 ? resumeId : lastTaskId();
        const submit = suffix => submitTask(text, { title: suffix ? `${title}${suffix}` : title, sessionId, attachments: turnAttachments, taskMode });
        result = await runTaskLoop(submit, text, {
          onProgressReply,
          onQuestionReply,
          onPermissionReply,
          onEventNotice,
          onSubmitted: turn === 0 ? onSubmitted : undefined,
          maxWaitMs: timeoutMs,
        });
        if (typeof onResultReply === 'function') await onResultReply(result, { turn, prompt: text, taskId: progressState.taskId });
        // 失败/取消则不再续跑排队指令，避免连环失败；队列保留给下一次触发
        if (!result?.ok || !pendingInstructions.length) break;
        const next = pendingInstructions.shift();
        text = next.text;
        turnAttachments = Array.isArray(next.attachments) ? next.attachments : [];
        progressState.text = '';
        progressState.startedAt = Date.now();
        if (typeof onProgressReply === 'function') onProgressReply(`继续处理后续指令（队列剩余 ${pendingInstructions.length} 条）`);
      }
      return result;
    } finally {
      progressState.running = false;
    }
  }

  async function runTaskLoop(submit, promptText, { onProgressReply, onQuestionReply, onPermissionReply, onEventNotice, onSubmitted, maxWaitMs = 30 * 60 * 1000 }) {
    const trackTask = task => {
      if (!task?.id) return task;
      progressState.taskId = String(task.id);
      setBridgeSession(senderKey, task.id);
      if (contextResetNotice) {
        contextResetNotice = false;
        if (typeof onProgressReply === 'function') onProgressReply('⚠ 原会话已失效，已开启新会话：本轮上下文从零开始。');
      }
      return task;
    };
    let task = trackTask(await submit(''));
    if (typeof onSubmitted === 'function') onSubmitted(task);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        if (typeof onProgressReply === 'function') onProgressReply('上游请求超时，自动重试一次…');
        // 重试会新建任务（或续跑同一会话），当前任务指向必须同步更新
        task = trackTask(await submit('（重试）'));
      }
      let finalTask = null;
      let lastStepKey = '';
      let lastQuestionKey = '';
      let lastPermissionKey = '';
      let lastCompactedAt = '';
      let externalCancelSeen = false;
      const pushed = createProgressState();
      const startedAt = Date.now();
      // 轮询任务状态：running 时推送过程简报；模型提问时推给用户选择；终态判断是否需要重试
      while (Date.now() - startedAt < maxWaitMs) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        const items = consoleApi.listTasks({ limit: 10, taskId: task.id });
        const current = (Array.isArray(items) ? items : items?.tasks || []).find(item => item.id === task.id);
        if (!current) break;
        const progress = pickBridgeProgress(current, { segmentCursor: pushed.cursor });
        if (progress) {
          // 游标必须先推进：正文段即使取不到可读文本也要跳过，否则会卡在同一段反复重试
          if (typeof progress.cursor === 'number') pushed.cursor = progress.cursor;
          if (progress.segment) pushed.pushed.push(progress.segment);
          if (progress.text && progress.key !== lastStepKey) {
            lastStepKey = progress.key;
            progressState.text = progress.text.slice(0, 200);
            progressState.updatedAt = Date.now();
            onProgressReply?.(`${getBridgeTexts().progressPrefix}：${progress.text.slice(0, 120)}`);
          }
        }
        // 模型提问（question 工具）：推给用户做编号选择，回复经 onQuestionReply 提交控制台
        const pendingQuestion = (Array.isArray(current.pendingQuestions) ? current.pendingQuestions : [])[0] || null;
        if (onQuestionReply && pendingQuestion) {
          const questionKey = `${pendingQuestion.id}:${(pendingQuestion.questions || []).length}`;
          if (questionKey !== lastQuestionKey) {
            lastQuestionKey = questionKey;
            onQuestionReply({ taskId: task.id, request: pendingQuestion });
          }
        }
        // 权限审批（受控终端命令等）：不提示用户任务就会挂到超时；回复经 onPermissionReply 提交控制台
        const pendingPermission = (Array.isArray(current.pendingPermissions) ? current.pendingPermissions : [])[0] || null;
        if (onPermissionReply && pendingPermission && current.status === 'running') {
          const permissionKey = String(pendingPermission.id || '');
          if (permissionKey && permissionKey !== lastPermissionKey) {
            lastPermissionKey = permissionKey;
            onPermissionReply({ taskId: task.id, request: pendingPermission });
          }
        }
        // 上下文压缩：让用户知道会话"变笨过"（lastCompactedAt 变化时提示一次）
        if (onEventNotice && current.lastCompactedAt && current.lastCompactedAt !== lastCompactedAt) {
          const firstSeen = !lastCompactedAt;
          lastCompactedAt = current.lastCompactedAt;
          if (!firstSeen) onEventNotice({ type: 'compacted', taskId: task.id });
        }
        // 控制台侧的外部动作（取消/归档）：桥还在轮询就该同步，而不是傻等到终态
        if (onEventNotice && current.cancelRequested === true && !externalCancelSeen) {
          externalCancelSeen = true;
          onEventNotice({ type: 'cancel-external', taskId: task.id });
        }
        if (['pending', 'running', 'queued'].includes(current.status)) continue;
        finalTask = current;
        break;
      }
      if (!finalTask) {
        const minutes = Math.max(1, Math.round(maxWaitMs / 60000));
        return { ok: false, text: `任务等待超时（${minutes} 分钟），已停止跟踪；可到控制台查看任务实际状态。` };
      }
      // 收尾补推：运行中暂缓的"最后一段"若最终不是结论，在这里补齐，避免正文整段丢失
      for (const line of collectFinalProgressLines(finalTask, pushed)) {
        onProgressReply?.(`${getBridgeTexts().progressPrefix}：${line.slice(0, 120)}`);
      }
      const result = formatTaskResult(finalTask);
      if (!result.ok && attempt === 0 && isRetryableUpstreamFailure(result.text)) {
        continue; // 上游偶发超时：自动重试一次
      }
      return result;
    }
    return { ok: false, text: '任务失败：连续两次上游超时，建议稍后再试。' };
  }

  // 回答模型的提问（question 工具）：answers 为字符串数组（多选时每项可为逗号分隔的多个 label）
  async function answerQuestion(taskId, requestId, answers) {
    const list = (Array.isArray(answers) ? answers : [answers]).map(item => String(item || '').trim()).filter(Boolean);
    if (!list.length) throw new Error('回答内容为空');
    return await consoleApi.replyQuestion(taskId, { requestId, answers: list });
  }

  // 拒绝模型的提问（让模型自行决定下一步）
  async function rejectQuestion(taskId, requestId) {
    return await consoleApi.rejectQuestion(taskId, { requestId });
  }

  // 审批权限请求（受控终端命令等）：reply 为 once（批准本次）| always（总是批准）| reject（拒绝）
  async function replyPermission(taskId, requestId, reply) {
    const value = ['once', 'always', 'reject'].includes(reply) ? reply : '';
    if (!value) throw new Error('审批结果无效（应为 once / always / reject）');
    return await consoleApi.replyPermission(String(taskId || ''), { requestId: String(requestId || ''), reply: value });
  }

  return {
    senderKey,
    isBusy,
    submitTask,
    sendFollowUp,
    runTaskWithReport,
    cancelActive,
    answerQuestion,
    rejectQuestion,
    replyPermission,
    resetSession,
    switchSession,
    listMyTasks,
    latestProgress,
    compactSession,
    resumeInterrupted,
    findResumable,
    archiveTasks,
    getProgress: () => ({ ...progressState }),
  };
}

export function getBridgeState() {
  return bridgeState;
}

// 桥语气文案：归一化后返回，未知键不透出
export function getBridgeTexts() {
  return normalizeBridgeTexts(bridgeState.texts);
}

// 只接受已开放键，其余忽略；归一化后落盘并返回生效结果
export function setBridgeTexts(partial = {}) {
  const next = { ...getBridgeTexts() };
  for (const key of Object.keys(BRIDGE_TEXT_DEFAULTS)) {
    if (partial && partial[key] !== undefined) next[key] = partial[key];
  }
  bridgeState.texts = normalizeBridgeTexts(next);
  saveBridgeState(bridgeState);
  return getBridgeTexts();
}

export function setBridgeEnabled(enabled) {
  bridgeState.enabled = enabled === true;
  saveBridgeState(bridgeState);
  return bridgeState.enabled;
}

export function setBridgeSession(senderKey, taskId) {
  bridgeState.sessionBySender.set(String(senderKey), String(taskId));
  saveBridgeState(bridgeState);
}

export function generateBridgeTaskId() {
  return `bridge-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

// 可用模型列表：直接从内置 OpenCode 的配置生成（与任务实际注册的模型完全一致）。
// 旧实现读「原生运行时」的 /provider 快照——那是另一套无供应商配置的进程，与控制台任务用的
// bundled 运行时互不相通，常常拿不到任何模型，导致 /模型 误报「唤醒超时：OpenCode 仍不可用」
export async function listAvailableModels() {
  try {
    const ConfigControl = ConfigControlModule?.default || ConfigControlModule;
    const aiConfig = ConfigControl?.get?.('ai') || {};
    const coreConfig = ConfigControl?.get?.('coreConfig') || {};
    const workbench = normalizeAgentWorkbenchConfig(coreConfig?.tools?.agentWorkbench || {});
    const config = buildOpenCodeConfig(aiConfig, '', { modelProviders: workbench.modelProviders || [] });
    const models = [];
    for (const [providerId, provider] of Object.entries(config.provider || {})) {
      const providerLabel = String(provider?.name || providerId).replace(/\s+/g, ' ').trim().slice(0, 40);
      for (const [modelId, modelConf] of Object.entries(provider?.models || {})) {
        if (!modelId) continue;
        const variants = Object.keys(modelConf?.variants && typeof modelConf.variants === 'object' ? modelConf.variants : {})
          .map(value => String(value).trim()).filter(Boolean);
        models.push({
          id: modelId,
          name: providerId === 'crystelf-chat' ? modelId : `${modelId} · ${providerLabel}`,
          providerId,
          reasoning: variants.length > 1,
          variants,
        });
      }
    }
    if (models.length) return models;
  } catch (error) {
    getLogger()?.warn?.(`[agent-chat-bridge] 从配置生成模型列表失败，回退原生快照：${error.message}`);
  }
  try {
    const payload = await getConsole().buildNativePayload();
    const models = [];
    for (const provider of Array.isArray(payload?.providers) ? payload.providers : []) {
      for (const model of Array.isArray(provider.models) ? provider.models : []) {
        models.push({
          id: model.id || '',
          name: model.name || model.id || '',
          providerId: model.providerId || provider.id || '',
          reasoning: model.reasoning === true,
          variants: Array.isArray(model.variants) ? model.variants.filter(Boolean) : [],
        });
      }
    }
    return models;
  } catch (error) {
    getLogger()?.warn?.(`[agent-chat-bridge] 获取模型列表失败：${error.message}`);
    return [];
  }
}

// 模型提问待答状态：持久化到桥状态文件，bot 重启后 #回答 仍可提交
export function setBridgePendingQuestion(senderKey, entry) {
  const key = String(senderKey || '').trim();
  if (!key || !entry || typeof entry !== 'object') return;
  bridgeState.pendingQuestionBySender = bridgeState.pendingQuestionBySender || {};
  bridgeState.pendingQuestionBySender[key] = entry;
  saveBridgeState(bridgeState);
}

export function getBridgePendingQuestion(senderKey) {
  const store = bridgeState.pendingQuestionBySender || {};
  return store[String(senderKey || '')] || null;
}

export function clearBridgePendingQuestion(senderKey) {
  const key = String(senderKey || '').trim();
  if (bridgeState.pendingQuestionBySender && bridgeState.pendingQuestionBySender[key]) {
    delete bridgeState.pendingQuestionBySender[key];
    saveBridgeState(bridgeState);
  }
}

// 权限审批待答状态：与模型提问同一套持久化机制（bot 重启后 #回答 1/2/3 仍可审批）
export function setBridgePendingPermission(senderKey, entry) {
  const key = String(senderKey || '').trim();
  if (!key || !entry || typeof entry !== 'object') return;
  bridgeState.pendingPermissionBySender = bridgeState.pendingPermissionBySender || {};
  bridgeState.pendingPermissionBySender[key] = entry;
  saveBridgeState(bridgeState);
}

export function getBridgePendingPermission(senderKey) {
  const store = bridgeState.pendingPermissionBySender || {};
  return store[String(senderKey || '')] || null;
}

export function clearBridgePendingPermission(senderKey) {
  const key = String(senderKey || '').trim();
  if (bridgeState.pendingPermissionBySender && bridgeState.pendingPermissionBySender[key]) {
    delete bridgeState.pendingPermissionBySender[key];
    saveBridgeState(bridgeState);
  }
}

// 选择模型（空串 = 恢复默认，同时清掉供应商）；providerId 与模型一起持久化
export function setBridgeModel(model, providerId = '') {
  bridgeState.model = String(model || '').trim();
  bridgeState.modelProviderId = bridgeState.model ? String(providerId || '').trim() : '';
  saveBridgeState(bridgeState);
  return bridgeState.model;
}

// 切换 #agent 后端（opencode ↔ zcode）。两后端的会话互不兼容（OpenCode 会话 id 传给 ZCode 会报
// 供应商不匹配），切换时清空所有通道的会话锚点：下一条任务从全新会话开始
export function setBridgeProvider(providerId) {
  bridgeState.providerId = String(providerId || '').toLowerCase() === 'zcode' ? 'zcode' : 'opencode';
  bridgeState.sessionBySender = new Map();
  saveBridgeState(bridgeState);
  return bridgeState.providerId;
}

export function getBridgeProvider() {
  return bridgeState.providerId === 'zcode' ? 'zcode' : 'opencode';
}

// 列出桥可选的工作区（与控制台工作台同一份配置：内置 plugin/plugins/yunzai + 自定义项目）。
// 桥任务固定全权限，工作区必须已授权写入，否则任务会在 createTask 被拒。
export function listBridgeWorkspaces() {
  try {
    const config = normalizeAgentWorkbenchConfig(
      ConfigControlModule?.get?.('coreConfig')?.tools?.agentWorkbench || {},
    );
    const writable = config.writableWorkspaces || {};
    return getAgentWorkspaceOptions({ customWorkspaces: config.customWorkspaces })
      .map(item => ({
        id: String(item.id),
        label: String(item.label || item.id),
        path: String(item.path || ''),
        custom: item.custom === true,
        writable: writable[item.id] === true,
      }));
  } catch (error) {
    getLogger()?.warn?.(`[agent-chat-bridge] 读取工作区列表失败：${error.message}`);
    return [];
  }
}

// 设定桥的默认工作区：切换后同样清空会话锚点——不同工作区的会话不能续接
export function setBridgeWorkspace(workspaceId) {
  const id = String(workspaceId || '').trim();
  const list = listBridgeWorkspaces();
  const target = list.find(item => item.id === id);
  if (!target) {
    const known = list.map(item => item.id).join(' / ') || '（无可用工作区）';
    throw new Error(`工作区 ${id || '(空)'} 不存在；可选：${known}`);
  }
  if (!target.writable) {
    throw new Error(`工作区 ${target.id} 未授权写入，无法用于桥任务（控制台 Agent 工作台 → 设置 → 运行与权限，勾选「允许修改 ${target.label}」）`);
  }
  bridgeState.workspaceId = target.id;
  bridgeState.sessionBySender = new Map();
  saveBridgeState(bridgeState);
  return target;
}

export function getBridgeWorkspace() {
  const id = String(bridgeState.workspaceId || DEFAULTS.workspaceId);
  const target = listBridgeWorkspaces().find(item => item.id === id);
  return target || { id, label: id, path: '', writable: false };
}

// 选择思考等级（空串 = 默认）
export function setBridgeVariant(variant) {
  bridgeState.variant = String(variant || '').trim();
  saveBridgeState(bridgeState);
  return bridgeState.variant;
}
