import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { acquireInstanceLock, isInstanceLockHeld } from './instanceLock.js';

const isLocked = error => error.code === 'WEB_CONSOLE_INSTANCE_LOCKED';
const staleAt = new Date(Date.now() - 60_000);

function captureError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('预期抛出错误，但调用成功');
}

function lockPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-instance-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'web-console.lock');
}

function writeOldLock(lockFile, owner) {
  const date = staleAt.toISOString();
  fs.writeFileSync(lockFile, JSON.stringify({ startedAt: date, heartbeatAt: date, ...owner }));
  fs.utimesSync(lockFile, staleAt, staleAt);
}

function procStat(pid = process.pid, state = 'S', startTicks = '3333') {
  return `${pid} (node (test)) ${state} 1 ${'0 '.repeat(17)}${startTicks} 0`;
}

function mockLinuxProcess(t, stat = procStat()) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const realReadFile = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === `/proc/${process.pid}/stat`) return typeof stat === 'function' ? stat() : stat;
    return realReadFile.call(fs, file, ...args);
  });
  t.after(() => {
    read.mock.restore();
    Object.defineProperty(process, 'platform', platform);
  });
  return read;
}

test('拒绝其他进程持锁，释放后可以重新获取', t => {
  const lockFile = lockPath(t);
  const first = acquireInstanceLock({ lockFile });
  t.after(first.release);
  assert.equal(isInstanceLockHeld(lockFile), true);
  assert.throws(() => acquireInstanceLock({ lockFile }), isLocked);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireInstanceLock } from ${JSON.stringify(new URL('./instanceLock.js', import.meta.url).href)};
    try { acquireInstanceLock({ lockFile: process.env.TEST_LOCK }); }
    catch (error) { if (error.code === 'WEB_CONSOLE_INSTANCE_LOCKED') process.exit(23); throw error; }
  `], { env: { ...process.env, TEST_LOCK: lockFile }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 23, child.stderr);
  first.release();
  assert.equal(isInstanceLockHeld(lockFile), false);
  const second = acquireInstanceLock({ lockFile });
  t.after(second.release);
  assert.notEqual(second.owner.token, first.owner.token);
  first.release();
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).token, second.owner.token);
});

test('同主机且 PID 已确认退出时，mtime 很新也可立即回收（SIGKILL/OOM 后快速重启）', t => {
  const lockFile = lockPath(t);
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  writeOldLock(lockFile, { pid: exited.pid, hostname: os.hostname() });
  fs.utimesSync(lockFile, new Date(), new Date());
  const lock = acquireInstanceLock({ lockFile, staleMs: 90_000 });
  t.after(lock.release);
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).token, lock.owner.token);
});

test('同主机存活 PID 与 EPERM 即使陈旧也保留，跨主机锁不自动回收', t => {
  mockLinuxProcess(t);
  const lockFile = lockPath(t);
  // 同主机存活进程：即使心跳陈旧也保守保留，并给出 stale 判定。
  writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname(), processStartTicks: '3333' });
  const aliveError = captureError(() => acquireInstanceLock({ lockFile, staleMs: 1000 }));
  assert.equal(isLocked(aliveError), true);
  assert.equal(aliveError.details?.stale, true);
  assert.equal(aliveError.details?.crossHost, false);
  assert.match(aliveError.message, /仍被判定为存活/);
  // EPERM 不能证明进程已退出：即使陈旧也不回收。
  writeOldLock(lockFile, { pid: 424242, hostname: os.hostname() });
  const kill = t.mock.method(process, 'kill', () => {
    const error = new Error('operation not permitted');
    error.code = 'EPERM';
    throw error;
  });
  try {
    assert.throws(() => acquireInstanceLock({ lockFile, staleMs: 1000 }), isLocked);
  } finally {
    kill.mock.restore();
  }
  // 跨主机锁心跳新鲜：保留，错误信息说明是跨主机锁。
  writeOldLock(lockFile, { pid: 1234, hostname: `${os.hostname()}.remote` });
  fs.utimesSync(lockFile, new Date(), new Date());
  const freshRemote = captureError(() => acquireInstanceLock({ lockFile, staleMs: 1000 }));
  assert.equal(isLocked(freshRemote), true);
  assert.equal(freshRemote.details?.crossHost, true);
  assert.equal(freshRemote.details?.stale, false);
  assert.match(freshRemote.message, /其他主机/);
  // 跨主机且心跳/mtime 陈旧：仍不自动回收，只提示人工确认后清理。
  writeOldLock(lockFile, { pid: 1234, hostname: `${os.hostname()}.remote` });
  const staleRemote = captureError(() => acquireInstanceLock({ lockFile, staleMs: 1000 }));
  assert.equal(isLocked(staleRemote), true);
  assert.equal(staleRemote.details?.crossHost, true);
  assert.equal(staleRemote.details?.stale, true);
  assert.match(staleRemote.message, /其他主机/);
  assert.match(staleRemote.message, /不会自动回收/);
  assert.match(staleRemote.message, /手动清理/);
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).hostname, `${os.hostname()}.remote`);
});

test('空/半写锁：新鲜时保留，超过回收宽限期后可以安全接管', t => {
  const lockFile = lockPath(t);
  fs.writeFileSync(lockFile, '');
  // Windows 身份探测可能耗时超过 1 秒；将 mtime 放在未来，避免测试自身耗时
  // 把“新鲜半写锁”变成可回收锁。
  const freshUntil = new Date(Date.now() + 60_000);
  fs.utimesSync(lockFile, freshUntil, freshUntil);
  // 默认宽限期提高到 15 秒：新鲜半写锁必须保留。
  assert.throws(() => acquireInstanceLock({ lockFile }), isLocked);
  assert.throws(() => acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 }), isLocked);
  fs.writeFileSync(lockFile, '{"pid": 1, "hostn');
  fs.utimesSync(lockFile, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));
  const lock = acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 });
  t.after(lock.release);
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).token, lock.owner.token);
});

test('reclaim 目录保留本机存活 owner，不受目录年龄影响', t => {
  const lockFile = lockPath(t);
  const reclaimDir = `${lockFile}.reclaim`;
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  // 锁本身可回收（死 PID），但回收标记 owner 是本机存活进程：超过 30 秒也不能清理。
  writeOldLock(lockFile, { pid: exited.pid, hostname: os.hostname() });
  fs.mkdirSync(reclaimDir);
  fs.writeFileSync(path.join(reclaimDir, 'owner.json'), JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    token: 'live-reclaimer',
    createdAt: new Date().toISOString(),
  }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(reclaimDir, old, old);
  const blocked = captureError(() => acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 }));
  assert.equal(isLocked(blocked), true);
  assert.equal(blocked.details?.reclaimPending, true);
  assert.equal(fs.existsSync(reclaimDir), true);
  assert.equal(fs.existsSync(path.join(reclaimDir, 'owner.json')), true);
  const veryOld = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(reclaimDir, veryOld, veryOld);
  assert.throws(() => acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 }),
    error => isLocked(error) && error.details?.reclaimPending === true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(reclaimDir, 'owner.json'))).token, 'live-reclaimer');
  // owner 元数据指向已退出 PID：即使目录很新也应立即递归清理并完成回收。
  fs.writeFileSync(path.join(reclaimDir, 'owner.json'), JSON.stringify({
    pid: exited.pid,
    hostname: os.hostname(),
    token: 'dead-reclaimer',
    createdAt: new Date().toISOString(),
  }));
  fs.utimesSync(reclaimDir, new Date(), new Date());
  const lock = acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 });
  t.after(lock.release);
  assert.equal(fs.existsSync(reclaimDir), false);
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).token, lock.owner.token);
});

test('回收过程的 EPERM 包装为 WEB_CONSOLE_INSTANCE_LOCKED 并保留 cause', t => {
  const lockFile = lockPath(t);
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  writeOldLock(lockFile, { pid: exited.pid, hostname: os.hostname() });
  const originalMkdir = fs.mkdirSync;
  const mkdir = t.mock.method(fs, 'mkdirSync', (target, options) => {
    if (String(target).endsWith('.reclaim')) {
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    }
    return originalMkdir.call(fs, target, options);
  });
  try {
    const error = captureError(() => acquireInstanceLock({ lockFile, staleMs: 1000 }));
    assert.equal(isLocked(error), true);
    assert.equal(error.cause?.code, 'EPERM');
    assert.match(error.reclaimError, /operation not permitted/);
    assert.equal(error.details?.reclaimPending, false);
  } finally {
    mkdir.mock.restore();
  }
});

test('过期 .reclaim 残留可清理并恢复；活跃标记不误删', t => {
  const lockFile = lockPath(t);
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  const reclaimDir = `${lockFile}.reclaim`;
  // 活跃回收标记：目录新鲜，即使锁可回收也不能删除。
  writeOldLock(lockFile, { pid: exited.pid, hostname: os.hostname() });
  fs.mkdirSync(reclaimDir);
  assert.throws(
    () => acquireInstanceLock({ lockFile }),
    error => isLocked(error) && error.details?.reclaimPending === true,
  );
  assert.equal(fs.statSync(reclaimDir).isDirectory(), true);
  // 崩溃残留：目录过期且锁仍可回收，允许清理后重试。
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(reclaimDir, old, old);
  const lock = acquireInstanceLock({ lockFile });
  t.after(lock.release);
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).token, lock.owner.token);
  assert.equal(fs.existsSync(reclaimDir), false);
});

test('陈旧 .reclaim 不会被用于删除仍被存活进程持有的锁', t => {
  const lockFile = lockPath(t);
  const reclaimDir = `${lockFile}.reclaim`;
  writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname() });
  fs.mkdirSync(reclaimDir);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(reclaimDir, old, old);
  assert.throws(
    () => acquireInstanceLock({ lockFile }),
    error => isLocked(error) && error.details?.reclaimPending === true,
  );
  assert.equal(fs.statSync(reclaimDir).isDirectory(), true);
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).pid, process.pid);
});

test('相同 PID 与主机也不能覆盖或删除另一个 token 的锁', async t => {
  const lockFile = lockPath(t);
  const handle = acquireInstanceLock({ lockFile, heartbeatMs: 1000 });
  t.after(handle.release);
  const replacement = { ...handle.owner, token: 'replaced-lock' };
  fs.writeFileSync(lockFile, JSON.stringify(replacement));
  fs.utimesSync(lockFile, staleAt, staleAt);
  await new Promise(resolve => setTimeout(resolve, 1100));
  handle.release();
  assert.deepEqual(JSON.parse(fs.readFileSync(lockFile)), replacement);
  assert.equal(Math.round(fs.statSync(lockFile).mtimeMs), staleAt.getTime());
});

test('跨主机 reclaim owner 目录即使很旧也不自动清理', t => {
  const lockFile = lockPath(t);
  const reclaimDir = `${lockFile}.reclaim`;
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  // 锁本身可回收，但回收标记来自其他主机：无法确认对方是否仍持有目录，必须人工清理。
  writeOldLock(lockFile, { pid: exited.pid, hostname: os.hostname() });
  fs.mkdirSync(reclaimDir);
  fs.writeFileSync(path.join(reclaimDir, 'owner.json'), JSON.stringify({
    pid: 4242,
    hostname: `${os.hostname()}.remote`,
    token: 'remote-reclaimer',
    createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  }));
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(reclaimDir, old, old);
  const blocked = captureError(() => acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 }));
  assert.equal(isLocked(blocked), true);
  assert.equal(blocked.details?.reclaimPending, true);
  assert.equal(fs.existsSync(reclaimDir), true);
  assert.equal(fs.existsSync(path.join(reclaimDir, 'owner.json')), true);
});

test('同主机 PID 存活时的 stale 提示包含手动清理锁文件和回收标记', t => {
  mockLinuxProcess(t);
  const lockFile = lockPath(t);
  writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname(), processStartTicks: '3333' });
  const error = captureError(() => acquireInstanceLock({ lockFile, staleMs: 1000 }));
  assert.equal(isLocked(error), true);
  assert.equal(error.details?.stale, true);
  assert.match(error.message, /确认没有进程使用该目录/);
  assert.match(error.message, /锁文件和回收标记/);
});

test('同主机 PID 存活但启动时间不一致（PID 复用）时允许回收', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const lockFile = lockPath(t);
  const realReadFile = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && /^\/proc\/\d+\/stat$/.test(file)) {
      // starttime 是字段 22：state 之后的索引 19。
      return `${process.pid} (node) S 1 ${'0 '.repeat(17)}3333 0`;
    }
    return realReadFile.call(fs, file, ...args);
  });
  try {
    // 记录的启动时间与当前 PID 的 starttime（3333）不一致：PID 已被系统复用。
    writeOldLock(lockFile, {
      pid: process.pid,
      hostname: os.hostname(),
      processStartTicks: '1111',
    });
    const lock = acquireInstanceLock({ lockFile, staleMs: 90_000 });
    t.after(lock.release);
    assert.equal(JSON.parse(fs.readFileSync(lockFile)).token, lock.owner.token);
    // 新锁记录里带当前进程启动时间，供下次复查。
    assert.equal(JSON.parse(fs.readFileSync(lockFile)).processStartTicks, '3333');
  } finally {
    read.mock.restore();
  }
});

test('reclaim handoff 后不删除另一个回收者新建的 reclaim 目录', t => {
  const lockFile = lockPath(t);
  const reclaimDir = `${lockFile}.reclaim`;
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  writeOldLock(lockFile, { pid: exited.pid, hostname: os.hostname() });
  const realRename = fs.renameSync;
  let replaced = false;
  const rename = t.mock.method(fs, 'renameSync', (source, target) => {
    const result = realRename.call(fs, source, target);
    if (replaced || path.resolve(String(source)) !== path.resolve(lockFile)) return result;
    replaced = true;
    // 模拟我们的 reclaim 目录被当崩溃残留清掉后，另一个回收者 handoff 重建了目录。
    fs.rmSync(reclaimDir, { recursive: true, force: true });
    fs.mkdirSync(reclaimDir);
    fs.writeFileSync(path.join(reclaimDir, 'owner.json'), JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      token: 'other-reclaimer',
      createdAt: new Date().toISOString(),
    }));
    return result;
  });
  let lock = null;
  let error = null;
  try {
    lock = acquireInstanceLock({ lockFile });
  } catch (caught) {
    error = caught;
  } finally {
    rename.mock.restore();
  }
  assert.equal(replaced, true, '应触发回收 handoff 场景');
  assert.equal(isLocked(error), true, 'guard 易主后必须 fail closed，不能在新 guard 下发布');
  assert.equal(lock, null);
  assert.equal(fs.existsSync(path.join(reclaimDir, 'owner.json')), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(reclaimDir, 'owner.json'))).token, 'other-reclaimer');
  fs.rmSync(reclaimDir, { recursive: true, force: true });
});

test('慢 IO 时只写临时文件，完整 fsync/close 后才原子发布', t => {
  const lockFile = lockPath(t);
  const dir = path.dirname(lockFile);
  const events = [];
  const realWrite = fs.writeFileSync;
  const realFsync = fs.fsyncSync;
  const realClose = fs.closeSync;
  const realLink = fs.linkSync;
  let tempFile = '';

  const write = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (typeof file === 'number') {
      events.push('write');
      assert.equal(fs.existsSync(lockFile), false, '最终锁路径在写入期间不可见');
      tempFile = fs.readdirSync(dir).find(name => name.endsWith('.tmp')) || '';
      assert.ok(tempFile, 'owner 应写入同目录临时文件');
    }
    return realWrite.call(fs, file, ...args);
  });
  const fsync = t.mock.method(fs, 'fsyncSync', fd => {
    events.push('fsync');
    assert.equal(fs.existsSync(lockFile), false, 'fsync 完成前不能发布');
    assert.ok(tempFile);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, tempFile), 'utf8')).pid, process.pid);
    return realFsync.call(fs, fd);
  });
  const close = t.mock.method(fs, 'closeSync', fd => {
    if (!events.includes('link')) {
      events.push('close');
      assert.equal(fs.existsSync(lockFile), false, 'close 完成前不能发布');
    }
    return realClose.call(fs, fd);
  });
  const link = t.mock.method(fs, 'linkSync', (source, target) => {
    events.push('link');
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(events, ['write', 'fsync', 'close', 'link']);
    return realLink.call(fs, source, target);
  });

  let handle;
  try {
    handle = acquireInstanceLock({ lockFile });
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, handle.owner.token);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  } finally {
    handle?.release();
    write.mock.restore();
    fsync.mock.restore();
    close.mock.restore();
    link.mock.restore();
  }
});

test('暂停的慢写入不占最终锁，发布冲突时保留竞争者 token 并清理临时文件', { timeout: 15_000 }, async t => {
  const lockFile = lockPath(t);
  const dir = path.dirname(lockFile);
  const continueFile = path.join(dir, 'continue');
  const moduleUrl = new URL('./instanceLock.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { acquireInstanceLock } from ${JSON.stringify(moduleUrl)};
    const realWrite = fs.writeFileSync;
    let paused = false;
    fs.writeFileSync = (file, data, ...args) => {
      if (!paused && typeof file === 'number') {
        paused = true;
        const text = String(data);
        const middle = Math.floor(text.length / 2);
        realWrite.call(fs, file, text.slice(0, middle), ...args);
        process.send({ type: 'paused' });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(process.env.TEST_CONTINUE)) Atomics.wait(sleeper, 0, 0, 10);
        realWrite.call(fs, file, text.slice(middle), ...args);
        return;
      }
      return realWrite.call(fs, file, data, ...args);
    };
    try {
      acquireInstanceLock({ lockFile: process.env.TEST_LOCK });
    } catch (error) {
      if (error.code === 'WEB_CONSOLE_INSTANCE_LOCKED') process.exitCode = 23;
      else { console.error(error); process.exitCode = 1; }
    }
  `], {
    env: { ...process.env, TEST_LOCK: lockFile, TEST_CONTINUE: continueFile },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });

  const [paused] = await once(child, 'message');
  assert.equal(paused.type, 'paused');
  assert.equal(fs.existsSync(lockFile), false, '暂停写 owner 的实例不能阻塞最终锁');
  const pending = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
  assert.equal(pending.length, 1);
  assert.ok(fs.readFileSync(path.join(dir, pending[0]), 'utf8').length > 0);
  assert.throws(() => JSON.parse(fs.readFileSync(path.join(dir, pending[0]), 'utf8')));

  let ours;
  try {
    ours = acquireInstanceLock({ lockFile });
    const exit = once(child, 'exit');
    fs.writeFileSync(continueFile, 'continue');
    const [code] = await exit;
    assert.equal(code, 23, '慢写入恢复后必须在 link 发布冲突中失败');
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, ours.owner.token);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  } finally {
    ours?.release();
  }
});

