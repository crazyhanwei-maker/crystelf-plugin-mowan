import ConfigControl from '../lib/config/configControl.js';
import AiCaller from '../lib/ai/aiCaller.js';
import { buildUserFacingErrorReply } from '../lib/ai/userFacingError.js';
import { appendGroupManagementLog } from '../lib/groupManagement/groupManagementLog.js';
import {
  appendDailyGroupSummaryResult,
  cleanupDailyGroupSummaryFiles,
  acquireDailyGroupSummaryRunLock,
  getDailyGroupSummaryTargetGroupIds,
  getDailySummaryDateKey,
  hasDailyGroupSummarySent,
  isDailySummaryScheduleDue,
  isGroupDailySummaryEnabled,
  markDailyGroupSummaryRun,
  normalizeDailyGroupSummaryConfig,
  readDailyGroupSummaryMessages,
  recordDailyGroupSummaryMessageAsync,
  releaseDailyGroupSummaryRunLock,
} from '../lib/groupSummary/dailyGroupSummaryStore.js';
import { renderDailyGroupSummaryImage } from '../lib/groupSummary/dailyGroupSummaryImageRenderer.js';
import { resolveBotIdentity } from '../lib/system/botIdentity.js';
import { expandForwardSegmentText, isForwardSegment } from '../lib/ai/forwardMessage.js';

const logger = globalThis.logger || {
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  mark: (...args) => console.log(...args),
};

const SCHEDULE_RUN_STALE_MS = 2 * 60 * 60 * 1000;

function getBotRoot() {
  return typeof globalThis !== 'undefined' ? globalThis.Bot : null;
}

function getBotInstances() {
  const root = getBotRoot();
  const result = [];
  const seen = new Set();
  const add = (bot) => {
    if (!bot || typeof bot !== 'object' || seen.has(bot)) return;
    seen.add(bot);
    result.push(bot);
  };

  add(root);
  for (const field of ['bots', 'clients', 'uin']) {
    const value = root?.[field];
    if (value instanceof Map) {
      for (const bot of value.values()) add(bot);
    } else if (Array.isArray(value) || value instanceof Set) {
      for (const bot of value) add(bot);
    } else if (value && typeof value === 'object') {
      for (const bot of Object.values(value)) add(bot);
    }
  }
  return result;
}

function normalizeGroupId(value = '') {
  const text = String(value ?? '').trim();
  return /^\d{5,20}$/.test(text) ? text : '';
}

function getApiGroupId(groupId = '') {
  const numeric = Number(groupId);
  return Number.isSafeInteger(numeric) ? numeric : String(groupId);
}

function normalizeOneBotMessage(message = '') {
  if (Array.isArray(message)) return message;
  if (message && typeof message === 'object') {
    if (message.type === 'image' && message.file) {
      return [{
        type: 'image',
        data: {
          file: message.file,
        },
      }];
    }
    return [message];
  }
  return String(message || '');
}

