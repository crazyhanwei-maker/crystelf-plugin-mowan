import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDataManagementConsole } from './dataManagementConsole.js';
import { initDatabase } from '../ai/chatDatabase.js';

const SILENT_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BASE = 1790000000000;

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createFakeDb(initialData = {}) {
  let data = {
    counters: {
      messages: 0,
      topics: 0,
      expressions: 0,
      profiles: 0,
      memories: 0,
      images: 0,
      ...(initialData.counters || {}),
    },
    sessions: [],
    messages: [],
    topics: [],
    expressions: [],
    profiles: [],
    images: [],
    memories: [],
    memoryCursors: {},
    ...deepClone(initialData),
  };
  return {
    snapshotData() {
      return deepClone(data);
    },
    applyDataMutator(mutator) {
      const draft = deepClone(data);
      const result = mutator(draft);
      if (result === false) return { changed: false, data: deepClone(data) };
      data = draft;
      return { changed: true, data: deepClone(data) };
    },
    flush() {},
    get _data() {
      return deepClone(data);
    },
  };
}

function seedFixtureData() {
  return {
    counters: { messages: 5, topics: 1, expressions: 1, profiles: 3, memories: 3, images: 1 },
    sessions: [
      { id: 'group:1001', type: 'group', targetId: '1001', createdAt: BASE - 10 * HOUR, updatedAt: BASE - 1000, compressedContext: null },
      { id: 'group:2002', type: 'group', targetId: '2002', createdAt: BASE - 3 * DAY, updatedAt: BASE - 2 * DAY, compressedContext: null },
      { id: 'private:3003', type: 'private', targetId: '3003', createdAt: BASE - 2 * HOUR, updatedAt: BASE, compressedContext: null },
    ],
    messages: [
      { id: 1, sessionId: 'group:1001', role: 'user', content: '苹果 好吃', userId: '42', userName: '小明', userRole: 'member', userTitle: null, groupId: '1001', groupName: null, timestamp: BASE - 5000, messageId: null },
      { id: 2, sessionId: 'group:1001', role: 'assistant', content: '你喜欢苹果', userId: null, userName: null, userRole: null, userTitle: null, groupId: '1001', groupName: null, timestamp: BASE - 4000, messageId: null },
      { id: 3, sessionId: 'group:1001', role: 'user', content: '香蕉 也行', userId: '99', userName: '小红', userRole: 'member', userTitle: null, groupId: '1001', groupName: null, timestamp: BASE - 3000, messageId: null },
      { id: 4, sessionId: 'group:2002', role: 'user', content: '旧消息苹果', userId: '42', userName: '小明', timestamp: BASE - 2 * DAY, messageId: null },
      { id: 5, sessionId: 'private:3003', role: 'user', content: '私聊消息', userId: '3003', userName: '阿三', timestamp: BASE - 1000, messageId: null },
    ],
    topics: [
      { id: 1, sessionId: 'group:1001', title: '水果', keywords: ['苹果'], summary: '讨论水果', messageCount: 3, createdAt: BASE - 5000, updatedAt: BASE - 3000 },
    ],
    expressions: [
      { id: 1, sessionId: 'group:1001', userId: '42', userName: '小明', situation: '开心', style: '简短', example: '吃苹果', createdAt: BASE - 5000 },
    ],
    profiles: [
      { id: 1, sessionId: 'group:1001', userId: '42', userName: '小明', summary: '喜欢苹果', traits: ['爱测试'], speakingStyle: [], interactionPreferences: [], notableTopics: ['水果'], confidence: '中', sourceMessageCount: 2, createdAt: BASE - 5000, updatedAt: BASE - 2000 },
      { id: 2, sessionId: 'group:2002', userId: '42', userName: '小明', summary: '旧画像苹果', traits: [], speakingStyle: [], interactionPreferences: [], notableTopics: [], confidence: '低', sourceMessageCount: 1, createdAt: BASE - 2 * DAY, updatedAt: BASE - 2 * DAY },
      { id: 3, sessionId: 'private:3003', userId: '3003', userName: '阿三', summary: '私聊画像', traits: [], speakingStyle: [], interactionPreferences: [], notableTopics: [], confidence: '中', sourceMessageCount: 1, createdAt: BASE - HOUR, updatedAt: BASE - 1000 },
    ],
    images: [
      { id: 1, sessionId: 'group:1001', url: 'https://example.com/a.png', createdAt: BASE - 5000 },
    ],
    memories: [
      { id: 1, sessionId: 'group:1001', content: '小明喜欢苹果', userId: '42', userName: '小明', createdAt: BASE - 5000, updatedAt: BASE - 5000, kind: 'fact', tags: ['水果'], importance: 4, source: 'distiller', disabled: false, accessCount: 2, lastAccessedAt: BASE - 5000 },
      { id: 2, sessionId: 'group:2002', content: '旧偏好苹果', userId: '42', userName: '小明', createdAt: BASE - 2 * DAY, updatedAt: BASE - 2 * DAY, kind: 'preference', tags: [], importance: 3, source: 'distiller', disabled: false, accessCount: 0, lastAccessedAt: 0 },
      { id: 3, sessionId: 'private:3003', content: '私聊记忆', userId: '3003', userName: '阿三', createdAt: BASE - 1000, updatedAt: BASE - 1000, kind: 'fact', tags: ['私聊'], importance: 3, source: 'manual', disabled: false, accessCount: 0, lastAccessedAt: 0 },
    ],
    memoryCursors: {},
  };
}