test('临时 owner 写入、fsync、close 或 link 失败时均清理且不发布锁', t => {
  for (const failure of ['write', 'fsync', 'close', 'link']) {
    const lockFile = lockPath(t);
    const dir = path.dirname(lockFile);
    const originalWrite = fs.writeFileSync;
    const originalFsync = fs.fsyncSync;
    const originalClose = fs.closeSync;
    const originalLink = fs.linkSync;
    const fail = () => {
      const error = new Error(`${failure} failed`);
      error.code = 'EIO';
      throw error;
    };
    let mock;
    if (failure === 'write') {
      mock = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
        if (typeof file === 'number') fail();
        return originalWrite.call(fs, file, ...args);
      });
    } else if (failure === 'fsync') {
      mock = t.mock.method(fs, 'fsyncSync', fail);
    } else if (failure === 'close') {
      mock = t.mock.method(fs, 'closeSync', fd => {
        originalClose.call(fs, fd);
        fail();
      });
    } else {
      mock = t.mock.method(fs, 'linkSync', (source, target) => {
        if (path.resolve(String(target)) === path.resolve(lockFile)) fail();
        return originalLink.call(fs, source, target);
      });
    }
    try {
      const error = captureError(() => acquireInstanceLock({ lockFile }));
      assert.equal(error.code, 'EIO', failure);
      assert.equal(fs.existsSync(lockFile), false, failure);
      assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), [], failure);
      assert.equal(isInstanceLockHeld(lockFile), false, failure);
    } finally {
      mock.mock.restore();
    }
  }
});