function sanitizeSummaryText(text = '', maxLength = 1200) {
  const normalized = String(text || '')
    .replace(/```[\w-]*\n?/g, '')
    .replace(/\[CQ:[^\]]+\]/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

function formatSummaryTime(value = '') {
  const date = new Date(value || 0);
  if (Number.isNaN(date.getTime())) return '--:--';
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

function trimMessageText(value = '', maxLength = 220) {
  const text = String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

async function extractHistoryMessageText(message = [], config = {}, e = null, forwardBudget = null, parentMessageId = null) {
  const cfg = normalizeDailyGroupSummaryConfig(config);
  const chunks = [];
  let plainRaw = '';
  let forwardChars = 0;
  for (const item of Array.isArray(message) ? message : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text') { const v = String(item.text || ''); chunks.push(v); plainRaw += v; }
    else if (item.type === 'at') { const v = `@${item.qq || ''}`; chunks.push(v); plainRaw += v; }
    else if (item.type === 'image') { chunks.push('[图片]'); plainRaw += '[图片]'; }
    else if (item.type === 'record') { chunks.push('[语音]'); plainRaw += '[语音]'; }
    else if (item.type === 'video') { chunks.push('[视频]'); plainRaw += '[视频]'; }
    else if (isForwardSegment(item)) {
      const forwardText = await expandForwardSegmentText(e || {}, item, {
        maxNodes: 12,
        maxNodeChars: 100,
        maxTotalChars: 800,
        budget: forwardBudget || undefined,
        parentMessageId: parentMessageId ?? undefined,
      });
      forwardChars += forwardText.length;
      chunks.push(`\n${forwardText}\n`);
    }
  }
  const text = chunks.join('').trim();
  // 合并转发块保留自身字数上限，不挤占普通单条消息的 maxMessageChars 额度
  const normalized = trimMessageText(text, cfg.maxMessageChars + Math.min(1500, forwardChars));
  if (!normalized) return '';
  const plainText = trimMessageText(plainRaw, cfg.maxMessageChars);
  if (!cfg.includeCommands && /^(#|＃|\/)/.test(plainText.trim())) return '';
  return normalized;
}

async function normalizeHistoryMessageForSummary(item = {}, context = {}) {
  const userId = String(item.user_id ?? item.userId ?? item.sender?.user_id ?? '').trim();
  const selfId = String(context.selfId || '').trim();
  if (!userId || (selfId && userId === selfId)) return null;

  const text = await extractHistoryMessageText(
    item.message,
    context.config || {},
    context.e || null,
    context.forwardBudget || null,
    item.message_id ?? item.messageId ?? null
  );
  if (!text) return null;

  const timeNumber = Number(item.time || item.timestamp || 0);
  const timeMs = Number.isFinite(timeNumber) && timeNumber > 0
    ? (timeNumber > 1000000000000 ? timeNumber : timeNumber * 1000)
    : Date.now();

  return {
    time: new Date(timeMs).toISOString(),
    groupId: context.groupId,
    groupName: context.groupName || '',
    userId,
    userName: item.sender?.card || item.sender?.nickname || item.nickname || `QQ${userId}`,
    messageId: item.message_id ?? item.messageId ?? null,
    text,
  };
}

async function fetchRecentGroupSummaryMessages(e = {}, config = {}) {
  if (typeof e?.group?.getChatHistory !== 'function') return [];
  const cfg = normalizeDailyGroupSummaryConfig(config);
  const limit = Math.min(Math.max(cfg.maxMessages, 10), 200);
  const history = await e.group.getChatHistory(e.message_id || 0, limit);
  const groupId = normalizeGroupId(e.group_id);
  const groupName = e.group?.info?.group_name || e.group_name || '';
  // 合并转发展开预算：每份总结最多主动拉取 3 条合并转发，避免群内连续转发导致大量协议调用
  const forwardBudget = { remaining: 3 };
  const normalized = await Promise.all((Array.isArray(history) ? history : [])
    .map(item => normalizeHistoryMessageForSummary(item, {
      groupId,
      groupName,
      selfId: e.self_id || e.bot?.uin,
      config: cfg,
      e,
      forwardBudget,
    })));
  return normalized
    .filter(Boolean)
    .sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime())
    .slice(-cfg.maxMessages);
}

function buildDailySummaryPrompt(groupId = '', groupName = '', dateKey = '', messages = [], config = {}) {
  const cfg = normalizeDailyGroupSummaryConfig(config);
  const lines = messages.map(item => {
    const userName = item.userName || `QQ${item.userId || '未知'}`;
    return `[${formatSummaryTime(item.time)}] ${userName}: ${item.text}`;
  });
  const customPrompt = cfg.prompt
    ? `\n额外要求：\n${cfg.prompt}\n`
    : '';
  return [
    `请根据以下群聊记录，为群 ${groupName || groupId} 生成 ${dateKey} 的每日群聊总结。`,
    customPrompt,
    '输出要求：',
    `1. 标题使用“${cfg.title}”。`,
    '2. 用中文输出，控制在 3-8 条要点内，内容少时可以更短。',
    '3. 总结主要话题、重要信息、待办或未解决问题。',
    '4. 不要编造聊天记录里没有的信息，不要泄露 QQ 号，不要大段复述原文，不要 @ 任何人。',
    '5. 如果聊天内容以闲聊为主，就自然概括氛围和关键词。',
    '',
    '群聊记录如下：',
    lines.join('\n'),
  ].join('\n');
}

async function generateGroupSummaryText(groupId = '', groupName = '', dateKey = '', messages = [], cfg = {}, aiConfig = {}) {
  const prompt = buildDailySummaryPrompt(groupId, groupName, dateKey, messages, cfg);
  const result = await AiCaller.callAiDirect(prompt, [], [], null, [], {
    systemPrompt: '你是群聊日报助手，只负责把聊天记录总结成适合发回群里的中文日报。',
    model: cfg.model || aiConfig.workingModel || aiConfig.modelType || aiConfig.model,
    temperature: cfg.temperature,
    max_tokens: Number(cfg.maxTokens) > 0 ? (Number(cfg.maxTokens) === 800 ? 16384 : Number(cfg.maxTokens)) : 16384,  // 旧默认 800 对思考型模型必坏，自动升级
    scene: 'daily_group_summary',
    sessionId: `group:${groupId}:daily-summary:${dateKey}`,
    groupId,
    userId: 'system',
  });

  if (!result?.success) {
    throw new Error(result?.error || 'AI 总结失败');
  }

  const summary = sanitizeSummaryText(result.response, cfg.maxSummaryChars);
  if (!summary) {
    throw new Error('AI 总结内容为空');
  }
  return summary;
}

async function sendGroupMessage(groupId = '', message = '') {
  const normalizedGroupId = normalizeGroupId(groupId);
  if (!normalizedGroupId) {
    throw new Error('群号无效');
  }

  for (const bot of getBotInstances()) {
    if (typeof bot.pickGroup === 'function') {
      for (const id of [getApiGroupId(normalizedGroupId), normalizedGroupId]) {
        try {
          const group = bot.pickGroup(id);
          if (typeof group?.sendMsg === 'function') {
            return await group.sendMsg(message);
          }
        } catch {
          // Try the next supported sending path.
        }
      }
    }

    if (typeof bot.sendApi === 'function') {
      try {
        return await bot.sendApi('send_group_msg', {
          group_id: getApiGroupId(normalizedGroupId),
          message: normalizeOneBotMessage(message),
        });
      } catch {
        // Try the next bot instance.
      }
    }

    if (typeof bot.sendGroupMsg === 'function') {
      try {
        return await bot.sendGroupMsg(getApiGroupId(normalizedGroupId), message);
      } catch {
        // Try the next bot instance.
      }
    }
  }

  throw new Error('当前运行时不支持发送群消息');
}

function getSegment() {
  return typeof globalThis !== 'undefined' ? globalThis.segment : undefined;
}

function buildSummaryImagePayload({
  event = {},
  groupId = '',
  groupName = '',
  dateKey = '',
  messages = [],
  summary = '',
  cfg = {},
  sourceLabel = '群聊总结',
} = {}) {
  const profile = ConfigControl.get('profile') || {};
  return {
    ...resolveBotIdentity(event, profile.nickName || profile.nickname || '魔丸'),
    title: cfg.title || '今日群聊总结',
    groupId,
    groupName,
    dateKey,
    messages,
    summary,
    messageCount: messages.length,
    sourceLabel,
    generatedAt: new Date().toISOString(),
  };
}

async function buildSummaryMessage(summary = '', payload = {}, cfg = {}) {
  if (cfg.imageEnabled === false) {
    return summary;
  }
  const imagePath = await renderDailyGroupSummaryImage(payload);
  const segment = getSegment();
  if (typeof segment?.image === 'function') {
    return segment.image(imagePath);
  }
  return { type: 'image', file: `file://${imagePath}` };
}

async function replyGroupSummary(e, summary = '', payload = {}, cfg = {}) {
  try {
    return await e.reply(await buildSummaryMessage(summary, payload, cfg), true);
  } catch (error) {
    logger.warn(`[daily-group-summary] 群总结图片发送失败，回退文本: ${error.message}`);
    return await e.reply(summary, true);
  }
}

async function sendGroupSummary(groupId = '', summary = '', payload = {}, cfg = {}) {
  try {
    return await sendGroupMessage(groupId, await buildSummaryMessage(summary, payload, cfg));
  } catch (error) {
    logger.warn(`[daily-group-summary] 群总结图片发送失败，回退文本: ${error.message}`);
    return await sendGroupMessage(groupId, summary);
  }
}

function markDailyGroupSummaryRunSafe(dateKey, groupId, run) {
  try {
    markDailyGroupSummaryRun(dateKey, groupId, run);
  } catch (error) {
    // state.json 写失败不应影响主流程；内存去重（sentGroups）仍会兜底防止重复发送。
    logger.warn(`[daily-group-summary] 写入总结状态失败: ${error.message}`);
  }
}

export class dailyGroupSummary extends plugin {
  constructor() {
    super({
      name: 'daily-group-summary',
      dsc: '每日群聊总结',
      event: 'message.group',
      // 记录型插件必须最先跑 accept：Yunzai 会按优先级依次执行各插件 accept，
      // 任何一个先返回真值都会中断后续记录。放在最后（原 9999）时正常群消息会被
      // AI/其他插件先消费，导致每日总结只记到漏网的命令消息。accept 只追加记录并
      // 返回 false，不会拦截正常派发。
      priority: -999999,
      rule: [
        {
          reg: '^#群总结$',
          fnc: 'manualGroupSummary',
        },
      ],
    });
    this.processingGroups = new Set();
    this.sentGroups = new Set();
    this.lastScheduleRunKey = '';
    this.lastCleanupDate = '';
    this.ensureScheduler();
  }

  ensureScheduler() {
    global.__crystelfDailyGroupSummaryRunner = this;
    if (global.__crystelfDailyGroupSummaryTimer) return;

    global.__crystelfDailyGroupSummaryTimer = setInterval(() => {
      global.__crystelfDailyGroupSummaryRunner?.runScheduledSummaries?.()
        .catch(error => logger.warn(`[daily-group-summary] 定时总结检查失败: ${error.message}`));
    }, 60 * 1000);

    setTimeout(() => {
      global.__crystelfDailyGroupSummaryRunner?.runScheduledSummaries?.()
        .catch(error => logger.warn(`[daily-group-summary] 启动后总结检查失败: ${error.message}`));
    }, 15 * 1000);

    logger.mark('[daily-group-summary] 每日群聊总结定时器已启动');
  }

  async accept(e) {
    try {
      const mainConfig = ConfigControl.get('config') || {};
      const aiConfig = ConfigControl.get('ai') || {};
      const groupId = e?.group_id;
      if (!isGroupDailySummaryEnabled(groupId, mainConfig, aiConfig)) return false;
      const recorded = recordDailyGroupSummaryMessageAsync(e, aiConfig.dailyGroupSummary || {});
      if (recorded && typeof recorded.catch === 'function') {
        recorded.catch(error => logger.warn(`[daily-group-summary] 记录群消息失败: ${error.message}`));
      }
    } catch (error) {
      logger.warn(`[daily-group-summary] 记录群消息失败: ${error.message}`);
    }
    return false;
  }

  async manualGroupSummary(e) {
    const mainConfig = ConfigControl.get('config') || {};
    const aiConfig = ConfigControl.get('ai') || {};
    if (mainConfig.ai === false) {
      return e.reply('AI 功能当前是关闭的，无法生成群总结。', true);
    }

    const groupId = normalizeGroupId(e.group_id);
    if (!groupId) {
      return e.reply('只能在群聊里使用 #群总结。', true);
    }

    const cfg = normalizeDailyGroupSummaryConfig(aiConfig.dailyGroupSummary || {});
    const dateKey = getDailySummaryDateKey();
    const processingKey = `manual:${dateKey}:${groupId}`;
    if (this.processingGroups.has(processingKey)) {
      return e.reply('本群总结正在生成中，请稍等。', true);
    }
    this.processingGroups.add(processingKey);

    try {
      await e.reply('正在生成本群今日总结，请稍等。', true);
      let messages = readDailyGroupSummaryMessages(dateKey, groupId, cfg);
      if (messages.length === 0) {
        messages = await fetchRecentGroupSummaryMessages(e, cfg);
      }

      const minManualMessages = Math.min(Math.max(cfg.minMessages, 1), 3);
      if (messages.length < minManualMessages) {
        return e.reply(`本群今天可总结的消息太少，目前只有 ${messages.length} 条。`, true);
      }

      const groupName = [...messages].reverse().find(item => item.groupName)?.groupName
        || e.group?.info?.group_name
        || e.group_name
        || '';
      const summary = await generateGroupSummaryText(groupId, groupName, dateKey, messages, cfg, aiConfig);
      const imagePayload = buildSummaryImagePayload({
        event: e,
        groupId,
        groupName,
        dateKey,
        messages,
        summary,
        cfg,
        sourceLabel: '手动总结',
      });
      appendDailyGroupSummaryResult({
        dateKey,
        groupId,
        groupName,
        status: 'manual',
        messageCount: messages.length,
        summary,
      });
      appendGroupManagementLog({
        action: 'daily_group_summary_manual_sent',
        source: 'dailyGroupSummary',
        success: true,
        group_id: groupId,
        user_id: e.user_id,
        sections: ['dailySummary'],
        changes: [`已生成手动群总结，消息数 ${messages.length}`],
        summary: {
          dateKey,
          messageCount: messages.length,
        },
      });
      return replyGroupSummary(e, summary, imagePayload, cfg);
    } catch (error) {
      logger.warn(`[daily-group-summary] 手动生成群 ${groupId} 总结失败: ${error.message}`);
      appendDailyGroupSummaryResult({
        dateKey,
        groupId,
        status: 'manual_failed',
        messageCount: readDailyGroupSummaryMessages(dateKey, groupId, cfg).length,
        error: error.message,
      });
      appendGroupManagementLog({
        action: 'daily_group_summary_manual_failed',
        source: 'dailyGroupSummary',
        success: false,
        group_id: groupId,
        user_id: e.user_id,
        error: error.message,
        sections: ['dailySummary'],
        changes: ['手动群总结生成失败'],
        summary: {
          dateKey,
        },
      });
      const userMessage = buildUserFacingErrorReply(e, {
        groupMessage: '群总结暂时没有生成有效内容，请稍后重试。',
        prefix: '群总结生成失败',
        error,
        fallbackMessage: '群总结暂时没有生成有效内容，请稍后重试。',
      });
      return e.reply(userMessage, true);
    } finally {
      this.processingGroups.delete(processingKey);
    }
  }

  async runScheduledSummaries() {
    const mainConfig = ConfigControl.get('config') || {};
    const aiConfig = ConfigControl.get('ai') || {};
    const cfg = normalizeDailyGroupSummaryConfig(aiConfig.dailyGroupSummary || {});
    if (mainConfig.ai === false || !cfg.enabled) return;

    const now = new Date();
    if (!isDailySummaryScheduleDue(now, cfg)) return;

    // 同一分钟内可能被多个 tick/bot 并发触发，用「年月日时分」键去重，保证每分钟最多跑一次。
    const runKey = `${getDailySummaryDateKey(now)}:${now.getHours()}:${now.getMinutes()}`;
    if (this.lastScheduleRunKey === runKey) return;

    const dateKey = getDailySummaryDateKey(now);
    const running = global.__crystelfDailyGroupSummaryScheduleRun;
    const runningStartedAt = new Date(running?.startedAt || 0).getTime();
    if (running?.runKey && Number.isFinite(runningStartedAt) && Date.now() - runningStartedAt < SCHEDULE_RUN_STALE_MS) {
      logger.info(`[daily-group-summary] 上一轮自动总结仍在执行，跳过 ${runKey} 的定时检查`);
      return;
    }

    this.lastScheduleRunKey = runKey;
    global.__crystelfDailyGroupSummaryScheduleRun = {
      runKey,
      dateKey,
      startedAt: new Date().toISOString(),
    };

    try {
      if (this.lastCleanupDate !== dateKey) {
        cleanupDailyGroupSummaryFiles(cfg.retentionDays);
        this.lastCleanupDate = dateKey;
      }

      const targetGroupIds = getDailyGroupSummaryTargetGroupIds(dateKey, cfg)
        .filter(groupId => isGroupDailySummaryEnabled(groupId, mainConfig, aiConfig));

      for (const groupId of targetGroupIds) {
        await this.runGroupSummary(groupId, dateKey, cfg, aiConfig);
      }
    } finally {
      if (global.__crystelfDailyGroupSummaryScheduleRun?.runKey === runKey) {
        global.__crystelfDailyGroupSummaryScheduleRun = null;
      }
    }
  }

  async runGroupSummary(groupId = '', dateKey = getDailySummaryDateKey(), cfg = {}, aiConfig = {}) {
    const normalizedGroupId = normalizeGroupId(groupId);
    if (!normalizedGroupId) return;

    const sentKey = `${dateKey}:${normalizedGroupId}`;
    // 双重去重：持久化 state（hasDailyGroupSummarySent 只在 status==='sent' 时为真，
    // 允许 skipped/failed 后补发）+ 进程内存（防止 state.json 写失败时反复发送）。
    if (this.sentGroups?.has(sentKey) || hasDailyGroupSummarySent(dateKey, normalizedGroupId)) return;

    const processingKey = sentKey;
    if (this.processingGroups.has(processingKey)) return;
    this.processingGroups.add(processingKey);

    let runLock = null;
    try {
      runLock = acquireDailyGroupSummaryRunLock(dateKey, normalizedGroupId);
      if (!runLock.acquired) {
        logger.info(`[daily-group-summary] 群 ${normalizedGroupId} 的 ${dateKey} 总结已有实例处理中，跳过本次检查`);
        return;
      }
      if (this.sentGroups?.has(sentKey) || hasDailyGroupSummarySent(dateKey, normalizedGroupId)) return;

      const messages = readDailyGroupSummaryMessages(dateKey, normalizedGroupId, cfg);
      const groupName = [...messages].reverse().find(item => item.groupName)?.groupName || '';
      if (messages.length < cfg.minMessages) {
        markDailyGroupSummaryRunSafe(dateKey, normalizedGroupId, {
          status: 'skipped',
          messageCount: messages.length,
          error: `消息数 ${messages.length} 小于 ${cfg.minMessages}`,
        });
        appendDailyGroupSummaryResult({
          dateKey,
          groupId: normalizedGroupId,
          groupName,
          status: 'skipped',
          messageCount: messages.length,
          error: `消息数 ${messages.length} 小于 ${cfg.minMessages}`,
        });
        appendGroupManagementLog({
          action: 'daily_group_summary_skipped',
          source: 'dailyGroupSummary',
          success: true,
          group_id: normalizedGroupId,
          sections: ['dailySummary'],
          changes: [`每日群聊总结已跳过，消息数 ${messages.length} 小于 ${cfg.minMessages}`],
          summary: {
            dateKey,
            messageCount: messages.length,
            minMessages: cfg.minMessages,
          },
        });
        return;
      }

      const summary = await generateGroupSummaryText(normalizedGroupId, groupName, dateKey, messages, cfg, aiConfig);

      await sendGroupSummary(normalizedGroupId, summary, buildSummaryImagePayload({
        groupId: normalizedGroupId,
        groupName,
        dateKey,
        messages,
        summary,
        cfg,
        sourceLabel: '每日自动总结',
      }), cfg);
      // 发送成功后立即在内存里登记，避免同一进程内因 state 写失败导致下一分钟重复发送。
      this.sentGroups?.add(sentKey);
      markDailyGroupSummaryRunSafe(dateKey, normalizedGroupId, {
        status: 'sent',
        messageCount: messages.length,
      });
      appendDailyGroupSummaryResult({
        dateKey,
        groupId: normalizedGroupId,
        groupName,
        status: 'sent',
        messageCount: messages.length,
        summary,
      });
      appendGroupManagementLog({
        action: 'daily_group_summary_sent',
        source: 'dailyGroupSummary',
        success: true,
        group_id: normalizedGroupId,
        sections: ['dailySummary'],
        changes: [`已发送每日群聊总结，消息数 ${messages.length}`],
        summary: {
          dateKey,
          messageCount: messages.length,
        },
      });
      logger.info(`[daily-group-summary] 已发送群 ${normalizedGroupId} 的每日总结，消息数 ${messages.length}`);
    } catch (error) {
      markDailyGroupSummaryRunSafe(dateKey, normalizedGroupId, {
        status: 'failed',
        messageCount: readDailyGroupSummaryMessages(dateKey, normalizedGroupId, cfg).length,
        error: error.message,
      });
      appendDailyGroupSummaryResult({
        dateKey,
        groupId: normalizedGroupId,
        status: 'failed',
        messageCount: readDailyGroupSummaryMessages(dateKey, normalizedGroupId, cfg).length,
        error: error.message,
      });
      appendGroupManagementLog({
        action: 'daily_group_summary_failed',
        source: 'dailyGroupSummary',
        success: false,
        group_id: normalizedGroupId,
        error: error.message,
        sections: ['dailySummary'],
        changes: ['每日群聊总结发送失败'],
        summary: {
          dateKey,
          messageCount: readDailyGroupSummaryMessages(dateKey, normalizedGroupId, cfg).length,
        },
      });
      logger.warn(`[daily-group-summary] 群 ${normalizedGroupId} 每日总结失败: ${error.message}`);
    } finally {
      releaseDailyGroupSummaryRunLock(runLock);
      this.processingGroups.delete(processingKey);
    }
  }
}