function seedArtifacts(root) {
  fs.mkdirSync(root, { recursive: true });
  const index = [
    { id: 'persona-aaaa11', type: 'persona', name: '人格A', preview: '温柔助手', sessionId: 'group:1001', userId: '42', userName: '小明', createdAt: BASE - 5000, updatedAt: BASE - 5000 },
    { id: 'skill-bbbb22', type: 'skill', name: '技能B', preview: '查询水果', sessionId: 'group:2002', userId: '42', userName: '小明', createdAt: BASE - 2 * DAY, updatedAt: BASE - 2 * DAY },
  ];
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify(index, null, 2), 'utf8');
  fs.writeFileSync(path.join(root, 'persona-aaaa11.md'), '# 人格A\n温柔助手\n', 'utf8');
  fs.writeFileSync(path.join(root, 'skill-bbbb22.md'), '# 技能B\n查询水果\n', 'utf8');
  return index;
}

function createTestContext(extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-data-mgmt-'));
  const artifactRoot = path.join(tmp, 'artifacts');
  const backupRoot = path.join(tmp, 'backups');
  const db = extra.db || createFakeDb(seedFixtureData());
  if (!extra.skipArtifacts) seedArtifacts(artifactRoot);
  let currentNow = BASE + 10000;
  const console = createDataManagementConsole({
    db,
    artifactRoot,
    backupRoot,
    chatDbFile: path.join(tmp, 'chat.json'),
    logger: SILENT_LOGGER,
    now: () => currentNow,
    ...extra.options,
  });
  return {
    tmp,
    artifactRoot,
    backupRoot,
    db,
    console,
    advanceNow(ms) { currentNow += ms; },
  };
}