test('Linux /proc 的 Z/X 状态视为已退出，新鲜锁也可立即回收', t => {
  let state = 'Z';
  mockLinuxProcess(t, () => procStat(process.pid, state, '3333'));
  t.mock.method(process, 'kill', () => {
    const error = new Error('operation not permitted');
    error.code = 'EPERM';
    throw error;
  });
  for (state of ['Z', 'X']) {
    const lockFile = lockPath(t);
    writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname() });
    fs.utimesSync(lockFile, new Date(), new Date());
    const lock = acquireInstanceLock({ lockFile, staleMs: 90_000 });
    t.after(lock.release);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, lock.owner.token, state);
    lock.release();
  }
});

test('旧锁缺少 creation/ticks 时按陈旧宽限期回收，新鲜旧锁仍保留', t => {
  mockLinuxProcess(t);
  const lockFile = lockPath(t);
  writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname() });
  fs.utimesSync(lockFile, new Date(), new Date());
  assert.throws(() => acquireInstanceLock({ lockFile, staleMs: 1000 }), isLocked);

  writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname() });
  const lock = acquireInstanceLock({ lockFile, staleMs: 1000 });
  t.after(lock.release);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, lock.owner.token);
});

test('Windows 锁持久化进程创建时间并识别 PID 复用，无身份旧锁也会老化', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const exec = t.mock.method(childProcess, 'execFileSync', (command, args) => {
    assert.equal(command, 'powershell.exe');
    assert.match(String(args?.join(' ') || ''), /Get-Process/);
    return '133000000000000000\r\n';
  });
  syncBuiltinESMExports();
  t.after(() => {
    exec.mock.restore();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });

  const lockFile = lockPath(t);
  writeOldLock(lockFile, {
    pid: process.pid,
    hostname: os.hostname(),
    processCreationTime: '122000000000000000',
  });
  fs.utimesSync(lockFile, new Date(), new Date());
  const lock = acquireInstanceLock({ lockFile, staleMs: 90_000 });
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).processCreationTime, '133000000000000000');
  lock.release();

  writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname() });
  const legacy = acquireInstanceLock({ lockFile, staleMs: 1000 });
  t.after(legacy.release);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, legacy.owner.token);
});

