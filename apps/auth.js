import configControl from '../lib/config/configControl.js';
import axios from 'axios';
import tools from '../components/tool.js';
import Group from '../lib/yunzai/group.js';
import Message from '../lib/yunzai/message.js';
import { handleJoinRequestAutoApprove } from '../lib/groupManagement/joinRequestAutoApprove.js';

let pending = new Map();

// groupKick 失败会抛错；auth 的事件回调与 setTimeout 均无外层 catch，这里兜底记日志并返回 false，避免未捕获异常
async function safeGroupKick(e, userId, groupId) {
  try {
    return await Group.groupKick(e, userId, groupId, false);
  } catch (error) {
    globalThis.logger?.warn?.(`[carbon-auth] 踢人失败（用户 ${userId} 群 ${groupId}）：${error?.message || error}`);
    return false;
  }
}
export class CarbonAuth extends plugin {
  constructor() {
    super({
      name: 'carbon-auth',
      dsc: '手性碳验证',
      event: 'message.group',
      priority: -114514,
      rule: [
        { reg: '^#绕过验证([\\s\\S]*)?$', fnc: 'cmdBypass' },
        { reg: '^#重新验证([\\s\\S]*)?$', fnc: 'cmdRevalidate' },
      ],
    });
  }

  async cmdBypass(e) {
    if (!(e.sender && (e.sender.role === 'owner' || e.sender.role === 'admin' || e.isMaster))) {
      return e.reply('只有群主或管理员可以使用此命令。', true);
    }
    const atElem = (e.message || []).find((m) => m.type === 'at');
    if (!atElem || !atElem.qq) return e.reply('请 @需要绕过验证的成员。', true);
    const targetId = Number(atElem.qq);
    const groupId = e.group_id;
    const key = `${groupId}_${targetId}`;
    if (pending.has(key)) pending.delete(key);
    const redisKey = `Yz:pendingWelcome:${groupId}:${targetId}`;
    const cached = await redis.get(redisKey);
    if (cached) {
      try {
        const msgList = JSON.parse(cached);
        await e.reply(msgList);
      } finally {
        await redis.del(redisKey);
      }
    } else {
      return await e.reply([segment.at(targetId), '欢迎加入本群。'], true);
    }
  }

  async cmdRevalidate(e) {
    if (!(e.sender && (e.sender.role === 'owner' || e.sender.role === 'admin' || e.isMaster))) {
      return e.reply('只有群主或管理员可以使用此命令。', true);
    }
    let atElem = (e.message || []).find((m) => m.type === 'at');
    if (!atElem || !atElem.qq) return e.reply('请 @需要重新验证的成员。', true);
    const targetId = Number(atElem.qq);
    const member = await e.group.pickMember(targetId).getInfo();
    if (member.role === 'owner' || member.role === 'admin') {
      return e.reply('管理员不需要重新验证。', true);
    }
    const key = `${e.group_id}_${targetId}`;
    if (pending.get(key)) return e.reply('该成员正在验证中。', true);
    await auth(e, e.group_id, targetId);
  }
}
//答案监听
Bot.on?.('message.group', async (e) => {
  const key = `${e.group_id}_${e.user_id}`;
  //logger.info(key);
  const session = pending.get(key);
  if (!session) return;
  session.tries++;
  const { type, answer, tries, cfg } = session;

  const pass = async () => {
    pending.delete(key);
    const redisKey = `Yz:pendingWelcome:${e.group_id}:${e.user_id}`;
    const cached = await redis.get(redisKey);
    if (cached) {
      try {
        const msgList = JSON.parse(cached);
        await e.reply(msgList);
      } finally {
        await redis.del(redisKey);
      }
    } else {
      return await e.reply('验证通过，欢迎加入本群。', true);
    }
  };

  if (type === 'math') {
    const msgStr = (e.message || [])
      .filter((m) => m.type === 'text')
      .map((m) => m.text)
      .join('')
      .trim();
    const num = parseInt(msgStr, 10);
    if (!isNaN(num) && num === answer) return pass();
    if (tries >= cfg.frequency) {
      pending.delete(key);
      if (cfg.recall) await Message.deleteMsg(e, e.message_id);
      e.reply([segment.at(e.user_id), '验证失败，你答错次数过多。'], true);
      return await safeGroupKick(e, e.user_id, e.group_id);
    }
    if (cfg.recall) await Message.deleteMsg(e, e.message_id);
    return e.reply(
      [segment.at(e.user_id), `回答错误，你还有 ${cfg.frequency - tries} 次机会，请再试一次。`],
      true
    );
  }

  if (type === 'carbon') {
    const msgStr = (e.message || [])
      .filter((m) => m.type === 'text')
      .map((m) => m.text)
      .join('');
    const msgRegions = msgStr
      .toUpperCase()
      .replace(/，/g, ',')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const rightRegions = answer.map((r) => r.toUpperCase());

    let correct;
    if (cfg.carbon['hard-mode']) {
      correct = rightRegions.every((r) => msgRegions.includes(r));
    } else {
      correct = rightRegions.some((r) => msgRegions.includes(r));
    }

    if (correct) return pass();
    if (tries >= cfg.frequency) {
      if (cfg.recall) await Message.deleteMsg(e, e.message_id);
      pending.delete(key);
      e.reply([segment.at(e.user_id), '验证失败，你答错次数过多。'], true);
      return await safeGroupKick(e, e.user_id, e.group_id);
    }
    if (cfg.recall) await Message.deleteMsg(e, e.message_id);
    return e.reply(
      [segment.at(e.user_id), `回答错误，你还有 ${cfg.frequency - tries} 次机会，请再试一次。`],
      true
    );
  }
});

