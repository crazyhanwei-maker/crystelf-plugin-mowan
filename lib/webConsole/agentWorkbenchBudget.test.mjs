import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateAgentUsageCost,
  evaluateTaskBudget,
  normalizeAgentWorkbenchConfig,
} from './agentWorkbenchConsole.js';

const pricing = {
  enabled: true,
  currencySymbol: '$',
  promptPricePer1M: 2,
  completionPricePer1M: 4,
  modelPricing: '',
};

test('成本估算按输入/输出单价计算', () => {
  const cost = estimateAgentUsageCost({
    model: 'test-model',
    usage: { input: 500000, output: 250000 },
  }, pricing);
  assert.equal(cost.currency, '$');
  assert.equal(cost.input, 1);
  assert.equal(cost.output, 1);
  assert.equal(cost.total, 2);
});

test('ZCode 预算/成本使用会话累计用量，而不是单轮用量', () => {
  const cost = estimateAgentUsageCost({
    providerId: 'zcode',
    model: 'test-model',
    usage: { input: 100, output: 0 },
    zcodeSessionUsage: { input: 1000000, output: 250000 },
  }, pricing);
  assert.equal(cost.input, 2);
  assert.equal(cost.output, 1);
  assert.equal(cost.total, 3);
});

test('Token 预算按累计用量判断，达到上限即超限', () => {
  const under = evaluateTaskBudget({
    tokenBudget: 10000,
    usage: { input: 4000, output: 1000, total: 5000 },
  }, pricing);
  assert.equal(under.exceeded, false);
  const at = evaluateTaskBudget({
    tokenBudget: 10000,
    usage: { input: 8000, output: 2000, total: 10000 },
  }, pricing);
  assert.equal(at.exceeded, true);
  assert.match(at.hits[0], /10000 \/ 10000/);
});

test('费用预算和 Token 预算可以同时触发，并按 ZCode 会话累计计算', () => {
  const budget = evaluateTaskBudget({
    providerId: 'zcode',
    tokenBudget: 5000,
    costBudget: 1,
    model: 'test-model',
    usage: { input: 100, output: 0, total: 100 },
    zcodeSessionUsage: { input: 600000, output: 300000, total: 900000 },
  }, pricing);
  assert.equal(budget.exceeded, true);
  assert.equal(budget.total, 900000);
  assert.equal(budget.cost.total, 2.4);
  assert.equal(budget.hits.length, 2);
});

test('任务预算配置允许 0 并限制在安全范围内', () => {
  const config = normalizeAgentWorkbenchConfig({
    taskTokenBudget: 5000,
    taskCostBudget: 1.5,
    maxStoredTasks: 99999,
    maxArchivedTasks: -1,
  });
  assert.equal(config.taskTokenBudget, 5000);
  assert.equal(config.taskCostBudget, 1.5);
  assert.equal(config.maxStoredTasks, 1000);
  assert.equal(config.maxArchivedTasks, 40);

  const unlimited = normalizeAgentWorkbenchConfig({ taskTokenBudget: -1, taskCostBudget: -2 });
  assert.equal(unlimited.taskTokenBudget, 0);
  assert.equal(unlimited.taskCostBudget, 0);
});
