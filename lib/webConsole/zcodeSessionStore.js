// 只读 ZCode 会话库：补齐控制台事件流可能错过的目标、检查点与累计用量。
// 会话库是上游 SQLite（WAL），任务空闲时读取；失败不阻断任务，只返回 null。
import fs from 'fs';

function toNonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.trunc(num)) : 0;
}

const GOAL_READ_FAILED = Symbol('zcode-goal-read-failed');

function readTableColumns(db, table) {
  try {
    return new Set(
      db.prepare(`pragma table_info(${table})`).all().map(row => String(row?.name || '')),
    );
  } catch {
    // 返回 null 表示探测失败（锁冲突/损坏），与“表不存在”的空集合区分开
    return null;
  }
}

function readGoal(db, sessionId) {
  // 上游 0005 迁移把 session_target_next 重命名成了 session_target：
  // 当前库里通常只有 session_target，且 token_budget/tokens_used/time_used_seconds
  // 都在这个表上；旧库的 session_target 则只有目标与时间列。
  // 先按实际列探测，避免把新库误当旧库读、丢掉目标用量。
  for (const table of ['session_target_next', 'session_target']) {
    const columns = readTableColumns(db, table);
    if (columns === null) return GOAL_READ_FAILED;
    if (!columns.has('objective')) continue;
    const hasAccounting = ['token_budget', 'tokens_used', 'time_used_seconds'].every(name => columns.has(name));
    const selected = hasAccounting
      ? 'objective, status, token_budget, tokens_used, time_used_seconds, time_created, time_updated'
      : 'objective, status, time_created, time_updated';
    try {
      const row = db.prepare(`select ${selected} from ${table} where session_id = ?`).get(sessionId);
      if (!row) continue;
      return {
        objective: String(row.objective || ''),
        status: String(row.status || 'active'),
        tokensUsed: toNonNegativeInt(row.tokens_used),
        tokenBudget: row.token_budget === null || row.token_budget === undefined ? null : toNonNegativeInt(row.token_budget),
        timeUsedSeconds: toNonNegativeInt(row.time_used_seconds),
        time: { created: Number(row.time_created) || 0, updated: Number(row.time_updated) || 0 },
      };
    } catch {
      // 表存在但查询失败（锁冲突/损坏）：明确标记不可读，不能当成“目标已清除”
      return GOAL_READ_FAILED;
    }
  }
  return null;
}

function readCheckpoints(db, sessionId) {
  try {
    const rows = db.prepare(
      'select time_created, data from session_entry where session_id = ? and type = ? order by time_created asc',
    ).all(sessionId, 'runtime/workspace_checkpoint');
    const checkpoints = [];
    for (const row of rows) {
      let parsed = null;
      try {
        parsed = JSON.parse(String(row.data || '{}'));
      } catch {
        continue;
      }
      const payload = parsed?.payload && typeof parsed.payload === 'object' ? parsed.payload : {};
      const id = String(payload.checkpointId || '').trim();
      if (!/^checkpoint_[A-Za-z0-9_-]{1,120}$/.test(id)) continue;
      checkpoints.push({
        id,
        scope: String(payload.scope || ''),
        fileCount: toNonNegativeInt(payload.fileCount),
        messageId: String(payload.messageId || ''),
        targetMessageId: String(payload.targetMessageId || ''),
        createdAt: Number(row.time_created) || 0,
      });
    }
    // 去重（同一检查点可能被重复持久化），按时间倒序，保留最近 50 条
    const seen = new Set();
    return checkpoints
      .sort((left, right) => right.createdAt - left.createdAt)
      .filter(item => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      })
      .slice(0, 50);
  } catch {
    return [];
  }
}

function readUsage(db, sessionId) {
  try {
    const row = db.prepare(`
      select
        count(*) as turns,
        coalesce(sum(input_tokens), 0) as input_tokens,
        coalesce(sum(output_tokens), 0) as output_tokens,
        coalesce(sum(reasoning_tokens), 0) as reasoning_tokens,
        coalesce(sum(cache_creation_input_tokens), 0) as cache_creation_input_tokens,
        coalesce(sum(cache_read_input_tokens), 0) as cache_read_input_tokens,
        coalesce(sum(computed_total_tokens), 0) as total_tokens,
        coalesce(sum(tool_call_count), 0) as tool_calls
      from turn_usage where session_id = ?
    `).get(sessionId);
    const turns = toNonNegativeInt(row?.turns);
    if (!turns) return null;
    return {
      turns,
      input: toNonNegativeInt(row.input_tokens),
      output: toNonNegativeInt(row.output_tokens),
      reasoning: toNonNegativeInt(row.reasoning_tokens),
      cacheRead: toNonNegativeInt(row.cache_read_input_tokens),
      cacheWrite: toNonNegativeInt(row.cache_creation_input_tokens),
      total: toNonNegativeInt(row.total_tokens),
      toolCalls: toNonNegativeInt(row.tool_calls),
    };
  } catch {
    return null;
  }
}

