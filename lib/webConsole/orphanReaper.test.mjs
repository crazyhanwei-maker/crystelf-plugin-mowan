import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { reapOrphanOpenCodeServers } from './orphanReaper.js';
import { buildRuntimeOwnerEnv } from './runtimeOwnership.js';

const deadOwnerPid = 999_001;
const deadOwnerStartedAt = '123456';

function runtimeOwnerEnviron(pid = deadOwnerPid, startedAt = deadOwnerStartedAt) {
  return `CRYSTELF_RUNTIME_OWNER_PID=${pid}\0CRYSTELF_RUNTIME_OWNER_STARTED_AT=${startedAt}\0`;
}

function procError(code = 'ENOENT') {
  return Object.assign(new Error(code), { code });
}

function mockProcEnvironment(t, options = {}) {
  const {
    processes = new Map(),
    pids = [],
    psOutput = null,
    userHz = '100\n',
    uptime = '10000.00 12345.67\n',
    beforeRead = null,
  } = options;
  const signals = [];
  const psCalls = [];
  let recheck;
  let procReads = 0;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.mock.method(childProcess, 'execFileSync', (command, args) => {
    if (command === 'getconf' && args?.[0] === 'CLK_TCK') {
      if (userHz === null) throw procError('ENOENT');
      return userHz;
    }
    if (command === 'ps') psCalls.push([...args]);
    if (psOutput !== null) return psOutput;
    throw procError('ENOENT');
  });
  t.mock.method(fs, 'readdirSync', target => {
    assert.equal(target, '/proc');
    procReads += 1;
    return ['self', '1', ...pids.map(String)];
  });
  t.mock.method(fs, 'readFileSync', file => {
    if (file === '/proc/uptime') return uptime;
    const [, pid, kind] = String(file).match(/^\/proc\/(\d+)\/(stat|cmdline|environ)$/) || [];
    const record = processes.get(Number(pid));
    if (!record) throw procError();
    beforeRead?.({ file, pid: Number(pid), kind, record });
    if (record.readError) throw procError(record.readError);
    if (kind === 'environ') {
      if (record.environError) throw procError(record.environError);
      return record.environ || '';
    }
    if (kind === 'cmdline') return record.command;
    return `${pid} (command (alias)) ${record.state || 'S'} ${record.ppid || '1'} ${'0 '.repeat(17)}${record.startedAt} 0`;
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    assert.equal(ms, 5000);
    recheck = callback;
    return { unref() {} };
  });
  return { signals, psCalls, get recheck() { return recheck; }, get procReads() { return procReads; } };
}

test('ps 不可用时回退 /proc 扫描并回收孤儿 opencode，非 Linux 安全返回', t => {
  const pluginRoot = '/fixture/busybox';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const pids = [701, 702, 703, 704];
  const processes = new Map([
    [701, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
    // 存活 1 秒：太新，避免与刚拉起的实例竞态。
    [702, { startedAt: 999_900, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
    // 父进程仍存活：不是孤儿。
    [703, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '42', environ: runtimeOwnerEnviron() }],
    // 其他运行时的进程。
    [704, { startedAt: 900_000, command: '/fixture/other\0serve\0', ppid: '1', environ: runtimeOwnerEnviron() }],
  ]);
  const signals = [];
  let recheck;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.mock.method(childProcess, 'execFileSync', (command, args) => {
    if (command === 'getconf' && args?.[0] === 'CLK_TCK') return '100\n';
    const error = new Error('spawnSync ps ENOENT');
    error.code = 'ENOENT';
    throw error;
  });
  t.mock.method(fs, 'readdirSync', target => {
    assert.equal(target, '/proc');
    return ['self', '1', ...pids.map(String)];
  });
  t.mock.method(fs, 'readFileSync', file => {
    if (file === '/proc/uptime') return '10000.00 12345.67\n';
    const [, pid, kind] = file.match(/^\/proc\/(\d+)\/(stat|cmdline|environ)$/);
    const record = processes.get(Number(pid));
    if (!record) throw procError();
    if (kind === 'environ') return record.environ;
    if (kind === 'cmdline') return record.command;
    return `${pid} (command) S ${record.ppid} ${'0 '.repeat(17)}${record.startedAt} 0`;
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    assert.equal(ms, 5000);
    recheck = callback;
    return { unref() {} };
  });

  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [701] });
  // 复查时命令已变化（PID 可能被复用）：不得 SIGKILL。
  processes.get(701).command = '/fixture/other\0serve\0';
  recheck();
  assert.deepEqual(signals, [[701, 'SIGTERM']]);

  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: false, killed: [] });
});

