import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_TIMELINE_MAX_ITEMS,
  appendLiveTimelineReasoningDelta,
  appendLiveTimelineTextDelta,
  endLiveTimelineReasoning,
  finishLiveTimelineTool,
  finalizeLiveTimelineItems,
  getLiveTimelineSnapshot,
  resetLiveTimeline,
  setOpenCodeLiveTimelinePart,
  startLiveTimelineTextSegment,
  startLiveTimelineTool,
  upsertOpenCodeLiveTimelineTool,
} from './agentLiveTimeline.js';

test('ZCode 实时时间线：思考/工具/思考/正文 按事件顺序交错、工具原位更新', () => {
  const task = {};
  let t = 1000;
  const apply = arr => {
    const map = new Map(getLiveTimelineSnapshot(task).map(i => [i.key, i]));
    for (const item of arr) map.set(item.key, item);
    return map;
  };
  let map = apply(appendLiveTimelineReasoningDelta(task, '先想', t));
  map = apply(appendLiveTimelineReasoningDelta(task, '一下', t + 200));
  assert.equal(map.size, 1, '连续思考增量必须合并在同一个思考行');

  map = apply(startLiveTimelineTool(task, { id: 'call-1', name: 'Read', status: 'running', input: '{"file_path":"a.js"}' }, t + 300));
  map = apply(finishLiveTimelineTool(task, { id: 'call-1', name: 'Read', status: 'completed', output: 'file content', durationMs: 12 }));
  map = apply(appendLiveTimelineReasoningDelta(task, '读完再想', t + 400));
  map = apply(startLiveTimelineTool(task, { id: 'call-2', name: 'Bash', status: 'running', input: '{"command":"npm test"}' }, t + 600));
  map = apply(finishLiveTimelineTool(task, { id: 'call-2', name: 'Bash', status: 'completed', output: 'pass', durationMs: 20 }));
  map = apply(startLiveTimelineTextSegment(task, t + 700));
  map = apply(appendLiveTimelineTextDelta(task, '测试通过', t + 800));

  const ordered = [...map.values()].sort((a, b) => a.order - b.order);
  assert.deepEqual(ordered.map(item => item.type), ['reasoning', 'tool', 'reasoning', 'tool', 'text']);
  assert.equal(ordered[0].text, '先想一下');
  assert.equal(ordered[0].running, false, '工具开始时应把上一段思考标记为结束');
  assert.equal(ordered[1].tool.status, 'completed', '工具完成在原条目更新而不是追加新行');
  assert.equal(ordered[1].tool.output, 'file content');
  assert.equal(ordered[2].text, '读完再想');
  assert.equal(ordered[3].tool.name, 'Bash');
  assert.equal(ordered[4].text, '测试通过');
});

test('多段正文段边界：text_start/text_end 之间分段，工具调用不会拼成同一正文段', () => {
  const task = {};
  appendLiveTimelineTextDelta(task, '第一段前半', 10);
  appendLiveTimelineTextDelta(task, '后半', 20);
  startLiveTimelineTextSegment(task, 30);
  appendLiveTimelineTextDelta(task, '第一段末', 40);
  startLiveTimelineTool(task, { id: 'c1', name: 'Bash', status: 'running', input: 'ls' }, 50);
  startLiveTimelineTextSegment(task, 60);
  appendLiveTimelineTextDelta(task, '工具后的新段落', 70);

  const items = getLiveTimelineSnapshot(task);
  assert.deepEqual(items.map(i => i.type), ['text', 'text', 'tool', 'text']);
  assert.deepEqual(items.filter(i => i.type === 'text').map(i => i.text), ['第一段前半后半', '第一段末', '工具后的新段落']);
});

test('并行同名工具按 id 去重更新，不串位', () => {
  const task = {};
  startLiveTimelineTool(task, { id: 'r1', name: 'Read', status: 'running', input: 'a.js' });
  startLiveTimelineTool(task, { id: 'r2', name: 'Read', status: 'running', input: 'b.js' });
  finishLiveTimelineTool(task, { id: 'r2', name: 'Read', status: 'completed', output: 'content-b' });
  const tools = getLiveTimelineSnapshot(task);
  assert.equal(tools.length, 2);
  assert.equal(tools[0].tool.status, 'running');
  assert.equal(tools[1].tool.output, 'content-b');
});

