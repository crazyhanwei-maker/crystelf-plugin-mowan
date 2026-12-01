import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  beginZcodeLiveTool,
  finalizeZcodeLiveTools,
  finishZcodeLiveTool,
  serializeZcodeLiveTool,
} from './agentWorkbenchConsole.js';

test('ZCode 工具调用：开始/完成/失败与最终收口', () => {
  const task = { liveTools: [], liveToolSeq: 0 };
  const read = beginZcodeLiveTool(task, 'Read', '{"file_path":"README.md"}');
  assert.equal(read.name, 'Read');
  assert.equal(read.status, 'running');
  assert.match(read.input, /README\.md/);

  const finished = finishZcodeLiveTool(task, { toolName: 'Read', ok: true, summary: 'file content' });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.output, 'file content');
  assert.ok(finished.durationMs >= 0);

  beginZcodeLiveTool(task, 'Bash', 'npm test');
  const failed = finishZcodeLiveTool(task, { toolName: 'Bash', ok: false, summary: 'exit code 1' });
  assert.equal(failed.status, 'error');
  assert.equal(failed.output, 'exit code 1');

  const pending = beginZcodeLiveTool(task, 'Grep', '{"pattern":"TODO"}');
  assert.equal(pending.status, 'running');
  task.status = 'success';
  task.finishedAt = new Date().toISOString();
  const tools = finalizeZcodeLiveTools(task);
  assert.deepEqual(tools.map(tool => tool.name), ['Read', 'Bash', 'Grep']);
  assert.deepEqual(tools.map(tool => tool.status), ['completed', 'error', 'completed']);
  assert.equal(task.liveTools.length, 3);
});

test('实时工具序列化继续脱敏并过滤非栅格/超长图片', () => {
  const pngUrl = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;
  const svgUrl = `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`;
  const task = { liveTools: [], liveToolSeq: 0 };
  beginZcodeLiveTool(task, 'Bash', 'API_KEY=super-secret-value');
  finishZcodeLiveTool(task, { toolName: 'Bash', ok: true, summary: 'TOKEN: super-secret-value' });
  task.liveTools[0].images = [
    { mime: 'image/png', url: pngUrl },
    { mime: 'image/svg+xml', url: svgUrl },
  ];

  const serialized = serializeZcodeLiveTool(task.liveTools[0]);
  assert.equal(serialized.input.includes('super-secret-value'), false);
  assert.equal(serialized.output.includes('super-secret-value'), false);
  assert.deepEqual(serialized.images.map(item => item.url), [pngUrl]);
});
