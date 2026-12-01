function isZeroDeleteMsgCode(value) {
  return value === 0 || (typeof value === 'string' && value.trim() === '0');
}

export function isDeleteMsgSuccess(result) {
  if (result === true) return true;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  if (result.success === false || result.ok === false) return false;

  const status = typeof result.status === 'string' ? result.status.trim().toLowerCase() : '';
  if (['failed', 'failure', 'error'].includes(status)) return false;

  const hasRetcode = result.retcode !== undefined;
  if (hasRetcode && !isZeroDeleteMsgCode(result.retcode)) return false;
  const hasCode = result.code !== undefined;
  if (hasCode && !isZeroDeleteMsgCode(result.code)) return false;

  return result.success === true
    || result.ok === true
    || ['ok', 'success'].includes(status)
    || hasRetcode
    || hasCode;
}

function resolveDeleteMsgAdapter(e) {
  // 与 YunzaiUtils.getAdapter 保持相同的适配器名称来源、顺序和归一化方式。
  const adapter = String(
    e?.bot?.version?.app_name
    || e?.adapter_name
    || e?.bot?.adapter?.name
    || ''
  ).trim();
  const normalized = adapter.toLowerCase();
  if (
    normalized === 'napcat.onebot'
    || normalized === 'llonebot'
    || normalized === 'llonebot.onebot'
    || normalized === 'onebot'
    || normalized === 'onebot11'
    || normalized === 'onebotv11'
    || normalized === 'onebot v11'
    || normalized === 'onebot-v11'
    || normalized.startsWith('snowluma')
    || normalized === 'go-cqhttp'
  ) {
    return 'nc';
  }
  if (normalized === 'lagrange.onebot') return 'lgr';
  if (normalized === 'milky') return 'milky';
  if (normalized === 'satori') return 'satori';
  return '';
}