test('OpenCode 累计快照：替换文本不重复追加、滞后思考排序在正文之前', () => {
  const task = {};
  setOpenCodeLiveTimelinePart(task, { messageId: 'm1', partId: 't1', kind: 'text', text: '先说结论' });
  const u1 = setOpenCodeLiveTimelinePart(task, { messageId: 'm1', partId: 't1', kind: 'text', text: '先说结论，再补充' });
  assert.equal(u1.length, 1, '同一条目再次快照只返回一次更新');
  // 回声模型：reasoning 在 text 之后才到
  setOpenCodeLiveTimelinePart(task, { messageId: 'm1', partId: 'r1', kind: 'reasoning', text: '思考全文A' });
  setOpenCodeLiveTimelinePart(task, { messageId: 'm1', partId: 'r1', kind: 'reasoning', text: '思考全文A+B' });

  upsertOpenCodeLiveTimelineTool(task, { id: 'oc-tool-1', name: 'Read', status: 'pending', input: 'x' });
  upsertOpenCodeLiveTimelineTool(task, { id: 'oc-tool-1', name: 'Read', status: 'completed', input: 'x', output: 'y' });

  const ordered = getLiveTimelineSnapshot(task).sort((a, b) => a.order - b.order);
  assert.deepEqual(ordered.map(i => i.type), ['reasoning', 'text', 'tool']);
  assert.equal(ordered[0].text, '思考全文A+B');
  assert.equal(ordered[1].text, '先说结论，再补充');
  assert.equal(ordered[2].tool.status, 'completed');
});

test('OpenCode delta 与 updated 按 partId 合并、text 改判 reasoning 原位转换不留残影气泡', () => {
  const task = {};
  // 模拟纯 delta 事件 properties.field 缺失先按 text 进入（partId 相同），随后 part.updated 判定为 reasoning
  setOpenCodeLiveTimelinePart(task, { messageId: 'm1', partId: 'p1', kind: 'text', text: 'We need respond' });
  setOpenCodeLiveTimelinePart(task, { messageId: 'm1', partId: 'p1', kind: 'reasoning', text: 'We need respond to user' });
  const snap1 = getLiveTimelineSnapshot(task);
  assert.equal(snap1.length, 1, '同一 partId 的 delta 与 updated 必须合并为同一条目');
  assert.equal(snap1[0].type, 'reasoning');
  assert.equal(snap1[0].text, 'We need respond to user');

  // 新正文条目出现后思考迟到也排在正文前；正文被剥离清空时原条目文本被清空且不残留旧字符串
  setOpenCodeLiveTimelinePart(task, { messageId: 'm2', partId: 't2', kind: 'text', text: '先泄漏了一段思考' });
  setOpenCodeLiveTimelinePart(task, { messageId: 'm2', partId: 'r2', kind: 'reasoning', text: '真正的思考' });
  setOpenCodeLiveTimelinePart(task, { messageId: 'm2', partId: 't2', kind: 'text', text: '' });
  const ordered = getLiveTimelineSnapshot(task).filter(i => i.key.includes(':m2:')).sort((a, b) => a.order - b.order);
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0].type, 'reasoning');
  assert.equal(ordered[0].text, '真正的思考');
  assert.equal(ordered[1].type, 'text');
  assert.equal(ordered[1].text, '', '正文剥离后原条目文本必须清空');

  // 空文本的新条目不落盘
  setOpenCodeLiveTimelinePart(task, { messageId: 'm3', partId: 't3', kind: 'text', text: '' });
  assert.equal(getLiveTimelineSnapshot(task).filter(i => i.key.includes(':m3:')).length, 0);
});

test('收尾收口与重置：running 工具落终态、思考停止、reset 清空并标记整包同步', () => {
  const task = { status: 'error' };
  appendLiveTimelineReasoningDelta(task, '思考', 100);
  startLiveTimelineTool(task, { id: 't1', name: 'Bash', status: 'running', input: 'sleep 10' }, 200);
  task._liveTimelineOpenReasoningKey = ''; // startLiveTimelineTool 已关思考
  appendLiveTimelineReasoningDelta(task, '第二次思考', 300);
  const changed = finalizeLiveTimelineItems(task, 900);
  const snap = getLiveTimelineSnapshot(task);
  assert.ok(changed.length >= 2);
  assert.equal(snap[0].running, false);
  assert.equal(snap[1].tool.status, 'error', '失败任务残留 running 工具收口为 error');

  resetLiveTimeline(task);
  assert.deepEqual(getLiveTimelineSnapshot(task), []);
  assert.equal(task._liveTimelineDirtyFull, true);
});

test('条数超上限时优先丢弃最旧思考并标记整包重发，快照不暴露内部时间戳字段', () => {
  const task = {};
  for (let i = 0; i < LIVE_TIMELINE_MAX_ITEMS + 20; i += 1) {
    appendLiveTimelineReasoningDelta(task, `思考${i}`, 1000 + i * 1000);
    startLiveTimelineTool(task, { id: `t${i}`, name: 'Read', status: 'completed' }, 1500 + i * 1000);
  }
  assert.ok(task.liveTimeline.length <= LIVE_TIMELINE_MAX_ITEMS);
  assert.equal(task._liveTimelineDirtyFull, true);
  const snap = getLiveTimelineSnapshot(task, tool => ({ ...tool, name: `红acted:${tool.name}` }));
  assert.ok(snap.every(item => !Object.prototype.hasOwnProperty.call(item, 'startedAtMs')));
  assert.ok(snap.some(item => item.type === 'tool' && item.tool.name.startsWith('红acted:')));
});
