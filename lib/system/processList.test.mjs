import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calcProcessCpuPercent } from './processList.js';

// Windows 上 tasklist 不输出 CPU，只能用相邻两次 TotalProcessorTime 采样做差值。
// 这里锁住换算口径（与工作台运行时一致：除以墙钟时间再除以核心数），以及各种不可算的情形。
test('CPU 换算：单核满载约 100%', () => {
  const percent = calcProcessCpuPercent({
    previous: { cpuTimeMs: 1000, sampleAt: 10000 },
    cpuTimeMs: 1100,
    sampleAt: 11000,
    coreCount: 1,
  });
  assert.equal(percent, 10, '1 秒内用了 100ms CPU → 10%');
});

test('CPU 换算：按核心数归一，多核满载不超过 100%', () => {
  const percent = calcProcessCpuPercent({
    previous: { cpuTimeMs: 0, sampleAt: 0 },
    cpuTimeMs: 2000,
    sampleAt: 1000,
    coreCount: 2,
  });
  assert.equal(percent, 100, '双核 1 秒内用满 2000ms → 100%');
});

test('CPU 换算：首次采样没有上一次样本，返回 null（首屏显示 -）', () => {
  assert.equal(calcProcessCpuPercent({ previous: null, cpuTimeMs: 500, sampleAt: 1000, coreCount: 8 }), null);
  assert.equal(calcProcessCpuPercent({ cpuTimeMs: 500, sampleAt: 1000 }), null);
});

test('CPU 换算：采样间隔为 0 或倒退时返回 null，避免除零/无穷大', () => {
  assert.equal(calcProcessCpuPercent({ previous: { cpuTimeMs: 100, sampleAt: 2000 }, cpuTimeMs: 200, sampleAt: 2000, coreCount: 4 }), null);
  assert.equal(calcProcessCpuPercent({ previous: { cpuTimeMs: 100, sampleAt: 3000 }, cpuTimeMs: 200, sampleAt: 2000, coreCount: 4 }), null);
});

test('CPU 换算：CPU 时间倒退（PID 复用）返回 null，不给负数', () => {
  assert.equal(
    calcProcessCpuPercent({ previous: { cpuTimeMs: 5000, sampleAt: 1000 }, cpuTimeMs: 200, sampleAt: 2000, coreCount: 4 }),
    null,
    'PID 被复用后累计时间从零开始，负差值必须判为不可算',
  );
});

test('CPU 换算：进程空闲时为 0，不是 null', () => {
  assert.equal(
    calcProcessCpuPercent({ previous: { cpuTimeMs: 5000, sampleAt: 1000 }, cpuTimeMs: 5000, sampleAt: 2000, coreCount: 8 }),
    0,
  );
});

test('CPU 换算：非有限输入不抛错', () => {
  assert.equal(calcProcessCpuPercent({ previous: { cpuTimeMs: NaN, sampleAt: 1000 }, cpuTimeMs: 100, sampleAt: 2000, coreCount: 4 }), null);
  assert.equal(calcProcessCpuPercent({ previous: {}, cpuTimeMs: 100, sampleAt: 2000, coreCount: 4 }), null);
  assert.equal(calcProcessCpuPercent(), null);
});

test('CPU 换算：极端占用封顶 1000%，保留一位小数', () => {
  const percent = calcProcessCpuPercent({
    previous: { cpuTimeMs: 0, sampleAt: 0 },
    cpuTimeMs: 100000,
    sampleAt: 10,
    coreCount: 1,
  });
  assert.equal(percent, 1000, '极短间隔内的巨大差值必须封顶，不能刷出天文数字');
  const rounded = calcProcessCpuPercent({
    previous: { cpuTimeMs: 0, sampleAt: 0 },
    cpuTimeMs: 1,
    sampleAt: 7,
    coreCount: 1,
  });
  assert.equal(rounded, 14.3, '保留一位小数');
});

test('CPU 换算：核心数缺失时按 1 处理，不除零', () => {
  const percent = calcProcessCpuPercent({
    previous: { cpuTimeMs: 0, sampleAt: 0 },
    cpuTimeMs: 100,
    sampleAt: 1000,
    coreCount: 0,
  });
  assert.equal(percent, 10);
});