const Message = {
  cleanOutgoingText(message) {
    return String(message ?? '')
      .replace(/&#93;/gi, ']')
      .replace(/&#91;/gi, '[')
      .replace(/^\s*\]\]\s*(?=\S)/, '')
      .replace(/\[\[\[(?:at|poke|reply|memory):[^\]]+\]\]\]/gi, '')
      .replace(/\(\(\((?:at|poke|reply):[^)]+\)\)\)/gi, '')
      .trim();
  },

  getGlobalBot() {
    return typeof globalThis !== 'undefined' ? globalThis.Bot : undefined;
  },

  getBot(e) {
    return e?.bot || this.getGlobalBot();
  },

  async callBotApi(e, api, params) {
    const bot = this.getBot(e);
    if (typeof bot?.sendApi === 'function') {
      return await bot.sendApi(api, params);
    }
    logger.warn(`[crystelf-message] 当前适配器不支持 sendApi: ${api}`);
    return null;
  },

  async sendGroupMessageFallback(e, group_id, message) {
    try {
      if (typeof e?.reply === 'function' && String(e?.group_id) === String(group_id)) {
        return await e.reply(message);
      }

      const bot = this.getBot(e);
      const group = bot?.pickGroup?.(group_id) || this.getGlobalBot()?.pickGroup?.(group_id);
      if (typeof group?.sendMsg === 'function') {
        return await group.sendMsg(message);
      }
    } catch (error) {
      logger.warn(`[crystelf-message] 群消息回退发送失败: ${error.message}`);
      return null;
    }

    logger.warn('[crystelf-message] 当前适配器既不支持 sendApi，也无法通过 reply/sendMsg 回退发送群消息');
    return null;
  },

  /**
   * 群撤回消息
   * @param e
   * @param message_id 消息id
   * @returns {Promise<*>} 确认成功时返回原始响应，失败或无法确认时返回 null
   */
  async deleteMsg(e, message_id) {
    const adapter = resolveDeleteMsgAdapter(e);
    let api;
    let params;
    if (adapter === 'nc' || adapter === 'lgr') {
      api = 'delete_msg';
      params = { message_id };
    } else if (adapter === 'milky') {
      api = 'recall_message';
      params = { message_id: String(message_id) };
      if (e?.group_id !== undefined && e.group_id !== null && String(e.group_id).trim() !== '') {
        params.group_id = String(e.group_id);
      }
    } else if (adapter === 'satori') {
      const channelId = e?.channel_id || e?.group_id;
      if (channelId === undefined || channelId === null || String(channelId).trim() === '') {
        logger.warn(`[crystelf-message] Satori 撤回缺少 channel_id: message_id=${message_id}`);
        return null;
      }
      api = 'message.delete';
      params = { channel_id: String(channelId), message: String(message_id) };
    } else {
      logger.warn(`[crystelf-message] 无法确认撤回适配器: adapter=${adapter || 'unknown'} message_id=${message_id}`);
      return null;
    }

    const result = await this.callBotApi(e, api, params);
    if (!isDeleteMsgSuccess(result)) {
      logger.warn(`[crystelf-message] 撤回消息失败或未确认成功: adapter=${adapter} message_id=${message_id}`);
      return null;
    }
    return result;
  },

  /**
   * 群表情回应
   * @param e
   * @param message_id 消息id
   * @param emoji_id 表情id
   * @param group_id 群号
   * @param adapter nc/lgr
   * @returns {Promise<*>}
   */
  async emojiLike(e, message_id, emoji_id, group_id, adapter = 'nc') {
    try {
      if (adapter === 'nc') {
        return await this.callBotApi(e, 'set_msg_emoji_like', {
          message_id: message_id,
          emoji_id: emoji_id,
          set: true,
        });
      } else if (adapter === 'lgr') {
        return await this.callBotApi(e, 'set_group_reaction', {
          group_id: group_id,
          message_id: message_id,
          code: emoji_id,
          is_add: true,
        });
      }
      return null;
    } catch (error) {
      logger.warn(`[crystelf-message] 表情回应失败: ${error.message}`);
      return null;
    }
  },

  /**
   * 获取群聊聊天历史记录
   * @param e
   * @param group_id
   * @param message_seq seq
   * @param count 数量
   * @param reverseOrder 倒序
   * @param adapter 适配器
   * @returns {Promise<*>}
   */
  async getGroupHistory(e,group_id,message_seq,count = 20,reverseOrder = false,adapter = 'nc'){
    if(adapter === 'nc') {
      return await this.callBotApi(e, 'get_group_msg_history', {
        group_id: group_id,
        message_seq: message_seq,
        count: count,
        reverseOrder: reverseOrder,
      })
    } else if (adapter === 'lgr') {
      return await this.callBotApi(e, 'get_group_msg_history', {
        group_id: group_id,
        message_id:message_seq,
        count: count,
      })
    }
  },

  /**
   * 发送群聊消息
   * @param e
   * @param group_id 群号
   * @param message 消息内容字符串
   * @param at -1 不@ 其他 被@的qq号
   * @param quote_seq -1 不引用 其他 引用的消息seq
   * @param adapter nc/lgr
   * @returns {Promise<*>}
   */
  async sendGroupMessage(e,group_id,message,at = -1,quote_seq = -1,adapter = 'nc'){
    const bot = this.getBot(e);
    const text = this.cleanOutgoingText(message);
    if (!text) return null;
    const botId = String(e?.self_id ?? bot?.uin ?? e?.bot_id ?? '').trim();

    // 只有 OneBot v11（nc）和 Lagrange（lgr）能按下面的请求格式走 sendApi。
    // Milky/Satori 等适配器同样暴露 sendApi，但 action 名和参数结构不同；若继续往下会
    // 两个分支都不命中并静默返回 undefined，多账号时表现为「某个号 AI 有回复但发不出去」。
    if (typeof bot?.sendApi !== 'function' || (adapter !== 'nc' && adapter !== 'lgr')) {
      logger.debug(`[crystelf-message] 群消息走 e.reply 回退: bot=${botId || '?'} group=${group_id} adapter=${adapter || 'unknown'}`);
      return await this.sendGroupMessageFallback(e, group_id, text);
    }

    let result = null;
    try {
      if(adapter === 'nc') {
        const msgChain = [];
        if (typeof quote_seq !== 'boolean' && quote_seq !== -1 && quote_seq !== undefined) {
          msgChain.push({
            type: "reply",
            data: {
              "id": quote_seq
            }
          });
        }
        if (at && at !== -1) {
          msgChain.push({
            type: "at",
            data: {
              "qq": at
            }
          });
        }
        msgChain.push({
          type: "text",
          data: {
            "text": text
          }
        });
        result = await this.callBotApi(e, 'send_msg',{
          group_id : group_id,
          message: msgChain
        })
      } else if (adapter === 'lgr') {
        const messageData = {};
        if(quote_seq && quote_seq !== -1) {
          messageData.reply = {
            type: "reply",
            data: {
              "id": quote_seq
            }
          };
        }
        if(at && at !== -1) {
          messageData.at = {
            type: "at",
            data: {
              "qq": at
            }
          };
        }
        messageData.text = {
          type: "text",
          data: {
            "text": text
          }
        };
        result = await this.callBotApi(e, 'send_group_msg',{
          group_id: group_id,
          message :{
            type: "dict",
            data : messageData
          }
        })
      }
    } catch (error) {
      logger.warn(`[crystelf-message] sendApi 发送失败，改走 e.reply: bot=${botId || '?'} group=${group_id} adapter=${adapter} error=${error?.message || error}`);
    }

    if (result) return result;
    const fallback = await this.sendGroupMessageFallback(e, group_id, text);
    if (!fallback) {
      logger.warn(`[crystelf-message] 群消息发送失败: bot=${botId || '?'} group=${group_id} adapter=${adapter}（sendApi 与 e.reply 均未成功）`);
    }
    return fallback;
  }
};
export default Message;