// 失败/取消轮次的兜底用量：result 行可能没有 usage，但会话库通常已写入 turn_usage。
// 只读取最新一轮；调用方仍需按本轮开始时间做一次归属校验，避免误取历史轮次。
export async function readZcodeLastTurnUsage(options = {}) {
  const dbPath = String(options.dbPath || '').trim();
  const sessionId = String(options.sessionId || '').trim();
  if (!dbPath || !sessionId || !fs.existsSync(dbPath)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return null;
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 1500');
    const row = db.prepare(`
      select input_tokens, output_tokens, reasoning_tokens,
             cache_creation_input_tokens, cache_read_input_tokens,
             computed_total_tokens, started_at
      from turn_usage
      where session_id = ?
      order by started_at desc, rowid desc
      limit 1
    `).get(sessionId);
    if (!row) return null;
    const input = toNonNegativeInt(row.input_tokens);
    const output = toNonNegativeInt(row.output_tokens);
    const reasoning = toNonNegativeInt(row.reasoning_tokens);
    const total = toNonNegativeInt(row.computed_total_tokens) || input + output + reasoning;
    return {
      input,
      // 与 result.usage / normalizeUsage 的口径一致：completion 含 reasoning
      output: output + reasoning,
      reasoning,
      total,
      cacheRead: toNonNegativeInt(row.cache_read_input_tokens),
      cacheWrite: toNonNegativeInt(row.cache_creation_input_tokens),
      startedAt: toNonNegativeInt(row.started_at),
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响兜底结果
    }
  }
}

function readSessionInfo(db, sessionId) {
  try {
    const row = db.prepare(
      'select id, title, parent_id, time_created, time_updated, time_archived from session where id = ?',
    ).get(sessionId);
    if (!row) return null;
    return {
      sessionId: String(row.id || ''),
      title: String(row.title || ''),
      parentId: String(row.parent_id || ''),
      createdAt: toNonNegativeInt(row.time_created),
      updatedAt: toNonNegativeInt(row.time_updated),
      archivedAt: toNonNegativeInt(row.time_archived),
    };
  } catch {
    return null;
  }
}

function readTodos(db, sessionId) {
  try {
    return db.prepare(
      'select content, status, priority, position from todo where session_id = ? order by position asc',
    ).all(sessionId).slice(0, 100).map(row => ({
      content: String(row.content || '').slice(0, 1000),
      status: String(row.status || 'pending').slice(0, 40),
      priority: String(row.priority || 'medium').slice(0, 40),
    }));
  } catch {
    return [];
  }
}

function parseJsonData(value) {
  try {
    return JSON.parse(String(value || '{}'));
  } catch {
    return {};
  }
}

function readRecentMessages(db, sessionId, limit = 20) {
  const messageLimit = Math.max(0, Math.min(50, Number(limit ?? 20)));
  if (!messageLimit) return [];
  try {
    const rows = db.prepare(
      'select id, time_created, data from message where session_id = ? order by time_created desc, id desc limit ?',
    ).all(sessionId, messageLimit);
    if (!rows.length) return [];
    const ordered = rows.slice().reverse();
    const ids = ordered.map(row => String(row.id || '')).filter(Boolean);
    const placeholders = ids.map(() => '?').join(',');
    let partRows = [];
    if (placeholders) {
      try {
        partRows = db.prepare(
          `select id, message_id, time_created, data from part where session_id = ? and message_id in (${placeholders}) order by time_created asc, id asc`,
        ).all(sessionId, ...ids);
      } catch {
        partRows = [];
      }
    }
    const partsByMessage = new Map();
    for (const row of partRows.slice(-500)) {
      const data = parseJsonData(row.data);
      const type = String(data.type || '').toLowerCase();
      let part = null;
      if (type === 'text' && data.text) {
        part = { type: 'text', text: String(data.text).slice(0, 1200) };
      } else if (type === 'reasoning' && (data.text || data.reasoning)) {
        part = { type: 'reasoning', text: String(data.text || data.reasoning).slice(0, 800) };
      } else if (type.includes('tool')) {
        part = {
          type: 'tool',
          toolName: String(data.tool || data.toolName || data.name || '').slice(0, 120),
          text: String(data.text || data.output || data.error || '').slice(0, 800),
        };
      }
      if (!part) continue;
      const list = partsByMessage.get(String(row.message_id || '')) || [];
      if (list.length < 8) list.push(part);
      partsByMessage.set(String(row.message_id || ''), list);
    }
    return ordered.map(row => {
      const data = parseJsonData(row.data);
      const parts = partsByMessage.get(String(row.id || '')) || [];
      const content = parts.filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 4000);
      return {
        id: String(row.id || ''),
        role: String(data.role || 'assistant').slice(0, 40),
        createdAt: toNonNegativeInt(row.time_created),
        content,
        parts,
      };
    }).filter(message => message.id);
  } catch {
    return [];
  }
}