test('心跳发现锁令牌丢失后关闭 fd、移除 activeLocks、调用 onLost 并明确告警', async t => {
  const lockFile = lockPath(t);
  const warnings = [];
  const lost = [];
  const handle = acquireInstanceLock({
    lockFile,
    heartbeatMs: 1000,
    logger: { warn: message => warnings.push(String(message)) },
    onLost: reason => lost.push(reason),
  });
  const replacement = { ...handle.owner, token: 'replacement-token', heartbeatAt: new Date().toISOString() };
  fs.writeFileSync(lockFile, JSON.stringify(replacement));
  const realClose = fs.closeSync;
  let closeCalls = 0;
  const close = t.mock.method(fs, 'closeSync', fd => {
    closeCalls += 1;
    return realClose.call(fs, fd);
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(isInstanceLockHeld(lockFile), false);
    assert.ok(closeCalls >= 2, '一次 inspect 关闭加一次持有 fd 关闭');
    assert.equal(lost.length, 1);
    assert.match(lost[0], /心跳复查/);
    assert.ok(warnings.some(message => /令牌.*丢失|丢失.*令牌/.test(message)), warnings.join('\n'));
    assert.doesNotThrow(() => handle.release());
    assert.equal(lost.length, 1, '显式 release 不得重复触发 onLost');
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, replacement.token);
  } finally {
    close.mock.restore();
    handle.release();
  }
});

