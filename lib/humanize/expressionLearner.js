/** 比对前归一化：折叠空白，去掉 CQ 码与首尾空格 */
function normalizeExpressionText(value = '') {
  return String(value ?? '')
    .replace(/\[CQ:[^\]]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export class ExpressionLearner {
  constructor(ai, config, db) {
    this.ai = ai;
    this.config = config;
    this.db = db;
    this.pendingMessages = new Map();
    this.BATCH_SIZE = 30;
  }

  async onMessage(sessionId, message) {
    if (!this.config?.expression?.enabled) return;
    if (message.role !== 'user') return;
    if (!message.content || message.content.length < 4) return;
    // 机器人自己的输出不得当成用户表达习惯：一旦被回送成新消息，
    // 学进去会把系统回执固化成人设并在后续每轮提示词里重复注入。
    if (this.isBotOwnOutput(sessionId, message)) return;

    const pending = this.pendingMessages.get(sessionId) ?? [];
    pending.push(message);
    this.pendingMessages.set(sessionId, pending);

    if (pending.length >= this.BATCH_SIZE) {
      this.pendingMessages.set(sessionId, []);
      this.learn(sessionId, pending).catch(err =>
        logger.warn(`[ExpressionLearner] Learning failed: ${err}`)
      );
    }
  }

  /**
   * 判断一条「用户消息」是否其实是机器人自己发出的文案。
   * 两层判断：调用方显式标记的 fromBot，以及与最近若干条 assistant 记录完全一致。
   * 只看最近几条：回送是紧跟发生的，窗口放宽会误拒用户正常重复的短句。
   */
  isBotOwnOutput(sessionId, message = {}) {
    if (message.fromBot === true) return true;
    const text = normalizeExpressionText(message.content);
    if (!text) return false;
    try {
      const assistantTexts = (this.db?.getMessages?.(sessionId, 30) || [])
        .filter(item => item?.role === 'assistant')
        .map(item => normalizeExpressionText(item?.content))
        .filter(Boolean)
        .slice(-3);
      return assistantTexts.includes(text);
    } catch {
      return false;
    }
  }

  getExpressionContext(sessionId) {
    const sampleSize = this.config?.expression?.sampleSize ?? 8;
    const expressions = this.db.getExpressions(sessionId, sampleSize * 3);
    if (expressions.length === 0) return '';

    // 注入前剔除「机器人自身输出」的污染条目：这些 example 与 assistant 历史完全一致，
    // 是回送事件被学习后的残留，必须过滤掉，否则系统回执会持续被当成用户口吻。
    let historyTexts = [];
    try {
      historyTexts = (this.db?.getMessages?.(sessionId, 50) || [])
        .filter(item => item?.role === 'assistant')
        .map(item => normalizeExpressionText(item?.content))
        .filter(Boolean);
    } catch {
      historyTexts = [];
    }
    const polluted = new Set(historyTexts);
    const cleanExpressions = polluted.size > 0
      ? expressions.filter(expr => !polluted.has(normalizeExpressionText(expr?.example)))
      : expressions;
    if (cleanExpressions.length === 0) return '';

    const shuffled = cleanExpressions.sort(() => Math.random() - 0.5);
    const selected = shuffled.slice(0, sampleSize);

    const habits = selected.map(
      expr => `- When ${expr.situation}: ${expr.style} (e.g. "${expr.example}")`
    );

    return `## Expression Habits\nExpression habits learned from chat members. You may reference these in your replies:\n${habits.join('\n')}`;
  }

  /**
   * 清理已被污染的表达习惯：example 与会话里 assistant 记录完全一致的条目。
   * 供控制台或运维脚本在修复历史数据时调用。
   * @returns {number} 删除条数
   */
  purgeBotOwnExpressions(sessionId) {
    try {
      const assistantTexts = (this.db?.getMessages?.(sessionId, 200) || [])
        .filter(item => item?.role === 'assistant')
        .map(item => normalizeExpressionText(item?.content))
        .filter(Boolean);
      let removed = 0;
      for (const text of new Set(assistantTexts)) {
        if (typeof this.db?.deleteExpressionsByExample === 'function') {
          removed += this.db.deleteExpressionsByExample(sessionId, text);
        }
      }
      return removed;
    } catch (err) {
      logger.warn(`[ExpressionLearner] 清理污染表达习惯失败: ${err}`);
      return 0;
    }
  }

  async learn(sessionId, messages) {
    const byUser = new Map();
    for (const msg of messages) {
      if (!msg.userId) continue;
      const list = byUser.get(msg.userId) ?? [];
      list.push(msg);
      byUser.set(msg.userId, list);
    }

    for (const [userId, userMsgs] of byUser) {
      if (userMsgs.length < 3) continue;

      const userName = userMsgs[0].userName || `User${userId}`;
      const msgTexts = userMsgs.map(m => m.content).join('\n');

      try {
        const content = await this.ai.generateText({
          prompt: `Analyze the following chat messages from user "${userName}" and extract their speaking style and expression habits.

Messages:
${msgTexts}

Extract 2-4 representative expression habits, each containing:
- situation: usage context (e.g. "expressing agreement", "complaining", "happy")
- style: style description (e.g. "likes using '6' to mean 'awesome'", "often ends sentences with 'haha'")
- example: an example from the original messages

IMPORTANT: Output situation, style, and example in the SAME LANGUAGE as the chat messages.

Output strictly in JSON format:
{"expressions": [{"situation": "...", "style": "...", "example": "..."}]}

If the messages are too generic with no distinctive features, output {"expressions": []}`,
          messages: [],
          model: this.config.workingModel || this.config.modelType || this.config.model,
          temperature: 0.3,
          max_tokens: 16384,
        });

        const jsonMatch = content.match(/\{[\s\S]*\}/);
        if (!jsonMatch) continue;

        const parsed = JSON.parse(jsonMatch[0]);
        if (!parsed.expressions || !Array.isArray(parsed.expressions)) continue;

        const now = Date.now();
        for (const expr of parsed.expressions) {
          if (!expr.situation || !expr.style || !expr.example) continue;

          this.db.saveExpression({
            sessionId,
            userId,
            userName,
            situation: expr.situation,
            style: expr.style,
            example: expr.example,
            createdAt: now,
          });
        }

        const maxExpr = this.config?.expression?.maxExpressions ?? 100;
        const count = this.db.getExpressionCount(sessionId);
        if (count > maxExpr) {
          this.db.deleteOldestExpressions(sessionId, maxExpr);
        }

        logger.info(`[ExpressionLearner] Learned ${parsed.expressions.length} habits from ${userName}`);
      } catch (err) {
        logger.warn(`[ExpressionLearner] Analysis failed: ${err}`);
      }
    }
  }
}