// 任务收尾用：读取本轮 assistant 正文分段（不截断到列表预览的 1200 字）。
// app-server 的 session/read 在轮次结束后可能因会话已失活而失败，SQLite 是最终兜底。
export async function readZcodeAssistantTextSegments(options = {}) {
  const dbPath = String(options.dbPath || '').trim();
  const sessionId = String(options.sessionId || '').trim();
  const messageLimit = Math.max(1, Math.min(50, Number(options.messageLimit) || 20));
  const maxTextChars = Math.max(1, Math.min(100000, Number(options.maxTextChars) || 20000));
  if (!dbPath || !sessionId || !fs.existsSync(dbPath)) return [];
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return [];
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 3000');
    const rows = db.prepare(
      'select id, time_created, data from message where session_id = ? order by time_created asc, id asc',
    ).all(sessionId).slice(-messageLimit);
    const ids = rows.map(row => String(row.id || '')).filter(Boolean);
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    let partRows = [];
    try {
      partRows = db.prepare(
        `select id, message_id, time_created, data from part where session_id = ? and message_id in (${placeholders}) order by time_created asc, id asc`,
      ).all(sessionId, ...ids);
    } catch {
      partRows = [];
    }
    const partsByMessage = new Map();
    for (const row of partRows) {
      const data = parseJsonData(row.data);
      if (String(data.type || '').toLowerCase() !== 'text') continue;
      const text = String(data.text || '').trim();
      if (!text) continue;
      const list = partsByMessage.get(String(row.message_id || '')) || [];
      list.push(text.slice(0, maxTextChars));
      partsByMessage.set(String(row.message_id || ''), list);
    }
    const segments = [];
    for (const row of rows) {
      const data = parseJsonData(row.data);
      if (String(data.role || '').toLowerCase() !== 'assistant') continue;
      const messageId = String(row.id || '');
      for (const text of partsByMessage.get(messageId) || []) {
        segments.push({
          id: messageId,
          createdAt: toNonNegativeInt(row.time_created),
          text,
        });
      }
    }
    return segments;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function normalizePermissionRuleset(ruleset = {}) {
  const permissions = {};
  for (const behavior of ['allow', 'deny', 'ask']) {
    permissions[behavior] = Array.isArray(ruleset?.[behavior])
      ? ruleset[behavior].map(rule => ({
        toolName: String(rule?.toolName || '').slice(0, 120),
        ruleContent: String(rule?.ruleContent || '').slice(0, 500),
      })).filter(rule => rule.toolName)
      : [];
  }
  return permissions;
}

function readProjectPermissionRuleset(db, sessionId) {
  let projectId = '';
  try {
    projectId = String(db.prepare('select project_id from session where id = ?').get(sessionId)?.project_id || '');
  } catch {
    projectId = '';
  }
  if (!projectId) return { projectId: '', source: '', ruleset: null };
  let ruleset = null;
  let source = '';
  try {
    const row = db.prepare(
      "select value from local_setting where scope = 'project' and scope_id = ? and namespace = 'permission' and key = 'ruleset'",
    ).get(projectId);
    if (row?.value) {
      ruleset = JSON.parse(String(row.value));
      source = 'local_setting';
    }
  } catch {
    ruleset = null;
  }
  if (!ruleset) {
    try {
      const row = db.prepare('select data from permission where project_id = ?').get(projectId);
      if (row?.data) {
        ruleset = JSON.parse(String(row.data));
        source = 'permission';
      }
    } catch {
      ruleset = null;
    }
  }
  return { projectId, source, ruleset };
}

function permissionRulesResponse(state = {}) {
  const permissions = normalizePermissionRuleset(state.ruleset || {});
  const rules = [];
  for (const behavior of ['allow', 'deny', 'ask']) {
    for (const rule of permissions[behavior]) {
      rules.push({ behavior, toolName: rule.toolName, ruleContent: rule.ruleContent });
    }
  }
  return {
    projectId: state.projectId || '',
    source: state.source || '',
    ruleset: permissions,
    rules,
  };
}

async function openSessionDatabase(dbPath) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (error) {
    throw Object.assign(new Error('当前 Node 无法加载 node:sqlite，不能读取 ZCode 权限规则'), {
      code: 'AGENT_ZCODE_SQLITE_UNAVAILABLE',
      cause: error,
    });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 3000');
  return db;
}

// 读取当前任务状态库里的项目权限规则（allow/deny/ask）。会话库不存在返回 null。
export async function readZcodePermissionRules(options = {}) {
  const dbPath = String(options.dbPath || '').trim();
  const sessionId = String(options.sessionId || '').trim();
  if (!dbPath || !sessionId || !fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    db = await openSessionDatabase(dbPath);
    return permissionRulesResponse(readProjectPermissionRuleset(db, sessionId));
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// 撤销一条项目权限规则：优先更新 local_setting（新库），旧库回退 permission 表。
export async function revokeZcodePermissionRule(options = {}) {
  const dbPath = String(options.dbPath || '').trim();
  const sessionId = String(options.sessionId || '').trim();
  const behavior = ['allow', 'deny', 'ask'].includes(String(options.behavior || ''))
    ? String(options.behavior)
    : 'allow';
  const toolName = String(options.toolName || '').trim().slice(0, 120);
  const ruleContent = String(options.ruleContent || '').slice(0, 500);
  if (!dbPath || !sessionId || !fs.existsSync(dbPath) || !toolName) return null;
  let db = null;
  try {
    db = await openSessionDatabase(dbPath);
    const state = readProjectPermissionRuleset(db, sessionId);
    if (!state.projectId || !state.ruleset) {
      return { ...permissionRulesResponse(state), removed: false };
    }
    const ruleset = state.ruleset && typeof state.ruleset === 'object' ? { ...state.ruleset } : {};
    const current = normalizePermissionRuleset(ruleset);
    const next = current[behavior].filter(rule => !(rule.toolName === toolName && rule.ruleContent === ruleContent));
    if (next.length === current[behavior].length) {
      return { ...permissionRulesResponse(state), removed: false };
    }
    ruleset.version = Number(ruleset.version) || 1;
    ruleset[behavior] = next;
    const now = Date.now();
    if (state.source === 'local_setting') {
      db.prepare(
        "update local_setting set value = ?, time_updated = ? where scope = 'project' and scope_id = ? and namespace = 'permission' and key = 'ruleset'",
      ).run(JSON.stringify(ruleset), now, state.projectId);
    } else if (state.source === 'permission') {
      db.prepare('update permission set data = ?, time_updated = ? where project_id = ?')
        .run(JSON.stringify(ruleset), now, state.projectId);
    } else {
      return { ...permissionRulesResponse(state), removed: false };
    }
    return {
      ...permissionRulesResponse({ ...state, ruleset }),
      removed: true,
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// 返回 {goal, checkpoints, usage, session, todos, messages}；数据库不存在/不可读返回 null
export async function readZcodeSessionState(options = {}) {
  const dbPath = String(options.dbPath || '').trim();
  const sessionId = String(options.sessionId || '').trim();
  if (!dbPath || !sessionId || !fs.existsSync(dbPath)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (error) {
    throw Object.assign(new Error('当前 Node 无法加载 node:sqlite，不能读取 ZCode 会话状态'), {
      code: 'AGENT_ZCODE_SQLITE_UNAVAILABLE',
      cause: error,
    });
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 3000');
    const goal = readGoal(db, sessionId);
    return {
      // undefined 表示本次读取失败（锁冲突/损坏），调用方应保留已有目标而不是清空
      goal: goal === GOAL_READ_FAILED ? undefined : goal,
      checkpoints: readCheckpoints(db, sessionId),
      usage: readUsage(db, sessionId),
      session: readSessionInfo(db, sessionId),
      todos: readTodos(db, sessionId),
      messages: readRecentMessages(db, sessionId, options.messageLimit),
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响读取结果
    }
  }
}
