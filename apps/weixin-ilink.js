// 微信 ilink bot 桥（官方 ClawBot 开放接口）：主人白名单私聊 → #agent / #灵晶状态
// plugin 为 Yunzai 运行时注入的全局基类（与其他 apps 一致，不 import）
// 登录：#微信机器人登录 拿登录链接扫码（二维码内容输出到终端/控制台日志）
import fs from 'fs';
import path from 'path';
import ConfigControl from '../lib/config/configControl.js';
import { setBridgePollerRunning } from '../lib/weixin/bridgeState.js';
import {
  loadCredentials,
  clearCredentials,
  loginByQrcode,
  longPollUpdates,
  sendTextMessage,
  sendImageMessage,
  extractTextFromMessage,
  probeQrEndpoint,
  extractIncomingAttachments,
} from '../lib/weixin/ilinkClient.js';
import {
  createAgentChatBridge,
  buildFollowUpHint,
  getBridgeState,
  getBridgeProvider,
  setBridgeEnabled,
  setBridgeProvider,
  getSharedBridgeConsole,
  listAvailableModels,
  setBridgePendingQuestion,
  getBridgePendingQuestion,
  clearBridgePendingQuestion,
  setBridgePendingPermission,
  getBridgePendingPermission,
  clearBridgePendingPermission,
  setBridgeModel,
  setBridgeVariant,
  listBridgeWorkspaces,
  setBridgeWorkspace,
  getBridgeWorkspace,
  getBridgeTexts,
  renderBridgeText,
} from '../lib/agent/agentChatBridge.js';
import { downloadSafeRemoteImage } from '../lib/net/safeRemoteUrl.js';

// QQ 侧 #agent 图片附件约束（与工作台 normalizeTaskAttachments 对齐）：
// 附件合计解码后 ≤5MB，单张/合计超限的图直接跳过，避免整个任务在 createTask 被拒
const QQ_AGENT_IMAGE_TOTAL_BYTES_LIMIT = 5 * 1024 * 1024;

// 按魔数判定图片类型，认不出返回空（工作台白名单仅 PNG/JPEG/WEBP/GIF/BMP）
function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.slice(0, 6).toString('latin1').startsWith('GIF8')) return 'image/gif';
  if (buffer.slice(0, 4).toString('latin1') === 'RIFF' && buffer.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buffer.slice(0, 2).toString('latin1') === 'BM') return 'image/bmp';
  return '';
}

// ── 跨消息状态必须放模块级 ──
// Miao-Yunzai 的 loader 每条消息都会 new 一遍插件类（loader.js:211），
// 实例字段（this.xxx）在 QQ 侧每条消息都是新的，跨消息状态全部失效。
const bridgeAttachmentStash = new Map();
const bridgeFailedPromptCache = new Map();
const bridgeFullTextCache = new Map();
let bridgeTaskSwitchChoices = new Map();
// 对话式跟进窗口：任务结论推送后 10 分钟内，直接发消息即在同一会话里继续（QQ 私聊 / 微信通用）
const bridgeFollowupWindows = new Map();

// 审批回复归一化：1/批准 → once，2/总是 → always，3/拒绝 → reject（空串表示不是审批回复）
function normalizePermissionChoice(text = '') {
  const value = String(text || '').trim().toLowerCase();
  if (['1', '批准', '同意', '允许', 'ok', 'yes', 'y'].includes(value)) return 'once';
  if (['2', '总是', '总是批准', 'always'].includes(value)) return 'always';
  if (['3', '拒绝', '不允许', 'reject', 'no', 'n'].includes(value)) return 'reject';
  return '';
}

const logger = globalThis.logger || console;

const MessageTypeUSER = 1; // ilink message_type: 1=USER 2=BOT

// 轮询单例：模块级状态（QQ 侧每条指令都会触发 ensurePoller，实例字段会导致循环叠加、消息重复处理）
const pollerState = { running: false, generation: 0, started: false };

// 最小轮询间隔：长轮询正常时服务端会把请求挂住（约 35s），一轮耗时远超下限、不额外等待；
// 服务端也可能立即返回空结果，此时循环若没有下限就会以网络往返速度空转
// （实测约 7 次/秒），既浪费流量又容易触发第三方限流。
const MIN_POLL_INTERVAL_MS = 1000;
const MIN_POLL_JITTER_MS = 200;

// 每个会话只保留最近一条消息的 contextToken（sendMessage 必须回传）
const sessionContexts = new Map();

function readConfig() {
  try {
    return ConfigControl.get('config') || {};
  } catch {
    return {};
  }
}

function resolveAllowedWeixinIds(config = {}) {
  // 权限模型：bot 挂在主人微信上，扫码登录即主人授权，默认放行所有私聊用户。
  // 白名单是可选收紧项：仅当配置了非空 allowedUsers 时才过滤。
  const raw = config?.weixinIlink?.allowedUsers;
  const list = Array.isArray(raw) ? raw : [];
  return new Set(list.map(item => String(item ?? '').trim()).filter(Boolean));
}

// 长文本按行边界切块：微信单条过长会被截断
function splitTextChunks(text, limit = 1000) {
  const source = String(text || '').trim();
  if (!source) return [];
  const chunks = [];
  let current = '';
  for (const line of source.split('\n')) {
    if (line.length > limit) {
      if (current) { chunks.push(current); current = ''; }
      for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
      continue;
    }
    if ((current + '\n' + line).length > limit && current) {
      chunks.push(current);
      current = line;
      continue;
    }
    current = current ? `${current}\n${line}` : line;
  }
  if (current) chunks.push(current);
  return chunks;
}

// 适配器上报的自身消息（OneBot message_sent）不能当作用户输入：
// 部分适配器/框架会把自身消息转成普通 message 事件分发（raw 里仍保留 post_type=message_sent），
// 若不过滤，机器人自己发出的回执/通知会被 qqFollowUp 当成主人的跟进而回一句"已加入队列"，
// 这句回复又被上报回来，形成无限刷屏。命中以下任一特征即视为自身消息。
export function isSelfQqEvent(e = {}) {
  if (!e) return false;
  if (e.isSelf === true) return true;
  if (String(e.post_type || '') === 'message_sent') return true;
  if (e.raw) {
    let rawValue = e.raw;
    // raw 可能是 JSON 字符串，也可能被框架再包一层字符串，最多解开两层
    for (let depth = 0; depth < 2 && typeof rawValue === 'string'; depth += 1) {
      try {
        rawValue = JSON.parse(rawValue);
      } catch {
        break;
      }
    }
    if (rawValue && typeof rawValue === 'object') {
      // 能解析成对象时以对象字段为准，不扫消息正文避免误判
      if (rawValue.post_type === 'message_sent') return true;
    } else if (typeof e.raw === 'string' && /["'\\]*post_type["'\\]*\s*[:=]\s*["'\\]*message_sent/.test(e.raw)) {
      return true;
    }
  }
  const selfId = String(e.self_id ?? e.bot?.uin ?? e.bot_id ?? '').trim();
  const userId = String(e.user_id ?? '').trim();
  const senderId = String(e.sender?.user_id ?? '').trim();
  if (selfId && (userId === selfId || senderId === selfId)) return true;
  const botUins = globalThis.Bot?.uin;
  const uinList = Array.isArray(botUins) ? botUins : [botUins];
  if (userId && uinList.some(uin => uin !== undefined && uin !== null && String(uin).trim() === userId)) return true;
  return false;
}

function extractIncomingMessage(update = {}) {  // 官方结构：WeixinMessage 平铺（无 msg 包裹层），文本在 item_list
  const content = extractTextFromMessage(update).trim();
  const senderId = String(update?.from_user_id || '').trim();
  const contextToken = String(update?.context_token || '').trim();
  const messageType = Number(update?.message_type || 0);
  return { senderId, content, contextToken, messageType };
}

export class weixinIlink extends plugin {
  constructor() {
    super({
      name: 'weixin-ilink',
      dsc: '微信 ilink bot 官方接口桥：主人私聊 #agent / #灵晶状态',
      event: 'message',
      priority: -900,
      rule: [
        { reg: '^#微信机器人登录$', fnc: 'startLogin', permission: 'master' },
        { reg: '^#微信机器人登出$', fnc: 'logout', permission: 'master' },
        { reg: '^#微信机器人状态$', fnc: 'bridgeStatus', permission: 'master' },
        { reg: '^#微信机器人诊断$', fnc: 'diagnose', permission: 'master' },
        { reg: '^#agent开关$', fnc: 'toggleAgent', permission: 'master' },
        // 设定桥任务的默认工作区：必须排在 '^#agent (.+)$' 之前，否则会被它吞掉
        { reg: '^#agent工作区(?:\\s+(.*))?$', fnc: 'setAgentWorkspace', permission: 'master' },
        { reg: '^#切换agent(?:\\s+(opencode|zcode))?$', fnc: 'switchAgentProvider', permission: 'master' },
        { reg: '^#agent停止$', fnc: 'stopAgent', permission: 'master' },
        { reg: '^#agent (.+)$', fnc: 'runAgentTask', permission: 'master' },
        // 模型提问转发到 QQ 后的作答/跳过入口
        { reg: '^#(?:回答|跳过)(?:\\s+([\\s\\S]+))?$', fnc: 'answerQuestion', permission: 'master' },
        // QQ 侧斜杠指令（/模型 /思考等级 /进展 等）：与微信桥共用 handleSlashCommand，回复走 e.reply
        // TRSS-Yunzai 开了 bot["/→#"] 会把开头 / 归一化成 #，规则必须同时兼容 # / #/ 前缀
        // 不能声明 permission: 'master'：群里的 #重置会话 属于 AI 群聊（清群历史），
        // 一旦权限拦截，内核会直接回“暂无权限”并中断分发，普通群员就清不了群聊会话。
        // 群聊权限在 qqSlashCommand 内自判：仅 #重置会话/#重置对话 放行给 ai.js，
        // 其余桥指令（#模型/#压缩/#进展…）在群里仍可用，但只允许主人。
        { reg: '^[#/]+(模型|思考等级|当前配置|配置|停止|进展|压缩|恢复|归档|任务列表|任务|新建任务|新建会话|会话重置|重置会话|取消|退出)(\\s|$)', fnc: 'qqSlashCommand' },
        // QQ 私聊对话式跟进：任务执行中 / 结论窗口期内的纯文本消息并入当前会话（放最后，不抢具体指令）。
        // 注意：兜底正则能匹配所有群消息，绝不能声明 permission: 'master'——内核 loader 会对每条
        // 匹配的非主人消息回复“暂无权限”并中断全部分发（群里就是轰炸+吞消息），权限在 qqFollowUp 内自判
        { reg: '^(?!#|/|／).+', fnc: 'qqFollowUp', log: false },
      ],
    });
    // 延迟启动轮询：Yunzai 装载完成后自起
    setTimeout(() => this.ensurePoller().catch(error => logger.warn(`[weixin-ilink] 轮询启动失败：${error.message}`)), 8000);
  }

