import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { reapOrphanOpenCodeServers } from './orphanReaper.js';

test('orphan recheck skips reused PIDs and changed commands', t => {
  const pluginRoot = '/fixture/plugin with spaces';
  const executable = `${pluginRoot}/node_modules/opencode-ai/bin/opencode`;
  const pids = [501, 502, 503, 504];
  const processes = new Map(pids.map(pid => [pid, { startedAt: 100, command: `${executable}\0serve\0` }]));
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
    const [, pid, kind] = file.match(/^\/proc\/(\d+)\/(stat|cmdline)$/);
    const record = processes.get(Number(pid));
    if (!record) throw new Error('process has exited');
    if (kind === 'cmdline') return record.command;
    return `${pid} (command (alias)) S 1 ${'0 '.repeat(17)}${record.startedAt} 0`;
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    assert.equal(ms, 5000);
    recheck = callback;
    return { unref() {} };
  });

  assert.deepEqual(reapOrphanOpenCodeServers({ pluginRoot, logger: {} }), { scanned: true, killed: pids });
  processes.get(501).startedAt = 900;
  processes.get(502).command = '/fixture/other\0serve\0';
  processes.delete(503);
  recheck();
  assert.deepEqual(signals, [...pids.map(pid => [pid, 'SIGTERM']), [504, 'SIGKILL']]);
});