test('ps 退出码 0 但输出为空或无法解析时也回退 /proc', t => {
  const pluginRoot = '/fixture/busybox-empty';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const signals = [];
  let psOutput = '';
  let recheck;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.mock.method(childProcess, 'execFileSync', (command, args) => {
    if (command === 'getconf' && args?.[0] === 'CLK_TCK') return '100\n';
    return psOutput;
  });
  t.mock.method(fs, 'readdirSync', target => {
    assert.equal(target, '/proc');
    return ['711'];
  });
  t.mock.method(fs, 'readFileSync', file => {
    if (file === '/proc/uptime') return '5000.00 0.00\n';
    const [, pid, kind] = file.match(/^\/proc\/(\d+)\/(stat|cmdline|environ)$/);
    if (Number(pid) === deadOwnerPid) throw procError();
    assert.equal(pid, '711');
    if (kind === 'environ') return runtimeOwnerEnviron();
    if (kind === 'cmdline') return `${executable}\0serve\0`;
    return `${pid} (command) S 1 ${'0 '.repeat(17)}400000 0`;
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    assert.equal(ms, 5000);
    recheck = callback;
    return { unref() {} };
  });

  for (const output of ['', 'PID PPID ELAPSED COMMAND\nnonsense output\n']) {
    psOutput = output;
    signals.length = 0;
    assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [711] });
    recheck();
    assert.deepEqual(signals, [[711, 'SIGTERM'], [711, 'SIGKILL']]);
  }
});

test('orphan identity is checked before the first and follow-up signals', t => {
  const pluginRoot = '/fixture/plugin with spaces';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const pids = [501, 502, 503, 504, 505];
  const processes = new Map(pids.map(pid => [pid, {
    startedAt: 100,
    command: `${executable}\0serve\0`,
    environ: runtimeOwnerEnviron(),
  }]));
  const signals = [];
  let recheck;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.mock.method(childProcess, 'execFileSync', () => pids.map(pid => `${pid} 1 80 ${executable} serve`).join('\n'));
  t.mock.method(fs, 'readFileSync', file => {
    const [, pid, kind] = file.match(/^\/proc\/(\d+)\/(stat|cmdline|environ)$/);
    const record = processes.get(Number(pid));
    if (!record) throw procError();
    if (kind === 'environ') return record.environ;
    if (kind === 'cmdline') return record.command;
    const stat = `${pid} (command (alias)) S 1 ${'0 '.repeat(17)}${record.startedAt} 0`;
    if (Number(pid) === 505) record.startedAt = 101;
    return stat;
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    assert.equal(ms, 5000);
    recheck = callback;
    return { unref() {} };
  });

  const expected = pids.filter(pid => pid !== 505);
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: expected });
  processes.get(501).startedAt = 900;
  processes.get(502).command = [executable, 'serve', '--port', '8001', ''].join('\0');
  processes.delete(503);
  recheck();
  assert.deepEqual(signals, [...expected.map(pid => [pid, 'SIGTERM']), [504, 'SIGKILL']]);
});

test('宿主机进程 PID 为 1（容器）时跳过 PPID=1 孤儿判定', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const pid = Object.getOwnPropertyDescriptor(process, 'pid');
  const warns = [];
  let scanned = false;
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  Object.defineProperty(process, 'pid', { ...pid, value: 1 });
  const exec = t.mock.method(childProcess, 'execFileSync', () => {
    scanned = true;
    return '';
  });
  t.after(() => {
    exec.mock.restore();
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process, 'pid', pid);
  });
  assert.deepEqual(
    reapOrphanOpenCodeServers({ pluginRoot: '/fixture/container', logger: { warn: message => warns.push(String(message)) } }),
    { scanned: false, killed: [] },
  );
  assert.equal(scanned, false, 'PID 1 容器不应扫描/回收 PPID=1 的存活子进程');
  assert.ok(warns.some(message => /PID 1/.test(message)));
});

