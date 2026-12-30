// 数据导出、预览清理与导入合并：
// - 面向聊天数据库（聊天记录 / 会话 / 用户画像 / 记忆）与记忆产物（人设 / 技能 Markdown）；
// - 清理必须先在预览中生成 planToken，执行时仅删除预览时锁定的记录，并自动写一份可再导入的备份；
// - 导入合并按业务键去重（画像/会话/消息/记忆/产物），同时自动写入导入前全量备份；
// - 所有对聊天库的改写都走 chatDatabase.applyDataMutator / snapshotData，避免与常驻内存 dbState 互相覆盖。

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Path from '../../constants/path.js';
import { initDatabase } from '../ai/chatDatabase.js';
import { writeJsonAtomic } from '../utils/atomicStore.js';

const DATASET_KEYS = Object.freeze(['sessions', 'messages', 'profiles', 'memories', 'artifacts']);
const DATASET_LABELS = Object.freeze({
  sessions: '会话记录（整会话）',
  messages: '会话消息',
  profiles: '用户画像',
  memories: '记忆条目',
  artifacts: '记忆产物（人设 / 技能）',
});
const PLAN_TTL_MS = 15 * 60 * 1000;
const PLAN_MAX_COUNT = 40;
const SAMPLE_LIMIT = 8;
const BACKUP_LIST_LIMIT = 30;
const IMPORT_MAX_RECORDS = 50000;
const EXPORT_MAX_RECORDS = 50000;
const MAX_ARTIFACT_CONTENT = 40000;
const ARTIFACT_TYPES = new Set(['persona', 'skill']);
const ARTIFACT_INDEX_FILE = 'index.json';

