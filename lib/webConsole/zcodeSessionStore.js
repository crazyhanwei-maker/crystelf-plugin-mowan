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

// ---------------------------------------------------------------------------
// ZCode 执行时间线（思考 / 过程正文 / 工具 按真实发生顺序交错）
// 排序规律（实测 part 表验证）：
//   - reasoning / text 在模型本轮 message 创建时插入占位行，part.time_created = message 创建时刻，
//     同一 message 内先 reasoning 后 text；
//   - tool 在模型发起该工具调用时插入，part.time_created = 调用发起时刻（介于前后两轮 message 之间）。
//   因此按 time_created 升序、同刻按 reasoning(1) < text(2) < tool(3)、再按 rowid 排，
//   即得到「思考 → 输出正文 → 调用工具 → 思考 → …」的真实物理时间线。
// ---------------------------------------------------------------------------

let cachedTimelineDatabaseSync = null;
const timelinePartsCache = new Map();
const TIMELINE_PARTS_CACHE_LIMIT = 24;

function normalizeEpochMs(value) {
  const num = Number(value) || 0;
  if (!num) return 0;
  return num < 1e11 ? num * 1000 : num;
}

function getTimelineDatabaseSync() {
  if (cachedTimelineDatabaseSync) return cachedTimelineDatabaseSync;
  try {
    const mod = typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule('node:sqlite')
      : null;
    if (mod?.DatabaseSync) {
      cachedTimelineDatabaseSync = mod.DatabaseSync;
      return cachedTimelineDatabaseSync;
    }
  } catch {
    // 回退异步预热
  }
  warmupTimelineSqlite().catch(() => null);
  return null;
}

export async function warmupTimelineSqlite() {
  if (cachedTimelineDatabaseSync) return cachedTimelineDatabaseSync;
  try {
    ({ DatabaseSync: cachedTimelineDatabaseSync } = await import('node:sqlite'));
  } catch {
    cachedTimelineDatabaseSync = null;
  }
  return cachedTimelineDatabaseSync;
}

function readZcodeSessionPartsFromDb(dbPath, sessionId) {
  const DatabaseSync = getTimelineDatabaseSync();
  if (!DatabaseSync) return null;
  let db = null;
  try {
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new DatabaseSync(dbPath);
    }
    try { db.exec('PRAGMA busy_timeout = 400'); } catch { /* ignore */ }
    const msgRows = db.prepare('select id, data from message where session_id = ?').all(sessionId);
    const roleById = new Map();
    for (const row of msgRows) {
      roleById.set(String(row.id || ''), String(parseJsonData(row.data).role || ''));
    }
    let rows;
    try {
      rows = db.prepare(
        'select rowid as rid, message_id, time_created, time_updated, data from part where session_id = ?',
      ).all(sessionId);
    } catch {
      rows = db.prepare(
        'select rowid as rid, message_id, time_created, data from part where session_id = ?',
      ).all(sessionId);
    }
    const parts = [];
    for (const row of rows.slice(0, 20000)) {
      if (roleById.get(String(row.message_id || '')) !== 'assistant') continue;
      const data = parseJsonData(row.data);
      const type = String(data.type || '').toLowerCase();
      const key = normalizeEpochMs(row.time_created);
      if (type === 'reasoning') {
        const text = String(data.text || data.reasoning || '').trim();
        const durationMs = Math.max(0, normalizeEpochMs(row.time_updated) - key);
        if (text) parts.push({ type: 'reasoning', key, rid: Number(row.rid) || 0, pri: 1, durationMs: durationMs < 3600000 ? durationMs : 0, text: text.slice(0, 24000) });
      } else if (type === 'text') {
        const text = String(data.text || '').trim();
        if (text) parts.push({ type: 'text', key, rid: Number(row.rid) || 0, pri: 2, text: text.slice(0, 24000) });
      } else if (type === 'tool' || type === 'tool_call') {
        const callID = String(data.callID || data.toolCallId || data.id || '').trim();
        if (callID) parts.push({ type: 'tool', key, rid: Number(row.rid) || 0, pri: 3, callID: callID.slice(0, 160), toolName: String(data.tool || '').slice(0, 80) });
      }
    }
    parts.sort((a, b) => (a.key - b.key) || (a.pri - b.pri) || (a.rid - b.rid));
    return parts;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// 同步读取（按 db 文件 mtime/size 缓存解析结果），供同步的 serializeTask / getTaskMessages 使用。
// 读库失败返回 null 且不写缓存（避免一次临时锁冲突后被缓存成永久空时间线）。
export function readZcodeSessionPartsCached(options = {}) {
  const dbPath = String(options.dbPath || '').trim();
  const sessionId = String(options.sessionId || '').trim();
  if (!dbPath || !sessionId || !getTimelineDatabaseSync()) return null;
  let stat = null;
  try {
    if (!fs.existsSync(dbPath)) return null;
    stat = fs.statSync(dbPath);
  } catch {
    return null;
  }
  const cacheKey = `${dbPath}::${sessionId}`;
  const cached = timelinePartsCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    timelinePartsCache.delete(cacheKey);
    timelinePartsCache.set(cacheKey, cached);
    return cached.parts;
  }
  const parts = readZcodeSessionPartsFromDb(dbPath, sessionId);
  if (!Array.isArray(parts)) return null;
  timelinePartsCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, parts });
  while (timelinePartsCache.size > TIMELINE_PARTS_CACHE_LIMIT) {
    timelinePartsCache.delete(timelinePartsCache.keys().next().value);
  }
  return parts;
}

