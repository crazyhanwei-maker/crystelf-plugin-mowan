// Agent 工作台运行中的实时时间线：与完成态 message.timeline 的条目语义一致
// （reasoning 思考段 / text 正文段 / tool 工具调用），按真实事件到达顺序排列。
// 只维护在内存 task 对象上，不落盘到消息、不改变 QQ/微信桥读取的 outputSegments。

export const LIVE_TIMELINE_MAX_ITEMS = 200;
const MAX_REASONING_CHARS = 16000;
const MAX_TEXT_CHARS = 24000;

function capTail(value, max) {
  const text = String(value ?? '');
  return text.length <= max ? text : text.slice(-max);
}

function copyTool(tool = {}) {
  return {
    id: String(tool.id || ''),
    name: String(tool.name || '工具'),
    status: String(tool.status || 'running'),
    input: String(tool.input ?? ''),
    output: String(tool.output ?? ''),
    ...(Array.isArray(tool.images) && tool.images.length ? { images: tool.images.slice(0, 4) } : {}),
    ...(tool.startedAt ? { startedAt: String(tool.startedAt) } : {}),
    ...(tool.finishedAt ? { finishedAt: String(tool.finishedAt) } : {}),
    durationMs: Math.max(0, Number(tool.durationMs || 0)),
  };
}

function ensureItems(task) {
  if (!Array.isArray(task.liveTimeline)) task.liveTimeline = [];
  return task.liveTimeline;
}

function nextOrder(task) {
  const next = (Number(task._liveTimelineOrderSeq) || 0) + 1;
  task._liveTimelineOrderSeq = next;
  return next;
}

function markOverflow(task) {
  const items = ensureItems(task);
  while (items.length > LIVE_TIMELINE_MAX_ITEMS) {
    const reasoningIndex = items.findIndex(item => item?.type === 'reasoning');
    items.splice(reasoningIndex >= 0 ? reasoningIndex : 0, 1);
    task._liveTimelineDirtyFull = true;
  }
}

function closeOpenReasoning(task, now, changed) {
  const key = task._liveTimelineOpenReasoningKey || '';
  if (!key) return;
  const item = ensureItems(task).find(entry => entry?.key === key);
  if (item && item.type === 'reasoning') {
    item.durationMs = Math.max(Number(item.durationMs || 0), Math.max(0, Number(now || Date.now()) - Number(item.startedAtMs || now || Date.now())));
    item.running = false;
    changed.push(item);
  }
  task._liveTimelineOpenReasoningKey = '';
}

function upsertToolItem(task, tool, changed, now) {
  const items = ensureItems(task);
  const toolId = String(tool?.id || '').trim();
  const existing = toolId ? items.find(item => item?.type === 'tool' && String(item.tool?.id || '') === toolId) : null;
  const copied = copyTool(tool);
  if (!tool.startedAt && existing?.tool?.startedAt) copied.startedAt = existing.tool.startedAt;
  if (existing) {
    existing.tool = { ...existing.tool, ...copied };
    changed.push(existing);
    return existing;
  }
  const order = nextOrder(task);
  const created = {
    key: `tool:${toolId || `auto-${order}`}`,
    type: 'tool',
    order,
    tool: { ...copied, startedAt: copied.startedAt || new Date(Number(now || Date.now())).toISOString() },
  };
  items.push(created);
  markOverflow(task);
  changed.push(created);
  return created;
}

export function resetLiveTimeline(task) {
  if (!task) return;
  task.liveTimeline = [];
  task._liveTimelineOrderSeq = 0;
  task._liveTimelineOpenReasoningKey = '';
  task._liveTimelineOpenTextKey = '';
  task._liveTimelineDirtyFull = true;
}

export function endLiveTimelineReasoning(task, now = Date.now()) {
  const changed = [];
  if (!task) return changed;
  closeOpenReasoning(task, now, changed);
  return changed;
}

export function breakLiveTimelineText(task) {
  if (task) task._liveTimelineOpenTextKey = '';
}

