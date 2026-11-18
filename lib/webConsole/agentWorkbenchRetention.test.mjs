import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectRetainedAgentTasks } from './agentWorkbenchConsole.js';

const task = (id, updatedAt, archived = false) => ({ id, updatedAt, createdAt: updatedAt, archived });

test('普通会话按更新时间保留上限，旧的被淘汰', () => {
  const retained = selectRetainedAgentTasks([
    task('a', '2026-01-01T00:00:00.000Z'),
    task('b', '2026-01-02T00:00:00.000Z'),
    task('c', '2026-01-03T00:00:00.000Z'),
  ], { maxStoredTasks: 2, maxArchivedTasks: 200 });
  assert.deepEqual(retained.map(item => item.id), ['c', 'b']);
});

test('归档会话独立计数，不挤占普通会话名额', () => {
  const retained = selectRetainedAgentTasks([
    task('active', '2026-01-04T00:00:00.000Z'),
    task('archived-old', '2026-01-01T00:00:00.000Z', true),
    task('archived-new', '2026-01-03T00:00:00.000Z', true),
    task('archived-mid', '2026-01-02T00:00:00.000Z', true),
  ], { maxStoredTasks: 1, maxArchivedTasks: 2 });
  assert.deepEqual(retained.map(item => item.id).sort(), ['active', 'archived-new', 'archived-mid'].sort());
});

test('归档保留设为 0 时不保留任何归档会话', () => {
  const retained = selectRetainedAgentTasks([
    task('active', '2026-01-04T00:00:00.000Z'),
    task('archived', '2026-01-03T00:00:00.000Z', true),
  ], { maxStoredTasks: 10, maxArchivedTasks: 0 });
  assert.deepEqual(retained.map(item => item.id), ['active']);
});
