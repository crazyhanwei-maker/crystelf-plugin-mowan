import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createTraceConsole } from './traceConsole.js';
import { createAiTraceStore } from '../ai/aiTraceStore.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-trace-test-'));
}

test('traceConsole 合并实时 Trace 与历史用量日志，去重重叠时间窗并支持筛选', () => {
  const tmp = makeTempDir();
  try {
    const debugDir = path.join(tmp, 'data', 'crystelf', 'debug');
    fs.mkdirSync(debugDir, { recursive: true });
    const now = Date.now();
    const tIso = ms => new Date(ms).toISOString();
    const usageRows = [
      { time: tIso(now - 1000 * 60 * 60), stage: 'success', scene: 'chat_engine', model: 'old-model', session_id: 'private:u1', user_id: 'u1', prompt_full: '早上的问题', response_full: '早上的回答', prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, elapsed_ms: 800 },
      { time: tIso(now - 1000 * 60 * 50), user_text: '纯对话记录不应进 Trace', ai_text: 'x', model: 'old-model' },
      { time: tIso(now - 600), stage: 'error', scene: 'chat_engine', model: 'live-model', session_id: 'group:g1', user_id: 'u2', group_id: 'g1', prompt_full: '刚被覆盖的问题', error: '覆盖', prompt_tokens: 5, completion_tokens: 0, total_tokens: 5, elapsed_ms: 100 },
    ];
    fs.writeFileSync(path.join(debugDir, 'ai-usage.log'), usageRows.map(r => JSON.stringify(r, null, 2)).join('\n') + '\n', 'utf8');

    const store = createAiTraceStore();
    const live = store.beginTrace({
      sessionId: 'group:g1',
      groupId: 'g1',
      userId: 'u2',
      userName: '群友',
      model: 'live-model',
      input: { text: '最新问题', imageCount: 1 },
    });
    store.recordLlmStep(live.id, { model: 'live-model', content: '最新答案', usage: { prompt_tokens: 50, completion_tokens: 8 }, durationMs: 200 });
    store.finishTrace(live.id, { text: '最新答案' });

    const con = createTraceConsole({
      store,
      cwd: tmp,
      usageLogFile: path.join(debugDir, 'ai-usage.log'),
    });

    const list = con.buildTraceListPayload({});
    assert.equal(list.success, true);
    // 1 条实时 + 1 条历史（纯对话记录剔除、重叠时间窗去重）
    assert.equal(list.items.length, 2, JSON.stringify(list.items.map(i => i.id)));
    assert.equal(list.liveCount, 1);
    assert.equal(list.historyCount, 1);
    assert.equal(list.items[0].source, 'live');

    const detail = con.buildTraceDetailPayload(live.id);
    assert.equal(detail.trace.steps.length, 1);
    assert.equal(detail.trace.channelLabel, '群聊');

    const histId = list.items.find(i => i.source === 'history').id;
    const histDetail = con.buildTraceDetailPayload(histId);
    assert.equal(histDetail.trace.source, 'history');
    assert.equal(histDetail.trace.steps[0].content, '早上的回答');

    const filtered = con.buildTraceListPayload({ query: '早上' });
    assert.equal(filtered.items.length, 1);

    assert.throws(() => con.clearTracesPayload({}), /确认/);
    assert.equal(con.clearTracesPayload({ confirmed: true }).success, true);
    assert.equal(con.buildTraceListPayload({ source: 'live' }).items.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
