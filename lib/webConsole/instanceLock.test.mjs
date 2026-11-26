import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireInstanceLock, isInstanceLockHeld } from './instanceLock.js';

const isLocked = error => error.code === 'WEB_CONSOLE_INSTANCE_LOCKED';
const staleAt = new Date(Date.now() - 60_000);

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

test('存活 PID、EPERM 与其他主机锁即使陈旧也保留', t => {
  const lockFile = lockPath(t);
  writeOldLock(lockFile, { pid: process.pid, hostname: os.hostname() });
  fs.utimesSync(lockFile, new Date(), new Date());
  assert.throws(() => acquireInstanceLock({ lockFile, staleMs: 1000 }), isLocked);
  writeOldLock(lockFile, { pid: process.pid, hostname: `${os.hostname()}.remote` });
  fs.utimesSync(lockFile, new Date(), new Date());
  assert.throws(() => acquireInstanceLock({ lockFile, staleMs: 1000 }), isLocked);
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
});

test('空/半写锁：新鲜时保留，超过回收宽限期后可以安全接管', t => {
  const lockFile = lockPath(t);
  fs.writeFileSync(lockFile, '');
  fs.utimesSync(lockFile, new Date(), new Date());
  assert.throws(() => acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 }), isLocked);
  fs.writeFileSync(lockFile, '{"pid": 1, "hostn');
  fs.utimesSync(lockFile, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));
  const lock = acquireInstanceLock({ lockFile, reclaimGraceMs: 1000 });
  t.after(lock.release);
  assert.equal(JSON.parse(fs.readFileSync(lockFile)).token, lock.owner.token);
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