//主动退群
Bot.on?.('notice.group.decrease', async (e) => {
  const key = `${e.group_id}_${e.user_id}`;
  if (pending.has(key)) {
    pending.delete(key);
    logger.mark(`[crystelf-plugin] 用户 ${e.user_id} 主动退群，验证流程结束。`);
    e.reply('验证已结束，该成员已退群。');
  }
});

//加群事件
Bot.on?.('notice.group.increase', async (e) => {
  if (e.isMaster || e.user_id === e.bot.uin) return true;
  const key = `${e.group_id}_${e.user_id}`;
  if (pending.get(key)) return true;
  logger.info(`[crystelf-plugin] 群[${e.group_id}]开始对用户[${e.user_id}]的加群验证`);
  await auth(e, e.group_id, e.user_id);
});

// 加群申请自动通过。只处理满足条件的申请，不满足时保留人工审核。
Bot.on?.('request.group.add', async (e) => {
  try {
    const cfg = await configControl.get('auth');
    if (!cfg) return false;
    return await handleJoinRequestAutoApprove(e, cfg);
  } catch (error) {
    logger.warn(`[crystelf-plugin] 加群申请自动通过处理失败: ${error.message}`);
    return false;
  }
});

/**
 * 验证
 * @param e 事件
 * @param group_id 群号
 * @param user_id 带验证用户id
 * @returns {Promise<*>}
 */
async function auth(e, group_id, user_id) {
  const cfg = await configControl.get('auth');
  if (!cfg) return;
  const groups = cfg.groups && typeof cfg.groups === 'object' ? cfg.groups : {};
  let groupCfg = groups[String(group_id)] || cfg.default || {};
  if (!groupCfg?.enable) return;
  const key = `${group_id}_${user_id}`;
  if (groupCfg.carbon.enable) {
    try {
      const res = await axios.post(`${cfg.url}/captcha/chiralCarbon/getChiralCarbonCaptcha`, {
        answer: true,
        hint: groupCfg.carbon.hint,
      });
      if (!res.data?.data?.data) return e.reply('获取验证图失败，请稍后重试。');
      const { base64, regions } = res.data.data.data;
      const regionCount = regions.length;
      pending.set(key, { type: 'carbon', answer: regions, tries: 0, cfg: groupCfg });
      e.reply([
        segment.at(user_id),
        segment.image(base64),
        `上图中有一块或多块区域含有手性碳原子。\n为了加入本群，你需要在 ${groupCfg.timeout} 秒内正确找出${groupCfg.carbon['hard-mode'] ? '全部含有手性碳的区域' : '其中任意一块包含手性碳的区域'}。\n直接回复区域代号即可，多个区域请用逗号分隔。\n提示：本图共有 ${regionCount} 块手性碳区域。`,
      ]);
    } catch (err) {
      logger.error('[crystelf-plugin] 请求手性碳验证 API 失败。', err);
      e.reply('手性碳 API 出现异常，已暂时切换至数字验证模式。');
      await numberAuth(e, key, groupCfg, user_id);
    }
  } else {
    await tools.sleep(500);
    await numberAuth(e, key, groupCfg, user_id);
  }

  if (groupCfg.timeout > 60) {
    setTimeout(
      async () => {
        if (pending.has(key)) {
          await e.reply([segment.at(user_id), '提醒：你还有 1 分钟完成验证。']);
        }
      },
      (groupCfg.timeout - 60) * 1000
    );
  }

  setTimeout(async () => {
    if (pending.has(key)) {
      pending.delete(key);
      await e.reply([segment.at(user_id), '验证超时，请重新申请入群。']);
      await safeGroupKick(e, user_id, group_id);
    }
  }, groupCfg.timeout * 1000);
}

/**
 * 数字验证逻辑
 * @param e
 * @param key
 * @param groupCfg
 * @param user_id
 * @returns {Promise<void>}
 */
async function numberAuth(e, key, groupCfg, user_id) {
  const a = Math.floor(Math.random() * 100);
  const b = Math.floor(Math.random() * 100);
  const op = Math.random() > 0.5 ? '+' : '-';
  const ans = op === '+' ? a + b : a - b;
  pending.set(key, { type: 'math', answer: ans, tries: 0, cfg: groupCfg });
  e.reply([segment.at(user_id), `请在 ${groupCfg.timeout} 秒内发送 ${a} ${op} ${b} 的计算结果。`]);
}