function fallbackHttpError(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(String(message || 'Internal Server Error'));
  error.statusCode = Math.min(599, Math.max(400, Number(statusCode || 500)));
  if (code) error.code = String(code);
  return error;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function toStringValue(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function clip(value = '', max = 160) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function toTimestamp(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeTimeBound(value, label = '') {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value).trim();
  if (!text) return null;
  const numeric = Number(text);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw fallbackHttpError(400, `${label || '时间'}格式无效`, 'DATA_MANAGEMENT_BAD_TIME');
  }
  return parsed;
}

function formatStamp(ms = Date.now()) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function normalizeSessionKey(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw;
}

function normalizeArtifactType(value = '') {
  const type = String(value || '').trim().toLowerCase();
  return ARTIFACT_TYPES.has(type) ? type : '';
}

function isSafeArtifactId(value = '') {
  return /^[A-Za-z0-9_-]{4,100}$/.test(String(value || ''));
}

function createArtifactId(type = 'persona') {
  return `${type === 'skill' ? 'skill' : 'persona'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeArtifactPreview(content = '') {
  return String(content || '').replace(/\s+/g, ' ').slice(0, 180);
}

function normalizeProfileKey(profile = {}) {
  return `${toStringValue(profile.sessionId)}\u0000${toStringValue(profile.userId)}`;
}

function normalizeMessageKey(message = {}) {
  if (message?.id !== undefined && message?.id !== null && String(message.id) !== '') {
    return `id:${String(message.id)}`;
  }
  return [
    'k',
    toStringValue(message.sessionId),
    toStringValue(message.role),
    String(Number(message.timestamp) || 0),
    toStringValue(message.userId),
    toStringValue(message.content),
  ].join('\u0000');
}

function messageDedupeKey(message = {}) {
  return [
    toStringValue(message.sessionId),
    toStringValue(message.role),
    String(toTimestamp(message.timestamp, 0)),
    toStringValue(message.userId),
    toStringValue(message.content),
  ].join('\u0000');
}

function normalizeMemoryKey(memory = {}) {
  if (memory?.id !== undefined && memory?.id !== null && String(memory.id) !== '') {
    return `id:${String(memory.id)}`;
  }
  return [
    'k',
    toStringValue(memory.sessionId),
    toStringValue(memory.userId),
    toStringValue(memory.kind),
    toStringValue(memory.content).trim(),
  ].join('\u0000');
}

function memoryDedupeKey(memory = {}) {
  return [
    toStringValue(memory.sessionId),
    toStringValue(memory.userId),
    toStringValue(memory.kind || 'fact'),
    toStringValue(memory.content).trim(),
  ].join('\u0000');
}

function normalizeFilters(input = {}) {
  const fromMs = normalizeTimeBound(input?.fromMs ?? input?.from, '开始时间');
  const toMs = normalizeTimeBound(input?.toMs ?? input?.to, '结束时间');
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw fallbackHttpError(400, '开始时间不能晚于结束时间', 'DATA_MANAGEMENT_BAD_TIME_RANGE');
  }
  return {
    sessionId: normalizeSessionKey(input?.sessionId),
    userId: String(input?.userId || '').trim(),
    query: String(input?.query || '').trim(),
    memoryKind: String(input?.memoryKind || '').trim(),
    artifactType: normalizeArtifactType(input?.artifactType),
    fromMs,
    toMs,
  };
}

function normalizeSelectedDatasets(input = []) {
  const raw = Array.isArray(input)
    ? input
    : String(input || '').split(',').map(item => item.trim()).filter(Boolean);
  const selected = DATASET_KEYS.filter(key => raw.includes(key));
  if (selected.length === 0) {
    throw fallbackHttpError(400, '请至少选择一种数据类型', 'DATA_MANAGEMENT_NO_DATASET');
  }
  return selected;
}

function countCollections(data = {}) {
  return {
    sessions: asArray(data.sessions).length,
    messages: asArray(data.messages).length,
    topics: asArray(data.topics).length,
    expressions: asArray(data.expressions).length,
    profiles: asArray(data.profiles).length,
    images: asArray(data.images).length,
    memories: asArray(data.memories).length,
  };
}

function totalCounts(counts = {}) {
  return Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

function createEmptyRemoval() {
  return {
    sessions: [],
    messages: [],
    topics: [],
    expressions: [],
    profiles: [],
    images: [],
    memories: [],
    artifacts: [],
  };
}

function removalCounts(removal = {}) {
  return {
    sessions: asArray(removal.sessions).length,
    messages: asArray(removal.messages).length,
    topics: asArray(removal.topics).length,
    expressions: asArray(removal.expressions).length,
    profiles: asArray(removal.profiles).length,
    images: asArray(removal.images).length,
    memories: asArray(removal.memories).length,
    artifacts: asArray(removal.artifacts).length,
  };
}

function getDataCountsWithArtifacts(data = {}, artifacts = []) {
  return { ...countCollections(data), artifacts: asArray(artifacts).length };
}

function safeStatSize(filePath = '') {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function sanitizeImportItem(item) {
  return item && typeof item === 'object' && !Array.isArray(item) ? item : null;
}

export function createDataManagementConsole(options = {}) {
  const logger = options.logger || { info: () => {}, warn: () => {}, error: () => {} };
  const createHttpError = typeof options.createHttpError === 'function'
    ? options.createHttpError
    : fallbackHttpError;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const cwd = options.cwd || process.cwd();
  const chatDbFile = path.resolve(options.chatDbFile || path.join(cwd, 'data', 'chat', 'chat.json'));
  const artifactRoot = path.resolve(options.artifactRoot || path.join(cwd, 'data', 'crystelf', 'memory-artifacts'));
  const artifactIndexFile = path.join(artifactRoot, ARTIFACT_INDEX_FILE);
  const backupRoot = path.resolve(options.backupRoot || path.join(Path.config || path.join(cwd, 'data', 'crystelf'), 'backups', 'data-management'));
  const getDb = typeof options.getDb === 'function'
    ? options.getDb
    : () => initDatabase();
  const injectedDb = options.db && typeof options.db === 'object' ? options.db : null;
  const useInjectedDb = injectedDb && typeof injectedDb.snapshotData === 'function' && typeof injectedDb.applyDataMutator === 'function';
  if (injectedDb && !useInjectedDb) {
    throw new Error('dataManagementConsole options.db 必须提供 snapshotData / applyDataMutator');
  }

  const plans = new Map(); // token -> plan（15 分钟有效，仅内存）

  async function resolveDb() {
    return useInjectedDb ? injectedDb : getDb();
  }

  function readArtifactIndex() {
    try {
      if (!fs.existsSync(artifactIndexFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(artifactIndexFile, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(item => item && typeof item === 'object' && ARTIFACT_TYPES.has(String(item.type || '')));
    } catch (error) {
      logger.warn?.(`[data-management] 读取记忆产物索引失败: ${error?.message || error}`);
      return [];
    }
  }

  function writeArtifactIndex(items = []) {
    fs.mkdirSync(artifactRoot, { recursive: true });
    writeJsonAtomic(artifactIndexFile, asArray(items), { pretty: true });
  }

  function readArtifactContent(id = '') {
    const artifactId = String(id || '').trim();
    if (!isSafeArtifactId(artifactId)) return '';
    try {
      return fs.readFileSync(path.join(artifactRoot, `${artifactId}.md`), 'utf8');
    } catch {
      return '';
    }
  }

  function writeArtifactContent(id = '', content = '') {
    const artifactId = String(id || '').trim();
    if (!isSafeArtifactId(artifactId)) return;
    fs.mkdirSync(artifactRoot, { recursive: true });
    fs.writeFileSync(path.join(artifactRoot, `${artifactId}.md`), `${String(content || '').trim()}\n`, 'utf8');
  }

  function removeArtifactContent(id = '') {
    const artifactId = String(id || '').trim();
    if (!isSafeArtifactId(artifactId)) return;
    try {
      fs.rmSync(path.join(artifactRoot, `${artifactId}.md`), { force: true });
    } catch {
      // 索引已移除即可，残留文件不影响使用
    }
  }

  function listArtifactsWithContent() {
    return readArtifactIndex().map(item => ({
      ...item,
      content: readArtifactContent(item.id),
    }));
  }

  function artifactDirSizeBytes() {
    let total = safeStatSize(artifactIndexFile);
    try {
      for (const entry of fs.readdirSync(artifactRoot, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          total += safeStatSize(path.join(artifactRoot, entry.name));
        }
      }
    } catch {
      // directory missing
    }
    return total;
  }

  function prunePlans() {
    const now = nowFn();
    for (const [token, plan] of plans) {
      if (plan.expiresAt <= now) plans.delete(token);
    }
    while (plans.size >= PLAN_MAX_COUNT) {
      const oldestKey = plans.keys().next().value;
      plans.delete(oldestKey);
    }
  }

  // ── 筛选匹配 ────────────────────────────────────────────────────────────────

  function buildFilterContext(snapshot = {}, filters = {}) {
    const sessions = asArray(snapshot.sessions);
    const messages = asArray(snapshot.messages);
    const profiles = asArray(snapshot.profiles);
    const memories = asArray(snapshot.memories);
    const queryLower = filters.query.toLowerCase();

    let sessionFilterSet = null;
    if (filters.sessionId) {
      const raw = filters.sessionId;
      sessionFilterSet = new Set([raw]);
      if (/^\d+$/.test(raw)) {
        sessionFilterSet.add(`group:${raw}`);
        sessionFilterSet.add(`private:${raw}`);
      }
      for (const session of sessions) {
        if (String(session?.targetId ?? '') === raw) {
          sessionFilterSet.add(String(session?.id ?? ''));
        }
      }
    }

    const sessionUserIds = new Map();
    for (const message of messages) {
      const sid = String(message?.sessionId ?? '');
      const uid = message?.userId === undefined || message?.userId === null ? '' : String(message.userId);
      if (!sid || !uid) continue;
      if (!sessionUserIds.has(sid)) sessionUserIds.set(sid, new Set());
      sessionUserIds.get(sid).add(uid);
    }

    function matchesSessionTime(session) {
      if (filters.fromMs === null && filters.toMs === null) return true;
      const ts = toTimestamp(session?.updatedAt ?? session?.createdAt, 0);
      if (filters.fromMs !== null && ts < filters.fromMs) return false;
      if (filters.toMs !== null && ts > filters.toMs) return false;
      return true;
    }

    function matchesSession(session) {
      if (!session || typeof session !== 'object') return false;
      if (sessionFilterSet) {
        const sid = String(session.id ?? '');
        const target = String(session.targetId ?? '');
        if (!sessionFilterSet.has(sid) && !sessionFilterSet.has(target)) return false;
      }
      if (filters.userId) {
        const users = sessionUserIds.get(String(session.id ?? ''));
        if (!users || !users.has(filters.userId)) return false;
      }
      if (!matchesSessionTime(session)) return false;
      if (queryLower) {
        const haystack = `${toStringValue(session.id)} ${toStringValue(session.type)} ${toStringValue(session.targetId)}`.toLowerCase();
        if (!haystack.includes(queryLower)) return false;
      }
      return true;
    }

    function matchesMessage(message) {
      if (!message || typeof message !== 'object') return false;
      const sid = String(message.sessionId ?? '');
      if (sessionFilterSet && !sessionFilterSet.has(sid)) return false;
      if (filters.userId && String(message.userId ?? '') !== filters.userId) return false;
      const ts = toTimestamp(message.timestamp, 0);
      if (filters.fromMs !== null && ts < filters.fromMs) return false;
      if (filters.toMs !== null && ts > filters.toMs) return false;
      if (queryLower) {
        const haystack = `${toStringValue(message.content)} ${toStringValue(message.userName)} ${toStringValue(message.userId)}`.toLowerCase();
        if (!haystack.includes(queryLower)) return false;
      }
      return true;
    }

    function matchesProfile(profile) {
      if (!profile || typeof profile !== 'object') return false;
      const sid = String(profile.sessionId ?? '');
      if (sessionFilterSet && !sessionFilterSet.has(sid)) return false;
      if (filters.userId && String(profile.userId ?? '') !== filters.userId) return false;
      const ts = toTimestamp(profile.updatedAt ?? profile.createdAt, 0);
      if (filters.fromMs !== null && ts < filters.fromMs) return false;
      if (filters.toMs !== null && ts > filters.toMs) return false;
      if (queryLower) {
        const haystack = [
          sid,
          toStringValue(profile.userId),
          toStringValue(profile.userName),
          toStringValue(profile.summary),
          ...asArray(profile.traits).map(String),
          ...asArray(profile.speakingStyle).map(String),
          ...asArray(profile.interactionPreferences).map(String),
          ...asArray(profile.notableTopics).map(String),
        ].join(' ').toLowerCase();
        if (!haystack.includes(queryLower)) return false;
      }
      return true;
    }

    function matchesMemory(memory) {
      if (!memory || typeof memory !== 'object') return false;
      const sid = String(memory.sessionId ?? '');
      if (sessionFilterSet && !sessionFilterSet.has(sid)) return false;
      if (filters.userId && String(memory.userId ?? '') !== filters.userId) return false;
      if (filters.memoryKind && String(memory.kind || 'fact') !== filters.memoryKind) return false;
      const ts = toTimestamp(memory.updatedAt ?? memory.createdAt, 0);
      if (filters.fromMs !== null && ts < filters.fromMs) return false;
      if (filters.toMs !== null && ts > filters.toMs) return false;
      if (queryLower) {
        const haystack = [
          toStringValue(memory.content),
          toStringValue(memory.userName),
          toStringValue(memory.userId),
          ...asArray(memory.tags).map(String),
          toStringValue(memory.kind),
          toStringValue(memory.source),
        ].join(' ').toLowerCase();
        if (!haystack.includes(queryLower)) return false;
      }
      return true;
    }

    function matchesArtifact(artifact) {
      if (!artifact || typeof artifact !== 'object') return false;
      const sid = String(artifact.sessionId ?? '');
      if (sessionFilterSet && !sessionFilterSet.has(sid)) return false;
      if (filters.userId && String(artifact.userId ?? '') !== filters.userId) return false;
      if (filters.artifactType && String(artifact.type || '') !== filters.artifactType) return false;
      const ts = toTimestamp(artifact.updatedAt ?? artifact.createdAt, 0);
      if (filters.fromMs !== null && ts < filters.fromMs) return false;
      if (filters.toMs !== null && ts > filters.toMs) return false;
      if (queryLower) {
        const haystack = [
          toStringValue(artifact.name),
          toStringValue(artifact.preview),
          sid,
          toStringValue(artifact.type),
          toStringValue(artifact.userId),
          toStringValue(artifact.userName),
        ].join(' ').toLowerCase();
        if (!haystack.includes(queryLower)) return false;
      }
      return true;
    }

    return {
      sessions,
      messages,
      profiles,
      memories,
      sessionFilterSet,
      matchesSession,
      matchesMessage,
      matchesProfile,
      matchesMemory,
      matchesArtifact,
    };
  }

  function summarizePlanMatches(ctx, selectedDatasets, artifacts) {
    const matched = {
      sessions: selectedDatasets.includes('sessions') ? ctx.sessions.filter(ctx.matchesSession) : [],
      messages: selectedDatasets.includes('messages') ? ctx.messages.filter(ctx.matchesMessage) : [],
      profiles: selectedDatasets.includes('profiles') ? ctx.profiles.filter(ctx.matchesProfile) : [],
      memories: selectedDatasets.includes('memories') ? ctx.memories.filter(ctx.matchesMemory) : [],
      artifacts: selectedDatasets.includes('artifacts') ? artifacts.filter(ctx.matchesArtifact) : [],
    };
    const sessionIds = new Set(matched.sessions.map(session => String(session.id ?? '')));
    const messageKeys = new Set(matched.messages.map(normalizeMessageKey));
    const profileKeys = new Set(matched.profiles.map(normalizeProfileKey));
    const memoryKeys = new Set(matched.memories.map(normalizeMemoryKey));
    const artifactIds = new Set(matched.artifacts.map(item => String(item.id ?? '')));
    return {
      matched,
      sessionIds,
      messageKeys,
      profileKeys,
      memoryKeys,
      artifactIds,
      sessionUpdatedAt: new Map(matched.sessions.map(session => [String(session.id ?? ''), toTimestamp(session.updatedAt ?? session.createdAt, 0)])),
    };
  }

  // 计算选中数据集的联合删除集合（会话级联 + 筛选命中并集）
  function buildRemovalPlan(snapshot = {}, selectedDatasets = [], sets = {}) {
    const ctx = {
      sessions: asArray(snapshot.sessions),
      messages: asArray(snapshot.messages),
      topics: asArray(snapshot.topics),
      expressions: asArray(snapshot.expressions),
      profiles: asArray(snapshot.profiles),
      images: asArray(snapshot.images),
      memories: asArray(snapshot.memories),
    };
    const sessionIds = sets.sessionIds || new Set();
    const messageKeys = sets.messageKeys || new Set();
    const profileKeys = sets.profileKeys || new Set();
    const memoryKeys = sets.memoryKeys || new Set();
    // 未选中 messages 时 messageKeys 为空；未选中 profiles 时 profileKeys 为空；sessions 选中则级联。
    const removal = {
      sessions: ctx.sessions.filter(session => sessionIds.has(String(session.id ?? ''))),
      messages: ctx.messages.filter(message => (
        sessionIds.has(String(message.sessionId ?? '')) || messageKeys.has(normalizeMessageKey(message))
      )),
      topics: ctx.topics.filter(topic => sessionIds.has(String(topic.sessionId ?? ''))),
      expressions: ctx.expressions.filter(expression => sessionIds.has(String(expression.sessionId ?? ''))),
      profiles: ctx.profiles.filter(profile => (
        sessionIds.has(String(profile.sessionId ?? '')) || profileKeys.has(normalizeProfileKey(profile))
      )),
      images: ctx.images.filter(image => sessionIds.has(String(image.sessionId ?? ''))),
      memories: ctx.memories.filter(memory => memoryKeys.has(normalizeMemoryKey(memory))),
    };
    return removal;
  }

  function buildPreviewResponse({ token, expiresAt, filters, selectedDatasets, ctx, sets, matched, snapshot, artifacts }) {
    const removalBase = buildRemovalPlan(snapshot, selectedDatasets, sets);
    const removal = { ...removalBase, artifacts: matched.artifacts };
    const effective = removalCounts(removal);
    const effectiveTotal = totalCounts(effective);

    const datasetsSummary = {};
    if (selectedDatasets.includes('sessions')) {
      const matchedSessions = matched.sessions;
      const ids = new Set(matchedSessions.map(session => String(session.id ?? '')));
      const breakdown = {
        sessions: matchedSessions.length,
        messages: asArray(snapshot.messages).filter(message => ids.has(String(message.sessionId ?? ''))).length,
        topics: asArray(snapshot.topics).filter(topic => ids.has(String(topic.sessionId ?? ''))).length,
        expressions: asArray(snapshot.expressions).filter(item => ids.has(String(item.sessionId ?? ''))).length,
        profiles: asArray(snapshot.profiles).filter(item => ids.has(String(item.sessionId ?? ''))).length,
        images: asArray(snapshot.images).filter(item => ids.has(String(item.sessionId ?? ''))).length,
      };
      datasetsSummary.sessions = {
        key: 'sessions',
        label: DATASET_LABELS.sessions,
        matched: matchedSessions.length,
        breakdown,
        samples: matchedSessions.slice(0, SAMPLE_LIMIT).map(session => {
          const sid = String(session.id ?? '');
          return {
            id: sid,
            type: toStringValue(session.type),
            targetId: toStringValue(session.targetId),
            updatedAt: toTimestamp(session.updatedAt ?? session.createdAt, 0),
            messageCount: asArray(snapshot.messages).filter(message => String(message.sessionId ?? '') === sid).length,
          };
        }),
      };
    }
    if (selectedDatasets.includes('messages')) {
      const affectedSessions = new Set(matched.messages.map(message => String(message.sessionId ?? '')));
      datasetsSummary.messages = {
        key: 'messages',
        label: DATASET_LABELS.messages,
        matched: matched.messages.length,
        affectedSessions: affectedSessions.size,
        samples: matched.messages.slice(0, SAMPLE_LIMIT).map(message => ({
          id: message.id ?? null,
          sessionId: toStringValue(message.sessionId),
          role: toStringValue(message.role),
          userId: toStringValue(message.userId),
          userName: toStringValue(message.userName),
          timestamp: toTimestamp(message.timestamp, 0),
          preview: clip(toStringValue(message.content), 140),
        })),
      };
    }
    if (selectedDatasets.includes('profiles')) {
      datasetsSummary.profiles = {
        key: 'profiles',
        label: DATASET_LABELS.profiles,
        matched: matched.profiles.length,
        samples: matched.profiles.slice(0, SAMPLE_LIMIT).map(profile => ({
          sessionId: toStringValue(profile.sessionId),
          userId: toStringValue(profile.userId),
          userName: toStringValue(profile.userName),
          updatedAt: toTimestamp(profile.updatedAt ?? profile.createdAt, 0),
          preview: clip(toStringValue(profile.summary), 140),
        })),
      };
    }
    if (selectedDatasets.includes('memories')) {
      datasetsSummary.memories = {
        key: 'memories',
        label: DATASET_LABELS.memories,
        matched: matched.memories.length,
        samples: matched.memories.slice(0, SAMPLE_LIMIT).map(memory => ({
          id: memory.id ?? null,
          sessionId: toStringValue(memory.sessionId),
          userId: toStringValue(memory.userId),
          userName: toStringValue(memory.userName),
          kind: toStringValue(memory.kind || 'fact'),
          tags: asArray(memory.tags).map(String).slice(0, 5),
          updatedAt: toTimestamp(memory.updatedAt ?? memory.createdAt, 0),
          preview: clip(toStringValue(memory.content), 140),
        })),
      };
    }
    if (selectedDatasets.includes('artifacts')) {
      datasetsSummary.artifacts = {
        key: 'artifacts',
        label: DATASET_LABELS.artifacts,
        matched: matched.artifacts.length,
        samples: matched.artifacts.slice(0, SAMPLE_LIMIT).map(artifact => ({
          id: toStringValue(artifact.id),
          type: toStringValue(artifact.type),
          name: toStringValue(artifact.name),
          sessionId: toStringValue(artifact.sessionId),
          userId: toStringValue(artifact.userId),
          updatedAt: toTimestamp(artifact.updatedAt ?? artifact.createdAt, 0),
          preview: clip(toStringValue(artifact.preview), 140),
        })),
      };
    }

    const warnings = [];
    if (effectiveTotal === 0) {
      warnings.push('当前筛选条件下没有匹配到任何数据。');
    }
    if (selectedDatasets.includes('sessions')) {
      warnings.push('选择「会话记录（整会话）」会同时删除该会话下的消息、话题、表达习惯、用户画像与图片记录（不会删除记忆库与记忆产物）。');
      if (filters.userId) {
        warnings.push('整会话按用户筛选时，会匹配该用户发过言的会话，并删除会话内其他成员的全部消息；请仔细核对预览明细。');
      }
    }
    warnings.push('清理不可撤销；执行前会自动把本次将删除的数据备份到数据备份目录，生成可再次导入的 JSON 备份。');
    if (selectedDatasets.includes('memories') && filters.memoryKind) {
      warnings.push(`记忆清理仅匹配类型「${filters.memoryKind}」的条目。`);
    }

    return {
      success: true,
      planToken: token,
      expiresAt: new Date(expiresAt).toISOString(),
      generatedAt: new Date(nowFn()).toISOString(),
      filters,
      selectedDatasets,
      datasets: datasetsSummary,
      effective,
      effectiveTotal,
      warnings,
      samplesTruncated: Object.values(datasetsSummary).some(item => Number(item.matched || 0) > SAMPLE_LIMIT),
      storage: {
        artifactsCount: artifacts.length,
      },
    };
  }

  async function previewCleanupPayload(body = {}) {
    const filters = normalizeFilters(body?.filters || body || {});
    const selectedDatasets = normalizeSelectedDatasets(body?.datasets);
    const db = await resolveDb();
    const snapshot = db.snapshotData();
    const artifacts = readArtifactIndex();
    const ctx = buildFilterContext(snapshot, filters);
    const sets = summarizePlanMatches(ctx, selectedDatasets, artifacts);
    // 补充 ctx 引用中的 topics/expressions/images 到 snapshot（buildFilterContext 未载入也无妨，buildRemovalPlan 直接读 snapshot）
    prunePlans();
    const token = crypto.randomBytes(12).toString('hex');
    const createdAt = nowFn();
    const expiresAt = createdAt + PLAN_TTL_MS;
    const plan = {
      token,
      createdAt,
      expiresAt,
      filters,
      selectedDatasets,
      sessionIds: sets.sessionIds,
      sessionUpdatedAt: sets.sessionUpdatedAt,
      messageKeys: sets.messageKeys,
      profileKeys: sets.profileKeys,
      memoryKeys: sets.memoryKeys,
      artifactIds: sets.artifactIds,
    };
    plans.set(token, plan);
    return buildPreviewResponse({
      token,
      expiresAt,
      filters,
      selectedDatasets,
      ctx,
      sets,
      matched: sets.matched,
      snapshot,
      artifacts,
    });
  }

  // ── 备份文件 ────────────────────────────────────────────────────────────────

  function buildFullSnapshotData(snapshot = {}) {
    const artifacts = listArtifactsWithContent();
    return {
      counters: snapshot.counters ? JSON.parse(JSON.stringify(snapshot.counters)) : {},
      sessions: JSON.parse(JSON.stringify(asArray(snapshot.sessions))),
      messages: JSON.parse(JSON.stringify(asArray(snapshot.messages))),
      topics: JSON.parse(JSON.stringify(asArray(snapshot.topics))),
      expressions: JSON.parse(JSON.stringify(asArray(snapshot.expressions))),
      profiles: JSON.parse(JSON.stringify(asArray(snapshot.profiles))),
      images: JSON.parse(JSON.stringify(asArray(snapshot.images))),
      memories: JSON.parse(JSON.stringify(asArray(snapshot.memories))),
      memoryCursors: snapshot.memoryCursors ? JSON.parse(JSON.stringify(snapshot.memoryCursors)) : {},
      artifacts,
    };
  }

  function writeBackupFile(kind = 'cleanup-before', data = {}, meta = {}) {
    const createdAtMs = nowFn();
    const createdIso = new Date(createdAtMs).toISOString();
    const id = `${kind}-${formatStamp(createdAtMs)}-${crypto.randomBytes(3).toString('hex')}.json`;
    fs.mkdirSync(backupRoot, { recursive: true });
    const doc = {
      format: 'crystelf-data-backup',
      schemaVersion: 1,
      kind,
      exportedAt: createdIso,
      pluginVersion: meta.pluginVersion || '',
      filters: meta.filters || null,
      datasets: Array.isArray(meta.datasets) ? meta.datasets : DATASET_KEYS,
      counts: meta.counts || getDataCountsWithArtifacts(data, data.artifacts),
      data,
    };
    const filePath = path.join(backupRoot, id);
    writeJsonAtomic(filePath, doc, { pretty: true });
    return {
      id,
      fileName: id,
      path: filePath,
      createdAt: createdIso,
      sizeBytes: safeStatSize(filePath),
      counts: doc.counts,
    };
  }

  function normalizeBackupId(value = '') {
    const raw = String(value || '').trim();
    if (!raw || path.basename(raw) !== raw || !/^[A-Za-z0-9._-]+\.json$/.test(raw)) {
      throw createHttpError(400, '备份文件 ID 无效', 'DATA_BACKUP_BAD_ID');
    }
    return raw;
  }

  function listBackupsPayload() {
    let entries = [];
    try {
      if (fs.existsSync(backupRoot)) {
        entries = fs.readdirSync(backupRoot, { withFileTypes: true })
          .filter(entry => entry.isFile() && /^(cleanup-before|import-before)-.*\.json$/.test(entry.name))
          .map(entry => {
            const filePath = path.join(backupRoot, entry.name);
            let sizeBytes = 0;
            let mtimeMs = 0;
            try {
              const stat = fs.statSync(filePath);
              sizeBytes = stat.size;
              mtimeMs = stat.mtimeMs;
            } catch {
              // ignore
            }
            return {
              id: entry.name,
              fileName: entry.name,
              kind: entry.name.startsWith('import-before-') ? 'import-before' : 'cleanup-before',
              sizeBytes,
              createdAt: mtimeMs ? new Date(mtimeMs).toISOString() : '',
            };
          })
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .slice(0, BACKUP_LIST_LIMIT);
      }
    } catch (error) {
      logger.warn?.(`[data-management] 读取备份目录失败: ${error?.message || error}`);
    }
    return {
      success: true,
      backupRoot,
      items: entries,
      total: entries.length,
    };
  }

  function getBackupPayload(body = {}) {
    const id = normalizeBackupId(body?.id || body?.fileName || '');
    const filePath = path.join(backupRoot, id);
    if (!fs.existsSync(filePath)) {
      throw createHttpError(404, '备份文件不存在或已被清理', 'DATA_BACKUP_NOT_FOUND');
    }
    let document;
    try {
      document = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      throw createHttpError(500, '备份文件损坏，无法解析 JSON', 'DATA_BACKUP_CORRUPT');
    }
    return {
      success: true,
      id,
      fileName: id,
      sizeBytes: safeStatSize(filePath),
      document,
    };
  }

  // ── 清理执行 ────────────────────────────────────────────────────────────────

  function collectPlannedRemoval(snapshot, artifactsWithContent, plan) {
    const removal = buildRemovalPlan(snapshot, plan.selectedDatasets, {
      sessionIds: plan.sessionIds || new Set(),
      messageKeys: plan.messageKeys || new Set(),
      profileKeys: plan.profileKeys || new Set(),
      memoryKeys: plan.memoryKeys || new Set(),
    });
    removal.artifacts = artifactsWithContent.filter(item => plan.artifactIds?.has(String(item.id ?? '')));
    return removal;
  }

  async function applyCleanupPayload(body = {}) {
    if (body?.confirmed !== true) {
      throw createHttpError(428, '执行数据清理需要确认（confirmed: true）', 'DATA_CLEANUP_CONFIRMATION_REQUIRED');
    }
    const token = String(body?.planToken || '').trim();
    if (!token) {
      throw createHttpError(400, '缺少清理预览令牌 planToken，请先预览影响', 'DATA_CLEANUP_PLAN_REQUIRED');
    }
    prunePlans();
    const plan = plans.get(token);
    if (!plan) {
      throw createHttpError(409, '清理预览已过期或无效，请重新预览后再清理', 'DATA_CLEANUP_PLAN_EXPIRED');
    }
    const db = await resolveDb();
    const snapshot = db.snapshotData();

    // 预览后若整会话记录有更新（例如刚写入新消息），拒绝执行，避免误删新数据
    for (const [sid, expectedUpdatedAt] of plan.sessionUpdatedAt || []) {
      const current = asArray(snapshot.sessions).find(session => String(session.id ?? '') === sid);
      if (!current) {
        throw createHttpError(409, `会话 ${sid} 在预览后已不存在，请重新预览后再清理`, 'DATA_CLEANUP_PLAN_STALE');
      }
      const currentUpdatedAt = toTimestamp(current.updatedAt ?? current.createdAt, 0);
      if (currentUpdatedAt !== expectedUpdatedAt) {
        throw createHttpError(409, `会话 ${sid} 在预览后有更新，请重新预览后再清理`, 'DATA_CLEANUP_PLAN_STALE');
      }
    }

    const artifactsBefore = listArtifactsWithContent();
    const removal = collectPlannedRemoval(snapshot, artifactsBefore, plan);
    const removalStat = removalCounts(removal);
    const totalToDelete = totalCounts(removalStat);
    if (totalToDelete === 0) {
      throw createHttpError(409, '待清理的数据已不存在，请重新预览', 'DATA_CLEANUP_PLAN_STALE');
    }

    // 先落备份，备份失败则一个字节都不删
    const backup = writeBackupFile('cleanup-before', {
      sessions: removal.sessions,
      messages: removal.messages,
      topics: removal.topics,
      expressions: removal.expressions,
      profiles: removal.profiles,
      images: removal.images,
      memories: removal.memories,
      artifacts: removal.artifacts,
    }, {
      filters: plan.filters,
      datasets: plan.selectedDatasets,
      counts: removalStat,
    });

    const planSessionIds = plan.sessionIds || new Set();
    const planMessageKeys = plan.messageKeys || new Set();
    const planProfileKeys = plan.profileKeys || new Set();
    const planMemoryKeys = plan.memoryKeys || new Set();

    const mutatorResult = db.applyDataMutator(data => {
      let changed = false;
      const beforeLength = key => asArray(data[key]).length;
      const before = {
        sessions: beforeLength('sessions'),
        messages: beforeLength('messages'),
        topics: beforeLength('topics'),
        expressions: beforeLength('expressions'),
        profiles: beforeLength('profiles'),
        images: beforeLength('images'),
        memories: beforeLength('memories'),
      };
      data.sessions = asArray(data.sessions).filter(session => !planSessionIds.has(String(session?.id ?? '')));
      data.messages = asArray(data.messages).filter(message => (
        !planSessionIds.has(String(message?.sessionId ?? '')) && !planMessageKeys.has(normalizeMessageKey(message))
      ));
      data.topics = asArray(data.topics).filter(topic => !planSessionIds.has(String(topic?.sessionId ?? '')));
      data.expressions = asArray(data.expressions).filter(item => !planSessionIds.has(String(item?.sessionId ?? '')));
      data.images = asArray(data.images).filter(item => !planSessionIds.has(String(item?.sessionId ?? '')));
      data.profiles = asArray(data.profiles).filter(profile => (
        !planSessionIds.has(String(profile?.sessionId ?? '')) && !planProfileKeys.has(normalizeProfileKey(profile))
      ));
      data.memories = asArray(data.memories).filter(memory => !planMemoryKeys.has(normalizeMemoryKey(memory)));
      changed = Object.keys(before).some(key => asArray(data[key]).length !== before[key]);
      return changed;
    });
    db.flush?.();

    // 删除产物索引与 Markdown 文件
    let removedArtifacts = 0;
    const artifactErrors = [];
    if ((plan.artifactIds?.size || 0) > 0) {
      const currentIndex = readArtifactIndex();
      const nextIndex = currentIndex.filter(item => !plan.artifactIds.has(String(item.id ?? '')));
      removedArtifacts = currentIndex.length - nextIndex.length;
      if (removedArtifacts > 0) {
        try {
          writeArtifactIndex(nextIndex);
          for (const item of currentIndex) {
            if (plan.artifactIds.has(String(item.id ?? ''))) removeArtifactContent(item.id);
          }
        } catch (error) {
          artifactErrors.push(`删除记忆产物文件失败：${error?.message || error}`);
        }
      }
    }
    plans.delete(token);

    const snapshotAfter = db.snapshotData();
    const artifactsAfter = readArtifactIndex();
    const deleted = { ...removalStat, artifacts: removedArtifacts };
    deleted.total = totalCounts(deleted);
    const warnings = [];
    if (artifactErrors.length) warnings.push(...artifactErrors);
    if (!mutatorResult?.changed && removedArtifacts === 0) {
      warnings.push('未检测到数据库记录变化，可能已被其他操作清理。');
    }
    return {
      success: true,
      planToken: token,
      deleted,
      backup,
      totalsAfter: getDataCountsWithArtifacts(snapshotAfter, artifactsAfter),
      warnings,
      message: `已清理 ${deleted.total} 条记录，清理前备份已保存。`,
    };
  }

  // ── 导出 ────────────────────────────────────────────────────────────────────

  async function exportDataPayload(body = {}) {
    const filters = normalizeFilters(body?.filters || body || {});
    const selectedDatasets = normalizeSelectedDatasets(body?.datasets);
    const db = await resolveDb();
    const snapshot = db.snapshotData();
    const artifactsIndex = readArtifactIndex();
    const ctx = buildFilterContext(snapshot, filters);
    const matchedSessions = ctx.sessions.filter(ctx.matchesSession);
    const sessionIds = new Set(matchedSessions.map(session => String(session.id ?? '')));
    const matchedMessages = ctx.messages.filter(ctx.matchesMessage);
    const matchedProfiles = ctx.profiles.filter(ctx.matchesProfile);
    const matchedMemories = ctx.memories.filter(ctx.matchesMemory);
    const matchedArtifacts = artifactsIndex.filter(ctx.matchesArtifact);

    const data = {
      sessions: [],
      messages: [],
      topics: [],
      expressions: [],
      profiles: [],
      images: [],
      memories: [],
      artifacts: [],
    };
    const seen = {
      sessions: new Set(),
      messages: new Set(),
      topics: new Set(),
      expressions: new Set(),
      profiles: new Set(),
      images: new Set(),
      memories: new Set(),
      artifacts: new Set(),
    };
    let exportedCount = 0;
    function addUnique(collection, items, keyFn) {
      for (const item of items) {
        const key = keyFn(item);
        if (seen[collection].has(key)) continue;
        seen[collection].add(key);
        data[collection].push(JSON.parse(JSON.stringify(item)));
        exportedCount += 1;
        if (exportedCount > EXPORT_MAX_RECORDS) {
          throw createHttpError(413, `导出数据超过上限（${EXPORT_MAX_RECORDS} 条），请增加筛选条件后分批导出`, 'DATA_EXPORT_TOO_LARGE');
        }
      }
    }

    if (selectedDatasets.includes('sessions')) {
      addUnique('sessions', matchedSessions, item => String(item.id ?? ''));
      addUnique('messages', asArray(snapshot.messages).filter(message => sessionIds.has(String(message.sessionId ?? ''))), item => normalizeMessageKey(item));
      addUnique('topics', asArray(snapshot.topics).filter(topic => sessionIds.has(String(topic.sessionId ?? ''))), item => `${toStringValue(item.sessionId)}|${toStringValue(item.id ?? item.title)}|${toStringValue(item.createdAt)}`);
      addUnique('expressions', asArray(snapshot.expressions).filter(item => sessionIds.has(String(item.sessionId ?? ''))), item => `${toStringValue(item.sessionId)}|${toStringValue(item.id ?? item.example)}`);
      addUnique('profiles', asArray(snapshot.profiles).filter(profile => sessionIds.has(String(profile.sessionId ?? ''))), normalizeProfileKey);
      addUnique('images', asArray(snapshot.images).filter(image => sessionIds.has(String(image.sessionId ?? ''))), item => `${toStringValue(item.sessionId)}|${toStringValue(item.id)}|${JSON.stringify(item)}`);
    }
    if (selectedDatasets.includes('messages')) {
      addUnique('messages', matchedMessages, normalizeMessageKey);
    }
    if (selectedDatasets.includes('profiles')) {
      addUnique('profiles', matchedProfiles, normalizeProfileKey);
    }
    if (selectedDatasets.includes('memories')) {
      addUnique('memories', matchedMemories, normalizeMemoryKey);
    }
    if (selectedDatasets.includes('artifacts')) {
      const matchedIds = new Set(matchedArtifacts.map(item => String(item.id ?? '')));
      addUnique('artifacts', listArtifactsWithContent().filter(item => matchedIds.has(String(item.id ?? ''))), item => String(item.id ?? ''));
    }

    const exportNow = nowFn();
    const document = {
      format: 'crystelf-data-export',
      schemaVersion: 1,
      exportedAt: new Date(exportNow).toISOString(),
      filters,
      datasets: selectedDatasets,
      counts: getDataCountsWithArtifacts(data, data.artifacts),
      data,
    };
    return {
      success: true,
      fileName: `crystelf-data-export-${formatStamp(exportNow)}.json`,
      document,
      counts: document.counts,
    };
  }

  // ── 导入合并 ────────────────────────────────────────────────────────────────

  function normalizeImportDocument(document = null) {
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw createHttpError(400, '导入内容必须是 JSON 对象', 'DATA_IMPORT_INVALID_DOCUMENT');
    }
    const format = String(document.format || '').trim();
    if (format && format !== 'crystelf-data-export' && format !== 'crystelf-data-backup') {
      throw createHttpError(400, `不支持的导入文件格式：${format}`, 'DATA_IMPORT_UNSUPPORTED_FORMAT');
    }
    const source = document.data && typeof document.data === 'object' && !Array.isArray(document.data)
      ? document.data
      : document;
    const data = {
      sessions: asArray(source.sessions).map(sanitizeImportItem).filter(Boolean),
      messages: asArray(source.messages).map(sanitizeImportItem).filter(Boolean),
      topics: asArray(source.topics).map(sanitizeImportItem).filter(Boolean),
      expressions: asArray(source.expressions).map(sanitizeImportItem).filter(Boolean),
      profiles: asArray(source.profiles).map(sanitizeImportItem).filter(Boolean),
      images: asArray(source.images).map(sanitizeImportItem).filter(Boolean),
      memories: asArray(source.memories).map(sanitizeImportItem).filter(Boolean),
      artifacts: asArray(source.artifacts).map(sanitizeImportItem).filter(Boolean),
    };
    const total = Object.values(data).reduce((sum, list) => sum + list.length, 0);
    if (total === 0) {
      throw createHttpError(400, '导入文件中没有可识别的数据记录', 'DATA_IMPORT_EMPTY');
    }
    if (total > IMPORT_MAX_RECORDS) {
      throw createHttpError(413, `导入记录过多（${total} 条），单次最多 ${IMPORT_MAX_RECORDS} 条，请拆分后分批导入`, 'DATA_IMPORT_TOO_LARGE');
    }
    return { data, total };
  }

  function ensureCounters(data = {}) {
    if (!data.counters || typeof data.counters !== 'object') data.counters = {};
    for (const key of ['messages', 'topics', 'expressions', 'profiles', 'memories', 'images']) {
      const maxId = asArray(data[key]).reduce((max, item) => {
        const n = Number(item?.id);
        return Number.isFinite(n) && n > max ? n : max;
      }, 0);
      data.counters[key] = Math.max(Number(data.counters[key]) || 0, maxId);
    }
  }

  function importArtifacts(importedArtifacts = []) {
    const stats = { created: 0, updated: 0, skipped: 0 };
    if (!asArray(importedArtifacts).length) return stats;
    const index = readArtifactIndex();
    const byId = new Map(index.map(item => [String(item.id ?? ''), item]));
    const now = nowFn();
    let changed = false;
    for (const raw of importedArtifacts) {
      const type = normalizeArtifactType(raw?.type);
      const content = String(raw?.content ?? '').trim().slice(0, MAX_ARTIFACT_CONTENT);
      if (!type || !content) {
        stats.skipped += 1;
        continue;
      }
      const name = String(raw?.name || (type === 'persona' ? '未命名人设卡' : '未命名技能')).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) || (type === 'persona' ? '未命名人设卡' : '未命名技能');
      const incomingUpdated = toTimestamp(raw?.updatedAt ?? raw?.createdAt, now);
      const incomingCreated = toTimestamp(raw?.createdAt ?? raw?.updatedAt, incomingUpdated);
      let id = isSafeArtifactId(raw?.id) ? String(raw.id) : '';
      if (!id) id = createArtifactId(type);
      let existing = byId.get(id);
      if (!existing && !isSafeArtifactId(raw?.id)) {
        while (byId.has(id)) id = createArtifactId(type);
      }
      const normalizedSessionId = String(raw?.sessionId || '');
      if (existing) {
        const existingContent = readArtifactContent(existing.id).trim();
        const same = existingContent === content
          && String(existing.name || '') === name
          && String(existing.type || '') === type
          && String(existing.sessionId || '') === normalizedSessionId
          && String(existing.userId ?? '') === String(raw?.userId ?? '');
        if (same) {
          stats.skipped += 1;
          continue;
        }
        if (incomingUpdated < Number(existing.updatedAt || 0)) {
          stats.skipped += 1;
          continue;
        }
        const next = {
          ...existing,
          id,
          type,
          name,
          preview: normalizeArtifactPreview(content),
          sessionId: normalizedSessionId,
          userId: raw?.userId ?? null,
          userName: raw?.userName ?? null,
          createdAt: Number(existing.createdAt) || incomingCreated,
          updatedAt: incomingUpdated || now,
        };
        index[index.indexOf(existing)] = next;
        byId.set(id, next);
        writeArtifactContent(id, content);
        stats.updated += 1;
        changed = true;
        continue;
      }
      const entry = {
        id,
        type,
        name,
        preview: normalizeArtifactPreview(content),
        sessionId: normalizedSessionId,
        userId: raw?.userId ?? null,
        userName: raw?.userName ?? null,
        createdAt: incomingCreated || now,
        updatedAt: incomingUpdated || now,
      };
      index.push(entry);
      byId.set(id, entry);
      writeArtifactContent(id, content);
      stats.created += 1;
      changed = true;
    }
    if (changed) writeArtifactIndex(index);
    return stats;
  }

  async function importDataPayload(body = {}) {
    if (body?.confirmed !== true) {
      throw createHttpError(428, '导入合并需要确认（confirmed: true）', 'DATA_IMPORT_CONFIRMATION_REQUIRED');
    }
    let document = body?.document !== undefined ? body.document : body?.data;
    if (typeof document === 'string') {
      try {
        document = JSON.parse(document);
      } catch {
        throw createHttpError(400, '导入内容不是合法 JSON', 'DATA_IMPORT_INVALID_JSON');
      }
    }
    const { data: importData, total } = normalizeImportDocument(document);
    const db = await resolveDb();
    const beforeSnapshot = db.snapshotData();
    const beforeCounts = countCollections(beforeSnapshot);
    const artifactsBefore = listArtifactsWithContent();
    const beforeAllCounts = getDataCountsWithArtifacts(beforeSnapshot, artifactsBefore);

    const now = nowFn();
    const backup = writeBackupFile('import-before', buildFullSnapshotData(beforeSnapshot), {
      filters: null,
      datasets: DATASET_KEYS,
      counts: beforeAllCounts,
    });

    const counts = {
      sessions: { created: 0, updated: 0, skipped: 0 },
      messages: { created: 0, skipped: 0 },
      topics: { created: 0, skipped: 0 },
      expressions: { created: 0, skipped: 0 },
      profiles: { created: 0, updated: 0, skipped: 0 },
      memories: { created: 0, skipped: 0 },
      images: { created: 0, skipped: 0 },
      artifacts: { created: 0, updated: 0, skipped: 0 },
    };

    const mutatorResult = db.applyDataMutator(data => {
      ensureCounters(data);
      data.sessions = asArray(data.sessions);
      data.messages = asArray(data.messages);
      data.topics = asArray(data.topics);
      data.expressions = asArray(data.expressions);
      data.profiles = asArray(data.profiles);
      data.images = asArray(data.images);
      data.memories = asArray(data.memories);
      data.memoryCursors = data.memoryCursors && typeof data.memoryCursors === 'object' ? data.memoryCursors : {};
      let changed = false;

      // 会话
      const sessionMap = new Map(data.sessions.map(session => [String(session.id ?? ''), session]));
      for (const raw of importData.sessions) {
        const id = String(raw.id || raw.sessionId || '').trim();
        if (!id) { counts.sessions.skipped += 1; continue; }
        const updatedAt = toTimestamp(raw.updatedAt ?? raw.createdAt, now);
        const createdAt = toTimestamp(raw.createdAt ?? raw.updatedAt, updatedAt || now);
        const type = String(raw.type || (id.startsWith('private:') ? 'private' : 'group'));
        const targetId = String(raw.targetId ?? '');
        const existing = sessionMap.get(id);
        if (existing) {
          if (updatedAt > Number(existing.updatedAt || 0)) {
            existing.type = type;
            existing.targetId = targetId;
            existing.createdAt = Number(existing.createdAt) || createdAt;
            existing.updatedAt = updatedAt;
            existing.compressedContext = raw.compressedContext ?? existing.compressedContext ?? null;
            counts.sessions.updated += 1;
            changed = true;
          } else {
            counts.sessions.skipped += 1;
          }
          continue;
        }
        const session = {
          id,
          type,
          targetId,
          createdAt,
          updatedAt,
          compressedContext: raw.compressedContext ?? null,
        };
        data.sessions.push(session);
        sessionMap.set(id, session);
        counts.sessions.created += 1;
        changed = true;
      }

      // 消息
      const seenMessageKeys = new Set(data.messages.map(messageDedupeKey));
      for (const raw of importData.messages) {
        const sessionId = String(raw.sessionId || '').trim();
        if (!sessionId) { counts.messages.skipped += 1; continue; }
        const timestamp = toTimestamp(raw.timestamp, 0);
        const message = {
          sessionId,
          role: String(raw.role || 'user'),
          content: String(raw.content ?? ''),
          userId: raw.userId ?? null,
          userName: raw.userName ?? null,
          userRole: raw.userRole ?? null,
          userTitle: raw.userTitle ?? null,
          groupId: raw.groupId ?? null,
          groupName: raw.groupName ?? null,
          timestamp,
          messageId: raw.messageId ?? null,
        };
        const key = messageDedupeKey(message);
        if (seenMessageKeys.has(key)) {
          counts.messages.skipped += 1;
          continue;
        }
        seenMessageKeys.add(key);
        data.messages.push({ id: ++data.counters.messages, ...message });
        counts.messages.created += 1;
        changed = true;
      }

      // 话题
      const seenTopicKeys = new Set(data.topics.map(topic => `${topic?.sessionId ?? ''}\u0000${topic?.title ?? ''}\u0000${Number(topic?.createdAt) || 0}`));
      for (const raw of importData.topics) {
        const sessionId = String(raw.sessionId || '').trim();
        const title = String(raw.title || '').trim();
        if (!sessionId || !title) { counts.topics.skipped += 1; continue; }
        const createdAt = toTimestamp(raw.createdAt, now);
        const key = `${sessionId}\u0000${title}\u0000${createdAt}`;
        if (seenTopicKeys.has(key)) { counts.topics.skipped += 1; continue; }
        seenTopicKeys.add(key);
        data.topics.push({
          id: ++data.counters.topics,
          sessionId,
          title,
          keywords: asArray(raw.keywords),
          summary: String(raw.summary ?? ''),
          messageCount: Number(raw.messageCount) || 0,
          createdAt,
          updatedAt: toTimestamp(raw.updatedAt ?? raw.createdAt, createdAt),
        });
        counts.topics.created += 1;
        changed = true;
      }

      // 表达习惯
      const seenExpressionKeys = new Set(data.expressions.map(item => `${item?.sessionId ?? ''}\u0000${item?.situation ?? ''}\u0000${item?.style ?? ''}\u0000${item?.example ?? ''}`));
      for (const raw of importData.expressions) {
        const sessionId = String(raw.sessionId || '').trim();
        const example = String(raw.example || '').trim();
        if (!sessionId || !example) { counts.expressions.skipped += 1; continue; }
        const key = `${sessionId}\u0000${raw.situation ?? ''}\u0000${raw.style ?? ''}\u0000${example}`;
        if (seenExpressionKeys.has(key)) { counts.expressions.skipped += 1; continue; }
        seenExpressionKeys.add(key);
        data.expressions.push({
          id: ++data.counters.expressions,
          sessionId,
          userId: raw.userId ?? null,
          userName: raw.userName ?? null,
          situation: String(raw.situation ?? ''),
          style: String(raw.style ?? ''),
          example,
          createdAt: toTimestamp(raw.createdAt, now),
        });
        counts.expressions.created += 1;
        changed = true;
      }

      // 用户画像
      const profileMap = new Map(data.profiles.map(profile => [normalizeProfileKey(profile), profile]));
      for (const raw of importData.profiles) {
        const sessionId = String(raw.sessionId || '').trim();
        const userId = raw.userId === undefined || raw.userId === null ? '' : String(raw.userId).trim();
        if (!sessionId || !userId) { counts.profiles.skipped += 1; continue; }
        const updatedAt = toTimestamp(raw.updatedAt ?? raw.createdAt, now);
        const createdAt = toTimestamp(raw.createdAt ?? raw.updatedAt, updatedAt || now);
        const fields = {
          sessionId,
          userId,
          userName: raw.userName ?? null,
          summary: String(raw.summary ?? ''),
          traits: asArray(raw.traits).map(String),
          speakingStyle: asArray(raw.speakingStyle).map(String),
          interactionPreferences: asArray(raw.interactionPreferences).map(String),
          notableTopics: asArray(raw.notableTopics).map(String),
          confidence: raw.confidence ?? 'unknown',
          sourceMessageCount: Number(raw.sourceMessageCount) || 0,
          createdAt,
          updatedAt,
        };
        const key = normalizeProfileKey(fields);
        const existing = profileMap.get(key);
        if (existing) {
          if (updatedAt > Number(existing.updatedAt || 0)) {
            Object.assign(existing, fields, { id: existing.id, createdAt: Number(existing.createdAt) || createdAt });
            counts.profiles.updated += 1;
            changed = true;
          } else {
            counts.profiles.skipped += 1;
          }
          continue;
        }
        const record = { id: ++data.counters.profiles, ...fields };
        data.profiles.push(record);
        profileMap.set(key, record);
        counts.profiles.created += 1;
        changed = true;
      }

      // 记忆库
      const seenMemoryKeys = new Set(data.memories.map(memoryDedupeKey));
      for (const raw of importData.memories) {
        const sessionId = String(raw.sessionId || '').trim();
        const content = String(raw.content ?? '').trim().slice(0, 2000);
        if (!sessionId || !content) { counts.memories.skipped += 1; continue; }
        const createdAt = toTimestamp(raw.createdAt, now);
        const updatedAt = toTimestamp(raw.updatedAt ?? raw.createdAt, createdAt);
        const memory = {
          sessionId,
          content,
          userId: raw.userId ?? null,
          userName: raw.userName ?? null,
          createdAt,
          updatedAt,
          kind: String(raw.kind || 'fact'),
          tags: asArray(raw.tags).map(tag => String(tag)).filter(Boolean).slice(0, 20),
          importance: Math.max(1, Math.min(5, Number(raw.importance) || 3)),
          source: String(raw.source || 'import'),
          disabled: raw.disabled === true,
          accessCount: Math.max(0, Number(raw.accessCount) || 0),
          lastAccessedAt: Number(raw.lastAccessedAt) || 0,
        };
        const key = memoryDedupeKey(memory);
        if (seenMemoryKeys.has(key)) { counts.memories.skipped += 1; continue; }
        seenMemoryKeys.add(key);
        data.memories.push({ id: ++data.counters.memories, ...memory });
        counts.memories.created += 1;
        changed = true;
      }

      // 图片记录（保留导出/恢复完整性）
      const seenImageKeys = new Set(data.images.map(item => `${item?.sessionId ?? ''}\u0000${JSON.stringify({ ...item, id: undefined })}`));
      for (const raw of importData.images) {
        const sessionId = String(raw.sessionId || '').trim();
        if (!sessionId) { counts.images.skipped += 1; continue; }
        const payload = { ...raw, sessionId };
        const key = `${sessionId}\u0000${JSON.stringify({ ...payload, id: undefined })}`;
        if (seenImageKeys.has(key)) { counts.images.skipped += 1; continue; }
        seenImageKeys.add(key);
        data.images.push({ ...payload, id: ++data.counters.images });
        counts.images.created += 1;
        changed = true;
      }

      return changed;
    });
    db.flush?.();

    const artifactStats = importArtifacts(importData.artifacts);
    counts.artifacts = artifactStats;

    const afterSnapshot = db.snapshotData();
    const artifactsAfter = readArtifactIndex();
    const afterCounts = countCollections(afterSnapshot);
    const afterAllCounts = getDataCountsWithArtifacts(afterSnapshot, artifactsAfter);

    const createdTotal = Object.values(counts).reduce((sum, item) => sum + (Number(item.created) || 0), 0);
    const updatedTotal = Object.values(counts).reduce((sum, item) => sum + (Number(item.updated) || 0), 0);
    const skippedTotal = Object.values(counts).reduce((sum, item) => sum + (Number(item.skipped) || 0), 0);
    const warnings = [];
    for (const key of ['sessions', 'messages', 'topics', 'memories']) {
      const created = Number(counts[key]?.created) || 0;
      if (created > 0 && (afterCounts[key] - beforeCounts[key]) < created) {
        warnings.push(`部分${key === 'sessions' ? '会话' : key === 'messages' ? '消息' : key === 'topics' ? '话题' : '记忆'}记录因单会话/全局容量上限被自动裁剪（会话 500 / 每会话消息 200、话题 20、记忆 60）。`);
      }
    }
    if (createdTotal + updatedTotal === 0) {
      warnings.push('没有新增或更新的记录，全部数据按去重规则跳过。');
    }

    return {
      success: true,
      imported: {
        counts,
        created: createdTotal,
        updated: updatedTotal,
        skipped: skippedTotal,
        totalInput: total,
        warnings,
      },
      backup,
      totalsAfter: afterAllCounts,
      message: `导入完成：新增 ${createdTotal} 条，更新 ${updatedTotal} 条，跳过 ${skippedTotal} 条。`,
    };
  }

  // ── 概览 ────────────────────────────────────────────────────────────────────

  async function buildOverviewPayload() {
    const db = await resolveDb();
    const snapshot = db.snapshotData();
    const artifacts = readArtifactIndex();
    const counts = countCollections(snapshot);
    const userIds = new Set();
    for (const message of asArray(snapshot.messages)) {
      if (message?.userId !== undefined && message?.userId !== null && String(message.userId)) userIds.add(String(message.userId));
    }
    for (const profile of asArray(snapshot.profiles)) {
      if (profile?.userId !== undefined && profile?.userId !== null && String(profile.userId)) userIds.add(String(profile.userId));
    }
    for (const memory of asArray(snapshot.memories)) {
      if (memory?.userId !== undefined && memory?.userId !== null && String(memory.userId)) userIds.add(String(memory.userId));
    }
    for (const artifact of artifacts) {
      if (artifact?.userId !== undefined && artifact?.userId !== null && String(artifact.userId)) userIds.add(String(artifact.userId));
    }
    const messageCountBySession = new Map();
    for (const message of asArray(snapshot.messages)) {
      const sid = String(message?.sessionId ?? '');
      messageCountBySession.set(sid, (messageCountBySession.get(sid) || 0) + 1);
    }
    const sessions = asArray(snapshot.sessions)
      .map(session => ({
        id: String(session?.id ?? ''),
        type: String(session?.type ?? ''),
        targetId: String(session?.targetId ?? ''),
        updatedAt: toTimestamp(session?.updatedAt ?? session?.createdAt, 0),
        messageCount: messageCountBySession.get(String(session?.id ?? '')) || 0,
      }))
      .filter(item => item.id)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 300);
    const memoryKinds = Array.from(new Set(asArray(snapshot.memories).map(memory => String(memory?.kind || 'fact')))).sort();
    const artifactTypeCounts = {
      persona: artifacts.filter(item => item.type === 'persona').length,
      skill: artifacts.filter(item => item.type === 'skill').length,
    };
    const backups = listBackupsPayload();
    return {
      success: true,
      generatedAt: new Date(nowFn()).toISOString(),
      totals: {
        ...counts,
        artifacts: artifacts.length,
        totalRecords: totalCounts(counts) + artifacts.length,
      },
      storage: {
        chatDb: {
          path: chatDbFile,
          sizeBytes: safeStatSize(chatDbFile),
        },
        artifacts: {
          root: artifactRoot,
          sizeBytes: artifactDirSizeBytes(),
        },
        backupRoot,
        backupCount: backups.total,
      },
      sessions,
      userIds: Array.from(userIds).sort().slice(0, 300),
      memoryKinds,
      artifactTypeCounts,
      backupsRecent: backups.items.slice(0, 5),
      datasets: DATASET_KEYS.map(key => ({
        key,
        label: DATASET_LABELS[key],
        count: key === 'artifacts'
          ? artifacts.length
          : key === 'profiles'
            ? counts.profiles
            : key === 'memories'
              ? counts.memories
              : key === 'messages'
                ? counts.messages
                : counts.sessions,
      })),
    };
  }

  return {
    buildOverviewPayload,
    previewCleanupPayload,
    applyCleanupPayload,
    exportDataPayload,
    importDataPayload,
    listBackupsPayload,
    getBackupPayload,
    __internals: {
      backupRoot,
      artifactRoot,
      chatDbFile,
      normalizeFilters,
      normalizeSelectedDatasets,
      buildFilterContext,
    },
  };
}
