import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import iconv from 'iconv-lite';
import { createTerminalRoutes } from './terminalRoutes.js';
import { createWebConsoleAuth } from './webConsoleAuth.js';
import { createWebConsoleHandler } from './webConsoleRoutes.js';

const password = 'test-console-token';
const encoding = process.platform === 'win32' ? 'gbk' : 'utf8';

function createTerminalFixture(t, dir = process.cwd(), options = {}) {
  const config = { authToken: password, readOnly: false };
  const children = [];
  const sendJson = (res, payload, status = 200) => Object.assign(res, { payload, status });
  const routes = createTerminalRoutes({
    sendJson,
    getHttpErrorStatus: (_error, fallback) => fallback,
    parseRequestBody: async req => req.body,
    getWebConsoleConfig: () => config,
    terminalCwd: dir,
    terminalAuditFile: null,
    spawnTerminalShell(_command, _args, { cwd }) {
      const child = new EventEmitter();
      Object.assign(child, { cwd, stopped: 0, writes: [], stdout: new PassThrough(), stderr: new PassThrough() });
      child.stdin = new Writable({
        write(chunk, _encoding, done) {
          const text = iconv.decode(chunk, encoding);
          child.writes.push(text);
          const sentinel = text.match(/__TS_[0-9a-f]+__/);
          if (sentinel && !child.hold) {
            const marker = sentinel[0];
            child.stdout.write(iconv.encode(`${child.output || ''}${marker.slice(0, 6)}`, encoding));
            child.stdout.write(iconv.encode(`${marker.slice(6)} 0\n`, encoding));
            if (child.diagnostic) child.stderr.write(iconv.encode(child.diagnostic, encoding));
            child.stdout.write(iconv.encode(`${child.cwd}\n${marker}_END\n`, encoding));
          }
          done();
        },
      });
      children.push(child);
      return child;
    },
    async stopTerminalShell(child) { child.stopped++; },
    ...options,
  });
  t.after(routes.closeTerminalSessions);

  async function call(name, { method = 'POST', body, token, cookie } = {}) {
    const res = {};
    const req = { method, headers: { 'x-terminal-session': token, cookie }, body };
    assert.equal(await routes.handle(req, res, { pathname: `/api/terminal/${name}` }), true);
    return res;
  }

  async function unlock(cookie) {
    const res = await call('unlock', { cookie, body: { password } });
    assert.equal(res.status, 200);
    return res.payload.data.token;
  }
  return { routes, config, children, call, unlock };
}

test('completion reads the shell cwd natively, preserves path prefixes and stays within the terminal root', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-routes-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'Root');
  const workspace = path.join(root, 'Scope');
  const outside = path.join(temp, 'Sibling');
  await fs.mkdir(path.join(workspace, 'Docs'), { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'Sample.txt'), 'fixture');
  await fs.writeFile(path.join(workspace, 'Docs', 'ReadMe.txt'), 'fixture');
  await fs.symlink(outside, path.join(workspace, 'Outside'), 'junction');
  const { children, call, unlock } = createTerminalFixture(t, root);
  const token = await unlock();
  const child = children[0];
  child.cwd = workspace;
  child.output = 'sample output\n';
  child.diagnostic = 'sample diagnostic\n';
  const exec = await call('exec', { token, body: { command: 'cd Scope' } });
  assert.equal(exec.status, 200);
  assert.equal(exec.payload.data.output, 'sample output\nsample diagnostic');
  assert.equal((await call('status', { token, method: 'GET' })).payload.cwd, workspace);
  const previousWrites = child.writes.length;
  const complete = input => call('complete', { token, body: { input } });
  assert.deepEqual((await complete('type Docs/Re')).payload.data, { candidates: ['Docs/ReadMe.txt'], lastToken: 'Docs/Re' });
  assert.deepEqual((await complete('type Outside/Sa')).payload.data.candidates, []);
  assert.deepEqual((await complete(`type ${outside.replaceAll('\\', '/')}/Sa`)).payload.data.candidates, []);
  assert.equal(child.writes.length, previousWrites);
});

test('read-only transition releases the shell and rejects pending completion before filesystem access', async t => {
  let release;
  const bodyReady = new Promise(resolve => { release = resolve; });
  const fixture = createTerminalFixture(t, process.cwd(), {
    parseRequestBody: async req => req.body?.input ? bodyReady : req.body,
  });
  const { call, config, children, unlock } = fixture;
  const token = await unlock();
  const child = children[0];
  const before = child.writes.length;
  const pending = call('complete', { token, body: { input: 'type test' } });
  config.readOnly = true;
  release({ input: 'type test' });
  assert.equal((await pending).status, 403);
  assert.equal(child.stopped, 1);
  assert.equal(child.writes.length, before);
  assert.equal((await call('exec', { token, body: { command: 'pwd' } })).status, 403);
  assert.equal((await call('unlock', { body: { password } })).status, 403);
  assert.equal((await call('lock', { token })).status, 200);
  assert.equal((await call('status', { token, method: 'GET' })).payload.unlocked, false);
});