function normalizeTimelineText(value = '') {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function timelineTextEquals(left = '', right = '') {
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 24 && right.startsWith(left.slice(0, 24))) return true;
  if (right.length >= 24 && left.startsWith(right.slice(0, 24))) return true;
  return false;
}

// 纯函数：把排好序的 SQLite parts 归属到插件消息列表中的各条 assistant 消息。
// 工具按 callID 精确匹配，正文按 processSegments + content 精确匹配，思考与未匹配段按时间窗口与相邻锚点归属。
// 返回 Map<messageArrayIndex, timeline[]>，供每条消息各自挂载（不影响窗口外轮次，也不会跨窗口串轮）。
export function buildZcodeAssistantTimelines(messages = [], parts = []) {
  const result = new Map();
  if (!Array.isArray(messages) || !Array.isArray(parts) || !parts.length) return result;

  const assistantIndexes = [];
  const metaByIndex = new Map();
  const callIdToIndex = new Map();
  messages.forEach((message, index) => {
    if (message?.role !== 'assistant') return;
    assistantIndexes.push(index);
    const textQueue = [];
    for (const item of Array.isArray(message.processSegments) ? message.processSegments : []) {
      const norm = normalizeTimelineText(item);
      if (norm) textQueue.push(norm);
    }
    const contentNorm = normalizeTimelineText(message.content);
    if (contentNorm) textQueue.push(contentNorm);
    const createdMs = new Date(message.createdAt || '').getTime() || 0;
    const finishedMs = new Date(message.finishedAt || '').getTime() || 0;
    metaByIndex.set(index, { textQueue, contentNorm, createdMs, finishedMs });
    for (const tool of Array.isArray(message.tools) ? message.tools : []) {
      const id = String(tool?.id || tool?.callID || '').trim();
      if (id) callIdToIndex.set(id, index);
    }
  });
  if (!assistantIndexes.length) return result;

  const owners = new Array(parts.length).fill(-1);
  // 第一遍：精确锚点（工具 callID、正文文本）
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.type === 'tool') {
      const hit = callIdToIndex.get(String(part.callID || ''));
      if (hit !== undefined) owners[i] = hit;
      continue;
    }
    if (part.type === 'text') {
      const norm = normalizeTimelineText(part.text);
      if (norm.length < 2) continue;
      for (const index of assistantIndexes) {
        const meta = metaByIndex.get(index);
        const qIndex = meta.textQueue.findIndex(item => timelineTextEquals(item, norm));
        if (qIndex >= 0) {
          meta.textQueue.splice(qIndex, 1);
          owners[i] = index;
          break;
        }
      }
    }
  }

  const prevOwner = new Array(parts.length).fill(-1);
  const nextOwner = new Array(parts.length).fill(-1);
  let lastSeen = -1;
  for (let i = 0; i < parts.length; i += 1) {
    if (owners[i] >= 0) lastSeen = owners[i];
    prevOwner[i] = lastSeen;
  }
  lastSeen = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (owners[i] >= 0) lastSeen = owners[i];
    nextOwner[i] = lastSeen;
  }

  // 第二遍：思考与未精确匹配段按消息时间窗口归属；窗口外片段宁可丢弃也不跨窗口乱塞
  for (let i = 0; i < parts.length; i += 1) {
    if (owners[i] >= 0) continue;
    const part = parts[i];
    let windowHit = -1;
    for (const index of assistantIndexes) {
      const meta = metaByIndex.get(index);
      if (!meta.createdMs) continue;
      const endLimit = meta.finishedMs ? meta.finishedMs + 15000 : part.key + 1;
      if (part.key >= meta.createdMs - 2500 && part.key <= endLimit) windowHit = index;
    }
    if (windowHit >= 0) {
      owners[i] = windowHit;
      continue;
    }
    const prev = prevOwner[i];
    const next = nextOwner[i];
    if (next >= 0 && (prev < 0 || prev === next)) {
      const meta = metaByIndex.get(next);
      if (!meta.createdMs || part.key >= meta.createdMs - 30000) owners[i] = next;
    } else if (prev >= 0 && next < 0) {
      const meta = metaByIndex.get(prev);
      if (!meta.finishedMs || part.key <= meta.finishedMs + 60000) owners[i] = prev;
    } else if (prev >= 0 && next >= 0 && prev !== next) {
      const nextMeta = metaByIndex.get(next);
      // 两轮交界处的思考属于新一轮开头；窗口外的交界（间隔过大）则不归属
      if (!nextMeta.createdMs || part.key >= nextMeta.createdMs - 30000) owners[i] = next;
    }
  }

  for (const index of assistantIndexes) {
    const meta = metaByIndex.get(index);
    const timeline = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (owners[i] !== index) continue;
      const part = parts[i];
      if (part.type === 'reasoning') timeline.push({ type: 'reasoning', text: part.text, durationMs: Math.max(0, Number(part.durationMs) || 0) });
      else if (part.type === 'text') timeline.push({ type: 'text', text: part.text });
      else if (part.type === 'tool') timeline.push({ type: 'tool', id: part.callID, toolName: part.toolName || '' });
    }
    // 与外部最终回复气泡重复的末尾正文段剔除，避免在「已工作」里再重复显示一遍最终回复
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      if (timeline[i].type !== 'text') continue;
      const normText = normalizeTimelineText(timeline[i].text);
      if (meta.contentNorm && (timelineTextEquals(normText, meta.contentNorm) || (normText.length >= 2 && meta.contentNorm.endsWith(normText)))) {
        timeline.splice(i, 1);
      }
      break;
    }
    // ZCode CLI 等链路中插件 message.tools[].id 是合成 ID（如 zcode-tool-1），与 SQLite callID 不同：
    // 把 timeline 里按 callID 找不到对应工具的项，按「同名优先、顺序其次」映射回插件真实 tool.id，保证交错位置不错乱
    const msgTools = Array.isArray(messages[index]?.tools) ? messages[index].tools : [];
    const knownToolIds = new Set(msgTools.map(t => String(t?.id || t?.callID || '')).filter(Boolean));
    const unusedToolIndexes = new Set(msgTools.map((_, i) => i));
    for (const entry of timeline) {
      if (entry.type !== 'tool') continue;
      const rawId = String(entry.id || '');
      if (knownToolIds.has(rawId)) {
        const usedIdx = msgTools.findIndex(t => String(t?.id || t?.callID || '') === rawId);
        unusedToolIndexes.delete(usedIdx);
      } else {
        let pickIdx = -1;
        const wantedName = String(entry.toolName || '').toLowerCase();
        if (wantedName) {
          const sameNameIdx = [...unusedToolIndexes].find(i => String(msgTools[i]?.name || '').toLowerCase() === wantedName);
          if (sameNameIdx !== undefined) pickIdx = sameNameIdx;
        }
        if (pickIdx < 0) pickIdx = unusedToolIndexes.values().next().value ?? -1;
        if (pickIdx >= 0) {
          entry.id = String(msgTools[pickIdx]?.id || msgTools[pickIdx]?.callID || rawId);
          unusedToolIndexes.delete(pickIdx);
        }
      }
      delete entry.toolName;
    }
    if (timeline.length) result.set(index, timeline);
  }
  return result;
}