test('数据概览：统计各数据集、会话/用户建议与备份根目录', async () => {
  const ctx = createTestContext();
  try {
    const overview = await ctx.console.buildOverviewPayload();
    assert.equal(overview.success, true);
    assert.equal(overview.totals.sessions, 3);
    assert.equal(overview.totals.messages, 5);
    assert.equal(overview.totals.profiles, 3);
    assert.equal(overview.totals.memories, 3);
    assert.equal(overview.totals.artifacts, 2);
    assert.equal(overview.totals.topics, 1);
    assert.deepEqual(overview.sessions.map(item => item.id), ['private:3003', 'group:1001', 'group:2002']);
    assert.equal(overview.sessions.find(item => item.id === 'group:1001').messageCount, 3);
    assert.ok(overview.userIds.includes('42'));
    assert.ok(overview.userIds.includes('99'));
    assert.deepEqual(overview.memoryKinds, ['fact', 'preference']);
    assert.deepEqual(overview.artifactTypeCounts, { persona: 1, skill: 1 });
    assert.equal(overview.storage.backupRoot, ctx.backupRoot);
    assert.ok(overview.storage.artifacts.sizeBytes > 0);
    assert.equal(overview.backupsRecent.length, 0);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('消息预览与清理：按会话/用户/关键词锁定单条消息，自动备份且不误删其他数据', async () => {
  const ctx = createTestContext();
  try {
    const before = ctx.db._data;
    const preview = await ctx.console.previewCleanupPayload({
      datasets: ['messages'],
      filters: { sessionId: 'group:1001', userId: '42', query: '苹果' },
    });
    assert.equal(preview.success, true);
    assert.ok(preview.planToken);
    assert.equal(preview.datasets.messages.matched, 1);
    assert.equal(preview.datasets.messages.samples[0].preview, '苹果 好吃');
    assert.deepEqual(preview.effective, {
      sessions: 0, messages: 1, topics: 0, expressions: 0, profiles: 0, images: 0, memories: 0, artifacts: 0,
    });
    assert.deepEqual(ctx.db._data, before, '预览不应修改任何数据');
    assert.ok(preview.warnings.some(item => item.includes('备份')));

    await assert.rejects(
      () => ctx.console.applyCleanupPayload({ planToken: preview.planToken }),
      error => error.statusCode === 428 && error.code === 'DATA_CLEANUP_CONFIRMATION_REQUIRED',
    );

    const result = await ctx.console.applyCleanupPayload({ planToken: preview.planToken, confirmed: true });
    assert.equal(result.success, true);
    assert.equal(result.deleted.messages, 1);
    assert.equal(result.deleted.total, 1);
    assert.ok(result.backup.id.startsWith('cleanup-before-'));
    assert.equal(fs.existsSync(result.backup.path), true);

    const after = ctx.db._data;
    assert.equal(after.messages.length, 4);
    assert.equal(after.messages.some(message => message.id === 1), false);
    assert.equal(after.messages.some(message => message.id === 2), true);
    assert.equal(after.profiles.length, 3);
    assert.equal(after.memories.length, 3);

    const backupResult = ctx.console.getBackupPayload({ id: result.backup.id });
    assert.equal(backupResult.document.format, 'crystelf-data-backup');
    assert.equal(backupResult.document.kind, 'cleanup-before');
    assert.equal(backupResult.document.data.messages.length, 1);
    assert.equal(backupResult.document.data.messages[0].content, '苹果 好吃');
    const backups = ctx.console.listBackupsPayload();
    assert.equal(backups.items.length, 1);
    assert.equal(backups.items[0].id, result.backup.id);

    await assert.rejects(
      () => ctx.console.applyCleanupPayload({ planToken: preview.planToken, confirmed: true }),
      error => error.statusCode === 409 && error.code === 'DATA_CLEANUP_PLAN_EXPIRED',
    );
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('整会话清理：级联删除会话内消息/话题/表达/画像/图片，保留记忆与产物；预览后会话更新会拒绝执行', async () => {
  const ctx = createTestContext();
  try {
    const preview = await ctx.console.previewCleanupPayload({
      datasets: ['sessions'],
      filters: { sessionId: 'group:1001' },
    });
    assert.equal(preview.datasets.sessions.matched, 1);
    assert.deepEqual(preview.datasets.sessions.breakdown, {
      sessions: 1, messages: 3, topics: 1, expressions: 1, profiles: 1, images: 1,
    });
    assert.equal(preview.effective.sessions, 1);
    assert.equal(preview.effective.messages, 3);
    assert.equal(preview.effective.profiles, 1);
    assert.equal(preview.effective.memories, 0);
    assert.ok(preview.warnings.some(item => item.includes('级联') || item.includes('同时删除')));

    // 模拟预览后会话有新消息写入 -> updatedAt 变化 -> 拒绝清理
    ctx.db.applyDataMutator(data => {
      data.sessions[0].updatedAt = BASE + 50000;
      return true;
    });
    await assert.rejects(
      () => ctx.console.applyCleanupPayload({ planToken: preview.planToken, confirmed: true }),
      error => error.statusCode === 409 && error.code === 'DATA_CLEANUP_PLAN_STALE',
    );

    // 重新预览后成功清理
    const freshPreview = await ctx.console.previewCleanupPayload({
      datasets: ['sessions'],
      filters: { sessionId: 'group:1001' },
    });
    const result = await ctx.console.applyCleanupPayload({ planToken: freshPreview.planToken, confirmed: true });
    assert.equal(result.deleted.sessions, 1);
    assert.equal(result.deleted.messages, 3);
    assert.equal(result.deleted.topics, 1);
    assert.equal(result.deleted.expressions, 1);
    assert.equal(result.deleted.profiles, 1);
    assert.equal(result.deleted.images, 1);
    assert.equal(result.backup.counts.sessions, 1);
    assert.equal(result.backup.counts.messages, 3);

    const data = ctx.db._data;
    assert.deepEqual(data.sessions.map(item => item.id), ['group:2002', 'private:3003']);
    assert.deepEqual(data.messages.map(item => item.id), [4, 5]);
    assert.equal(data.topics.length, 0);
    assert.equal(data.expressions.length, 0);
    assert.equal(data.images.length, 0);
    assert.deepEqual(data.profiles.map(item => item.id), [2, 3]);
    assert.equal(data.memories.length, 3, '整会话清理不应删除记忆库');
    assert.equal(fs.existsSync(path.join(ctx.artifactRoot, 'persona-aaaa11.md')), true);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('筛选条件：用户/时间/类型/关键词与导出文档结构', async () => {
  const ctx = createTestContext();
  try {
    const oldPreview = await ctx.console.previewCleanupPayload({
      datasets: ['profiles'],
      filters: { userId: '42', fromMs: BASE - 2 * DAY - 1000, toMs: BASE - 2 * DAY + 1000 },
    });
    assert.equal(oldPreview.datasets.profiles.matched, 1);
    assert.equal(oldPreview.datasets.profiles.samples[0].sessionId, 'group:2002');

    const memoryPreview = await ctx.console.previewCleanupPayload({
      datasets: ['memories'],
      filters: { userId: '42', memoryKind: 'fact' },
    });
    assert.equal(memoryPreview.datasets.memories.matched, 1);
    assert.equal(memoryPreview.datasets.memories.samples[0].id, 1);

    const artifactPreview = await ctx.console.previewCleanupPayload({
      datasets: ['artifacts'],
      filters: { artifactType: 'skill' },
    });
    assert.equal(artifactPreview.datasets.artifacts.matched, 1);
    assert.equal(artifactPreview.datasets.artifacts.samples[0].id, 'skill-bbbb22');

    const exportResult = await ctx.console.exportDataPayload({
      datasets: ['sessions', 'memories', 'artifacts'],
      filters: { sessionId: 'group:1001' },
    });
    assert.equal(exportResult.success, true);
    assert.equal(exportResult.fileName.startsWith('crystelf-data-export-'), true);
    assert.equal(exportResult.document.format, 'crystelf-data-export');
    assert.equal(exportResult.document.schemaVersion, 1);
    assert.deepEqual(exportResult.document.datasets, ['sessions', 'memories', 'artifacts']);
    assert.equal(exportResult.document.data.sessions.length, 1);
    assert.equal(exportResult.document.data.messages.length, 3);
    assert.equal(exportResult.document.data.profiles.length, 1);
    assert.equal(exportResult.document.data.memories.length, 1);
    assert.equal(exportResult.document.data.artifacts.length, 1);
    assert.equal(exportResult.document.data.artifacts[0].content.includes('温柔助手'), true);

    await assert.rejects(
      () => ctx.console.previewCleanupPayload({ datasets: [], filters: {} }),
      error => error.statusCode === 400 && error.code === 'DATA_MANAGEMENT_NO_DATASET',
    );
    await assert.rejects(
      () => ctx.console.previewCleanupPayload({ datasets: ['messages'], filters: { fromMs: BASE, toMs: BASE - 1 } }),
      error => error.statusCode === 400 && error.code === 'DATA_MANAGEMENT_BAD_TIME_RANGE',
    );
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('产物清理会同时移除索引和 Markdown 文件，备份可恢复', async () => {
  const ctx = createTestContext();
  try {
    const preview = await ctx.console.previewCleanupPayload({
      datasets: ['artifacts'],
      filters: { artifactType: 'persona' },
    });
    assert.equal(preview.datasets.artifacts.matched, 1);
    const result = await ctx.console.applyCleanupPayload({ planToken: preview.planToken, confirmed: true });
    assert.equal(result.deleted.artifacts, 1);
    assert.equal(fs.existsSync(path.join(ctx.artifactRoot, 'persona-aaaa11.md')), false);
    const indexAfter = JSON.parse(fs.readFileSync(path.join(ctx.artifactRoot, 'index.json'), 'utf8'));
    assert.deepEqual(indexAfter.map(item => item.id), ['skill-bbbb22']);

    const backupDoc = ctx.console.getBackupPayload({ id: result.backup.id }).document;
    assert.equal(backupDoc.data.artifacts.length, 1);
    assert.equal(backupDoc.data.artifacts[0].content.includes('温柔助手'), true);

    const restore = await ctx.console.importDataPayload({ document: backupDoc, confirmed: true });
    assert.equal(restore.imported.counts.artifacts.created, 1);
    assert.equal(fs.existsSync(path.join(ctx.artifactRoot, 'persona-aaaa11.md')), true);
    assert.equal(fs.readFileSync(path.join(ctx.artifactRoot, 'persona-aaaa11.md'), 'utf8').includes('温柔助手'), true);
    const restoredIndex = JSON.parse(fs.readFileSync(path.join(ctx.artifactRoot, 'index.json'), 'utf8'));
    assert.equal(restoredIndex.some(item => item.id === 'persona-aaaa11'), true);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('导入合并：去重、较新记录更新、较旧记录跳过、自动写入导入前全量备份', async () => {
  const ctx = createTestContext();
  try {
    const exported = await ctx.console.exportDataPayload({
      datasets: ['sessions', 'profiles', 'memories', 'artifacts'],
      filters: { sessionId: 'group:1001' },
    });
    const targetTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-data-mgmt-target-'));
    try {
      const targetArtifacts = path.join(targetTmp, 'artifacts');
      const targetBackups = path.join(targetTmp, 'backups');
      fs.mkdirSync(targetArtifacts, { recursive: true });
      const targetDb = createFakeDb({
        profiles: [{
          id: 2, sessionId: 'group:1001', userId: '42', userName: '旧用户', summary: '旧画像', traits: [], speakingStyle: [],
          interactionPreferences: [], notableTopics: [], confidence: '低', sourceMessageCount: 1, createdAt: BASE - 9000, updatedAt: BASE - 9000,
        }],
        memories: [{ id: 1, sessionId: 'group:1001', userId: '42', content: '小明喜欢苹果', kind: 'fact', tags: ['水果'], createdAt: BASE - 5000, updatedAt: BASE - 5000 }],
      });
      const targetConsole = createDataManagementConsole({
        db: targetDb,
        artifactRoot: targetArtifacts,
        backupRoot: targetBackups,
        chatDbFile: path.join(targetTmp, 'chat.json'),
        logger: SILENT_LOGGER,
        now: () => BASE + 20000,
      });

      await assert.rejects(
        () => targetConsole.importDataPayload({ document: exported.document }),
        error => error.statusCode === 428 && error.code === 'DATA_IMPORT_CONFIRMATION_REQUIRED',
      );
      await assert.rejects(
        () => targetConsole.importDataPayload({ document: { format: 'unknown', data: { profiles: [] } }, confirmed: true }),
        error => error.statusCode === 400 && error.code === 'DATA_IMPORT_UNSUPPORTED_FORMAT',
      );
      await assert.rejects(
        () => targetConsole.importDataPayload({ document: { format: 'crystelf-data-export', data: {} }, confirmed: true }),
        error => error.statusCode === 400 && error.code === 'DATA_IMPORT_EMPTY',
      );

      const first = await targetConsole.importDataPayload({ document: exported.document, confirmed: true });
      assert.equal(first.success, true);
      assert.equal(first.imported.counts.sessions.created, 1);
      assert.equal(first.imported.counts.messages.created, 3);
      assert.equal(first.imported.counts.profiles.updated, 1);
      assert.equal(first.imported.counts.memories.created, 0);
      assert.equal(first.imported.counts.memories.skipped, 1);
      assert.equal(first.imported.counts.artifacts.created, 1);
      assert.equal(first.imported.counts.artifacts.skipped, 0);
      assert.equal(fs.existsSync(first.backup.path), true);
      assert.equal(first.backup.kind || targetConsole.getBackupPayload({ id: first.backup.id }).document.kind, 'import-before');
      const merged = targetDb._data;
      assert.equal(merged.profiles[0].summary, '喜欢苹果');
      assert.equal(merged.profiles[0].updatedAt, BASE - 2000);
      assert.equal(merged.messages.length, 3);
      assert.equal(merged.sessions.length, 1);

      const second = await targetConsole.importDataPayload({ document: exported.document, confirmed: true });
      assert.equal(second.imported.created, 0);
      assert.equal(second.imported.updated, 0);
      assert.ok(second.imported.skipped >= 5);
      assert.ok(second.imported.warnings.some(item => item.includes('跳过')));

      // 更新与较旧记录并存的新文档
      const deltaDocument = {
        format: 'crystelf-data-export',
        schemaVersion: 1,
        data: {
          profiles: [
            { sessionId: 'group:1001', userId: '42', userName: '新用户', summary: '更新后的画像', traits: ['新特征'], updatedAt: BASE + 5000, createdAt: BASE - 5000 },
            { sessionId: 'group:1001', userId: '42', userName: '更旧', summary: '旧画像不该覆盖', updatedAt: BASE - 9000 },
          ],
          memories: [{ sessionId: 'group:1001', userId: '42', kind: 'fact', content: '新增记忆', tags: ['新增'], importance: 5, createdAt: BASE + 3000, updatedAt: BASE + 3000 }],
          artifacts: [
            { id: 'persona-aaaa11', type: 'persona', name: '人格A', sessionId: 'group:1001', userId: '42', content: '# 新人格A\n更新内容', createdAt: BASE - 5000, updatedAt: BASE + 6000 },
          ],
        },
      };
      const delta = await targetConsole.importDataPayload({ document: deltaDocument, confirmed: true });
      assert.equal(delta.imported.counts.profiles.updated, 1);
      assert.equal(delta.imported.counts.profiles.skipped, 1);
      assert.equal(delta.imported.counts.memories.created, 1);
      assert.equal(delta.imported.counts.artifacts.updated, 1);
      assert.equal(targetDb._data.profiles[0].summary, '更新后的画像');
      assert.equal(targetDb._data.memories.length, 2);
      assert.equal(fs.readFileSync(path.join(targetArtifacts, 'persona-aaaa11.md'), 'utf8').includes('更新内容'), true);
    } finally {
      fs.rmSync(targetTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('清理计划 15 分钟过期；清理后的备份可重新导入恢复', async () => {
  const ctx = createTestContext();
  try {
    const preview = await ctx.console.previewCleanupPayload({ datasets: ['profiles'], filters: { sessionId: 'group:1001' } });
    ctx.advanceNow(16 * 60 * 1000);
    await assert.rejects(
      () => ctx.console.applyCleanupPayload({ planToken: preview.planToken, confirmed: true }),
      error => error.statusCode === 409 && error.code === 'DATA_CLEANUP_PLAN_EXPIRED',
    );

    const fresh = await ctx.console.previewCleanupPayload({ datasets: ['profiles'], filters: { sessionId: 'group:1001' } });
    const cleanup = await ctx.console.applyCleanupPayload({ planToken: fresh.planToken, confirmed: true });
    assert.equal(ctx.db._data.profiles.length, 2);
    const backupDoc = ctx.console.getBackupPayload({ id: cleanup.backup.id }).document;
    const restore = await ctx.console.importDataPayload({ document: backupDoc, confirmed: true });
    assert.equal(restore.imported.counts.profiles.created, 1);
    assert.equal(ctx.db._data.profiles.length, 3);
    assert.equal(ctx.db._data.profiles.some(item => item.summary === '喜欢苹果'), true);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('真实 chatDatabase 集成：snapshotData / applyDataMutator 与 flush 落盘', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-data-mgmt-db-'));
  const originalCwd = process.cwd();
  try {
    process.chdir(tmp);
    const db = await initDatabase();
    db.applyDataMutator(data => {
      data.sessions.push({ id: 'group:9', type: 'group', targetId: '9', createdAt: BASE, updatedAt: BASE, compressedContext: null });
      data.messages.push({ id: 1, sessionId: 'group:9', role: 'user', content: '真实库测试', userId: '7', userName: '测试', timestamp: BASE });
      data.memories.push({ id: 1, sessionId: 'group:9', content: '待清理记忆', userId: '7', kind: 'fact', tags: [], importance: 3, source: 'manual', disabled: false, createdAt: BASE, updatedAt: BASE });
      data.counters.messages = 1;
      data.counters.memories = 1;
      return true;
    });
    db.flush();
    const dbFile = path.join(tmp, 'data', 'chat', 'chat.json');
    assert.equal(fs.existsSync(dbFile), true);

    const con = createDataManagementConsole({
      backupRoot: path.join(tmp, 'backups'),
      artifactRoot: path.join(tmp, 'artifacts'),
      chatDbFile: dbFile,
      logger: SILENT_LOGGER,
    });
    const overview = await con.buildOverviewPayload();
    assert.equal(overview.totals.memories, 1);
    const preview = await con.previewCleanupPayload({ datasets: ['memories'], filters: { sessionId: 'group:9' } });
    const result = await con.applyCleanupPayload({ planToken: preview.planToken, confirmed: true });
    assert.equal(result.deleted.memories, 1);
    db.flush();
    const persisted = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    assert.equal(persisted.memories.length, 0);
    assert.equal(persisted.messages.length, 1, '未选中的消息不应被删除');
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
