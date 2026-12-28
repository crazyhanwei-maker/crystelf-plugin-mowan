// QQ 合并转发（forward 消息段）读取与上下文展开。
// 兼容两类协议环境：
//   - OneBot v11 / NapCat / Lagrange 等：e.bot.sendApi('get_forward_msg', { id, message_id })
//   - icqq / oicq 进程内协议：e.group.getForwardMsg(id) 或 e.bot.getForwardMsg(id)
// 拉取结果按转发 ID 短期缓存（转发内容生成后不可变），并对条数/字数/超时做保护，
// 任何失败都退化为可读占位文案，绝不抛错阻断群聊对话或群总结。

const FORWARD_CACHE_TTL_MS = 5 * 60 * 1000;
const FORWARD_CACHE_MAX = 200;
const FORWARD_FETCH_TIMEOUT_MS = 5000;
const forwardCache = new Map();

function warnForward(message) {
  const logger = globalThis.logger;
  if (logger?.warn) logger.warn(message);
}

function getBotKey(e = {}) {
  return String(e?.self_id ?? e?.bot?.uin ?? e?.bot_id ?? 'bot');
}

function cacheKeyOf(e, forwardId) {
  return `${getBotKey(e)}:${forwardId}`;
}

export function clearForwardCache() {
  forwardCache.clear();
}

export function isForwardSegment(segment = {}) {
  if (!segment || typeof segment !== 'object') return false;
  const type = String(segment.type || segment.data?.type || '').toLowerCase();
  return type === 'forward';
}

export function getForwardId(segment = {}) {
  const source = segment?.data && typeof segment.data === 'object' ? segment.data : segment;
  const raw = source?.id ?? source?.resid ?? source?.res_id ?? source?.forward_id
    ?? segment?.id ?? '';
  return String(raw || '').trim();
}

// 部分协议端（如 NapCat 的历史消息 / get_msg 默认 parse_mult_msg=true）会直接在
// forward 段上附带已解析的 content（OneBot 节点或完整消息对象数组），可免 API 直接使用。
export function getForwardInlineContent(segment = {}) {
  const candidates = [segment?.content, segment?.data?.content];
  for (const content of candidates) {
    if (Array.isArray(content) && content.length > 0) return content;
  }
  return null;
}

function normalizeSegmentParts(content) {
  const images = [];
  const seenImages = new Set();
  const pushImage = (url) => {
    const value = String(url || '').trim();
    if (!value || seenImages.has(value)) return;
    seenImages.add(value);
    images.push(value);
  };
  if (content === null || content === undefined) return { text: '', images };
  if (typeof content === 'string') {
    const text = content
      .replace(/\[CQ:forward[^\]]*\]/gi, '[合并转发]')
      .replace(/\[CQ:[^\]]*\]/gi, '')
      .trim();
    return { text, images };
  }
  if (Array.isArray(content)) {
    const text = content.map((item) => {
      if (!item || typeof item !== 'object') return typeof item === 'string' ? item : '';
      const type = String(item.type || item.data?.type || '').toLowerCase();
      const data = item.data && typeof item.data === 'object' ? item.data : item;
      if (type === 'text') return String(data.text ?? '');
      if (type === 'at') return `@${data.qq ?? data.id ?? ''}`;
      if (type === 'image') {
        pushImage(data.url || item.url || data.file || '');
        return '[图片]';
      }
      if (type === 'face') return '[表情]';
      if (type === 'record') return '[语音]';
      if (type === 'video') return '[视频]';
      if (type === 'file') return `[文件:${data.name || data.file || ''}]`;
      if (type === 'forward' || type === 'node') return '[合并转发]';
      if (type === 'xml' || type === 'json') return '';
      return '';
    }).join('').trim();
    return { text, images };
  }
  if (typeof content === 'object') {
    return normalizeSegmentParts(content.message ?? content.content ?? content.text ?? '');
  }
  return { text: String(content).trim(), images };
}

