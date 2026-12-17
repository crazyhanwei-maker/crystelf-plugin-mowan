// 私聊自循环防护：
// 适配器/外部脚本可能把 Bot 自己发出的私聊回复重新派发成新的私聊消息事件，
// 于是「机器人输出」被当成「用户输入」，经入库 → 表达习惯学习 → 提示词注入后
// 再次触发模型调用，形成不收敛的自循环（同一提示词、同样大小、连续上千次）。
//
// 这里提供三道闸：
// 1. rememberBotReply / isEchoedBotReply：记录本进程发出的私聊文案，回送事件命中即丢弃；
// 2. claimPrivateMessage：补齐私聊缺失的 message ID 去重；
// 3. beginPrivateTurn / endPrivateTurn：补齐私聊缺失的处理中互斥锁。
//
// 纯逻辑、无 I/O、无外部依赖，便于单测。

const DEFAULT_ECHO_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_ECHO_MAX_ENTRIES = 500;
const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_DEDUPE_MAX_ENTRIES = 2000;

/** 归一化文本用于比对：折叠空白、去掉首尾空白，避免排版差异导致漏判 */
export function normalizeEchoText(value = '') {
  return String(value ?? '')
    .replace(/\[CQ:[^\]]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从私聊事件里取「用户真正说的那句话」。
 * 与 extractPrivateUserMessage 的前缀格式保持一致：形如
 * `[昵称,id:123,seq:abc]私聊说:正文`，但也兼容裸文本与 message 段数组。
 */
export function extractEventPlainText(e = {}) {
  const segments = Array.isArray(e?.message) ? e.message : [];
  const fromSegments = segments
    .filter(item => item?.type === 'text' && item.text)
    .map(item => String(item.text))
    .join('')
    .trim();
  const raw = fromSegments || String(e?.msg || '').trim();
  if (!raw) return '';
  // 去掉 [昵称,id:xxx,seq:xxx]私聊说: 之类的前缀，只留正文
  const stripped = raw.replace(/^\[[^\]\n]*\]\s*私聊说\s*[:：]\s*/u, '');
  return normalizeEchoText(stripped || raw);
}

/** 私聊事件的稳定去重键：bot + 用户 + 消息 ID */
function buildPrivateMessageKey(e = {}) {
  const botId = String(e?.self_id ?? e?.bot?.uin ?? e?.bot_id ?? '').trim();
  const userId = String(e?.user_id ?? '').trim();
  const messageId = String(e?.message_id ?? e?.messageId ?? '').trim();
  if (!userId || !messageId || messageId === '0') return '';
  return `${botId}:${userId}:${messageId}`;
}

/**
 * 判断来文是否与该会话最近的机器人回复完全一致。
 * 进程内的 rememberBotReply 记录会在重启后丢失，这条基于会话历史的比对用来兜底。
 * 只比对最近几条 assistant 记录：回送是紧跟发生的，窗口放太宽会误伤用户正常重复的短句。
 */
export function isEchoOfAssistantHistory(messages = [], text = '', recentCount = 3) {
  const normalized = normalizeEchoText(text);
  if (!normalized) return false;
  const assistantMessages = (Array.isArray(messages) ? messages : [])
    .filter(message => message?.role === 'assistant');
  const limit = Number(recentCount) > 0 ? Number(recentCount) : assistantMessages.length;
  return assistantMessages
    .slice(-limit)
    .some(message => normalizeEchoText(message?.content) === normalized);
}

function pruneMap(map, now, windowMs, maxEntries) {
  for (const [key, at] of map) {
    if (now - at > windowMs) map.delete(key);
  }
  if (map.size > maxEntries) {
    // Map 保持插入顺序，淘汰最旧的条目
    const overflow = map.size - maxEntries;
    let removed = 0;
    for (const key of map.keys()) {
      if (removed >= overflow) break;
      map.delete(key);
      removed += 1;
    }
  }
}

/**
 * 创建防护实例。
 * @param {object} [options]
 * @param {() => number} [options.now] 时钟注入，便于单测
 */
export function createPrivateLoopGuard(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const echoWindowMs = Number(options.echoWindowMs) > 0 ? Number(options.echoWindowMs) : DEFAULT_ECHO_WINDOW_MS;
  const echoMaxEntries = Number(options.echoMaxEntries) > 0 ? Number(options.echoMaxEntries) : DEFAULT_ECHO_MAX_ENTRIES;
  const dedupeWindowMs = Number(options.dedupeWindowMs) > 0 ? Number(options.dedupeWindowMs) : DEFAULT_DEDUPE_WINDOW_MS;
  const dedupeMaxEntries = Number(options.dedupeMaxEntries) > 0 ? Number(options.dedupeMaxEntries) : DEFAULT_DEDUPE_MAX_ENTRIES;

  // 用户 -> Map(归一化文案 -> 发出时间)
  const botReplies = new Map();
  const claimedMessages = new Map();
  const activeTurns = new Set();

  /** 记录本进程刚发出的私聊文案（含安全拦截文案），供回送识别 */
  function rememberBotReply(userId, text) {
    const normalizedUser = String(userId ?? '').trim();
    const normalizedText = normalizeEchoText(text);
    if (!normalizedUser || !normalizedText) return false;
    const perUser = botReplies.get(normalizedUser) || new Map();
    perUser.set(normalizedText, now());
    botReplies.set(normalizedUser, perUser);
    pruneMap(perUser, now(), echoWindowMs, echoMaxEntries);
    pruneMap(botReplies, now(), echoWindowMs, echoMaxEntries);
    return true;
  }

  /** 判断该私聊事件是否是本进程自己回复的回送 */
  function isEchoedBotReply(e = {}) {
    const normalizedUser = String(e?.user_id ?? '').trim();
    const text = extractEventPlainText(e);
    if (!normalizedUser || !text) return false;
    const perUser = botReplies.get(normalizedUser);
    if (!perUser) return false;
    const current = now();
    const at = perUser.get(text);
    if (at === undefined) return false;
    if (current - at > echoWindowMs) {
      perUser.delete(text);
      return false;
    }
    return true;
  }

  /**
   * 领取一条私聊消息：同一 (bot, 用户, 消息 ID) 在窗口内只处理一次。
   * 返回 true 表示首次见到、应当处理。
   */
  function claimPrivateMessage(e = {}) {
    const key = buildPrivateMessageKey(e);
    if (!key) return true; // 无 ID 的合成事件不去重，交给回环识别与限流
    const current = now();
    const claimedAt = claimedMessages.get(key);
    if (claimedAt !== undefined && current - claimedAt < dedupeWindowMs) return false;
    claimedMessages.set(key, current);
    pruneMap(claimedMessages, current, dedupeWindowMs, dedupeMaxEntries);
    return true;
  }

  /** 同一私聊会话同一时刻只允许一个处理轮，避免并发叠加请求 */
  function beginPrivateTurn(sessionId) {
    const key = String(sessionId ?? '').trim();
    if (!key) return true;
    if (activeTurns.has(key)) return false;
    activeTurns.add(key);
    return true;
  }

  function endPrivateTurn(sessionId) {
    const key = String(sessionId ?? '').trim();
    if (!key) return;
    activeTurns.delete(key);
  }

  function isPrivateTurnActive(sessionId) {
    return activeTurns.has(String(sessionId ?? '').trim());
  }

  function clearUser(userId) {
    botReplies.delete(String(userId ?? '').trim());
  }

  function reset() {
    botReplies.clear();
    claimedMessages.clear();
    activeTurns.clear();
  }

  function getStats() {
    let echoEntries = 0;
    for (const perUser of botReplies.values()) echoEntries += perUser.size;
    return {
      echoUsers: botReplies.size,
      echoEntries,
      claimedMessages: claimedMessages.size,
      activeTurns: activeTurns.size,
    };
  }

  return {
    rememberBotReply,
    isEchoedBotReply,
    claimPrivateMessage,
    beginPrivateTurn,
    endPrivateTurn,
    isPrivateTurnActive,
    clearUser,
    reset,
    getStats,
  };
}

export const privateLoopGuard = createPrivateLoopGuard();
