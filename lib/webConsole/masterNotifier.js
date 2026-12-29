// 主人通知通道：Bot 未就绪（如刚重启、适配器未连接）时自动排队重试，超时放弃。
// 同一消息向多个主人发送时按"全部送达"判定，部分失败会整体重发（未送达方收到，已送达方可能收到重复）。
// persist 类消息（看门狗告警等）不受超时限制：Bot 长时间不在线也无限期保留，恢复瞬间送达。
// 主人列表每次实时读取（cfg.master 优先、空映射回退 cfg.masterQQ），与框架 e.isMaster 判定同口径，
// 绝不永久缓存——下掉主人后下一次通知/重试立即不再发给被移除的人。
import { getAllLiveMasterIds, getLiveMasterIdsForBot, isEmailableMasterQq, normalizeMasterIds } from '../masterIdentity.js';

const RETRY_INTERVAL_MS = 15 * 1000;
const RETRY_DEADLINE_MS = 10 * 60 * 1000;

function resolveBotUinList(bot) {
  const raw = [];
  if (Array.isArray(bot?.uin)) raw.push(...bot.uin);
  else if (bot?.uin !== undefined && bot?.uin !== null) raw.push(bot.uin);
  if (!raw.length && bot?.self_id !== undefined && bot?.self_id !== null) raw.push(bot.self_id);
  if (bot?.bots && typeof bot.bots === 'object') {
    raw.push(...Object.keys(bot.bots).filter(key => /^\d+$/.test(key)));
  }
  const ids = [];
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!id || id === 'stdin' || id === 'undefined' || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

export function createMasterNotifier({ logger = console, loadMasterIds: customLoadMasterIds } = {}) {
  const queue = [];
  let timer = null;
  let startedAt = 0;
  let flushing = false;

  // 每次发送/重试都重新读取，不缓存结果：framework cfg 的 getter 本身会读 chokidar 刷新后的最新 yaml
  async function loadMasterIds(botUin = '') {
    if (typeof customLoadMasterIds === 'function') {
      return normalizeMasterIds(await customLoadMasterIds(botUin));
    }
    try {
      const mod = await import('../../../../lib/config/config.js');
      const cfg = mod?.default || mod?.cfg || null;
      if (!cfg) return [];
      return botUin ? getLiveMasterIdsForBot(cfg, botUin) : getAllLiveMasterIds(cfg);
    } catch {
      return [];
    }
  }

  // masterQQ 常含 Yunzai 内置的 "stdin" 控制台伪账号，pickUser 对它必然失败；
  // 若不过滤，"全部送达才出队"的判定会因它永远不成立，导致通知死循环重发。
  function getEmailableMasterIds(ids = []) {
    return normalizeMasterIds(ids).filter(isEmailableMasterQq);
  }

  // 按各在线 bot 的实时主人列表组织投递：bot 只通知「它自己的主人」并由它自己的会话发出；
  // 同一轮里同一 QQ 即使同时是多台 bot 的主人，也只收一条，不重复轰炸。
  // recipientId 非空时只发给该 QQ（仅任务发起人模式）：发起人必须仍是目标 bot 的主人，
  // 不匹配时按“无收件人”处理并从队列移除，避免被下掉的主人无限期占用重试队列。
  async function sendToMasters(message, label, recipientId = '') {
    const bot = typeof globalThis !== 'undefined' ? globalThis.Bot : null;
    if (!bot || typeof bot.pickUser !== 'function') return { sent: 0, total: 0 };

    const rid = String(recipientId || '').trim();
    const botUins = resolveBotUinList(bot);
    const botClients = bot?.bots && typeof bot.bots === 'object' ? bot.bots : {};

    // 汇总去重后的投递计划：id -> senderBot（保留第一个认该主人的 bot）
    const deliveriesById = new Map();
    const planUins = botUins.length ? botUins : [''];
    for (const botUin of planUins) {
      const ids = getEmailableMasterIds(await loadMasterIds(botUin)).filter(id => !rid || id === rid);
      if (!ids.length) continue;
      const senderBot = (botUin && typeof botClients[botUin]?.pickUser === 'function') ? botClients[botUin] : bot;
      for (const id of ids) {
        if (!deliveriesById.has(id)) deliveriesById.set(id, senderBot);
      }
    }

    if (!deliveriesById.size) return { sent: 0, total: 0, noMasters: true };

    let sent = 0;
    const total = deliveriesById.size;
    for (const [id, senderBot] of deliveriesById) {
      try {
        await senderBot.pickUser(id).sendMsg(message);
        sent += 1;
      } catch (error) {
        logger.warn?.(`[webConsole] ${label}发送失败 ${id}: ${error.message}`);
      }
    }
    return { sent, total };
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function flush() {
    if (flushing || queue.length === 0) return;
    flushing = true;
    try {
      if (Date.now() - startedAt > RETRY_DEADLINE_MS) {
        const persistItems = queue.filter(item => item.persist);
        for (const item of queue) {
          if (item.persist) continue;
          logger.warn?.(`[webConsole] ${item.label}重试超时（10 分钟），放弃发送`);
        }
        queue.length = 0;
        for (const item of persistItems) queue.push(item);
        if (queue.length === 0) {
          stopTimer();
        } else {
          startedAt = Date.now();
        }
        if (persistItems.length > 0) {
          logger.warn?.(`[webConsole] ${persistItems.length} 条持久通知保留队列（Bot 恢复后送达）`);
        }
        return;
      }
      for (let index = queue.length - 1; index >= 0; index--) {
        const item = queue[index];
        const { sent, total, noMasters } = await sendToMasters(item.message, item.label, item.recipientId);
        if (noMasters) {
          logger.warn?.(`[webConsole] ${item.label}未发送：${item.recipientId ? `任务发起人 ${item.recipientId} 不在可发送的主人列表中` : '未配置 masterQQ'}`);
          queue.splice(index, 1);
          continue;
        }
        // 只要有一个主人收到即视为送达出队（重要通知宁可重复也不想丢失）；
        // 持续整轮失败的才留在队列里等下一次重试。
        if (total > 0 && sent > 0) {
          if (sent < total) {
            logger.warn?.(`[webConsole] ${item.label}部分主人未收到（${sent}/${total}），不再重试`);
          }
          queue.splice(index, 1);
        }
      }
      if (queue.length === 0) {
        stopTimer();
      }
    } finally {
      flushing = false;
    }
  }

  return {
    async notifyMasters(message, { label = '通知', persist = false, recipientId = '' } = {}) {
      const targetId = String(recipientId || '').trim();
      const item = { message, label, persist, ...(targetId ? { recipientId: targetId } : {}) };
      queue.push(item);
      if (!timer) {
        startedAt = Date.now();
        timer = setInterval(() => {
          flush().catch(() => {});
        }, RETRY_INTERVAL_MS);
      }
      await flush();
      if (queue.includes(item)) {
        logger.warn?.(`[webConsole] ${label}暂未送达（Bot 未就绪或发送失败），${persist ? '将无限期保留直至 Bot 恢复' : '将每 15 秒自动重试'}`);
        return 'queued';
      }
      return 'sent';
    },
  };
}