test('硬链接不可用时使用 EXCL 写入降级，降级 fsync 失败不阻止持锁', t => {
  const lockFile = lockPath(t);
  const realLink = fs.linkSync;
  const realFsync = fs.fsyncSync;
  let fsyncCalls = 0;
  const link = t.mock.method(fs, 'linkSync', (source, target) => {
    if (path.resolve(String(target)) === path.resolve(lockFile)) {
      const error = new Error('hard links are not supported');
      error.code = 'EPERM';
      throw error;
    }
    return realLink.call(fs, source, target);
  });
  const fsync = t.mock.method(fs, 'fsyncSync', fd => {
    fsyncCalls += 1;
    if (fsyncCalls === 2) {
      const error = new Error('best-effort fsync failed');
      error.code = 'EIO';
      throw error;
    }
    return realFsync.call(fs, fd);
  });
  let handle;
  try {
    handle = acquireInstanceLock({ lockFile, logger: {} });
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, handle.owner.token);
    assert.ok(fsyncCalls >= 2);
    assert.deepEqual(fs.readdirSync(path.dirname(lockFile)).filter(name => name.endsWith('.tmp')), []);
  } finally {
    handle?.release();
    fsync.mock.restore();
    link.mock.restore();
  }
});

test('EXCL 降级遇到竞争者时保留竞争者锁并清理临时文件', t => {
  const lockFile = lockPath(t);
  const realLink = fs.linkSync;
  const realOpen = fs.openSync;
  const competitor = {
    pid: process.pid,
    hostname: os.hostname(),
    token: 'excl-competitor',
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  };
  const link = t.mock.method(fs, 'linkSync', (source, target) => {
    if (path.resolve(String(target)) === path.resolve(lockFile)) {
      const error = new Error('hard links are not supported');
      error.code = 'EPERM';
      throw error;
    }
    return realLink.call(fs, source, target);
  });
  const open = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (path.resolve(String(file)) === path.resolve(lockFile) && flags === 'wx') {
      fs.writeFileSync(lockFile, JSON.stringify(competitor));
    }
    return realOpen.call(fs, file, flags, ...args);
  });
  try {
    assert.throws(() => acquireInstanceLock({ lockFile }), isLocked);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, competitor.token);
    assert.deepEqual(fs.readdirSync(path.dirname(lockFile)).filter(name => name.endsWith('.tmp')), []);
    assert.equal(isInstanceLockHeld(lockFile), false);
  } finally {
    open.mock.restore();
    link.mock.restore();
  }
});