// ---------------------------------------------------------------------------
// OpenCode 执行时间线：OpenCode 在插件里按「每个助手步骤一条 assistant 消息」存储，
// 每条消息带原生 openCodeMessageId，直接对应 opencode.db 的 message.id / part.message_id。
// ---------------------------------------------------------------------------

let cachedOpenCodeDatabaseSync = null;
const openCodePartsCache = new Map();

function getOpenCodeDatabaseSync() {
  if (cachedOpenCodeDatabaseSync) return cachedOpenCodeDatabaseSync;
  try {
    const mod = typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule('node:sqlite')
      : null;
    if (mod?.DatabaseSync) {
      cachedOpenCodeDatabaseSync = mod.DatabaseSync;
      return cachedOpenCodeDatabaseSync;
    }
  } catch {
    // 回退异步预热
  }
  import('node:sqlite')
    .then(mod => { cachedOpenCodeDatabaseSync = mod.DatabaseSync; })
    .catch(() => null);
  return null;
}

function readOpenCodeSessionPartsFromDb(dbPath, sessionId) {
  const DatabaseSync = getOpenCodeDatabaseSync();
  if (!DatabaseSync) return null;
  let db = null;
  try {
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new DatabaseSync(dbPath);
    }
    try { db.exec('PRAGMA busy_timeout = 400'); } catch { /* ignore */ }
    const msgRows = db.prepare('select id, data from message where session_id = ?').all(sessionId);
    if (!msgRows.length) return null; // 该候选库里没有这个会话，交由下一个候选路径尝试
    const roleById = new Map();
    for (const row of msgRows) {
      roleById.set(String(row.id || ''), String(parseJsonData(row.data).role || ''));
    }
    const rows = db.prepare(
      'select rowid as rid, id, message_id, time_created, time_updated, data from part where session_id = ? order by rowid asc',
    ).all(sessionId);
    const parts = [];
    for (const row of rows.slice(0, 30000)) {
      if (roleById.get(String(row.message_id || '')) !== 'assistant') continue;
      const data = parseJsonData(row.data);
      const type = String(data.type || '').toLowerCase();
      if (data.synthetic === true) continue;
      const key = normalizeEpochMs(row.time_created);
      const updatedAt = normalizeEpochMs(row.time_updated);
      if (type === 'reasoning') {
        const text = String(data.text || '').trim();
        if (!text) continue;
        const startMs = normalizeEpochMs(data.time?.start) || key;
        const endMs = normalizeEpochMs(data.time?.end) || updatedAt;
        const durationMs = Math.max(0, endMs - startMs);
        parts.push({
          partId: String(row.id || ''),
          nativeMessageId: String(row.message_id || ''),
          type: 'reasoning',
          durationMs: durationMs < 3600000 ? durationMs : 0,
          text: text.slice(0, 24000),
        });
      } else if (type === 'text') {
        const text = String(data.text || '').trim();
        if (text) parts.push({ partId: String(row.id || ''), nativeMessageId: String(row.message_id || ''), type: 'text', text: text.slice(0, 24000) });
      } else if (type === 'tool') {
        const partId = String(row.id || '');
        if (partId) parts.push({ partId, nativeMessageId: String(row.message_id || ''), type: 'tool', callID: String(data.callID || '') });
      }
    }
    return parts;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// 在候选 opencode.db 路径中找到真正存有该 session 的库并按 mtime/size 缓存
export function readOpenCodeSessionPartsCached(options = {}) {
  const sessionId = String(options.sessionId || '').trim();
  const candidates = Array.isArray(options.candidatePaths) ? options.candidatePaths.filter(Boolean) : [];
  if (!sessionId || !candidates.length || !getOpenCodeDatabaseSync()) return null;
  for (const dbPath of candidates) {
    let stat = null;
    try {
      if (!fs.existsSync(dbPath)) continue;
      stat = fs.statSync(dbPath);
    } catch {
      continue;
    }
    const cacheKey = `${dbPath}::${sessionId}`;
    const cached = openCodePartsCache.get(cacheKey);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      openCodePartsCache.delete(cacheKey);
      openCodePartsCache.set(cacheKey, cached);
      return cached.parts;
    }
    const parts = readOpenCodeSessionPartsFromDb(dbPath, sessionId);
    if (!Array.isArray(parts)) continue;
    openCodePartsCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, parts });
    while (openCodePartsCache.size > TIMELINE_PARTS_CACHE_LIMIT) {
      openCodePartsCache.delete(openCodePartsCache.keys().next().value);
    }
    return parts;
  }
  return null;
}