export function startLiveTimelineTextSegment(task, now = Date.now()) {
  const changed = [];
  if (!task) return changed;
  closeOpenReasoning(task, now, changed);
  task._liveTimelineOpenTextKey = '';
  return changed;
}

export function appendLiveTimelineReasoningDelta(task, delta, now = Date.now()) {
  const changed = [];
  if (!task || !delta) return changed;
  const items = ensureItems(task);
  task._liveTimelineOpenTextKey = '';
  let item = items[items.length - 1];
  const openKey = task._liveTimelineOpenReasoningKey || '';
  if (!openKey || item?.key !== openKey || item?.type !== 'reasoning') {
    closeOpenReasoning(task, now, changed);
    const order = nextOrder(task);
    item = {
      key: `lr:${order}`,
      type: 'reasoning',
      order,
      text: '',
      durationMs: 0,
      running: true,
      startedAtMs: now,
    };
    items.push(item);
    task._liveTimelineOpenReasoningKey = item.key;
    markOverflow(task);
  } else {
    item.running = true;
  }
  item.text = capTail(item.text + String(delta), MAX_REASONING_CHARS);
  item.durationMs = Math.max(0, Number(now || Date.now()) - Number(item.startedAtMs || now || Date.now()));
  changed.push(item);
  return changed;
}

export function appendLiveTimelineTextDelta(task, delta, now = Date.now()) {
  const changed = [];
  if (!task || !delta) return changed;
  const items = ensureItems(task);
  closeOpenReasoning(task, now, changed);
  let item = items[items.length - 1];
  const openKey = task._liveTimelineOpenTextKey || '';
  if (!openKey || item?.key !== openKey || item?.type !== 'text') {
    const order = nextOrder(task);
    item = { key: `lx:${order}`, type: 'text', order, text: '' };
    items.push(item);
    task._liveTimelineOpenTextKey = item.key;
    markOverflow(task);
  }
  item.text = capTail(item.text + String(delta), MAX_TEXT_CHARS);
  changed.push(item);
  return changed;
}

export function startLiveTimelineTool(task, liveTool, now = Date.now()) {
  const changed = [];
  if (!task || !liveTool) return changed;
  closeOpenReasoning(task, now, changed);
  task._liveTimelineOpenTextKey = '';
  upsertToolItem(task, liveTool, changed, now);
  return changed;
}

export function finishLiveTimelineTool(task, liveTool) {
  const changed = [];
  if (!task || !liveTool) return changed;
  upsertToolItem(task, liveTool, changed);
  return changed;
}

// 任务结束收口：把还停在 running 的工具置为终态、关闭正在流的思考段，避免残留“进行中”
export function finalizeLiveTimelineItems(task, now = Date.now()) {
  const changed = [];
  if (!task) return changed;
  closeOpenReasoning(task, now, changed);
  task._liveTimelineOpenTextKey = '';
  const finalStatus = task.status === 'success' ? 'completed' : 'error';
  for (const item of ensureItems(task)) {
    if (item?.type !== 'tool' || !item.tool) continue;
    if (item.tool.status === 'running' || item.tool.status === 'pending' || item.tool.status === 'scheduled') {
      item.tool.status = finalStatus;
      item.tool.finishedAt = item.tool.finishedAt || new Date(now).toISOString();
      const startedMs = Date.parse(item.tool.startedAt || '');
      if (!item.tool.durationMs && Number.isFinite(startedMs)) item.tool.durationMs = Math.max(0, now - startedMs);
      changed.push(item);
    }
  }
  return changed;
}