test('启动清理确认失效的旧临时 owner，保留活跃或新鲜半写临时文件', t => {
  const lockFile = lockPath(t);
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  const deadTemp = `${lockFile}.${exited.pid}.11111111-1111-4111-8111-111111111111.tmp`;
  const liveTemp = `${lockFile}.${process.pid}.22222222-2222-4222-8222-222222222222.tmp`;
  const stalePartialTemp = `${lockFile}.${process.pid}.33333333-3333-4333-8333-333333333333.tmp`;
  const freshPartialTemp = `${lockFile}.${process.pid}.44444444-4444-4444-8444-444444444444.tmp`;
  fs.writeFileSync(deadTemp, JSON.stringify({
    pid: exited.pid,
    hostname: os.hostname(),
    token: 'dead-temp-owner',
    heartbeatAt: new Date().toISOString(),
  }));
  fs.writeFileSync(liveTemp, JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    token: 'live-temp-owner',
    heartbeatAt: staleAt.toISOString(),
  }));
  fs.writeFileSync(stalePartialTemp, '{"pid":');
  fs.writeFileSync(freshPartialTemp, '{"pid":');
  fs.utimesSync(liveTemp, staleAt, staleAt);
  fs.utimesSync(stalePartialTemp, staleAt, staleAt);
  const freshUntil = new Date(Date.now() + 60_000);
  fs.utimesSync(freshPartialTemp, freshUntil, freshUntil);
  // Windows 上 kill(pid, 0)/PowerShell 对刚退出 PID 的结果可能不稳定；显式模拟
  // ESRCH，确保该测试只验证临时文件清理策略而不依赖 PID 分配时序。
  const originalKill = process.kill;
  const kill = t.mock.method(process, 'kill', (pid, signal = 0) => {
    if (pid === exited.pid && signal === 0) {
      const error = new Error('process exited');
      error.code = 'ESRCH';
      throw error;
    }
    return originalKill.call(process, pid, signal);
  });
  t.after(() => kill.mock.restore());

  const lock = acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 });
  t.after(lock.release);
  assert.equal(fs.existsSync(deadTemp), false);
  assert.equal(fs.existsSync(stalePartialTemp), false);
  assert.equal(fs.existsSync(liveTemp), true);
  assert.equal(fs.existsSync(freshPartialTemp), true);
  assert.deepEqual(
    fs.readdirSync(path.dirname(lockFile)).filter(name => name.endsWith('.tmp')).sort(),
    [path.basename(liveTemp), path.basename(freshPartialTemp)].sort(),
  );
});