test('回收 PPID=1 的 ZCode app-server / CLI 孤儿，非任务命令行不动', t => {
  const zcodeRoot = '/fixture/zcode-runtime';
  const executable = `${zcodeRoot}/runtime/zcode.cjs`;
  const pids = [801, 802, 803, 804, 805];
  const processes = new Map([
    // app-server 常驻进程：孤儿且超龄，回收。
    [801, { startedAt: 900_000, command: `${executable}\0app-server\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
    // CLI 任务进程：-p + --output-format stream-json，孤儿且超龄，回收。
    [802, { startedAt: 900_000, command: `${executable}\0-p\0任务\0--output-format\0stream-json\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
    // --version 等一次性命令不是任务进程，不能误杀。
    [803, { startedAt: 900_000, command: `${executable}\0--version\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
    // 父进程仍存活：不是孤儿。
    [804, { startedAt: 900_000, command: `${executable}\0app-server\0`, ppid: '42', environ: runtimeOwnerEnviron() }],
    // 存活 1 秒：太新，避免与刚拉起的实例竞态。
    [805, { startedAt: 999_900, command: `${executable}\0app-server\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
  ]);
  const signals = [];
  let recheck;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.mock.method(childProcess, 'execFileSync', (command, args) => {
    if (command === 'getconf' && args?.[0] === 'CLK_TCK') return '100\n';
    const error = new Error('spawnSync ps ENOENT');
    error.code = 'ENOENT';
    throw error;
  });
  t.mock.method(fs, 'readdirSync', target => {
    assert.equal(target, '/proc');
    return ['self', '1', ...pids.map(String)];
  });
  t.mock.method(fs, 'readFileSync', file => {
    if (file === '/proc/uptime') return '10000.00 12345.67\n';
    const [, pid, kind] = file.match(/^\/proc\/(\d+)\/(stat|cmdline|environ)$/);
    const record = processes.get(Number(pid));
    if (!record) throw procError();
    if (kind === 'environ') return record.environ;
    if (kind === 'cmdline') return record.command;
    return `${pid} (command) S ${record.ppid} ${'0 '.repeat(17)}${record.startedAt} 0`;
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    assert.equal(ms, 5000);
    recheck = callback;
    return { unref() {} };
  });

  assert.deepEqual(
    reapOrphanOpenCodeServers({
      pluginRoot: '/fixture/zcode-plugin',
      zcodeRuntimeRoots: [zcodeRoot],
      logger: {},
    }),
    { scanned: true, killed: [801, 802] },
  );
  // 复查时 PID 被复用/命令变化：不得补 SIGKILL。
  processes.get(801).startedAt = 1_000_000;
  processes.get(802).command = `${executable}\0--version\0`;
  recheck();
  assert.deepEqual(signals, [[801, 'SIGTERM'], [802, 'SIGTERM']]);
});

test('buildRuntimeOwnerEnv 在 Linux 返回当前 PID 与 /proc start ticks，读取失败时保留空标记语义', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const read = t.mock.method(fs, 'readFileSync', file => {
    assert.equal(file, `/proc/${process.pid}/stat`);
    return `${process.pid} (node (test)) S 1 ${'0 '.repeat(17)}987654 0`;
  });
  assert.deepEqual(buildRuntimeOwnerEnv(), {
    CRYSTELF_RUNTIME_OWNER_PID: String(process.pid),
    CRYSTELF_RUNTIME_OWNER_STARTED_AT: '987654',
  });
  read.mock.restore();
  t.mock.method(fs, 'readFileSync', () => { throw procError('EPERM'); });
  const unavailable = buildRuntimeOwnerEnv();
  assert.equal(unavailable.CRYSTELF_RUNTIME_OWNER_PID, String(process.pid));
  assert.equal(unavailable.CRYSTELF_RUNTIME_OWNER_STARTED_AT || '', '');
});

test('两实例孤儿只回收 owner 已退出的实例，owner 存活且 start ticks 匹配则跳过', t => {
  const pluginRoot = '/fixture/two-instances';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const liveOwnerPid = 611_001;
  const processes = new Map([
    [611, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron(liveOwnerPid, '111111') }],
    [612, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron(612_002, '222222') }],
    [liveOwnerPid, { startedAt: '111111', state: 'S' }],
  ]);
  const env = mockProcEnvironment(t, {
    processes,
    pids: [611, 612],
    psOutput: `611 1 80 ${executable} serve\n612 1 80 ${executable} serve`,
  });
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [612] });
  assert.deepEqual(env.signals, [[612, 'SIGTERM']]);
  env.recheck();
  assert.deepEqual(env.signals, [[612, 'SIGTERM'], [612, 'SIGKILL']]);
});

test('owner 标记缺失、不可读、非法或 owner stat EPERM 时保守跳过', t => {
  const pluginRoot = '/fixture/owner-unreadable';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const pids = [621, 622, 623, 624, 625, 626];
  const processes = new Map([
    [621, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environError: 'EPERM' }],
    [622, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: '' }],
    [623, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron('not-a-pid', '123') }],
    [624, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: 'CRYSTELF_RUNTIME_OWNER_PID=624001\0' }],
    [625, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron(625_001, '123') }],
    [625_001, { startedAt: '123', state: 'S', readError: 'EPERM' }],
    [626, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron(626_002, '123') }],
    [626_002, { startedAt: '123', state: 'S', readError: 'EPERM' }],
  ]);
  const env = mockProcEnvironment(t, {
    processes,
    pids,
    psOutput: pids.map(pid => `${pid} 1 80 ${executable} serve`).join('\n'),
  });
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [] });
  assert.deepEqual(env.signals, []);
});