// OpenCode 的 part.updated 是部件累计快照、part.delta 是纯增量（控制台侧已累积）：
// 两者统一按 partId 定位同一条目（op:<messageId>:<partId>），替换文本而非追加。
// 若上游先按 text 发快照随后改判为 reasoning（或反之），原位更新 item.type，绝不留下残影气泡。
export function setOpenCodeLiveTimelinePart(task, { messageId, partId = '', kind = '', text = '' } = {}, now = Date.now()) {
  const changed = [];
  if (!task || !messageId) return changed;
  const items = ensureItems(task);
  const isReasoning = kind === 'reasoning';
  const key = `op:${messageId}:${partId || 'main'}`;
  const nextText = String(text ?? '').slice(-(isReasoning ? MAX_REASONING_CHARS : MAX_TEXT_CHARS));
  const item = items.find(entry => entry?.key === key);
  if (item) {
    item.type = isReasoning ? 'reasoning' : 'text';
    item.text = nextText;
    changed.push(item);
    return changed;
  }
  if (!nextText.trim()) return changed;
  const order = nextOrder(task);
  const newItem = {
    key,
    type: isReasoning ? 'reasoning' : 'text',
    order,
    text: nextText,
    durationMs: 0,
    startedAtMs: now,
  };
  if (isReasoning) {
    // 回声模型 reason 滞后于正文到达时，把思考插到该消息正文气泡之前
    const textItem = items.find(entry => entry?.type === 'text' && entry.key.startsWith(`op:${messageId}:`));
    if (textItem) newItem.order = Number(textItem.order || newItem.order) - 0.5;
  }
  items.push(newItem);
  markOverflow(task);
  changed.push(newItem);
  return changed;
}

export function upsertOpenCodeLiveTimelineTool(task, toolData = {}) {
  const changed = [];
  if (!task) return changed;
  upsertToolItem(task, {
    id: String(toolData.id || ''),
    name: String(toolData.name || '工具'),
    status: String(toolData.status || 'running'),
    input: String(toolData.input || ''),
    output: String(toolData.output || ''),
    durationMs: Math.max(0, Number(toolData.durationMs || 0)),
  }, changed);
  return changed;
}

// 事件流降级为轮询时的兜底：按分步快照重建整条时间线（含工具、思考、正文）
export function rebuildLiveTimelineFromOpenCodeSteps(task, steps = []) {
  if (!task) return false;
  const next = [];
  let order = 0;
  for (const step of Array.isArray(steps) ? steps : []) {
    const messageId = String(step?.messageId || '');
    if (!messageId) continue;
    if (String(step.reasoning || '').trim()) {
      next.push({
        key: `or:${messageId}:poll`,
        type: 'reasoning',
        order: ++order,
        text: String(step.reasoning).slice(0, MAX_REASONING_CHARS),
        durationMs: 0,
      });
    }
    for (const tool of Array.isArray(step.tools) ? step.tools : []) {
      if (!tool) continue;
      next.push({
        key: `tool:${String(tool.id || next.length)}`,
        type: 'tool',
        order: ++order,
        tool: copyTool(tool),
      });
    }
    if (String(step.content || '').trim()) {
      next.push({
        key: `ot:${messageId}:poll`,
        type: 'text',
        order: ++order,
        text: String(step.content).slice(0, MAX_TEXT_CHARS),
      });
    }
  }
  const signature = JSON.stringify(next.map(item => [item.key, item.text?.length || 0, item.tool?.status || '', item.tool?.output?.length || 0, item.text || '']));
  if (signature === task._liveTimelinePollSignature) return false;
  task._liveTimelinePollSignature = signature;
  task.liveTimeline = next;
  task._liveTimelineOrderSeq = order;
  task._liveTimelineDirtyFull = true;
  return true;
}

export function serializeLiveTimelineItem(item = {}, serializeTool = value => value) {
  if (item.type === 'tool') {
    return { key: item.key, type: 'tool', order: Number(item.order || 0), id: String(item.tool?.id || ''), tool: serializeTool(item.tool || {}) };
  }
  if (item.type === 'text') {
    return { key: item.key, type: 'text', order: Number(item.order || 0), text: String(item.text || '') };
  }
  return {
    key: item.key || '',
    type: 'reasoning',
    order: Number(item.order || 0),
    text: String(item.text || ''),
    durationMs: Math.max(0, Number(item.durationMs || 0)),
    running: Boolean(item.running),
  };
}

export function getLiveTimelineSnapshot(task = {}, serializeTool = value => value) {
  return (Array.isArray(task.liveTimeline) ? task.liveTimeline : [])
    .slice()
    .sort((a, b) => Number(a?.order || 0) - Number(b?.order || 0))
    .map(item => serializeLiveTimelineItem(item, serializeTool));
}