test('reclaim 在发布新锁前保持 mutation guard，竞争者不能插入', t => {
  const lockFile = lockPath(t);
  const reclaimDir = `${lockFile}.reclaim`;
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 });
  assert.equal(exited.status, 0, exited.error?.message);
  writeOldLock(lockFile, { pid: exited.pid, hostname: os.hostname() });

  const realRemove = fs.rmSync;
  let injected = false;
  let competitor = null;
  let competitorError = null;
  const remove = t.mock.method(fs, 'rmSync', (target, ...args) => {
    const result = realRemove.call(fs, target, ...args);
    if (!injected && path.resolve(String(target)) === path.resolve(reclaimDir)) {
      injected = true;
      try {
        competitor = acquireInstanceLock({ lockFile });
      } catch (error) {
        competitorError = error;
      }
    }
    return result;
  });

  let ours = null;
  try {
    ours = acquireInstanceLock({ lockFile });
    assert.equal(injected, true);
    assert.equal(isLocked(competitorError), true, 'guard 释放前竞争者必须被锁定');
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, ours.owner.token);
  } finally {
    competitor?.release();
    ours?.release();
    remove.mock.restore();
  }
});

test('release 尊重活跃 mutation guard，不删除等待回收的锁', t => {
  const lockFile = lockPath(t);
  const reclaimDir = `${lockFile}.reclaim`;
  const handle = acquireInstanceLock({ lockFile });
  fs.mkdirSync(reclaimDir);
  fs.writeFileSync(path.join(reclaimDir, 'owner.json'), JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    token: 'active-reclaimer',
    createdAt: new Date().toISOString(),
  }));
  t.after(() => {
    fs.rmSync(reclaimDir, { recursive: true, force: true });
    fs.rmSync(lockFile, { force: true });
  });

  handle.release();
  assert.equal(isInstanceLockHeld(lockFile), false);
  assert.equal(fs.existsSync(lockFile), true, '活跃回收者正在检查时 release 不得抢先 unlink');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, handle.owner.token);
});

test('release 在活跃 guard 下写入 releasedAt，并可被同一进程重新获取', t => {
  const lockFile = lockPath(t);
  const reclaimDir = `${lockFile}.reclaim`;
  const first = acquireInstanceLock({ lockFile });
  fs.mkdirSync(reclaimDir);
  fs.writeFileSync(path.join(reclaimDir, 'owner.json'), JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    token: 'active-reclaimer',
    createdAt: new Date().toISOString(),
  }));

  first.release();
  assert.equal(isInstanceLockHeld(lockFile), false);
  const released = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(released.token, first.owner.token);
  assert.equal(Number.isFinite(Date.parse(released.releasedAt)), true, '必须记录可解析的释放时间');
  fs.rmSync(reclaimDir, { recursive: true, force: true });

  const second = acquireInstanceLock({ lockFile });
  t.after(second.release);
  assert.notEqual(second.owner.token, first.owner.token);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, second.owner.token);
});

test('心跳瞬时读取失败不会误触发失锁', async t => {
  const lockFile = lockPath(t);
  const lost = [];
  const handle = acquireInstanceLock({
    lockFile,
    heartbeatMs: 1000,
    logger: { warn() {} },
    onLost: reason => lost.push(reason),
  });
  let failures = 1;
  const realLstat = fs.lstatSync;
  const lstat = t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (failures > 0 && path.resolve(String(target)) === path.resolve(lockFile)) {
      failures -= 1;
      const error = new Error('resource temporarily unavailable');
      error.code = 'EACCES';
      throw error;
    }
    return realLstat.call(fs, target, ...args);
  });
  t.after(() => {
    lstat.mock.restore();
    handle.release();
  });

  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(failures, 0, '应实际触发一次读取失败');
  assert.equal(isInstanceLockHeld(lockFile), true);
  assert.equal(lost.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, handle.owner.token);
});

test('心跳连续三次无法读取锁文件后才失锁', async t => {
  const lockFile = lockPath(t);
  const lost = [];
  const handle = acquireInstanceLock({
    lockFile,
    heartbeatMs: 1000,
    logger: { warn() {} },
    onLost: reason => lost.push(reason),
  });
  const realLstat = fs.lstatSync;
  const lstat = t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (path.resolve(String(target)) === path.resolve(lockFile)) {
      const error = new Error('resource temporarily unavailable');
      error.code = 'EACCES';
      throw error;
    }
    return realLstat.call(fs, target, ...args);
  });
  t.after(() => lstat.mock.restore());

  await new Promise(resolve => setTimeout(resolve, 4200));
  assert.equal(isInstanceLockHeld(lockFile), false);
  assert.equal(lost.length, 1);
  assert.match(lost[0], /连续无法读取/);
  assert.doesNotThrow(() => handle.release());
  const released = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(Number.isFinite(Date.parse(released.releasedAt)), true, '失锁也必须写入释放标记');

  // 恢复文件可读后，同一进程必须能重新获取锁，不能被自己的存活 PID 永久挡住。
  lstat.mock.restore();
  const reacquired = acquireInstanceLock({ lockFile, heartbeatMs: 1000, logger: { warn() {} } });
  assert.notEqual(reacquired.owner.token, handle.owner.token);
  reacquired.release();
});