  getCredentials() {
    return loadCredentials();
  }

  // 长轮询主循环：游标增量拉消息 → 白名单过滤 → 分发
  async ensurePoller() {
    if (pollerState.running || pollerState.started) return; // started: 启动中防竞态
    const credentials = this.getCredentials();
    if (!credentials?.botToken) return;
    pollerState.running = true;
    pollerState.started = true;
    setBridgePollerRunning(true);
    // 单例保证：杀掉旧 generation 的循环（正常不会存在，双保险）
    const myGeneration = ++pollerState.generation;
    logger.info('[weixin-ilink] 微信桥轮询已启动');
    const loop = async () => {
      let backoffMs = 0;
      let failureCount = 0;
      while (pollerState.running && pollerState.generation === myGeneration) {
        const pollStartedAt = Date.now();
        try {
          const { updates, cursorBuf } = await longPollUpdates({
            token: credentials.botToken,
            cursorBuf: pollerState.cursorBuf || '',
          });
          pollerState.cursorBuf = cursorBuf || pollerState.cursorBuf;
          failureCount = 0;
          backoffMs = 0;
          for (const update of updates) {
            await this.handleIncoming(update, credentials.botToken).catch(error => {
              logger.warn(`[weixin-ilink] 处理消息失败：${error.message}`);
            });
          }
        } catch (error) {
          failureCount += 1;
          backoffMs = failureCount <= 5 ? 2000 : 30000;
          logger.warn(`[weixin-ilink] 长轮询失败（连续 ${failureCount} 次）：${error.message}，${backoffMs}ms 后重试`);
        }
        // 服务端立即返回（未按长轮询挂住）时补足最小间隔，避免成功分支空转；
        // 处理消息本身的耗时也算在间隔内，正常情况下不会引入额外延迟
        if (!backoffMs) {
          const elapsed = Date.now() - pollStartedAt;
          if (elapsed < MIN_POLL_INTERVAL_MS) {
            await new Promise(resolve => setTimeout(resolve, MIN_POLL_INTERVAL_MS - elapsed + Math.random() * MIN_POLL_JITTER_MS));
          }
        }
        if (backoffMs) await new Promise(resolve => setTimeout(resolve, backoffMs));
      }
      if (pollerState.generation === myGeneration) {
        pollerState.started = false;
        pollerState.running = false;
        setBridgePollerRunning(false);
      }
    };
    loop();
  }

  // 失败任务的可重试缓存：senderId -> { prompt, at }（30 分钟内回复「重试」可原样重跑）
  stashFailedPrompt(senderId, prompt) {
    if (!bridgeFailedPromptCache) bridgeFailedPromptCache = new Map();
    bridgeFailedPromptCache.set(senderId, { prompt: String(prompt || ''), at: Date.now() });
  }

  getFailedPrompt(senderId) {
    const entry = bridgeFailedPromptCache?.get(senderId) || null;
    if (!entry) return null;
    if (Date.now() - entry.at > 30 * 60 * 1000) {
      bridgeFailedPromptCache.delete(senderId);
      return null;
    }
    return entry.prompt;
  }

  // 待投喂给 Agent 的图片：senderId -> { attachments, askedAt }（5 分钟过期）
  stashAttachments(senderId, attachments) {
    if (!bridgeAttachmentStash) bridgeAttachmentStash = new Map();
    const existing = this.takeAttachments(senderId) || [];
    bridgeAttachmentStash.set(senderId, { attachments: [...existing, ...attachments].slice(0, 5), askedAt: Date.now() });
  }

  takeAttachments(senderId) {
    const entry = bridgeAttachmentStash?.get(senderId) || null;
    if (!entry) return null;
    bridgeAttachmentStash.delete(senderId); // take 语义：取走即清空
    if (Date.now() - entry.askedAt > 5 * 60 * 1000) return null;
    return entry.attachments;
  }

  clearAttachments(senderId) {
    bridgeAttachmentStash?.delete(senderId);
  }