test('owner PID 已复用且 start ticks 不匹配时允许回收，SIGTERM 后复查仍验证目标身份', t => {
  const pluginRoot = '/fixture/owner-pid-reuse';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const ownerPid = 631_001;
  const processes = new Map([
    [631, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron(ownerPid, '111111') }],
    [ownerPid, { startedAt: '222222', state: 'S' }],
  ]);
  const env = mockProcEnvironment(t, {
    processes,
    pids: [631],
    psOutput: `631 1 80 ${executable} serve`,
  });
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [631] });
  assert.deepEqual(env.signals, [[631, 'SIGTERM']]);

  processes.set(ownerPid, { startedAt: '333333', state: 'S' });
  env.recheck();
  assert.deepEqual(env.signals, [[631, 'SIGTERM'], [631, 'SIGKILL']]);

  processes.get(631).startedAt = 900_001;
  env.recheck();
  assert.deepEqual(env.signals, [[631, 'SIGTERM'], [631, 'SIGKILL']]);
});

test('owner 已退出但仍是 Z/X 僵尸状态时允许回收', t => {
  const pluginRoot = '/fixture/owner-zombie';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const processes = new Map([
    [641, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron(641_001, '111111') }],
    [641_001, { startedAt: '111111', state: 'Z' }],
    [642, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron(642_001, '222222') }],
    [642_001, { startedAt: '222222', state: 'X' }],
  ]);
  const env = mockProcEnvironment(t, {
    processes,
    pids: [641, 642],
    psOutput: `641 1 80 ${executable} serve\n642 1 80 ${executable} serve`,
  });
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [641, 642] });
  assert.deepEqual(env.signals, [[641, 'SIGTERM'], [642, 'SIGTERM']]);
});

test('getconf CLK_TCK 失败时跳过 /proc 回退，不扫描或发送信号', t => {
  const env = mockProcEnvironment(t, { userHz: null });
  const warns = [];
  assert.deepEqual(reapOrphanOpenCodeServers({
    pluginRoot: '/fixture/no-getconf',
    logger: { warn: message => warns.push(String(message)) },
  }), { scanned: true, killed: [] });
  assert.equal(env.procReads, 0);
  assert.deepEqual(env.signals, []);
  assert.ok(warns.some(message => /CLK_TCK|USER_HZ/.test(message)));
});

test('/proc 回退使用 getconf 返回的非 100 USER_HZ 计算存活时间', t => {
  const pluginRoot = '/fixture/user-hz-250';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const processes = new Map([
    [651, { startedAt: 2_470_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
  ]);
  const env = mockProcEnvironment(t, { processes, pids: [651], userHz: '250\n' });
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [651] });
  assert.deepEqual(env.signals, [[651, 'SIGTERM']]);
});

test('ps 使用 -ww，输出疑似截断时回退 /proc 并记录无 pidfd 残余边界', t => {
  const pluginRoot = '/fixture/truncated-ps';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const processes = new Map([
    [671, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
  ]);
  const env = mockProcEnvironment(t, {
    processes,
    pids: [671],
    // 模拟 ps 忽略 -ww 后在 runtime 路径中间截断。
    psOutput: `671 1 80 ${executable.slice(0, 34)}...`,
  });
  const warns = [];
  assert.deepEqual(reapOrphanOpenCodeServers({
    pluginRoot,
    logger: { warn: message => warns.push(String(message)) },
  }), { scanned: true, killed: [671] });
  assert.equal(env.psCalls.length, 1);
  assert.ok(env.psCalls[0].includes('-ww'));
  assert.ok(env.procReads > 0, '截断输出必须触发 /proc 回退');
  assert.deepEqual(env.signals, [[671, 'SIGTERM']]);
  assert.ok(warns.some(message => /ps.*截断|截断.*ps/.test(message)), warns.join('\n'));
  assert.ok(warns.some(message => /pidfd/.test(message) && /残余|竞态/.test(message)), warns.join('\n'));
});

test('owner 检查后再次读取目标身份，PID 在检查窗口复用则不发信号', t => {
  const pluginRoot = '/fixture/final-identity-race';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const processes = new Map([
    [681, { startedAt: 900_000, command: `${executable}\0serve\0`, ppid: '1', environ: runtimeOwnerEnviron() }],
  ]);
  const env = mockProcEnvironment(t, {
    processes,
    pids: [681],
    psOutput: `681 1 80 ${executable} serve`,
    beforeRead({ pid, kind, record }) {
      if (pid === 681 && kind === 'environ') record.startedAt = 900_001;
    },
  });
  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: [] });
  assert.deepEqual(env.signals, []);
});