test('EXCL 降级半写最终锁期间由 guard 保护，暂停后不能被回收', { timeout: 15_000 }, async t => {
  const lockFile = lockPath(t);
  const dir = path.dirname(lockFile);
  const continueFile = path.join(dir, 'continue-excl');
  const releaseFile = path.join(dir, 'release-excl');
  const moduleUrl = new URL('./instanceLock.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { acquireInstanceLock } from ${JSON.stringify(moduleUrl)};
    const lockFile = process.env.TEST_LOCK;
    const realLink = fs.linkSync;
    const realOpen = fs.openSync;
    const realWrite = fs.writeFileSync;
    let finalFd;
    let paused = false;
    fs.linkSync = (source, target) => {
      if (String(target) === lockFile) {
        const error = new Error('hard links disabled');
        error.code = 'EPERM';
        throw error;
      }
      return realLink.call(fs, source, target);
    };
    fs.openSync = (file, flags, ...args) => {
      const fd = realOpen.call(fs, file, flags, ...args);
      if (String(file) === lockFile && flags === 'wx') finalFd = fd;
      return fd;
    };
    fs.writeFileSync = (file, data, ...args) => {
      if (file === finalFd && !paused) {
        paused = true;
        const text = String(data);
        const middle = Math.floor(text.length / 2);
        realWrite.call(fs, file, text.slice(0, middle), ...args);
        process.send({ type: 'partial' });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(process.env.TEST_CONTINUE)) Atomics.wait(sleeper, 0, 0, 10);
        realWrite.call(fs, file, text.slice(middle), ...args);
        return;
      }
      return realWrite.call(fs, file, data, ...args);
    };
    try {
      const handle = acquireInstanceLock({ lockFile });
      process.send({ type: 'acquired', token: handle.owner.token });
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(process.env.TEST_RELEASE)) Atomics.wait(sleeper, 0, 0, 10);
      handle.release();
    } catch (error) {
      console.error(error);
      process.exitCode = error.code === 'WEB_CONSOLE_INSTANCE_LOCKED' ? 23 : 1;
    }
  `], {
    env: { ...process.env, TEST_LOCK: lockFile, TEST_CONTINUE: continueFile, TEST_RELEASE: releaseFile },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });

  const [paused] = await once(child, 'message');
  assert.equal(paused.type, 'partial');
  assert.equal(fs.existsSync(`${lockFile}.reclaim`), true, 'EXCL 最终文件写入时必须持有 guard');
  assert.throws(() => JSON.parse(fs.readFileSync(lockFile, 'utf8')));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, old, old);

  let parentError = null;
  let parentLock = null;
  try {
    parentLock = acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 });
  } catch (error) {
    parentError = error;
  }
  const exit = once(child, 'exit');
  fs.writeFileSync(releaseFile, 'release');
  fs.writeFileSync(continueFile, 'continue');
  const [code] = await exit;
  parentLock?.release();

  assert.equal(isLocked(parentError), true, '半写最终锁在 guard 内不能被其他实例回收');
  assert.equal(parentLock, null);
  assert.equal(code, 0, child.stderr.read()?.toString() || '');
  assert.equal(fs.existsSync(lockFile), false);
  assert.equal(fs.existsSync(`${lockFile}.reclaim`), false);
});

test('工作台失锁后拒绝新实例并触发失锁接线', { timeout: 10_000 }, async t => {
  const { acquireWorkbenchOwnership, getOrCreateWorkbenchConsole, getWorkbenchConsoleInstance, stopHttpWorkbenchConsole }
    = await import('./workbenchSingleton.js');
  const dir = lockPath(t);
  const sessionStorePath = path.join(path.dirname(dir), 'agent-workbench-sessions.json');
  let notify;
  const lost = new Promise(resolve => { notify = resolve; });
  const options = {
    sessionStorePath,
    zcodeStateRoot: path.join(path.dirname(dir), 'zcode'),
    instanceLockHeartbeatMs: 1000,
    logger: { info() {}, warn() {}, error() {} },
    onLockLost: notify,
  };
  // Simulate a backup/headless owner creating the lease before HTTP attaches;
  // the later HTTP ownership must still wire its lock-loss callback.
  const release = acquireWorkbenchOwnership({ ...options, onLockLost: undefined });
  t.after(async () => {
    await stopHttpWorkbenchConsole(options);
    release();
  });
  getOrCreateWorkbenchConsole({ ...options, httpOnly: true });
  const lockFile = path.join(path.dirname(sessionStorePath), 'web-console.lock');
  const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  fs.writeFileSync(lockFile, JSON.stringify({ ...owner, token: 'workbench-replacement' }));

  const reason = await lost;
  assert.match(reason, /心跳复查/);
  assert.throws(
    () => getOrCreateWorkbenchConsole({ ...options, httpOnly: true }),
    error => error.code === 'AGENT_WORKBENCH_STOPPING' || error.code === 'WEB_CONSOLE_INSTANCE_LOCK_LOST',
  );
  await stopHttpWorkbenchConsole(options);
  assert.equal(getWorkbenchConsoleInstance(options), null);
});