// OpenCode 归属：按 openCodeMessageId 直接取该步 parts（rowid 顺序即原生 parts 顺序）。
// 一轮的中间步骤：正文也放进 timeline（随位置交错），并标记 includesText 供前端隐藏外层重复气泡；
// 一轮的最后一步：正文留在外层气泡显示，timeline 只放思考与工具（与 ZCode「外面只留最终输出」一致）。
export function buildOpenCodeAssistantTimelines(messages = [], parts = []) {
  const result = new Map();
  if (!Array.isArray(messages) || !Array.isArray(parts) || !parts.length) return result;
  const byNativeMessage = new Map();
  for (const part of parts) {
    const key = String(part.nativeMessageId || '');
    if (!key) continue;
    const list = byNativeMessage.get(key) || [];
    list.push(part);
    byNativeMessage.set(key, list);
  }

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const nativeId = String(message.openCodeMessageId || '').trim();
    if (!nativeId || !byNativeMessage.has(nativeId)) continue;
    const nextMessage = messages[index + 1];
    const isTurnLast = !nextMessage || nextMessage.role !== 'assistant';
    const timeline = [];
    let includesText = false;
    for (const part of byNativeMessage.get(nativeId)) {
      if (part.type === 'reasoning') {
        timeline.push({ type: 'reasoning', text: part.text, durationMs: Math.max(0, Number(part.durationMs) || 0) });
      } else if (part.type === 'tool') {
        timeline.push({ type: 'tool', id: part.partId });
      } else if (part.type === 'text' && !isTurnLast) {
        timeline.push({ type: 'text', text: part.text });
        includesText = true;
      }
    }
    if (timeline.length) result.set(index, { timeline, includesText });
  }
  return result;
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