  async handleIncoming(update, token) {
    const { senderId, content, contextToken, messageType } = extractIncomingMessage(update);
    if (!senderId) return;
    if (messageType !== MessageTypeUSER && messageType !== 0) return; // 只处理用户消息(1)，0 视为兼容

    // 图片消息：先提取暂存（5 分钟内发的任务描述会自动带上）
    let incomingAttachments = [];
    try {
      incomingAttachments = await extractIncomingAttachments(update, { logger });
    } catch (error) {
      logger.warn(`[weixin-ilink] 图片提取失败：${error.message}`);
    }
    if (incomingAttachments.length) {
      this.stashAttachments(senderId, incomingAttachments);
      if (!content) {
        await this.sendTo(senderId, `收到 ${incomingAttachments.length} 张图片（保留 5 分钟）。发 /新建任务 后描述任务，或直接发任务描述，图片会一并交给 Agent。`, token);
        return;
      }
    }
    if (!content) return;
    if (messageType !== MessageTypeUSER && messageType !== 0) return; // 只处理用户消息(1)，0 视为兼容
    if (contextToken) sessionContexts.set(senderId, contextToken);
    const allowed = resolveAllowedWeixinIds(readConfig());
    if (allowed.size && !allowed.has(senderId)) {
      logger.info(`[weixin-ilink] 已拒绝非白名单用户 ${senderId}`);
      return;
    }
    const trimmed = content.trim();
    if (/^#微信机器人/.test(trimmed)) return; // 管理指令走 QQ 侧

    // ── 斜杠指令（微信侧专用）──
    if (trimmed.startsWith('/')) {
      await this.handleSlashCommand(senderId, trimmed, token);
      return;
    }

    // ── 「看全文」：取回最近一次长结论的纯文本（任务模式里也优先响应）──
    if (/^(看全文|全文)$/.test(trimmed)) {
      const fullText = this.takeFullText(senderId);
      if (!fullText) {
        await this.sendTo(senderId, '暂无可查看的长文。长结论任务完成后 10 分钟内回复「看全文」有效。', token);
        return;
      }
      for (const chunk of splitTextChunks(fullText, 1000)) {
        await this.sendTo(senderId, chunk, token);
      }
      return;
    }

    // ── 任务列表后的编号：切换到对应会话（仅刚看完列表后的下一条数字消息生效）──
    if (/^\d+$/.test(trimmed) && bridgeTaskSwitchChoices?.has(`${senderId}:${Number(trimmed) - 1}`)) {
      const targetId = bridgeTaskSwitchChoices.get(`${senderId}:${Number(trimmed) - 1}`);
      bridgeTaskSwitchChoices.delete(`${senderId}:${Number(trimmed) - 1}`);
      bridgeTaskSwitchChoices.clear(); // 一次性选择：消费任意编号后整表作废（避免残留旧列表误触）
      try {
        const switched = this.getBridge(senderId).switchSession(targetId);
        let ctxLine = '';
        const tasks = this.getBridge(senderId).listMyTasks?.(20) || [];
        const matched = tasks.find(t => t.id === switched.id);
        if (matched && matched.contextLimit > 0 && matched.contextUsage > 0) {
          const percent = Math.min(100, Math.round((matched.contextUsage / matched.contextLimit) * 100));
          ctxLine = `上下文已用 ${percent}%${percent > 70 ? '（偏高：可能遗忘早期细节，可用 /会话重置 重开）' : ''}。`;
        }
        await this.sendTo(senderId, `已切换到「${switched.title.slice(0, 24)}」的会话：之后发 /新建任务 或直接发 #agent <任务> 会接着它的上下文继续。${ctxLine}`, token);
      } catch (error) {
        await this.sendTo(senderId, `切换失败：${error.message}`, token);
      }
      return;
    }
    // 数字没匹配到切换选择 → 清掉过期选择表，走正常流程
    if (/^\d+$/.test(trimmed) && bridgeTaskSwitchChoices?.size) {
      bridgeTaskSwitchChoices.clear();
    }

    // ── 「重试」：30 分钟内失败过的任务原样重跑（描述 + 模型/思考等级都是当前配置）──
    if (/^重试$/.test(trimmed)) {
      const failedPrompt = this.getFailedPrompt(senderId);
      if (!failedPrompt) {
        await this.sendTo(senderId, '暂无可重试的失败任务（失败后 30 分钟内回复「重试」有效）。', token);
        return;
      }
      const bridge = this.getBridge(senderId);
      if (await bridge.isBusy()) {
        await this.sendTo(senderId, '当前有任务在执行中，结束后再回「重试」。', token);
        return;
      }
      await this.sendTo(senderId, `重试上次失败的任务：${failedPrompt.slice(0, 60)}${failedPrompt.length > 60 ? '…' : ''}`, token);
      await this.dispatchAgent(senderId, failedPrompt, token);
      return;
    }

    // ── 任务模式（/新建任务 进入，黏性）：除 / 指令与 # 指令外的消息都作为当前任务指令 ──
    if (this.taskModeUsers?.has(senderId) && !trimmed.startsWith('#') && !trimmed.startsWith('/')) {
      await this.handleTaskMessage(senderId, trimmed, token);
      return;
    }

    // ── 对话式跟进窗口：刚结束的任务 10 分钟内，普通消息直接在同一会话里继续 ──
    if (this.takeFollowupWindow(senderId) && !trimmed.startsWith('#') && !trimmed.startsWith('/')) {
      await this.handleTaskMessage(senderId, trimmed, token);
      return;
    }

    if (/^#agent停止$/i.test(trimmed)) {
      const bridge = this.getBridge(senderId);
      const stopped = await bridge.cancelActive();
      await this.sendTo(senderId, stopped ? '已发送取消请求，当前桥接任务将中断。' : '当前没有运行中的桥接任务。', token);
      return;
    }
    if (/^#agent\s+/i.test(trimmed)) {
      await this.dispatchAgent(senderId, trimmed.replace(/^#agent\s+/i, ''), token);
      return;
    }
    if (/^#agent$/i.test(trimmed)) {
      await this.sendTo(senderId, this.buildGuide(), token);
      return;
    }
    if (/^#灵晶状态$/.test(trimmed)) {
      // 图片版优先（微信 bot 支持图片），失败降级文字版
      try {
        const { buildStatusData } = await import('./status.js');
        const { renderStatusImage } = await import('../lib/system/statusImageRenderer.js');
        const imagePath = await renderStatusImage(await buildStatusData({ self_id: 'weixin-ilink', adapter_name: 'weixin-ilink' }));
        const imageBuffer = fs.readFileSync(imagePath);
        await this.sendImageTo(senderId, imageBuffer, token);
        return;
      } catch (error) {
        logger.warn(`[weixin-ilink] 状态图发送失败，降级文字版：${error.message}`);
        const { buildStatusText } = await import('./status.js');
        const text = await buildStatusText({ self_id: 'weixin-ilink', adapter_name: 'weixin-ilink' });
        await this.sendTo(senderId, text, token);
        return;
      }
    }
    // 非指令内容：任务进行中则回报最近进展，否则给使用引导
    const progress = this.getBridge(senderId).getProgress?.();
    if (progress?.running) {
      const elapsed = progress.startedAt ? Math.max(1, Math.round((Date.now() - progress.startedAt) / 1000)) : 0;
      await this.sendTo(senderId, [
        `任务执行中（已 ${elapsed} 秒）`,
        progress.text ? `最近进展：${progress.text}` : '暂未产生新的进展。',
        '完成后会推送结论；发送 #agent停止 或 /停止 可中断。',
      ].join('\n'), token);
      return;
    }
    if (!this.greetedUsers) this.greetedUsers = new Set();
    if (this.greetedUsers.has(senderId)) {
      await this.sendTo(senderId, '发 #agent 可查看用法。', token);
      return;
    }
    this.greetedUsers.add(senderId);
    await this.sendTo(senderId, this.buildGuide(), token);
  }

  // ── 斜杠指令分发 ──
  async handleSlashCommand(senderId, text, token) {
    const [rawCmd, ...rest] = text.slice(1).split(/\s+/);
    const cmd = rawCmd.toLowerCase();
    const arg = rest.join(' ').trim();

    // 微信侧保留 /帮助；QQ 侧 #帮助 已从规则表移除（归还原插件）
    if (cmd === '帮助' || cmd === 'help' || cmd === 'start') {
      await this.sendTo(senderId, this.buildGuide(), token);
      return;
    }
    if (cmd === '新建任务') {
      if (!this.taskModeUsers) this.taskModeUsers = new Set();
      this.taskModeUsers.add(senderId);
      await this.sendTo(senderId, [
        '已进入任务模式（全权限）：接下来直接发消息即可。',
        '· 任务执行中发的消息会作为后续指令并入当前任务',
        '· 任务结束后发的消息会在同一会话里继续（上下文保留）',
        '· / 开头的指令随时可用（/取消 退出任务模式）',
        '现在请直接发送任务内容。',
      ].join('\n'), token);
      return;
    }
    if (cmd === '取消' || cmd === '退出') {
      const inTask = this.taskModeUsers?.delete(senderId);
      await this.sendTo(senderId, inTask
        ? '已退出任务模式，需要时再发 /新建任务。'
        : '当前不在任务模式；运行中的任务用 /停止 或 #agent停止 中断。', token);
      return;
    }
    if (cmd === '模型') {
      await this.handleModelCommand(senderId, arg, token);
      return;
    }
    if (cmd === '思考等级') {
      await this.handleVariantCommand(senderId, arg, token);
      return;
    }
    if (cmd === '当前配置' || cmd === '配置') {
      const state = getBridgeState();
      await this.sendTo(senderId, [
        '当前配置',
        `Agent 后端：${getBridgeProvider() === 'zcode' ? 'ZCode（一次性子进程，无逐条审批）' : 'OpenCode（常驻服务，审批卡）'}`,
        `模型：${state.model || '默认（服务端决定）'}`,
        `思考等级：${state.variant || '默认'}`,
        `Agent 桥：${state.enabled ? '开启' : '关闭'}`,
      ].join('\n'), token);
      return;
    }
    if (cmd === '停止' || cmd === '停止任务' || cmd === 'stop') {
      const bridge = this.getBridge(senderId);
      const stopped = await bridge.cancelActive();
      await this.sendTo(senderId, stopped ? '已发送取消请求，当前任务将中断（含排队的后续指令）。' : '当前没有运行中的任务。', token);
      return;
    }
    if (cmd === '进展') {
      const progress = this.getBridge(senderId).latestProgress?.() || { running: false, text: '当前没有可查询的任务。' };
      const head = progress.running
        ? `⏳ ${progress.status === 'queued' ? `排队中（第 ${progress.queuePosition || 1} 位）` : `运行中（已 ${progress.elapsedSec} 秒）`}`
        : `任务不在运行中（状态：${progress.status || '无'}）`;
      await this.sendTo(senderId, `${head}
最新：${String(progress.text || '').slice(0, 300)}`, token);
      return;
    }
    if (cmd === '压缩') {
      const bridge = this.getBridge(senderId);
      if (await bridge.isBusy()) {
        await this.sendTo(senderId, '任务执行中不能压缩，等本轮结束。', token);
        return;
      }
      try {
        const result = await bridge.compactSession();
        const percent = result?.limit > 0 ? `，当前约 ${Math.min(100, Math.round((result.usage / result.limit) * 100))}%` : '';
        await this.sendTo(senderId, `✅ 上下文已压缩${percent}。模型可以继续较长对话了。`, token);
      } catch (error) {
        await this.sendTo(senderId, `压缩失败：${error.message}`, token);
      }
      return;
    }
    if (cmd === '恢复') {
      const bridge = this.getBridge(senderId);
      if (await bridge.isBusy()) {
        await this.sendTo(senderId, '当前有任务在执行中，不能恢复其他任务。', token);
        return;
      }
      const resumable = bridge.findResumable?.();
      if (!resumable) {
        await this.sendTo(senderId, '没有可恢复的任务（只有服务重启时被中断的任务可以恢复）。', token);
        return;
      }
      await this.sendTo(senderId, `正在恢复中断任务「${resumable.title.slice(0, 30)}」，完成后结论会推给你。`, token);
      try {
        await bridge.resumeInterrupted({
          onProgressReply: line => this.sendTo(senderId, line).catch(() => { }),
          onResultReply: result => this.sendReport(senderId, result, token).catch(() => { }),
          onEventNotice: notice => {
            if (notice?.type === 'cancel-external') this.sendTo(senderId, 'ℹ 任务在控制台被取消。', token).catch(() => { });
          },
        });
      } catch (error) {
        await this.sendTo(senderId, `恢复失败：${error.message}`, token);
      }
      return;
    }
    if (cmd === '归档') {
      const bridge = this.getBridge(senderId);
      if (await bridge.isBusy()) {
        await this.sendTo(senderId, '任务执行中不能归档，先发 /停止。', token);
        return;
      }
      const result = bridge.archiveTasks?.();
      await this.sendTo(senderId, result?.archived
        ? `已归档 ${result.archived} 条已结束的任务（/任务列表 更清爽了）。`
        : '没有可归档的任务（运行中的不会被动）。', token);
      return;
    }
    if (cmd === '任务列表' || cmd === '任务') {
      const tasks = this.getBridge(senderId).listMyTasks?.(5) || [];
      if (!tasks.length) {
        await this.sendTo(senderId, '最近没有你的桥任务。发 /新建任务 开始一个。', token);
        return;
      }
      const ICONS = { success: '✅', error: '❌', running: '⏳', pending: '🕐', queued: '⏸', canceled: '✋', timeout: '⚠', interrupted: '⟳' };
      const lines = tasks.map((task, index) => {
        const ctx = task.contextLimit > 0 && task.contextUsage > 0 ? `，上下文 ${Math.min(100, Math.round((task.contextUsage / task.contextLimit) * 100))}%` : '';
        const warn = task.contextLimit > 0 && task.contextUsage / Math.max(1, task.contextLimit) > 0.7 ? '⚠' : '';
        const queue = task.status === 'queued' && task.queuePosition > 0 ? `，排队第 ${task.queuePosition} 位` : '';
        return `${index + 1}. ${ICONS[task.status] || '·'} ${warn}${task.title.slice(0, 22)}（${task.status}，${Math.max(1, Math.round(task.elapsedMs / 1000))} 秒${queue}${ctx}）`;
      });
      // 记住编号 -> taskId：接下来一条纯数字消息会被当作"切换到该会话"
      bridgeTaskSwitchChoices = new Map(tasks.map((task, index) => [`${senderId}:${index}`, task.id]));
      await this.sendTo(senderId, [
        '最近任务',
        ...lines,
        '',
        '回复编号切换到该会话继续对话；不切换直接发别的指令即可。',
      ].join(String.fromCharCode(10)), token);
      return;
    }
    if (cmd === '新建会话' || cmd === '会话重置' || cmd === '重置会话') {
      const bridge = this.getBridge(senderId);
      if (await bridge.isBusy()) {
        await this.sendTo(senderId, '任务执行中不能新建会话，先发 /停止。', token);
        return;
      }
      bridge.resetSession?.();
      await this.sendTo(senderId, '✅ 已切到全新会话：下一条 #agent 任务不再接着之前的上下文（旧任务仍可在 /任务列表 里回复编号切回）。', token);
      return;
    }
    if (cmd === '灵晶状态' || cmd === '状态') {
      try {
        const { buildStatusData } = await import('./status.js');
        const data = await buildStatusData({ self_id: 'weixin-ilink', adapter_name: 'weixin-ilink' });
        await this.sendTo(senderId, this.buildCompactStatus(data), token);
      } catch (error) {
        await this.sendTo(senderId, `状态获取失败：${error.message}`, token);
      }
      return;
    }
    await this.sendTo(senderId, this.buildGuide(), token);
  }

  // /状态 的精简文字版（微信文本消息，控制在十几行内）
  buildCompactStatus(data) {
    const rowMap = new Map((Array.isArray(data?.rows) ? data.rows : []).map(([label, value]) => [label, value]));
    const resources = data?.resources || {};
    const ai = data?.aiUsage || {};
    const state = getBridgeState();
    return [
      `灵晶状态：${data?.statusText || '未知'}`,
      `版本：${rowMap.get('插件版本') || '未知'}`,
      `运行时长：${rowMap.get('运行时长') || '未知'}`,
      `内存：${Number.isFinite(Number(resources.memoryPercent)) ? Number(resources.memoryPercent).toFixed(1) : '?'}%  CPU：${Number.isFinite(Number(resources.cpuPercent)) ? Number(resources.cpuPercent).toFixed(1) : '?'}%`,
      `今日 AI：${ai.requestCountText || 0} 次 / ${ai.totalTokensText || 0} tokens`,
      `成本：${ai.costText || '未启用'}`,
      `Agent 桥：${state.enabled ? '开启' : '关闭'} · 模型：${state.model || '默认'}`,
      `思考等级：${state.variant || '默认'}`,
    ].join('\n');
  }

  // /模型 [编号|名称]：列出或选择模型。
  // 列表为空多半是 OpenCode 没跑：首次请求会触发运行时拉起，等一会重试两次再放弃
  async fetchModelsWithWake(senderId, token) {
    const wakeDelayMs = this.modelWakeDelayMs || 15000;
    let models = await (this.listModels || listAvailableModels)();
    if (models.length) return models;
    await this.sendTo(senderId, 'OpenCode 未运行，正在唤醒（首次约需 20~40 秒）…', token);
    for (let attempt = 0; attempt < 2; attempt++) {
      await new Promise(resolve => setTimeout(resolve, wakeDelayMs));
      models = await (this.listModels || listAvailableModels)();
      if (models.length) return models;
    }
    return [];
  }

  async handleModelCommand(senderId, arg, token) {
    let models = await this.fetchModelsWithWake(senderId, token);
    if (!models.length) {
      await this.sendTo(senderId, '唤醒超时：OpenCode 仍不可用。发 #微信机器人诊断 查看原因。', token);
      return;
    }
    if (!arg) {
      const state = getBridgeState();
      const lines = models.slice(0, 15).map((model, index) => `${index + 1}. ${model.name}${model.id !== model.name ? ` (${model.id})` : ''}${model.reasoning ? ' 🧠' : ''}`);
      lines.push('', `当前：${state.model || '默认'}${state.model && state.modelProviderId ? `（${state.modelProviderId}）` : ''}`, '选择：/模型 <编号或名称>；/模型 0 恢复默认');
      await this.sendTo(senderId, lines.join('\n'), token);
      return;
    }
    const state = getBridgeState();
    let picked = null;
    if (/^\d+$/.test(arg)) {
      const index = Number(arg) - 1;
      if (arg === '0') {
        setBridgeModel('');
        await this.sendTo(senderId, '已恢复默认模型。', token);
        return;
      }
      picked = models.slice(0, 15)[index] || null;
    } else {
      const query = arg.toLowerCase();
      picked = models.find(m => m.id.toLowerCase() === query || m.name.toLowerCase() === query)
        || models.find(m => m.name.toLowerCase().includes(query) || m.id.toLowerCase().includes(query)) || null;
    }
    if (!picked) {
      await this.sendTo(senderId, `未找到模型「${arg}」，发 /模型 查看列表。`, token);
      return;
    }
    setBridgeModel(picked.id, picked.providerId || '');
    await this.sendTo(senderId, `模型已切换：${picked.name}（${picked.providerId || '默认'}）${picked.reasoning ? ' · 支持思考' : ''}。对下一个任务生效；运行中的任务不受影响。`, token);
  }

  // /思考等级 [编号|名称]
  async handleVariantCommand(senderId, arg, token) {
    const state = getBridgeState();
    const VARIANTS = [['', '默认'], ['minimal', '最低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高'], ['max', '最大']];
    if (!arg) {
      const current = VARIANTS.find(([value]) => value === state.variant);
      const lines = VARIANTS.map(([value, label], index) => `${index}. ${label}${value === state.variant ? ' ✓' : ''}`);
      lines.push('', '选择：/思考等级 <编号或名称>；/思考等级 0 恢复默认');
      await this.sendTo(senderId, lines.join('\n'), token);
      return;
    }
    const query = arg.toLowerCase();
    let matched = null;
    if (/^\d+$/.test(query)) {
      const index = Number(query);
      if (index < 0 || index >= VARIANTS.length) {
        await this.sendTo(senderId, `编号超出范围（0~${VARIANTS.length - 1}）。发 /思考等级 查看列表。`, token);
        return;
      }
      matched = VARIANTS[index];
    } else {
      matched = VARIANTS.find(([value]) => value === query) || VARIANTS.find(([, label]) => label === arg) || null;
    }
    if (!matched) {
      await this.sendTo(senderId, `未知的思考等级「${arg}」。可选：最低/低/中/高/极高/最大，或发 /思考等级 查看列表。`, token);
      return;
    }
    setBridgeVariant(matched[0]);
    await this.sendTo(senderId, `思考等级已切换：${matched[1] || '默认'}${matched[0] ? `（${matched[0]}）` : ''}`, token);
  }

  buildGuide() {
    return [
      '灵晶 Agent 微信桥已就绪。可用指令：',
      '',
      '① /新建任务 —— 进入任务模式（推荐）',
      '   之后直接发消息即任务；执行中发的消息会作为后续指令并入当前任务，',
      '   任务结束后继续发消息会在同一会话里接着聊（上下文保留）。',
      '   /取消 退出任务模式。',
      '',
      '② #agent <任务描述> —— 单次提交任务（不进入任务模式）',
      '   示例：#agent 检查 rssCache 的过期清理逻辑是否有内存泄漏',
      '   默认接着上一条任务的会话继续；想从零开始，先发 /新建会话',
      '',
      '③ #agent停止 或 /停止 —— 中断当前任务',
      '',
      '④ /模型 · /思考等级 · /当前配置 —— 选择模型与思考深度',
      '',
      '④-2 #切换agent opencode / #切换agent zcode —— 切换 #agent 后端',
      '   （不带参数 = 两后端互切；切换后上下文清零，下一条任务从全新会话开始）',
      '',
      '⑤ #灵晶状态 或 /状态 —— 查看插件运行状态',
      '',
      '⑥ /任务列表 · /归档 —— 任务管理',
      '   /新建会话（或 /会话重置）—— 丢弃上下文：下一条任务从全新会话开始',
      '⑦ /恢复 —— 继续服务重启时被中断的任务 · /压缩 —— 手动压缩上下文',
      '',
      '⑧ 对话式（QQ/微信通用）：任务结论推送后 10 分钟内直接发消息，',
      '   就在同一会话里继续（QQ 私聊无需再加 #agent 前缀）；',
      '   回复「执行」可让模型把上一轮方案落地（仅出方案时）；「看全文」取回长文原文；',
      '   终端命令待审批时回复 1 批准 / 2 总是批准 / 3 拒绝（QQ 侧用 #回答 1/2/3）',
      '',
      '说明：任务以全权限模式在服务器上真实执行，可修改文件、联网、执行命令，请谨慎描述任务。',
      '同一时间只执行一个任务；执行中的进展会分段推送，结束时给出结论。',
    ].join('\n');
  }

  getBridge(senderId) {
    if (!this.bridges) this.bridges = new Map();
    if (!this.bridges.has(senderId)) {
      this.bridges.set(senderId, createAgentChatBridge({
        senderId,
        reply: (text) => this.sendTo(senderId, text).catch(error => logger.warn(`[weixin-ilink] 回报失败：${error.message}`)),
      }));
    }
    return this.bridges.get(senderId);
  }

  // 待答问题的微信侧状态：senderId -> { taskId, requestId, options: [label,...], askedAt }
  // 生命周期：轮询发现提问时建立 → 用户数字回复后提交/拒绝 → 清除；超时 10 分钟自动失效
  rememberPendingQuestion(senderId, entry) {
    if (!this.pendingQuestions) this.pendingQuestions = new Map();
    // entry 显式带 askedAt 时保留（重挂/测试回填），否则从现在起算
    const stored = { askedAt: Date.now(), ...entry };
    this.pendingQuestions.set(senderId, stored);
    // 同步到桥状态文件：bot 重启后 #回答 仍可用（内存映射会被重启清空）
    setBridgePendingQuestion(senderId, stored);
  }

  takePendingQuestion(senderId) {
    // 内存映射优先，重启后从桥状态文件恢复（跨重启可作答）
    let entry = this.pendingQuestions?.get(senderId) || getBridgePendingQuestion(senderId);
    if (!entry) return null;
    if (Date.now() - (entry.askedAt || 0) > 10 * 60 * 1000) {
      this.pendingQuestions?.delete(senderId);
      clearBridgePendingQuestion(senderId);
      return null;
    }
    return entry;
  }

  clearPendingQuestion(senderId) {
    this.pendingQuestions?.delete(senderId);
    clearBridgePendingQuestion(senderId);
  }

  // ── 对话式跟进窗口 ──
  // 任务结论推送后 10 分钟内：QQ 私聊/微信直接发消息即在同一会话里继续（回复「执行」把方案落地）
  rememberFollowupWindow(senderId, taskId = '') {
    bridgeFollowupWindows.set(senderId, { taskId: String(taskId || ''), at: Date.now() });
  }

  takeFollowupWindow(senderId) {
    const entry = bridgeFollowupWindows.get(senderId) || null;
    if (!entry) return null;
    if (Date.now() - entry.at > 10 * 60 * 1000) {
      bridgeFollowupWindows.delete(senderId);
      return null;
    }
    return entry;
  }

  clearFollowupWindow(senderId) {
    bridgeFollowupWindows.delete(senderId);
  }

  // ── 权限审批待答状态（终端命令等）──
  // 生命周期与模型提问一致：轮询发现时建立 → 用户回复 1/2/3 → 提交 → 清除；超时 10 分钟失效
  rememberPendingPermission(senderId, entry) {
    if (!this.pendingPermissions) this.pendingPermissions = new Map();
    const stored = { askedAt: Date.now(), ...entry };
    this.pendingPermissions.set(senderId, stored);
    // 同步到桥状态文件：bot 重启后仍可 #回答 审批
    setBridgePendingPermission(senderId, stored);
  }

  takePendingPermission(senderId) {
    let entry = this.pendingPermissions?.get(senderId) || getBridgePendingPermission(senderId);
    if (!entry) return null;
    if (Date.now() - (entry.askedAt || 0) > 10 * 60 * 1000) {
      this.pendingPermissions?.delete(senderId);
      clearBridgePendingPermission(senderId);
      return null;
    }
    return entry;
  }

  clearPendingPermission(senderId) {
    this.pendingPermissions?.delete(senderId);
    clearBridgePendingPermission(senderId);
  }

  // 待审批请求的可读标题（OpenCode permission 字段不定形，逐个取值兜底）
  formatPermission(request = {}) {
    const parts = [
      String(request.title || '').trim(),
      String(request.action || request.pattern || request.command || request.type || '').trim(),
    ].filter(Boolean);
    return parts.join(' · ').slice(0, 200) || 'Agent 请求执行受控操作';
  }

  // 把模型的提问渲染成编号选择清单（微信没有点选卡片，用数字回复）
  formatQuestion(entry) {
    const lines = [];
    for (const question of entry.questions.slice(0, 3)) {
      if (question.header) lines.push(`【${question.header}】`);
      if (question.question) lines.push(String(question.question).slice(0, 400));
      const options = Array.isArray(question.options) ? question.options.slice(0, 8) : [];
      options.forEach((option, index) => {
        const label = String(option?.label || '').trim();
        if (!label) return;
        lines.push(`${index + 1}. ${label}${option.description ? `（${String(option.description).slice(0, 60)}）` : ''}`);
      });
      if (question.custom !== false) lines.push('也可直接输入自定义回答。');
      lines.push('回复编号选择；发「跳过」让模型自行决定。');
    }
    return lines.join('\n');
  }

  // 任务模式下的消息：模型提问待答 → 数字/文字作答；执行中 → 并入当前任务；空闲 → 同一会话里开新一轮
  async handleTaskMessage(senderId, text, token) {
    const bridgeState = getBridgeState();
    if (!bridgeState.enabled) {
      await this.sendTo(senderId, 'Agent 桥当前关闭：QQ 侧发送 #agent开关 打开后再试。', token);
      return;
    }
    // 暂存的图片附件先取走（任务模式里的任何去向都随消息带上）
    const attachments = this.takeAttachments(senderId) || [];
    if (attachments.length) this.clearAttachments(senderId);
    const bridge = this.getBridge(senderId);
    const progress = bridge.getProgress?.() || {};

    // 模型提问待答：数字 = 选选项，其他文字 = 自定义回答，「跳过」= 拒绝
    const pending = this.takePendingQuestion(senderId);
    if (pending) {
      try {
        if (/^(跳过|skip)$/i.test(text.trim())) {
          await bridge.rejectQuestion(pending.taskId, pending.requestId);
          this.clearPendingQuestion(senderId);
          await this.sendTo(senderId, '已跳过该问题，模型会自行决定下一步。', token);
        } else {
          const numeric = /^\d+$/.test(text.trim())
            ? pending.options[Number(text.trim()) - 1] || null
            : null;
          if (/^\d+$/.test(text.trim()) && !numeric) {
            await this.sendTo(senderId, `编号超出范围（1~${pending.options.length}），请重新选择。`, token);
            this.rememberPendingQuestion(senderId, pending);
            return;
          }
          await bridge.answerQuestion(pending.taskId, pending.requestId, [numeric || text.trim()]);
          this.clearPendingQuestion(senderId);
          await this.sendTo(senderId, `已回答：${numeric || text.trim().slice(0, 50)}`, token);
        }
      } catch (error) {
        this.clearPendingQuestion(senderId);
        await this.sendTo(senderId, `回答提交失败：${error.message}。可直接再发一条消息继续任务。`, token);
      }
      return;
    }

    // 权限审批待答：1/2/3 = 批准本次/总是批准/拒绝；其他文字不拦截，继续按任务消息处理
    if (!pending) {
      const pendingPermission = this.takePendingPermission(senderId);
      if (pendingPermission) {
        const choice = normalizePermissionChoice(text);
        if (choice) {
          try {
            await bridge.replyPermission(pendingPermission.taskId, pendingPermission.requestId, choice);
            this.clearPendingPermission(senderId);
            const label = { once: '已批准本次', always: '已批准并记住', reject: '已拒绝' }[choice];
            await this.sendTo(senderId, `${label}：${pendingPermission.title || '受控操作'}`, token);
          } catch (error) {
            this.clearPendingPermission(senderId);
            await this.sendTo(senderId, `审批提交失败：${error.message}`, token);
          }
          return;
        }
        // 不是审批回复：保留待审批状态，让消息继续走任务流程
        this.rememberPendingPermission(senderId, pendingPermission);
      }
    }

    if (progress.running) {
      if (/^停止$/.test(text)) {
        const stopped = await bridge.cancelActive();
        await this.sendTo(senderId, stopped ? '已发送取消请求，任务将中断。' : '取消请求未生效（任务可能刚结束）。', token);
        return;
      }
      if (/^继续$/.test(text)) {
        await this.sendTo(senderId, '任务仍在执行中，无需操作；完成后结论会自动推送。', token);
        return;
      }
      const res = bridge.sendFollowUp(text, attachments);
      await this.sendTo(senderId, res?.queued
        ? `已加入队列（第 ${res.position} 条）：本轮结束后立即在同一会话里执行，结论会单独推送。`
        : '当前轮次刚好结束，已作为新一轮任务提交。', token);
      if (!res?.queued) await this.dispatchAgent(senderId, text, token, attachments);
      return;
    }
    // 「执行」：把最近一次结论里的方案/计划直接落地为实际修改（同一会话内提交执行指令）
    if (/^(执行|执行吧|按计划执行|开始执行|继续执行|go)$/i.test(text.trim())) {
      await this.dispatchAgent(senderId, '请按照你上面给出的方案/计划直接开始执行实际修改，无需重复计划内容；执行过程中需要确认时再提问。', token, attachments);
      return;
    }
    await this.dispatchAgent(senderId, text, token, attachments);
  }

  // 回执拼装：附件行插在第一行之后，保持“收到→带了什么→接下来”的阅读顺序（QQ/微信共用）
  appendAttachmentLine(ack, attachmentLine) {
    if (!attachmentLine) return ack;
    const firstBreak = ack.indexOf('\n');
    return firstBreak === -1
      ? `${ack}\n${attachmentLine}`
      : `${ack.slice(0, firstBreak)}\n${attachmentLine}${ack.slice(firstBreak)}`;
  }

  // QQ 侧任务图片附件：下载当前消息里的图片段（群聊/私聊通用），转成与微信通道一致的
  // dataURL 形状。下载失败或类型不明的单张跳过；合计字节到 5MB 后不再收。
  async extractQqImageAttachments(e, maxImages = 3) {
    const urls = [];
    const seen = new Set();
    const segments = Array.isArray(e?.message) ? e.message : [];
    for (const segment of segments) {
      if (urls.length >= maxImages) break;
      if (segment?.type !== 'image') continue;
      const url = String(segment.url || segment.data?.url || '').trim();
      if (url && !seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
    const attachments = [];
    let totalBytes = 0;
    for (const url of urls) {
      try {
        // 与图片监控同款安全下载（逐跳重定向校验、大小上限）
        const { buffer } = await downloadSafeRemoteImage(url, { timeoutMs: 15000, maxBytes: 10 * 1024 * 1024 });
        const mime = sniffImageMime(buffer);
        if (!mime || buffer.length > QQ_AGENT_IMAGE_TOTAL_BYTES_LIMIT) continue;
        if (totalBytes + buffer.length > QQ_AGENT_IMAGE_TOTAL_BYTES_LIMIT) break;
        totalBytes += buffer.length;
        const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
        attachments.push({
          name: `QQ图片-${Date.now()}-${attachments.length + 1}.${ext}`,
          mime,
          url: `data:${mime};base64,${buffer.toString('base64')}`,
          size: buffer.length,
        });
      } catch (error) {
        logger.warn(`[weixin-ilink] QQ 图片附件下载失败：${error.message}`);
      }
    }
    return attachments;
  }

  async dispatchAgent(senderId, promptText, token, attachments = []) {
    const bridgeState = getBridgeState();
    if (!bridgeState.enabled) {
      await this.sendTo(senderId, 'Agent 桥当前关闭：QQ 侧发送 #agent开关 打开后再试。', token);
      return;
    }
    const bridge = this.getBridge(senderId);
    if (await bridge.isBusy()) {
      await this.sendTo(senderId, '已有桥接任务在执行中，可发送 #agent停止 取消后重试。', token);
      return;
    }
    const texts = getBridgeTexts();
    const attachmentLine = attachments.length ? renderBridgeText(texts.ackAttachment, { n: attachments.length }) : '';
    await this.sendTo(senderId, this.appendAttachmentLine(texts.ackSubmitted, attachmentLine), token);
    try {
      await bridge.runTaskWithReport(promptText, {
        attachments,
        onProgressReply: line => this.sendTo(senderId, line).catch(() => { }),
        // 控制台侧动作 / 会话事件同步到微信（取消、压缩各提示一次，不刷屏）
        onEventNotice: notice => {
          if (notice?.type === 'cancel-external') this.sendTo(senderId, 'ℹ 检测到任务在控制台被取消，即将停止跟踪。', token).catch(() => { });
          if (notice?.type === 'compacted') this.sendTo(senderId, 'ℹ 会话上下文已达阈值，已自动压缩：模型可能遗忘早期细节；本轮结束后可 /会话重置 或切换任务。', token).catch(() => { });
        },
        // 每一轮（含排队执行的后续指令）单独推送结论；失败轮缓存 prompt 供「重试」；
        // 成功后打开对话式跟进窗口（QQ/微信 10 分钟内直接发消息继续）
        onResultReply: (result, meta) => {
          if (result?.ok === false && meta?.prompt) this.stashFailedPrompt(senderId, meta.prompt);
          if (result?.ok === true) this.rememberFollowupWindow(senderId, bridge.getProgress?.().taskId || '');
          const reported = this.sendReport(senderId, result, token).catch(() => { });
          if (result?.ok === true && !this.taskModeUsers?.has(senderId)) {
            const hint = buildFollowUpHint(result, '直接回复消息');
            if (hint) reported.then(() => this.sendTo(senderId, hint, token).catch(() => { }));
          }
          return reported;
        },
        // 权限审批（终端命令等）：转成 1/2/3 数字审批，与「跳过」式提问同一套作答入口
        onPermissionReply: ({ taskId, request }) => {
          const title = this.formatPermission(request);
          this.rememberPendingPermission(senderId, { taskId, requestId: request?.id || '', title });
          this.sendTo(senderId, `🔐 待审批：${title}\n回复「1」批准本次 /「2」总是批准 /「3」拒绝`, token).catch(() => { });
        },
        // 模型提问：微信里没有点选卡片，转成编号清单等用户回复
        onQuestionReply: ({ taskId, request }) => {
          const firstQuestion = (request?.questions || [])[0] || {};
          const options = (firstQuestion.options || []).map(option => String(option?.label || '').trim()).filter(Boolean);
          this.rememberPendingQuestion(senderId, {
            taskId,
            requestId: request?.id || '',
            options,
            questions: request?.questions || [],
          });
          const header = firstQuestion.header ? `【${firstQuestion.header}】\n` : '';
          this.sendTo(senderId, `❓ ${header}${this.formatQuestion(this.takePendingQuestion(senderId))}`, token).catch(() => { });
        },
      });
    } catch (error) {
      await this.sendTo(senderId, `任务提交失败：${error.message}`, token);
    }
  }

  // 长结论渲染成图片所需的临时态：senderId -> { text, askedAt }（10 分钟过期）
  stashFullText(senderId, text) {
    if (!bridgeFullTextCache) bridgeFullTextCache = new Map();
    bridgeFullTextCache.set(senderId, { text: String(text || ''), askedAt: Date.now() });
  }

  takeFullText(senderId) {
    const entry = bridgeFullTextCache?.get(senderId) || null;
    if (!entry) return null;
    if (Date.now() - entry.askedAt > 10 * 60 * 1000) {
      bridgeFullTextCache.delete(senderId);
      return null;
    }
    return entry.text;
  }

  // 长结论渲染为长图（微信里读长文比刷多条碎片舒服得多）；失败返回 false 走文本分片
  async sendReportAsImage(senderId, body, token, { qqEvent = null, sendImage = null } = {}) {
    try {
      const [{ default: MarkdownIt }, { renderHtmlToImage }, PathNamespace] = await Promise.all([
        import('markdown-it'),
        import('../lib/system/puppeteerRenderer.js'),
        import('../constants/path.js'),
      ]);
      const PathModule = PathNamespace.default || PathNamespace;
      const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
      const contentHtml = markdown.render(String(body).slice(0, 60000));
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>
        body { margin: 0; padding: 28px 30px; background: #f6f7f9; font-family: "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif; }
        .card { background: #ffffff; border-radius: 12px; padding: 24px 26px; box-shadow: 0 1px 4px rgba(0,0,0,.08); color: #24292f; font-size: 15px; line-height: 1.7; word-break: break-word; }
        h1, h2, h3, h4 { margin: 18px 0 10px; line-height: 1.4; }
        h1 { font-size: 21px; } h2 { font-size: 18px; } h3 { font-size: 16px; }
        p { margin: 10px 0; } ul, ol { margin: 8px 0; padding-left: 24px; } li { margin: 4px 0; }
        pre { background: #0d1117; color: #e6edf3; padding: 14px 16px; border-radius: 8px; overflow-x: auto; font-size: 13px; line-height: 1.55; }
        code { font-family: Consolas, "JetBrains Mono", monospace; }
        :not(pre) > code { background: #eff1f3; color: #d63384; padding: 2px 6px; border-radius: 4px; font-size: 13.5px; }
        table { border-collapse: collapse; margin: 12px 0; width: 100%; }
        th, td { border: 1px solid #d0d7de; padding: 7px 10px; font-size: 13.5px; text-align: left; }
        th { background: #f2f4f7; }
        blockquote { margin: 10px 0; padding: 6px 14px; border-left: 4px solid #d0d7de; color: #57606a; background: #f6f8fa; }
        img { max-width: 100%; }
        a { color: #0969da; }
      </style></head><body><div class="card">${contentHtml}</div></body></html>`;
      const outputDir = path.join(PathModule.root, 'temp', 'html', 'crystelf-plugin');
      fs.mkdirSync(outputDir, { recursive: true });
      const outputPath = path.join(outputDir, `report_${Date.now()}.png`);
      await renderHtmlToImage({
        html,
        outputPath,
        viewport: { width: 860, height: 1200, deviceScaleFactor: 2 },
        minHeight: 600,
        maxHeight: 8000,
      });
      const imageBuffer = fs.readFileSync(outputPath);
      fs.unlinkSync(outputPath);
      if (qqEvent) await this.qqSendImage(qqEvent, imageBuffer);
      else await this.sendImageTo(senderId, imageBuffer, token);
      return true;
    } catch (error) {
      logger.warn(`[weixin-ilink] 结论渲染成图失败，退回文本分片：${error.message}`);
      return false;
    }
  }

  // 最终结论：长文渲染成图 + 摘要 + 「看全文」；短文按段落切成多条发。
  // senderId（微信 ilink 通道）或 qqEvent（QQ e.reply 通道）二选一
  async sendReport(senderId, result, token, { qqEvent = null } = {}) {
    const sendText = async (text) => (qqEvent ? this.qqSend(qqEvent, text) : this.sendTo(senderId, text, token));
    const sendImage = async (buffer) => (qqEvent ? this.qqSendImage(qqEvent, buffer) : this.sendImageTo(senderId, buffer, token));
    const ok = result?.ok === true;
    const body = String(result?.text || '').trim() || '任务结束。';
    const texts = getBridgeTexts();
    const LONG_THRESHOLD = 600;
    if (ok && body.length > LONG_THRESHOLD) {
      const rendered = await this.sendReportAsImage(senderId, body, token, { qqEvent, sendImage });
      if (rendered) {
        this.stashFullText(senderId, body);
        const preview = body.replace(/\s+/g, ' ').slice(0, 150);
        await sendText(`📄 结论共 ${body.length} 字，已渲染成上图。\n摘要：${preview}…\n回复「看全文」获取纯文本。`);
        return;
      }
    }
    if (body.length > LONG_THRESHOLD) this.stashFullText(senderId, body);
    const chunks = splitTextChunks(body, 1000);
    for (let i = 0; i < chunks.length; i++) {
      const head = i === 0 ? `${ok ? texts.resultOkHead : texts.resultFailHead}\n\n` : `（接上，${i + 1}/${chunks.length}）\n`;
      await sendText(`${head}${chunks[i]}`);
    }
    if (!ok) await sendText('可到控制台查看任务详情；需要重试直接再发一次任务。');
  }

  // QQ 侧单条文本/图片发送（走 e.reply，与微信 ilink 通道解耦）
  async qqSend(e, content) {
    await e.reply(content);
  }

  async qqSendImage(e, imageBuffer) {
    const segmentApi = globalThis.segment;
    if (typeof segmentApi?.image !== 'function') throw new Error('当前框架没有可用的图片消息接口（segment.image）');
    await e.reply(segmentApi.image(`base64://${imageBuffer.toString('base64')}`));
  }

  async sendTo(userId, text, tokenOverride = '') {
    // QQ 斜杠指令/对话式跟进执行期间（注册了 sink）：回复改道 e.reply，不进微信发送通道。
    // sink 带 40 分钟时效（>单任务 30 分钟上限），异常残留不会永久劫持发送
    const sinkEntry = this.qqReplySinks?.get(userId);
    const sink = sinkEntry && Date.now() - (sinkEntry.at || 0) <= 40 * 60 * 1000 ? sinkEntry.fn : null;
    if (sink) {
      await sink(text);
      return;
    }
    const credentials = this.getCredentials();
    const token = tokenOverride || credentials?.botToken || '';
    const contextToken = sessionContexts.get(userId) || '';
    await sendTextMessage({ token, toUserId: userId, content: String(text || '').slice(0, 4000), contextToken });
  }

  async sendImageTo(userId, imageBuffer, tokenOverride = '') {
    const credentials = this.getCredentials();
    const token = tokenOverride || credentials?.botToken || '';
    const contextToken = sessionContexts.get(userId) || '';
    await sendImageMessage({ token, toUserId: userId, contextToken, imageBuffer });
  }

  // ── QQ 侧管理指令 ──

  async startLogin(e) {
    if (isSelfQqEvent(e)) return false;
    // 登录二维码等同登录凭证：只允许在私聊使用，群里不受理（也彻底杜绝把码发进群）。
    // 私聊里全程用当前会话回复，不依赖各 Yunzai 分支的私聊接口差异（pickUser/pickFriend）
    if (e?.isGroup) {
      await e.reply('涉及登录二维码，请在私聊中使用。');
      return true;
    }
    await e.reply('开始微信 ilink 登录：二维码随后发出，请用手机微信扫码并在 ClawBot 确认（8 分钟内完成，过期自动刷新）。');
    try {
      const credentials = await loginByQrcode({
        logger,
        // onState 由 loginByQrcode 同步调用、不 await：这里整体兜住，
        // 否则 icqq 发图被拒之类的问题会变成未处理的 Promise 拒绝，直接把进程崩掉
        onState: async state => {
          try {
            if (state.state === 'wait' && state.qrcodeUrl) {
              // 二维码用仓库内置编码器（lib/weixin/qrCode.js）生成，不依赖 npm 的 qrcode 包；
              // 图片发不出去就退回私发链接，不让用户干等
              const segmentApi = globalThis.segment;
              const linkText = `\n若二维码无法扫描，把此链接在手机浏览器打开：\n${state.qrcodeUrl}`;
              if (typeof segmentApi?.image === 'function') {
                try {
                  const { renderQrPng } = await import('../lib/weixin/qrCode.js');
                  const pngBuffer = renderQrPng(state.qrcodeUrl, { width: 480, margin: 3 });
                  await e.reply([segmentApi.image(`base64://${pngBuffer.toString('base64')}`), linkText]);
                } catch (error) {
                  logger.warn(`[weixin-ilink] 二维码图片发送失败：${error.message}`);
                  await e.reply(`二维码图片发送失败（${error.message}），请用手机浏览器打开链接扫码：\n${state.qrcodeUrl}`).catch(() => { });
                }
              } else {
                await e.reply(`当前环境无法生成二维码图片，请用手机浏览器打开这个链接扫码：\n${state.qrcodeUrl}`).catch(() => { });
              }
              if (state.refreshCount > 0) return; // 刷新时上面已发新码
            }
            if (state.state === 'scaned') await e.reply('已扫码，请在手机上确认登录。').catch(() => { });
            if (state.state === 'expired') await e.reply('二维码已过期，正在自动刷新，请扫新码。').catch(() => { });
          } catch (error) {
            logger.warn(`[weixin-ilink] 登录状态推送失败：${error.message}`);
          }
        },
      });
      await e.reply(`微信桥登录成功（botId: ${credentials.botId || '未知'}）。轮询已启动，发送 #微信机器人状态 查看详情。`);
      await this.ensurePoller();
    } catch (error) {
      await e.reply(`微信桥登录失败：${error.message}`);
    }
    return true;
  }

  async logout(e) {
    if (isSelfQqEvent(e)) return false;
    clearCredentials();
    this.pollerRunning = false;
    pollerState.running = false;  // 让轮询循环自然退出，下次登录 ensurePoller 能干净重启
    pollerState.started = false;
    setBridgePollerRunning(false);
    await e.reply('微信桥已登出，凭证已删除，轮询已停止。');
    return true;
  }

  async bridgeStatus(e) {
    if (isSelfQqEvent(e)) return false;
    const credentials = this.getCredentials();
    const bridgeState = getBridgeState();
    const allowed = resolveAllowedWeixinIds(readConfig());
    const lines = [
      '微信 ilink 桥状态',
      `登录：${credentials?.botToken ? '已登录' : '未登录（发送 #微信机器人登录 扫码）'}`,
      `botId：${credentials?.botId || '—'}`,
      `Agent 桥：${bridgeState.enabled ? '开启' : '关闭（#agent开关）'}`,
      `白名单：${allowed.size ? `仅限 ${[...allowed].join('、')}` : '未启用（所有私聊用户放行）'}`,
      `轮询：${pollerState.running ? '运行中' : '停止'}`,
    ];
    await e.reply(lines.join('\n'));
    return true;
  }

  // #微信机器人诊断：一条命令把登录链路上所有可能卡住的地方挨个验一遍。
  // 只在私聊受理（结果里含路径/版本等运维信息），群里只回一句提示。
  async diagnose(e) {
    if (isSelfQqEvent(e)) return false;
    if (e?.isGroup) {
      await e.reply('请在私聊中使用。');
      return true;
    }
    const lines = ['微信桥自检'];
    try {
      const Path = (await import('../constants/path.js')).default;
      lines.push(`插件目录：${Path.root}`);
      try {
        const { execFileSync } = await import('child_process');
        const head = execFileSync('git', ['log', '--oneline', '-1'], { cwd: Path.root, timeout: 5000, encoding: 'utf8' }).trim();
        lines.push(`代码版本：${head}`);
        const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: Path.root, timeout: 5000, encoding: 'utf8' }).trim();
        if (dirty) lines.push(`未提交改动：${dirty.split('\n').length} 个文件`);
      } catch (error) {
        lines.push(`代码版本：读取失败（${error.message.slice(0, 60)}）`);
      }
    } catch (error) {
      lines.push(`插件目录：读取失败（${error.message.slice(0, 60)}）`);
    }

    lines.push(`Node：${process.version}`);
    try {
      const { renderQrPng } = await import('../lib/weixin/qrCode.js');
      const png = renderQrPng('微信桥自检', { width: 320, margin: 3 });
      lines.push(`二维码生成：可用（${png.length} 字节 PNG）`);
    } catch (error) {
      lines.push(`二维码生成：不可用（${error.message}）`);
    }

    try {
      const probe = await probeQrEndpoint({ timeoutMs: 12000 });
      lines.push(`ilink 接口：${probe.ok ? '可达' : '异常'}（${probe.detail}）`);
    } catch (error) {
      lines.push(`ilink 接口：异常（${error.message}）`);
    }

    const credentials = this.getCredentials();
    lines.push(`登录凭证：${credentials?.botToken ? `已有（${credentials.botId || '未知 botId'}）` : '无'}`);
    lines.push(`轮询：${pollerState.running ? '运行中' : '已停止'}`);
    const segmentApi = globalThis.segment;
    const botApi = globalThis.Bot || {};
    const canPrivate = typeof botApi.pickUser === 'function' || typeof botApi.pickFriend === 'function';
    lines.push(`图片消息：${typeof segmentApi?.image === 'function' ? 'segment 可用' : 'segment 不可用'} / 私聊接口：${canPrivate ? `可用（${typeof botApi.pickUser === 'function' ? 'pickUser' : 'pickFriend'}）` : '不可用'}`);

    await e.reply(lines.join('\n'));
    return true;
  }

  // QQ 侧斜杠指令：与微信桥共用 handleSlashCommand（含 /模型 供应商透传），
  // 执行期间把 sendTo 改道到 e.reply；/新建任务 的黏性任务模式不适用于群聊，改为引导
  async qqSlashCommand(e) {
    if (isSelfQqEvent(e)) return false;
    // 群聊里只有 #重置会话/#重置对话 属于 AI 群聊（清群历史），桥必须放行给 ai.js；
    // 其余桥指令（#模型/#压缩/#进展…）在群里仍然可用，但仅限主人。
    // 不能靠规则上的 permission:master 拦截：内核遇到非主人会先回“暂无权限”并中断分发。
    if (e?.isGroup) {
      const groupCommand = String(e.msg || '').trim().replace(/^[#/]+/, '').split(/\s+/)[0] || '';
      if (/^(重置会话|重置对话)$/.test(groupCommand)) return false;
      // 非主人在群里发桥指令时不接管，也不回“暂无权限”，交给其他插件或静默忽略
      if (!e.isMaster) return false;
    } else if (!e.isMaster) {
      await e.reply('暂无权限，只有主人才能操作').catch(() => { });
      return true;
    }
    // TRSS 的 /→# 会把 /模型 变 #模型；统一剥掉前缀再按 '/命令' 交给 handleSlashCommand
    const text = '/' + String(e.msg || '').trim().replace(/^[#/]+/, '');
    // #帮助 是其他插件的指令：QQ 侧明确不接管（防御，规则表已不放行）
    if (/^\/(帮助|help)$/i.test(text)) return false;
    if (/^\/新建任务/i.test(text)) {
      await e.reply([
        'QQ 里不需要任务模式：直接发 #agent <任务描述> 即可（全权限、同一会话续跑）。',
        '常用指令：/模型、/思考等级、/进展、/任务列表、/停止。',
      ].join('\n'));
      return true;
    }
    const senderKey = `qq:${e.user_id}`;
    if (!this.qqReplySinks) this.qqReplySinks = new Map();
    // sendReport 等路径可能用裸 user_id 寻址，两个键都挂上 sink（包装成 {fn, at}，带时效防泄漏）
    const sink = { fn: async replyText => { await e.reply(String(replyText || '')); }, at: Date.now() };
    this.qqReplySinks.set(senderKey, sink);
    this.qqReplySinks.set(String(e.user_id), sink);
    try {
      await this.handleSlashCommand(senderKey, text, '');
    } catch (error) {
      await e.reply(`指令执行失败：${error.message}`).catch(() => { });
    } finally {
      // 身份校验后再摘除：不误删对话式任务正在使用的 sink
      if (this.qqReplySinks?.get(senderKey) === sink) this.qqReplySinks.delete(senderKey);
      if (this.qqReplySinks?.get(String(e.user_id)) === sink) this.qqReplySinks.delete(String(e.user_id));
    }
    return true;
  }

  // QQ 私聊对话式跟进：任务执行中 / 结论窗口期（10 分钟）内的纯文本消息并入当前会话。
  // 群聊与主人校验都在函数内完成（规则是 catch-all，不能交给内核 permission 判定）；
  // 窗口外返回 false 把消息交还给其他插件
  async qqFollowUp(e) {
    // 自身消息（适配器上报的机器人发出消息）不是主人的跟进指令，必须先于 master 判定过滤掉，
    // 否则机器人发出的回执/通知文本会被当成跟进消息反复入队（见 isSelfQqEvent）。
    if (isSelfQqEvent(e)) return false;
    if (!e.isMaster) return false;
    if (e?.isGroup) return false;
    const senderKey = `qq:${e.user_id}`;
    const text = String(e.msg || '').trim();
    if (!text) return false;
    const bridge = this.getBridge(senderKey);
    const running = await bridge.isBusy();
    const inWindow = Boolean(this.takeFollowupWindow(senderKey));
    if (!running && !inWindow) return false;
    // 规则探询日志已降级为 debug，仅真正接手任务跟进时留痕
    logger.info(`[weixin-ilink] 已接手私聊 Agent 跟进 用户=${e.user_id}：${text.slice(0, 40)}`);
    if (/^(看全文|全文)$/.test(text)) {
      const fullText = this.takeFullText(senderKey);
      if (!fullText) {
        await e.reply('暂无可查看的长文。长结论任务完成后 10 分钟内回复「看全文」有效。');
        return true;
      }
      for (const chunk of splitTextChunks(fullText, 1000)) await e.reply(chunk);
      return true;
    }
    if (/^(退出对话|结束对话)$/.test(text)) {
      this.clearFollowupWindow(senderKey);
      await e.reply('已退出对话式跟进：之后的消息不再自动并入任务，需要时再发 #agent <任务>。');
      return true;
    }
    if (!this.qqReplySinks) this.qqReplySinks = new Map();
    // 任务执行期间保持 sink（进展/结论/审批都经它改道 e.reply）；结束/失败后摘除
    const sink = { fn: async replyText => { await e.reply(String(replyText || '')); }, at: Date.now() };
    this.qqReplySinks.set(senderKey, sink);
    this.qqReplySinks.set(String(e.user_id), sink);
    try {
      await this.handleTaskMessage(senderKey, text, '');
    } catch (error) {
      await e.reply(`指令执行失败：${error.message}`).catch(() => { });
    } finally {
      let stillBusy = false;
      try {
        stillBusy = await this.getBridge(senderKey).isBusy();
      } catch { }
      if (!stillBusy) {
        if (this.qqReplySinks?.get(senderKey) === sink) this.qqReplySinks.delete(senderKey);
        if (this.qqReplySinks?.get(String(e.user_id)) === sink) this.qqReplySinks.delete(String(e.user_id));
      }
    }
    return true;
  }

  // QQ 侧模型提问作答：#回答 编号/自定义答案，#回答 跳过 = 拒绝（模型自行决定）
  async answerQuestion(e) {
    if (isSelfQqEvent(e)) return false;
    const senderKey = `qq:${e.user_id}`;
    const raw = String(e.msg || '').trim();
    const isSkip = /^#跳过/.test(raw);
    const text = isSkip ? '跳过' : raw.replace(/^#回答\s*/i, '').trim();
    const pending = this.takePendingQuestion(senderKey);
    if (!pending) {
      // 无待答问题时尝试权限审批：#回答 1/2/3 = 批准本次/总是批准/拒绝
      const pendingPermission = this.takePendingPermission(senderKey);
      if (pendingPermission) {
        const choice = normalizePermissionChoice(text);
        if (choice) {
          try {
            await this.getBridge(senderKey).replyPermission(pendingPermission.taskId, pendingPermission.requestId, choice);
            this.clearPendingPermission(senderKey);
            const label = { once: '已批准本次', always: '已批准并记住', reject: '已拒绝' }[choice];
            await e.reply(`${label}：${pendingPermission.title || '受控操作'}`);
          } catch (error) {
            this.clearPendingPermission(senderKey);
            await e.reply(`审批提交失败：${error.message}`);
          }
          return true;
        }
        this.rememberPendingPermission(senderKey, pendingPermission);
      }
      await e.reply('当前没有待回答的问题。').catch(() => { });
      return true;
    }
    try {
      if (/^(跳过|skip)$/i.test(text)) {
        await this.getBridge(senderKey).rejectQuestion(pending.taskId, pending.requestId);
        this.clearPendingQuestion(senderKey);
        await e.reply('已跳过该问题，模型会自行决定下一步。');
        return true;
      }
      const numeric = /^\d+$/.test(text) ? pending.options[Number(text) - 1] || null : null;
      if (/^\d+$/.test(text) && !numeric) {
        await e.reply(`编号超出范围（1~${pending.options.length}），请重新 #回答。`);
        this.rememberPendingQuestion(senderKey, pending);
        return true;
      }
      await this.getBridge(senderKey).answerQuestion(pending.taskId, pending.requestId, [numeric || text]);
      this.clearPendingQuestion(senderKey);
      await e.reply(`已回答：${String(numeric || text).slice(0, 50)}`);
    } catch (error) {
      this.rememberPendingQuestion(senderKey, pending);
      await e.reply(`回答提交失败：${error.message}`);
    }
    return true;
  }

  async toggleAgent(e) {
    if (isSelfQqEvent(e)) return false;
    const next = !getBridgeState().enabled;
    setBridgeEnabled(next);
    await e.reply(`Agent 桥已${next ? '开启' : '关闭'}。`);
    return true;
  }

  // 设定桥任务的默认工作区：不带参数列出可选工作区，带参数切换
  // 切换后清空会话锚点——不同工作区的会话不能续接
  async setAgentWorkspace(e) {
    if (isSelfQqEvent(e)) return false;
    try {
      const requested = String(e.msg || '').replace(/^#agent工作区/i, '').trim();
      // 工作区 id 不含空白：带多余参数时给用法提示，而不是静默忽略整条消息
      if (requested && /\s/.test(requested)) {
        await e.reply('用法：#agent工作区 <工作区id>（id 不含空格；不带参数则列出可选工作区）');
        return true;
      }
      const list = listBridgeWorkspaces();
      if (!requested) {
        const current = getBridgeWorkspace();
        const lines = list.map((item) => {
          const mark = item.id === current.id ? '▶ ' : '  ';
          const state = item.writable ? '' : '（未授权写入）';
          return `${mark}${item.id}  ${item.label}${state}`;
        });
        await e.reply([
          `当前工作区：${current.id}（${current.label}）`,
          ...(lines.length ? ['可选：', ...lines] : ['控制台里还没有可用工作区。']),
          '用法：#agent工作区 <工作区id>',
          '写入授权：控制台 Agent 工作台 → 设置 → 运行与权限，勾选对应工作区。',
        ].join('\n'));
        return true;
      }
      const target = setBridgeWorkspace(requested);
      await e.reply([
        `已切换 #agent 工作区 → ${target.id}（${target.label}）`,
        `路径：${target.path}`,
        '⚠ 会话已清零：下一条任务从全新会话开始。',
      ].join('\n'));
      return true;
    } catch (error) {
      await e.reply(`切换工作区失败：${String(error.message || error).slice(0, 200)}`);
      return true;
    }
  }

  // 切换 #agent 后端（OpenCode ↔ ZCode）：共享桥状态全局生效，会话锚点随切换清零（两后端会话互不兼容）
  async switchAgentProvider(e) {
    if (isSelfQqEvent(e)) return false;
    try {
      const rest = String(e.msg || '').replace(/^#切换agent/i, '').trim().toLowerCase();
      const current = getBridgeProvider();
      const next = rest === 'opencode' ? 'opencode' : rest === 'zcode' ? 'zcode' : (current === 'zcode' ? 'opencode' : 'zcode');
      const label = value => value === 'zcode' ? 'ZCode' : 'OpenCode';
      if (next === current) {
        await e.reply(`#agent 后端已经是 ${label(current)}，无需切换。用法：#切换agent opencode 或 #切换agent zcode。`);
        return true;
      }
      // 可用性前置检查：切到不可用的后端会让下一条 #agent 任务直接失败，提前拦截
      const probe = await getSharedBridgeConsole().probeProvider(next);
      if (!probe?.available) {
        await e.reply(`无法切换：${label(next)} 当前不可用（${probe?.error || '未知原因'}）。`);
        return true;
      }
      setBridgeProvider(next);
      const notes = next === 'zcode'
        ? 'ZCode：一次性子进程（可改文件/联网/执行命令），无逐条审批，改动在控制台看 Git 差异。'
        : 'OpenCode：常驻服务，终端命令逐项审批，支持上下文压缩与 Diff 面板。';
      await e.reply([
        `已切换 #agent 后端 → ${label(next)}（版本 ${probe.version || '未知'}）`,
        notes,
        '⚠ 两后端的会话互不兼容：所有通道的上下文已清零，下一条任务从全新会话开始。',
      ].join('\n'));
      return true;
    } catch (error) {
      await e.reply(`切换失败：${String(error.message || error).slice(0, 200)}`);
      return true;
    }
  }

  async stopAgent(e) {
    if (isSelfQqEvent(e)) return false;
    const bridge = this.getBridge(`qq:${e.user_id}`);
    const stopped = await bridge.cancelActive();
    await e.reply(stopped ? '已发送取消请求。' : '当前没有运行中的桥接任务。');
    return true;
  }

  async runAgentTask(e) {
    if (isSelfQqEvent(e)) return false;
    const promptText = String(e.msg || '').replace(/^#agent\s+/i, '').trim();
    if (!promptText) {
      await e.reply('用法：#agent <任务描述>，例如 #agent 检查 rssCache 的过期清理逻辑');
      return true;
    }
    const bridgeState = getBridgeState();
    if (!bridgeState.enabled) {
      await e.reply('Agent 桥当前关闭，先发送 #agent开关 打开。');
      return true;
    }
    // 群/私聊消息里的图片段随任务一起带给模型；下载失败的图跳过，不阻塞任务
    const attachments = await this.extractQqImageAttachments(e);
    const bridge = this.getBridge(`qq:${e.user_id}`);
    if (await bridge.isBusy()) {
      await e.reply('已有桥接任务在执行中，可发送 #agent停止 取消后重试。');
      return true;
    }
    const texts = getBridgeTexts();
    const attachmentLine = attachments.length ? renderBridgeText(texts.ackAttachment, { n: attachments.length }) : '';
    let ack = this.appendAttachmentLine(texts.ackSubmitted, attachmentLine);
    const hadImageSegments = Array.isArray(e?.message) && e.message.some(segment => segment?.type === 'image');
    if (!attachments.length && hadImageSegments) ack += '\n📎 图片没取到，这轮先只看文字';
    await e.reply(ack);
    try {
      await bridge.runTaskWithReport(promptText, {
        attachments,
        onProgressReply: line => e.reply(line).catch(() => { }),
        // 模型提问转发到 QQ：转编号清单，用 #回答 作答（微信侧同款机制）
        onQuestionReply: ({ taskId, request }) => {
          const senderKey = `qq:${e.user_id}`;
          const firstQuestion = (request?.questions || [])[0] || {};
          const options = (firstQuestion.options || []).map(option => String(option?.label || '').trim()).filter(Boolean);
          this.rememberPendingQuestion(senderKey, {
            taskId,
            requestId: request?.id || '',
            options,
            questions: request?.questions || [],
          });
          const header = firstQuestion.header ? `【${firstQuestion.header}】\n` : '';
          e.reply(`❓ ${header}${this.formatQuestion(this.takePendingQuestion(senderKey))}\n（回复 #回答 编号 或 #回答 你的答案；#回答 跳过 让模型自行决定）`).catch(() => { });
        },
        // 与微信侧一致：长结论渲染成图、失败缓存供「重试」；成功后开对话式跟进窗口（QQ 私聊直接发消息续聊）
        onResultReply: (result, meta) => {
          const senderKey = `qq:${e.user_id}`;
          if (result?.ok === false && meta?.prompt) this.stashFailedPrompt(senderKey, meta.prompt);
          if (result?.ok === true) this.rememberFollowupWindow(senderKey, this.getBridge(senderKey).getProgress?.().taskId || '');
          const reported = this.sendReport(e.user_id, result, '', { qqEvent: e }).catch(error => logger.warn(`[weixin-ilink] QQ 侧结论推送失败：${error.message}`));
          if (result?.ok === true) {
            const hint = buildFollowUpHint(result);
            if (hint) reported.then(() => e.reply(hint).catch(() => { }));
          }
          return reported;
        },
        // 权限审批（终端命令等）：转成 #回答 1/2/3 数字审批
        onPermissionReply: ({ taskId, request }) => {
          const senderKey = `qq:${e.user_id}`;
          const title = this.formatPermission(request);
          this.rememberPendingPermission(senderKey, { taskId, requestId: request?.id || '', title });
          e.reply(`🔐 待审批：${title}\n回复 #回答 1 批准本次 / #回答 2 总是批准 / #回答 3 拒绝`).catch(() => { });
        },
        onEventNotice: notice => {
          if (notice?.type === 'cancel-external') e.reply('ℹ 检测到任务在控制台被取消，即将停止跟踪。').catch(() => { });
          if (notice?.type === 'compacted') e.reply('ℹ 会话上下文已达阈值，已自动压缩：模型可能遗忘早期细节。').catch(() => { });
        },
      });
    } catch (error) {
      await e.reply(`任务提交失败：${error.message}`);
    }
    return true;
  }
}

export default weixinIlink;