function normalizeSegmentContent(content) {
  return normalizeSegmentParts(content).text;
}

// 统一 OneBot（messages 数组）与 icqq（ForwardMessage 节点数组）的返回结构。
// 节点含图片时额外携带 images: 图片 URL 列表（无图片时不加该键，保持原有返回形态）。
export function normalizeForwardNodes(raw) {
  if (!raw) return [];
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'object') {
    if (Array.isArray(raw.data?.messages)) list = raw.data.messages;
    else if (Array.isArray(raw.messages)) list = raw.messages;
    else if (Array.isArray(raw.data?.message)) list = raw.data.message;
    else if (Array.isArray(raw.data)) list = raw.data;
    else if (Array.isArray(raw.message)) list = raw.message;
  }
  const nodes = [];
  const pushNode = (nickname, parts) => {
    if (!parts.text) return;
    const item = { nickname: nickname || '未知用户', text: parts.text };
    if (parts.images.length) item.images = parts.images;
    nodes.push(item);
  };
  for (const node of list) {
    if (!node || typeof node !== 'object') continue;
    // 兼容 { type: 'node', data: { nickname, content, user_id } } 包裹形态
    if (node.data && typeof node.data === 'object' && (
      node.data.nickname || node.data.name || node.data.user_id || node.data.content || node.data.message
    ) && !node.sender && !node.message) {
      const inner = node.data;
      const nickname = String(inner.nickname || inner.name || inner.user_id || inner.uin || '未知用户').trim() || '未知用户';
      // NapCat get_forward_msg 的节点同时带 message（有内容）和 content（空数组占位），
      // 必须优先取非空数组，否则会把整条节点丢成空文本。
      const innerMessage = Array.isArray(inner.message) && inner.message.length > 0 ? inner.message : null;
      const innerContent = Array.isArray(inner.content) && inner.content.length > 0 ? inner.content : null;
      pushNode(nickname, normalizeSegmentParts(innerMessage ?? innerContent ?? inner.content ?? inner.message ?? ''));
      continue;
    }
    const sender = node.sender && typeof node.sender === 'object' ? node.sender : {};
    const nickname = String(
      sender.card || sender.nickname || node.nickname || node.name || node.sender_name
      || sender.user_id || node.user_id || node.qq || node.uin || '未知用户'
    ).trim() || '未知用户';
    pushNode(nickname, normalizeSegmentParts(node.message ?? node.content ?? node.raw_message ?? node.text ?? ''));
  }
  return nodes;
}

function collectForwardNodeImages(nodes = []) {
  const images = [];
  const seen = new Set();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    for (const url of Array.isArray(node?.images) ? node.images : []) {
      const value = String(url || '').trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      images.push(value);
    }
  }
  return images;
}

function getCachedForwardNodes(e, forwardId) {
  const cached = forwardCache.get(cacheKeyOf(e, forwardId));
  if (!cached) return null;
  if (Date.now() - cached.at >= FORWARD_CACHE_TTL_MS) {
    forwardCache.delete(cacheKeyOf(e, forwardId));
    return null;
  }
  return cached.nodes;
}