test('terminal unlock failures rate limit before another password comparison', async t => {
  const { call } = createTerminalFixture(t, process.cwd());
  for (let index = 0; index < 5; index += 1) {
    const failed = await call('unlock', { body: { password: `wrong-${index}` } });
    assert.equal(failed.status, 403);
  }
  const blocked = await call('unlock', { body: { password } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.payload.code, 'TERMINAL_UNLOCK_RATE_LIMITED');
  assert.ok(Number(blocked.payload.retryAfterSeconds) > 0);
  assert.equal(blocked.payload.data, undefined);
});

test('idle terminal expiry and shutdown release children and settle a pending command', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { call, children, unlock, routes } = createTerminalFixture(t, process.cwd(), { terminalSessionTtlMs: 100 });
  await unlock();
  t.mock.timers.tick(100);
  assert.equal(children[0].stopped, 1);
  const token = await unlock();
  const child = children[1];
  child.hold = true;
  const pending = call('exec', { token, body: { command: 'pwd' } });
  await Promise.resolve();
  assert.equal(child.writes.length, 3);
  await routes.closeTerminalSessions();
  assert.equal(child.stopped, 1);
  assert.equal((await pending).payload.code, 'TERMINAL_LOCKED');
  assert.equal((await call('unlock', { body: { password } })).payload.code, 'TERMINAL_LOCKED');
});

test('startup timeout and child exit discard terminal sessions and permit a fresh unlock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let holdStartup = true;
  const children = [];
  const { call, unlock } = createTerminalFixture(t, process.cwd(), {
    spawnTerminalShell(_command, _args, { cwd }) {
      const child = new EventEmitter();
      Object.assign(child, { stopped: 0, stdout: new PassThrough(), stderr: new PassThrough() });
      child.stdin = new Writable({
        write(chunk, _encoding, done) {
          if (!holdStartup) {
            const [marker] = iconv.decode(chunk, encoding).match(/__TS_[0-9a-f]+__/);
            child.stdout.write(iconv.encode(`${marker} 0\n${cwd}\n${marker}_END\n`, encoding));
          }
          done();
        },
      });
      children.push(child);
      return child;
    },
  });
  const opening = call('unlock', { body: { password } });
  await Promise.resolve();
  assert.equal(children.length, 1);
  t.mock.timers.tick(15_000);
  assert.equal((await opening).status, 500);
  assert.equal(children[0].stopped, 1);
  holdStartup = false;
  const token = await unlock();
  children[1].emit('exit');
  assert.equal(children[1].stopped, 1);
  assert.equal((await call('status', { token, method: 'GET' })).payload.unlocked, false);
});

test('authenticated terminal shell is released on logout and cannot be reused by another login', async t => {
  const auth = createWebConsoleAuth({
    crypto,
    getWebConsoleConfig: () => ({ authToken: password }),
    parseRequestBody: async () => ({ token: password }),
  });
  const { headers } = await auth.loginWebConsole({ headers: {} });
  const cookie = headers['Set-Cookie'].split(';')[0];
  const other = (await auth.loginWebConsole({ headers: {} })).headers['Set-Cookie'].split(';')[0];
  const { children, call, unlock } = createTerminalFixture(t, process.cwd(), { webConsoleAuth: auth });
  const token = await unlock(cookie);
  assert.equal((await call('status', { token, cookie: other, method: 'GET' })).payload.unlocked, false);
  auth.revokeWebConsoleSession({ headers: { cookie } });
  assert.equal(children[0].stopped, 1);
  assert.equal((await call('status', { token, cookie, method: 'GET' })).payload.unlocked, false);
});

test('console handler guards its Agent event subscription and revokes it on logout', async () => {
  const readBody = async () => ({ token: password });
  const sendJson = (res, payload, status = 200) => Object.assign(res, { payload, status });
  const auth = createWebConsoleAuth({ crypto, sendJson, parseRequestBody: readBody, getWebConsoleConfig: () => ({ authToken: password }) });
  const handler = createWebConsoleHandler({
    ...auth,
    webConsoleAuth: auth,
    sendJson,
    subscribeAgentWorkbenchEvents(_req, res) { res.write('ready'); },
  });
  const { headers, payload } = await auth.loginWebConsole({ headers: {} });
  const cookie = headers['Set-Cookie'].split(';')[0];
  const res = new EventEmitter();
  res.write = chunk => { res.chunk = chunk; };
  res.end = () => { res.writableEnded = true; res.emit('finish'); };
  const req = { method: 'GET', url: '/api/agent-workbench/events', headers: { cookie } };
  await handler(req, res);
  assert.equal(res.chunk, 'ready');
  const logout = {};
  await handler({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { cookie, host: 'localhost', origin: 'http://localhost', 'x-crystelf-csrf': payload.csrfToken },
  }, logout);
  assert.equal(logout.status, 200);
  assert.equal(res.writableEnded, true);
  const reconnect = {};
  await handler(req, reconnect);
  assert.equal(reconnect.status, 401);
  await handler.closeTerminalSessions();
});
