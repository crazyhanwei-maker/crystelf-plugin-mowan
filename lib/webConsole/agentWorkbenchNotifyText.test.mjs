import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatNotifyTaskTitle } from './agentWorkbenchConsole.js';

// 外部通知（提问/审批/终态）的标题行：必须与控制台任务标题一致，群里才能一眼对上会话。
test('标题行：有标题时输出「任务：xxx」', () => {
  assert.equal(formatNotifyTaskTitle({ title: '修复登录接口' }), '任务：修复登录接口');
  assert.equal(formatNotifyTaskTitle({ title: '[桥]qq:10001 任务' }), '任务：[桥]qq:10001 任务');
});

test('标题行：标题为空/纯空白时返回空串，调用方不拼这一行', () => {
  assert.equal(formatNotifyTaskTitle({ title: '' }), '');
  assert.equal(formatNotifyTaskTitle({ title: '   ' }), '');
  assert.equal(formatNotifyTaskTitle({}), '');
  assert.equal(formatNotifyTaskTitle(), '');
  assert.equal(formatNotifyTaskTitle({ title: null }), '');
});

test('标题行：多行与控制字符压成单行，不会破坏通知排版', () => {
  assert.equal(formatNotifyTaskTitle({ title: '第一行\n第二行' }), '任务：第一行 第二行');
  assert.equal(formatNotifyTaskTitle({ title: '带\t制表符\u0000与控制符' }), '任务：带 制表符 与控制符');
});

test('标题行：超长截断到 40 字，避免折行比任务 ID 还难读', () => {
  const long = '标'.repeat(100);
  const line = formatNotifyTaskTitle({ title: long });
  assert.equal(line, `任务：${'标'.repeat(40)}`);
  assert.equal(line.length, '任务：'.length + 40);
});

test('标题行：非字符串标题不抛错', () => {
  assert.equal(formatNotifyTaskTitle({ title: 12345 }), '任务：12345');
  assert.equal(formatNotifyTaskTitle({ title: {} }), '任务：[object Object]');
  assert.equal(formatNotifyTaskTitle(null), '');
});

// 三类通知的文案拼装：标题行为空时整条通知不能出现空行
test('通知文案拼装：标题为空时不留空行，有标题时顺序正确', () => {
  const build = (head, title, tail, taskId) => [head, formatNotifyTaskTitle({ title }), tail, `任务 ID：${taskId}`]
    .filter(Boolean).join('\n');

  const withTitle = build('❓ Agent 等待你的回答', '修复登录接口', '请打开工作台回答问题。', 't-1');
  assert.equal(withTitle, '❓ Agent 等待你的回答\n任务：修复登录接口\n请打开工作台回答问题。\n任务 ID：t-1');

  const withoutTitle = build('❓ Agent 等待你的回答', '', '请打开工作台回答问题。', 't-1');
  assert.equal(withoutTitle, '❓ Agent 等待你的回答\n请打开工作台回答问题。\n任务 ID：t-1');
  assert.ok(!withoutTitle.includes('\n\n'), '不能出现空行');
});