async function withTimeout(promise, timeoutMs) {
  let timer = null;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
      timer?.unref?.();
    });
    return await Promise.race([Promise.resolve(promise), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchForwardNodes(e = {}, forwardId = '', options = {}) {
  const id = String(forwardId || '').trim();
  const parentMessageId = String(options?.parentMessageId ?? '').trim();
  const cacheId = id || (parentMessageId ? `msg:${parentMessageId}` : '');
  if (!cacheId) return [];
  const cached = getCachedForwardNodes(e, cacheId);
  if (cached) return cached;
  const timeoutMs = Math.max(500, Number(options.timeoutMs) || FORWARD_FETCH_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const attempts = [];
  const bot = e?.bot;
  // 优先用 forward 段自带 id（NapCat/icqq 均可用），失败再回退承载消息的 message_id
  //（OneBot 通用实现 forward 段 id 可能是 res_id，而 get_forward_msg 要 message_id）。
  if (id && typeof bot?.sendApi === 'function') {
    attempts.push(() => bot.sendApi('get_forward_msg', { id, message_id: id }));
  }
  if (parentMessageId && typeof bot?.sendApi === 'function') {
    attempts.push(() => bot.sendApi('get_forward_msg', { message_id: parentMessageId }));
  }
  if (id && typeof e?.group?.getForwardMsg === 'function') {
    attempts.push(() => e.group.getForwardMsg(id));
  }
  if (parentMessageId && parentMessageId !== id && typeof e?.group?.getForwardMsg === 'function') {
    attempts.push(() => e.group.getForwardMsg(parentMessageId));
  }
  if (typeof bot?.getForwardMsg === 'function') {
    attempts.push(() => bot.getForwardMsg(parentMessageId || id));
  }
  let nodes = [];
  for (const attempt of attempts) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const result = await withTimeout(attempt(), Math.max(300, remaining));
      if (!result) continue;
      nodes = normalizeForwardNodes(result);
      if (nodes.length) break;
    } catch (error) {
      warnForward(`[crystelf-forward] 读取合并转发失败(${id || parentMessageId}): ${error?.message || error}`);
    }
  }
  if (nodes.length) {
    forwardCache.set(cacheKeyOf(e, cacheId), { at: Date.now(), nodes });
    while (forwardCache.size > FORWARD_CACHE_MAX) {
      forwardCache.delete(forwardCache.keys().next().value);
    }
  }
  return nodes;
}

export function formatForwardNodesText(nodes = [], options = {}) {
  const maxNodes = Math.max(1, Number(options.maxNodes) || 20);
  const maxNodeChars = Math.max(20, Number(options.maxNodeChars) || 120);
  const maxTotalChars = Math.max(100, Number(options.maxTotalChars) || 1500);
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return '[合并转发消息（内容读取失败）]';
  const total = list.length;
  const shown = list.slice(0, maxNodes);
  const lines = [];
  let used = 0;
  for (const node of shown) {
    const name = String(node?.nickname || '未知用户').replace(/\s+/g, ' ').trim().slice(0, 30) || '未知用户';
    let text = String(node?.text || '').replace(/\s+/g, ' ').trim();
    if (text.length > maxNodeChars) text = `${text.slice(0, maxNodeChars)}…`;
    const line = `${name}: ${text}`;
    if (used + line.length > maxTotalChars) {
      lines.push('…（内容过长，后续已省略）');
      break;
    }
    lines.push(line);
    used += line.length;
  }
  const shownCount = lines.filter(line => !line.startsWith('…（内容过长')).length;
  const parts = [`[合并转发消息 共${total}条]`, ...lines];
  if (total > shownCount) {
    parts.push(`…（其余 ${Math.max(0, total - shownCount)} 条已省略）`);
  }
  parts.push('[合并转发结束]');
  return parts.join('\n');
}

// 展开单个 forward 消息段，返回 { text, images }：text 供文本上下文，images 供多模态图片附件。
// options.budget = { remaining }：同批次上下文里最多主动拉取指定条数（缓存/内联命中不计次），
// 避免群历史上下文或群总结里连续多条合并转发触发大量协议 API 调用。
export async function expandForwardSegment(e = {}, segment = {}, options = {}) {
  const toResult = (nodes) => ({
    text: formatForwardNodesText(nodes, options),
    images: collectForwardNodeImages(nodes),
  });
  const inlineContent = getForwardInlineContent(segment);
  if (inlineContent) {
    const inlineNodes = normalizeForwardNodes(inlineContent);
    if (inlineNodes.length) return toResult(inlineNodes);
  }
  const id = getForwardId(segment);
  const parentMessageId = String(options.parentMessageId ?? '').trim();
  if (!id && !parentMessageId) return { text: '[合并转发消息]', images: [] };
  const cacheId = id || `msg:${parentMessageId}`;
  const budget = options.budget && typeof options.budget === 'object' ? options.budget : null;
  const cached = getCachedForwardNodes(e, cacheId);
  if (!cached && budget) {
    // 必须在任何 await 之前同步预扣预算：否则 Promise.all 并发展开多条历史转发时，
    // 各条都看到 remaining>0 全部放行，预算保护失效。
    if (Number(budget.remaining) <= 0) return { text: '[合并转发消息（未展开）]', images: [] };
    budget.remaining = Math.max(0, Number(budget.remaining || 0) - 1);
  }
  const nodes = cached || await fetchForwardNodes(e, id, { ...options, parentMessageId });
  if (!nodes.length) return { text: '[合并转发消息（内容读取失败）]', images: [] };
  return toResult(nodes);
}

export async function expandForwardSegmentText(e = {}, segment = {}, options = {}) {
  return (await expandForwardSegment(e, segment, options)).text;
}

// 群聊历史上下文块（从旧到新）：原 aiCaller.getSystemPrompt 内的「群聊聊天记录」拼接逻辑，
// 抽成纯函数以便复用与测试；输出格式与原实现完全一致，额外支持 forward 段展开。
export async function buildGroupHistoryContextBlock(history = [], e = {}, options = {}) {
  if (!Array.isArray(history) || history.length === 0) return '';
  const maxMessageLength = Number(options.maxMessageLength) || 100;
  const budget = { remaining: Math.max(0, Number(options.maxForwardExpand ?? 3)) };
  const botUin = e?.bot?.uin ?? e?.self_id ?? '';
  let block = '[群聊聊天记录(从旧到新)]\n';
  for (const message of history) {
    const msgArr = Array.isArray(message?.message) ? message.message : [];
    const senderId = message?.sender?.user_id;
    const senderName = senderId == botUin ? '你' : message?.sender?.nickname;
    const seq = message?.message_id;
    for (const msg of msgArr) {
      if (!msg || typeof msg !== 'object') continue;
      const type = String(msg.type || '').toLowerCase();
      if (type === 'text') {
        let displayText = String(msg.text ?? '');
        if (displayText.length > maxMessageLength) {
          const omittedChars = displayText.length - maxMessageLength;
          displayText = displayText.substring(0, maxMessageLength) + `...(省略${omittedChars}字)`;
        }
        block += `[${senderName},id:${senderId},seq:${seq}]之前说过:${displayText}\n`;
      } else if (type === 'at') {
        if (msg.qq == botUin) {
          block += `[${message.sender?.nickname},id:${senderId},seq:${seq}]之前@了你\n`;
        } else {
          let atNickname = '一个人';
          try {
            const member = await e.group?.pickMember?.(msg.qq);
            atNickname = member?.nickname || '一个人';
          } catch {
            atNickname = '一个人';
          }
          block += `[${senderName},id:${senderId},seq:${seq}]之前@了${atNickname},id是${msg.qq}\n`;
        }
      } else if (type === 'image') {
        block += `[${message.sender?.nickname},id:${senderId},seq:${seq}]之前发送了一张图片(你可能暂时无法查看)\n`;
      } else if (isForwardSegment(msg)) {
        const expanded = await expandForwardSegment(e, msg, {
          ...options,
          budget,
          parentMessageId: message?.message_id ?? message?.messageId,
        });
        if (Array.isArray(options.imageGroups) && expanded.images.length) {
          options.imageGroups.push({
            messageId: seq,
            senderId,
            senderName: message?.sender?.nickname,
            images: expanded.images,
          });
        }
        block += `[${senderName},id:${senderId},seq:${seq}]之前转发了合并转发消息:\n${expanded.text}\n`;
      }
    }
  }
  return block;
}
