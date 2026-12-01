import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWebConsoleLoginTicket } from './loginTicketStore.js';
import { createWebConsoleAuth } from './webConsoleAuth.js';
import { createWebConsoleHandler } from './webConsoleRoutes.js';
import { createRouteUtils } from './routeUtils.js';
import { buildWebConsoleConfig } from './webConsoleConfig.js';
import { createSessionRevocationStore } from './sessionRevocationStore.js';

const ADMIN_TOKEN = 'admin-test-token';

function createAuth(configOverrides = {}, options = {}) {
  const config = {
    authToken: ADMIN_TOKEN,
    readOnly: false,
    ...configOverrides,
  };
  const auth = createWebConsoleAuth({
    crypto,
    getWebConsoleConfig: () => config,
    parseRequestBody: async req => req.body || {},
    ...options,
  });
  return { auth, config };
}

async function login(auth, token) {
  const req = {
    method: 'POST',
    headers: {
      host: '127.0.0.1:27891',
      origin: 'http://127.0.0.1:27891',
      cookie: '',
    },
    socket: { remoteAddress: '127.0.0.1' },
    body: { token },
  };
  const response = await auth.loginWebConsole(req);
  const cookie = String(response.headers['Set-Cookie'] || '').split(';')[0];
  return { response, cookie };
}

function requestWithCookie(cookie, method = 'GET') {
  return {
    method,
    headers: {
      host: '127.0.0.1:27891',
      cookie,
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function revocationFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-session-revocations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'revocations.json');
}

test('管理员口令登录后可读可写', async () => {
  const { auth } = createAuth();
  const { response, cookie } = await login(auth, ADMIN_TOKEN);

  assert.equal(response.payload.authorized, true);
  assert.equal(response.payload.readOnly, false);
  assert.equal(response.payload.canWrite, true);
  assert.equal(auth.parseWebConsoleSession(requestWithCookie(cookie)).authorized, true);
});

test('旧会话仅兼容管理员标记，拒绝访客及未知角色', () => {
  const { auth } = createAuth();
  const secret = crypto.createHash('sha256')
    .update(`crystelf-web-console|${process.cwd()}|${ADMIN_TOKEN}`)
    .digest();
  for (const [role, authorized] of [['admin', true], ['viewer', false], ['other', false]]) {
    const payload = Buffer.from(JSON.stringify({ v: 1, role, exp: Date.now() + 60000, csrf: 'test' })).toString('base64url');
    const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    const cookie = `crystelf_web_console_auth=${payload}.${signature}`;
    assert.equal(auth.parseWebConsoleSession(requestWithCookie(cookie)).authorized, authorized);
  }
});

test('错误口令无法登录', async () => {
  const { auth } = createAuth();
  await assert.rejects(
    () => login(auth, 'wrong-token'),
    error => error.statusCode === 401 && error.code === 'TOKEN_INVALID',
  );
});

test('登录回跳只允许站内相对路径，拒绝反斜杠/编码斜杠开放重定向', () => {
  const { auth } = createAuth();
  assert.equal(auth.normalizeWebConsoleRedirectPath('/agent-workbench.html?task=abc'), '/agent-workbench.html?task=abc');
  assert.equal(auth.normalizeWebConsoleRedirectPath('/agent-workbench.html?q=a%2Fb'), '/agent-workbench.html?q=a%2Fb');
  for (const value of [
    '//evil.example',
    '/\\evil.example',
    '/%5Cevil.example',
    '/%2F%2Fevil.example',
    '/ok\nLocation: https://evil.example',
    'https://evil.example',
    '',
    null,
  ]) {
    assert.equal(auth.normalizeWebConsoleRedirectPath(value), '/index.html', String(value));
  }
});

test('登录回跳对非 ASCII/空格做 Location 安全编码，保留路径与查询分隔符', () => {
  const { auth } = createAuth();
  // Location 头只接受 latin-1：中文与空格必须百分号编码，否则 res.writeHead 抛 ERR_INVALID_CHAR。
  assert.equal(
    auth.normalizeWebConsoleRedirectPath('/agent-workbench.html?task=中文 任务&q=a%2Fb'),
    '/agent-workbench.html?task=%E4%B8%AD%E6%96%87%20%E4%BB%BB%E5%8A%A1&q=a%2Fb',
  );
  assert.equal(auth.normalizeWebConsoleRedirectPath('/中文/路径.html'), '/%E4%B8%AD%E6%96%87/%E8%B7%AF%E5%BE%84.html');
  // 已有 %xx 不能二次编码成 %25xx。
  assert.equal(auth.normalizeWebConsoleRedirectPath('/a?x=%E4%B8%AD&y=1'), '/a?x=%E4%B8%AD&y=1');
  const encoded = auth.normalizeWebConsoleRedirectPath('/中文?x=空格 & y=1');
  assert.equal(/[^\x20-\x7e]/.test(encoded), false, '回跳路径只能是 latin-1 可见字符');
  assert.doesNotThrow(() => Buffer.from(encoded, 'latin1'));
});

test('全局只读模式拒绝修改请求但保留读取', async () => {
  const { auth, config } = createAuth({ readOnly: true });
  const { response, cookie } = await login(auth, ADMIN_TOKEN);
  const sent = [];
  const { rejectReadOnly } = createRouteUtils({
    getWebConsoleConfig: () => config,
    sendJson: (res, payload, statusCode = 200) => sent.push({ payload, statusCode }),
  });

  assert.equal(response.payload.readOnly, true);
  assert.equal(response.payload.canWrite, false);
  assert.equal(rejectReadOnly(requestWithCookie(cookie, 'GET'), {}), false);
  assert.equal(rejectReadOnly(requestWithCookie(cookie, 'HEAD'), {}), false);
  assert.equal(rejectReadOnly(requestWithCookie(cookie, 'POST'), {}), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].statusCode, 403);
});

test('concurrent password submissions keep a consistent counter and block window', async t => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  let release;
  const readBody = new Promise(resolve => { release = resolve; });
  const { auth } = createAuth({}, {
    loginWindowMs: 100,
    loginBlockMs: 1000,
    loginMaxFailures: 2,
    parseRequestBody: async req => { await readBody; return req.body; },
  });
  const pending = Promise.allSettled([
    login(auth, 'incorrect'), login(auth, 'incorrect'), login(auth, ADMIN_TOKEN),
  ]);
  release();
  const results = await pending;
  assert.deepEqual(results.map(result => result.reason?.code), ['TOKEN_INVALID', 'TOKEN_INVALID', 'LOGIN_RATE_LIMITED']);
  now += 250;
  let status = auth.buildLoginAttemptStatus(requestWithCookie(''));
  assert.equal(status.failures, 2);
  assert.equal(status.blocked, true);
  assert.equal(status.retryAfterSeconds, 1);
  now += 750;
  status = auth.buildLoginAttemptStatus(requestWithCookie(''));
  assert.equal(status.blocked, false);
  assert.equal(status.failures, 0);
  assert.equal((await login(auth, ADMIN_TOKEN)).response.payload.authorized, true);
});

test('a successful ticket login clears the password failure counter', async () => {
  const { auth } = createAuth({}, { loginMaxFailures: 1 });
  await assert.rejects(login(auth, 'incorrect'), { code: 'TOKEN_INVALID' });
  const req = requestWithCookie('');
  const { ticket } = createWebConsoleLoginTicket();
  assert.equal(auth.buildLoginAttemptStatus(req).blocked, true);
  const { payload } = await auth.loginWebConsoleWithTicket(req, ticket);
  assert.equal(payload.authorized, true);
  assert.equal(payload.loginAttempts.blocked, false);
  assert.equal(payload.loginAttempts.failures, 0);
});

test('登录失败计数只按 socket 地址，轮换所有转发头不能绕过封禁', async () => {
  const { auth } = createAuth({}, { loginMaxFailures: 3, loginBlockMs: 60_000 });
  const request = forwarded => ({
    method: 'POST',
    headers: { host: '127.0.0.1:27891', ...forwarded },
    socket: { remoteAddress: '127.0.0.1' },
    body: { token: 'incorrect' },
  });
  const variants = [
    { 'x-forwarded-for': '198.51.100.10' },
    { 'x-forwarded-for': '198.51.100.11', 'x-real-ip': '198.51.100.12' },
    { forwarded: 'for=198.51.100.13;proto=https', 'cf-connecting-ip': '198.51.100.14' },
  ];
  for (const headers of variants) {
    await assert.rejects(() => auth.loginWebConsole(request(headers)), { code: 'TOKEN_INVALID' });
  }
  const status = auth.buildLoginAttemptStatus(request({ 'x-forwarded-for': '203.0.113.99' }));
  assert.equal(status.clientIp, '127.0.0.1');
  assert.equal(status.failures, 3);
  assert.equal(status.blocked, true);
  await assert.rejects(
    () => auth.loginWebConsole({ ...request({ 'x-forwarded-for': '203.0.113.100' }), body: { token: ADMIN_TOKEN } }),
    error => error.statusCode === 429 && error.code === 'LOGIN_RATE_LIMITED',
  );

  const otherSocket = auth.buildLoginAttemptStatus({
    ...request({ 'x-forwarded-for': '198.51.100.10' }),
    socket: { remoteAddress: '127.0.0.2' },
  });
  assert.equal(otherSocket.clientIp, '127.0.0.2');
  assert.equal(otherSocket.failures, 0);
  assert.equal(otherSocket.blocked, false);
});

test('socket 地址缺失时转发头不能创建独立限流 bucket', async () => {
  const { auth } = createAuth({}, { loginMaxFailures: 1 });
  const req = forwarded => ({
    method: 'POST',
    headers: forwarded,
    socket: {},
    body: { token: 'incorrect' },
  });
  await assert.rejects(() => auth.loginWebConsole(req({ 'x-forwarded-for': '192.0.2.1' })), { code: 'TOKEN_INVALID' });
  const status = auth.buildLoginAttemptStatus(req({ 'x-forwarded-for': '192.0.2.2' }));
  assert.equal(status.clientIp, 'unknown');
  assert.equal(status.blocked, true);
  await assert.rejects(
    () => auth.loginWebConsole(req({ 'x-real-ip': '192.0.2.3' })),
    error => error.statusCode === 429 && error.code === 'LOGIN_RATE_LIMITED',
  );
});

function fakeStreamResponse() {
  const res = new EventEmitter();
  res.chunks = [];
  res.write = chunk => {
    assert.equal(Boolean(res.writableEnded), false);
    res.chunks.push(chunk);
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
    res.emit('finish');
    res.emit('close');
  };
  return res;
}

test('logout ends the streams and invalidates the cookie for that session only', async () => {
  const { auth } = createAuth();
  const first = requestWithCookie((await login(auth, ADMIN_TOKEN)).cookie);
  const second = requestWithCookie((await login(auth, ADMIN_TOKEN)).cookie);
  const streams = [fakeStreamResponse(), fakeStreamResponse(), fakeStreamResponse()];
  let disposed = 0;
  for (const [index, res] of streams.entries()) {
    auth.bindWebConsoleAuthStream(index === 2 ? second : first, res, (_req, stream) => {
      stream.write('ready');
      return () => { disposed++; };
    });
  }
  auth.revokeWebConsoleSession(first);
  assert.equal(auth.isAuthorized(first), false);
  assert.equal(auth.isAuthorized(second), true);
  assert.deepEqual(streams.map(res => Boolean(res.writableEnded)), [true, true, false]);
  assert.equal(disposed, 2);
  streams[2].end();
  assert.equal(disposed, 3);
});

test('token rotation prevents Agent writes and expiry closes an idle stream', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  const { auth, config } = createAuth({}, { sessionMaxAgeSeconds: 2 });
  const first = requestWithCookie((await login(auth, ADMIN_TOKEN)).cookie);
  const rotated = fakeStreamResponse();
  auth.bindWebConsoleAuthStream(first, rotated, (_req, stream) => { stream.write('ready'); });
  config.authToken = 'rotated-test-token';
  assert.equal(rotated.write('next event'), false);
  assert.deepEqual(rotated.chunks, ['ready']);
  assert.equal(rotated.writableEnded, true);

  const second = requestWithCookie((await login(auth, config.authToken)).cookie);
  const idle = fakeStreamResponse();
  auth.bindWebConsoleAuthStream(second, idle, (_req, stream) => { stream.write('ready'); });
  config.authToken = 'next-test-token';
  t.mock.timers.tick(1000);
  assert.equal(idle.writableEnded, true);

  const third = requestWithCookie((await login(auth, config.authToken)).cookie);
  const expired = fakeStreamResponse();
  auth.bindWebConsoleAuthStream(third, expired, (_req, stream) => { stream.write('ready'); });
  t.mock.timers.tick(2000);
  assert.equal(expired.writableEnded, true);
  assert.equal(auth.isAuthorized(third), false);
});

test('会话撤销存储原子持久化、跨实例加载并清理过期记录', t => {
  const file = revocationFile(t);
  let now = 100_000;
  const createStore = () => createSessionRevocationStore({ file, now: () => now, maxEntries: 10 });
  const store = createStore();
  store.revoke('session-a', now + 1000);
  store.revoke('session-b', now + 5000);
  assert.equal(store.has('session-a'), true);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), []);

  const reloaded = createStore();
  assert.equal(reloaded.has('session-a'), true);
  assert.equal(reloaded.has('session-b'), true);
  now += 1001;
  reloaded.prune();
  assert.equal(reloaded.has('session-a'), false);
  assert.equal(reloaded.has('session-b'), true);
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(persisted.revocations.map(item => item.id), ['session-b']);
});

test('会话撤销存储容量有上限，清理过期后才接受新撤销', t => {
  const file = revocationFile(t);
  let now = 200_000;
  const store = createSessionRevocationStore({ file, now: () => now, maxEntries: 2 });
  store.revoke('session-a', now + 1000);
  store.revoke('session-b', now + 5000);
  assert.throws(
    () => store.revoke('session-c', now + 9000),
    error => error.code === 'SESSION_REVOCATION_STORE_FULL',
  );
  assert.equal(store.size(), 2);
  now += 1001;
  store.revoke('session-c', now + 9000);
  assert.equal(store.has('session-a'), false);
  assert.equal(store.has('session-c'), true);
  assert.equal(store.size(), 2);
});

test('注销撤销跨重启仍生效，令牌轮换使旧会话失效且新会话可用', async t => {
  const file = revocationFile(t);
  const firstStore = createSessionRevocationStore({ file });
  const { auth: firstAuth, config } = createAuth({}, { revocationStore: firstStore });
  const loggedOutCookie = (await login(firstAuth, ADMIN_TOKEN)).cookie;
  const survivingCookie = (await login(firstAuth, ADMIN_TOKEN)).cookie;
  firstAuth.revokeWebConsoleSession(requestWithCookie(loggedOutCookie));

  const restartedStore = createSessionRevocationStore({ file });
  const { auth: restartedAuth } = createAuth({}, { revocationStore: restartedStore });
  assert.equal(restartedAuth.isAuthorized(requestWithCookie(loggedOutCookie)), false);
  assert.equal(restartedAuth.isAuthorized(requestWithCookie(survivingCookie)), true);

  config.authToken = 'rotated-persistent-token';
  const { auth: rotatedAuth } = createAuth({ authToken: config.authToken }, { revocationStore: restartedStore });
  assert.equal(rotatedAuth.isAuthorized(requestWithCookie(survivingCookie)), false);
  const rotatedCookie = (await login(rotatedAuth, config.authToken)).cookie;
  assert.equal(rotatedAuth.isAuthorized(requestWithCookie(rotatedCookie)), true);
});

test('控制台数值配置遇到非数字时回退默认值，不产生 NaN', () => {
  const config = buildWebConsoleConfig({
    webConsolePort: 'not-a-port',
    webConsolePageSize: 'invalid',
    webConsoleMaxPageSize: {},
    webConsoleLogTailLength: [],
    webConsoleProfileRecentMessagesLimit: 'NaN',
    webConsoleAffinityHistoryLimit: '',
  });
  assert.equal(config.port, 27891);
  assert.equal(config.pageSize, 20);
  assert.equal(config.maxPageSize, 100);
  assert.equal(config.logTailLength, 12000);
  assert.equal(config.profileRecentMessagesLimit, 20);
  assert.equal(config.affinityHistoryLimit, 50);
  for (const value of [config.port, config.pageSize, config.maxPageSize,
    config.logTailLength, config.profileRecentMessagesLimit, config.affinityHistoryLimit]) {
    assert.equal(Number.isFinite(value), true);
  }
});

test('可信代理配置默认空且只接受精确 IP 列表', () => {
  assert.deepEqual(buildWebConsoleConfig({}).webConsoleTrustedProxies, []);
  assert.deepEqual(buildWebConsoleConfig({
    webConsoleTrustedProxies: ['127.0.0.1', '[::1]', '10.0.0.1', '10.0.0.0/8', 'localhost', '127.0.0.1', 42],
  }).webConsoleTrustedProxies, ['127.0.0.1', '::1', '10.0.0.1']);
  assert.deepEqual(buildWebConsoleConfig({
    webConsoleTrustedProxies: '127.0.0.1, [::1], 192.0.2.10',
  }).webConsoleTrustedProxies, ['127.0.0.1', '::1', '192.0.2.10']);
});

test('可信代理按 XFF 从右向左跳过可信代理，客户端使用独立限流 bucket', async () => {
  const { auth } = createAuth({ webConsoleTrustedProxies: ['127.0.0.1', '10.0.0.1'] }, {
    loginMaxFailures: 2,
    loginBlockMs: 60_000,
  });
  const request = (forwardedFor, socketAddress = '127.0.0.1') => ({
    method: 'POST',
    headers: { host: '127.0.0.1:27891', 'x-forwarded-for': forwardedFor },
    socket: { remoteAddress: socketAddress },
    body: { token: 'incorrect' },
  });
  assert.equal(auth.getClientIp(request('192.0.2.99, 198.51.100.10, 10.0.0.1')), '198.51.100.10');
  await assert.rejects(() => auth.loginWebConsole(request('192.0.2.99, 198.51.100.10, 10.0.0.1')), { code: 'TOKEN_INVALID' });
  await assert.rejects(() => auth.loginWebConsole(request('203.0.113.99, 198.51.100.10, 10.0.0.1')), { code: 'TOKEN_INVALID' });
  const blocked = auth.buildLoginAttemptStatus(request('198.51.100.10, 10.0.0.1'));
  assert.equal(blocked.clientIp, '198.51.100.10');
  assert.equal(blocked.failures, 2);
  assert.equal(blocked.blocked, true);
  const otherClient = auth.buildLoginAttemptStatus(request('198.51.100.11, 10.0.0.1'));
  assert.equal(otherClient.clientIp, '198.51.100.11');
  assert.equal(otherClient.failures, 0);
});

test('非可信 socket、精确匹配失败或全可信链均回退 socket，避免 XFF 伪造', () => {
  const { auth } = createAuth({ webConsoleTrustedProxies: ['127.0.0.1', '10.0.0.1', '10.0.0.2', '::1'] });
  const request = (forwardedFor, socketAddress) => ({
    headers: { 'x-forwarded-for': forwardedFor },
    socket: { remoteAddress: socketAddress },
  });
  assert.equal(auth.getClientIp(request('198.51.100.10', '127.0.0.2')), '127.0.0.2');
  assert.equal(auth.getClientIp(request('198.51.100.10', '10.0.0.10')), '10.0.0.10');
  assert.equal(auth.getClientIp(request('10.0.0.2, 10.0.0.1', '127.0.0.1')), '127.0.0.1');
  assert.equal(auth.getClientIp(request('2001:db8::10', '::1')), '2001:db8::10');
  assert.equal(auth.getClientIp({ headers: { 'x-forwarded-for': '198.51.100.10' }, socket: {} }), 'unknown');
});

test('CSRF 失败保持 403/JSON 契约并返回 X-Crystelf-CSRF-Invalid: 1', async () => {
  const sent = [];
  const { auth } = createAuth({}, {
    sendJson: (res, payload, statusCode, headers) => sent.push({ payload, statusCode, headers }),
  });
  const { response, cookie } = await login(auth, ADMIN_TOKEN);
  for (const csrf of ['', 'incorrect-csrf']) {
    const req = requestWithCookie(cookie, 'POST');
    req.headers['x-crystelf-csrf'] = csrf;
    assert.equal(auth.requireCsrf(req, {}), false);
  }
  assert.equal(sent.length, 2);
  for (const item of sent) {
    assert.equal(item.statusCode, 403);
    assert.deepEqual(item.payload, { success: false, error: '请求校验失败，请刷新页面后重试' });
    assert.deepEqual(item.headers, { 'X-Crystelf-CSRF-Invalid': '1' });
  }
  assert.equal(auth.requireCsrf(requestWithCookie('', 'POST'), {}), false);
  assert.equal(sent[2].statusCode, 401);
  assert.deepEqual(sent[2].headers || {}, {});
  assert.ok(response.payload.csrfToken);
});

test('可信非 loopback 代理可提供 HTTPS/Host，Origin 按 URL origin 比较默认 443', () => {
  const { auth } = createAuth({ webConsoleTrustedProxies: ['10.0.0.1'] });
  const req = {
    headers: {
      host: 'internal:27891',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'console.example:443',
      origin: 'https://console.example',
    },
    socket: { remoteAddress: '10.0.0.1' },
  };
  assert.equal(auth.isSecureRequest(req), true);
  assert.equal(auth.getRequestOrigin(req), 'https://console.example');
  const sent = [];
  const sameOriginAuth = createWebConsoleAuth({
    crypto,
    getWebConsoleConfig: () => ({ authToken: ADMIN_TOKEN, webConsoleTrustedProxies: ['10.0.0.1'] }),
    sendJson: (res, payload, statusCode) => sent.push({ payload, statusCode }),
  });
  assert.equal(sameOriginAuth.requireSameOrigin(req, {}), true);
  assert.deepEqual(sent, []);

  const untrusted = createAuth();
  assert.equal(untrusted.auth.isSecureRequest({ ...req, socket: { remoteAddress: '10.0.0.2' } }), false);
  assert.equal(untrusted.auth.getRequestOrigin({ ...req, socket: { remoteAddress: '10.0.0.2' } }), 'http://internal:27891');
});

test('loopback 不自动信任转发头，显式配置为 trusted proxy 后才生效', () => {
  const req = {
    headers: {
      host: 'internal:27891',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'console.example',
      origin: 'https://console.example',
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
  const implicit = createAuth();
  assert.equal(implicit.auth.isSecureRequest(req), false);
  assert.equal(implicit.auth.getRequestOrigin(req), 'http://internal:27891');
  const explicit = createAuth({ webConsoleTrustedProxies: ['127.0.0.1'] });
  assert.equal(explicit.auth.isSecureRequest(req), true);
  assert.equal(explicit.auth.getRequestOrigin(req), 'https://console.example');
});

test('IPv4-mapped IPv6 代理和客户端地址统一规范为 IPv4', async () => {
  const config = buildWebConsoleConfig({
    webConsoleTrustedProxies: ['[::FFFF:127.0.0.1]', '::ffff:192.0.2.1', '127.0.0.1'],
  });
  assert.deepEqual(config.webConsoleTrustedProxies, ['127.0.0.1', '192.0.2.1']);
  const { auth } = createAuth({ webConsoleTrustedProxies: config.webConsoleTrustedProxies });
  const req = {
    headers: { 'x-forwarded-for': '::ffff:203.0.113.9, ::ffff:127.0.0.1' },
    socket: { remoteAddress: '::ffff:127.0.0.1' },
  };
  assert.equal(auth.getClientIp(req), '203.0.113.9');
  assert.equal(auth.getClientIp({ ...req, headers: { 'x-forwarded-for': '198.51.100.1' } }), '198.51.100.1');
});

test('损坏/不可读撤销存储使用 fail-closed 替身，拒绝会话且拒绝新撤销', async t => {
  const { createUnavailableSessionRevocationStore } = await import('./sessionRevocationStore.js');
  const cause = Object.assign(new Error('corrupt revocation file'), { code: 'SESSION_REVOCATION_STORE_CORRUPT' });
  const store = createUnavailableSessionRevocationStore({ file: revocationFile(t), cause });
  const { auth } = createAuth({}, { revocationStore: store });
  await assert.rejects(
    () => login(auth, ADMIN_TOKEN),
    error => error.statusCode === 503 && error.code === 'SESSION_REVOCATION_STORE_UNAVAILABLE',
  );
  assert.throws(() => store.revoke('session-a', Date.now() + 60_000), error => error === cause);
});

test('撤销持久化失败会抛出明确错误，当前进程仍保持会话失效', async () => {
  const cause = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  const revocationStore = {
    has: () => false,
    prune() {},
    revoke() { throw cause; },
  };
  const { auth } = createAuth({}, { revocationStore });
  const req = requestWithCookie((await login(auth, ADMIN_TOKEN)).cookie, 'POST');
  assert.throws(
    () => auth.revokeWebConsoleSession(req),
    error => error.code === 'SESSION_REVOCATION_PERSISTENCE_FAILED' && error.cause === cause,
  );
  assert.equal(auth.isAuthorized(req), false);
});

test('logout 持久化失败返回非成功 JSON，不再伪装 200 success', async () => {
  const cause = Object.assign(new Error('read-only volume'), { code: 'EROFS' });
  const { auth } = createAuth({}, {
    revocationStore: { has: () => false, prune() {}, revoke() { throw cause; } },
  });
  const sent = [];
  const handler = createWebConsoleHandler({
    ...auth,
    webConsoleAuth: auth,
    sendJson: (res, payload, statusCode, headers) => sent.push({ payload, statusCode, headers }),
  });
  const { response, cookie } = await login(auth, ADMIN_TOKEN);
  await handler({
    method: 'POST',
    url: '/api/auth/logout',
    headers: {
      host: '127.0.0.1:27891',
      origin: 'http://127.0.0.1:27891',
      cookie,
      'x-crystelf-csrf': response.payload.csrfToken,
    },
    socket: { remoteAddress: '127.0.0.1' },
  }, {});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].statusCode, 500);
  assert.equal(sent[0].payload.success, false);
  assert.equal(sent[0].payload.code, 'SESSION_REVOCATION_PERSISTENCE_FAILED');
  assert.match(sent[0].payload.error, /持久化/);
  await handler.closeTerminalSessions();
});

test('撤销文件损坏不阻断 server 导入/启动，存储延迟创建且认证 fail closed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-passive-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ webConsole: false }));
  fs.writeFileSync(path.join(dir, 'web-console-session-revocations.json'), '{broken');
  const serverUrl = new URL('./server.js', import.meta.url).href;
  const storeUrl = new URL('./sessionRevocationStore.js', import.meta.url).href;
  const configUrl = new URL('../config/configControl.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    globalThis.logger = { info() {}, warn() {}, error() {}, mark() {} };
    const ConfigControl = (await import(${JSON.stringify(configUrl)})).default;
    const server = await import(${JSON.stringify(serverUrl)});
    const { getDefaultSessionRevocationStore } = await import(${JSON.stringify(storeUrl)});
    assert.equal(getDefaultSessionRevocationStore(), null, '导入 server 不得读取撤销存储');
    try {
      await ConfigControl.init();
      assert.equal(await server.startWebConsole(), null, '禁用控制台启动仍可正常返回');
      assert.equal(getDefaultSessionRevocationStore(), null);
      await ConfigControl.set('config', {
        ...ConfigControl.get('config'), webConsole: true, webConsoleToken: 'corrupt-store-test',
        webConsoleHost: '127.0.0.1', webConsolePort: 28766, webConsolePortAutoIncrement: true,
        botWatchdogEnabled: false, resourceWatchdogEnabled: false,
        scheduledBackupEnabled: false, morningReportEnabled: false,
      });
      const info = await server.startWebConsole();
      assert.ok(info, '损坏撤销存储不得阻断 HTTP/插件主体启动');
      assert.equal(getDefaultSessionRevocationStore().unavailable, true);
      const login = await new Promise((resolve, reject) => {
        const body = JSON.stringify({ token: 'corrupt-store-test' });
        const req = http.request({
          hostname: '127.0.0.1', port: info.port, path: '/api/auth/login', method: 'POST',
          headers: {
            host: '127.0.0.1:' + info.port,
            origin: 'http://127.0.0.1:' + info.port,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('error', reject);
        req.end(body);
      });
      assert.equal(login.status, 503, 'fail-closed 存储必须在创建会话前拒绝登录');
      assert.equal(login.body.code, 'SESSION_REVOCATION_STORE_UNAVAILABLE');
    } finally {
      await server.stopWebConsole();
      ConfigControl.closeWatchers();
    }
    process.exit(0);
  `], {
    env: { ...process.env, CRYSTELF_DATA_DIR: dir },
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
});

test('server 重启恢复默认远程传输并清空版本/目录缓存，stop 不保留注入', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-remote-reset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ webConsole: false }));
  const serverUrl = new URL('./server.js', import.meta.url).href;
  const configUrl = new URL('../config/configControl.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import dns from 'node:dns/promises';
    import { EventEmitter } from 'node:events';
    import http from 'node:http';
    import https from 'node:https';
    import { PassThrough } from 'node:stream';
    import { syncBuiltinESMExports } from 'node:module';
    globalThis.logger = { info() {}, warn() {}, error() {}, mark() {} };
    const localCommit = 'a'.repeat(40);
    const realLookup = dns.lookup;
    // 目录拉取现在先做 DNS/私网校验；测试固定到公网地址，避免依赖外网 DNS。
    dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const realSpawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (command !== 'git') return realSpawn(command, args, options);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      let output = '';
      if (args[0] === 'rev-parse') output = localCommit;
      else if (args[0] === 'branch') output = 'main';
      else if (args[0] === 'status') output = '';
      else if (args[0] === 'ls-remote') output = localCommit + '\\trefs/heads/main';
      queueMicrotask(() => {
        child.stdout.end(output);
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    };
    let defaultCatalogCalls = 0;
    const realRequest = https.request;
    https.request = (url, options, callback) => {
      // Node 既支持 https.request(options, callback)，也支持 https.request(url, options, callback)。
      if (typeof options === 'function') {
        callback = options;
        options = url;
      }
      defaultCatalogCalls += 1;
      const request = new EventEmitter();
      request.setTimeout = () => request;
      request.destroy = error => request.emit('error', error);
      request.end = () => queueMicrotask(() => {
        const response = new PassThrough();
        response.statusCode = 200;
        response.statusMessage = 'OK';
        response.headers = {};
        callback(response);
        // 安全下载层会通过 Readable.toWeb 读取响应体；用一个真正的流模拟 socket。
        queueMicrotask(() => {
          response.end(Buffer.from('# 测试\\n- [默认目录插件](https://gitee.com/catalog-fixture/default.git) 默认传输'));
        });
      });
      return request;
    };
    syncBuiltinESMExports();
    const ConfigControl = (await import(${JSON.stringify(configUrl)})).default;
    const server = await import(${JSON.stringify(serverUrl)});
    const request = (port, pathname, { method = 'GET', cookie = '', csrf = '', body = '' } = {}) => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port, path: pathname, method,
        headers: {
          host: '127.0.0.1:' + port,
          origin: 'http://127.0.0.1:' + port,
          ...(cookie ? { cookie } : {}),
          ...(csrf ? { 'x-crystelf-csrf': csrf } : {}),
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
      });
      req.on('error', reject);
      req.end(body);
    });
    try {
      await ConfigControl.init();
      await ConfigControl.set('config', {
        webConsole: true, webConsoleToken: 'remote-reset-test', webConsoleHost: '127.0.0.1',
        webConsolePort: 28765, webConsolePortAutoIncrement: true,
        botWatchdogEnabled: false, resourceWatchdogEnabled: false,
        scheduledBackupEnabled: false, morningReportEnabled: false,
      });
      const firstInfo = await server.startWebConsole({ remoteTransports: {
        fetchText: async () => '# 测试\\n- [注入目录插件](https://gitee.com/catalog-fixture/injected.git) 注入传输',
        fetch: async () => { throw new Error('unexpected fetch'); },
        versionRemote: async () => ({ commit: localCommit, ref: 'refs/heads/main' }),
      } });
      const login = await request(firstInfo.port, '/api/auth/login', { method: 'POST', body: JSON.stringify({ token: 'remote-reset-test' }) });
      assert.equal(login.status, 200);
      const cookie = login.headers['set-cookie'][0].split(';')[0];
      const firstCatalog = await request(firstInfo.port, '/api/plugin-catalog', { cookie });
      assert.ok(firstCatalog.body.items.some(item => item.name === '注入目录插件'));
      const firstVersion = await request(firstInfo.port, '/api/version/check', { cookie });
      assert.equal(firstVersion.body.cached, false);
      const resetInfo = await server.startWebConsole();
      assert.equal(resetInfo.port, firstInfo.port);
      const resetCatalog = await request(firstInfo.port, '/api/plugin-catalog', { cookie });
      assert.ok(resetCatalog.body.items.some(item => item.name === '默认目录插件'));
      assert.ok(!resetCatalog.body.items.some(item => item.name === '注入目录插件'));
      assert.equal(defaultCatalogCalls, 1);
      const resetVersion = await request(firstInfo.port, '/api/version/check', { cookie });
      assert.equal(resetVersion.body.cached, false, '活跃 start 重置后 handler 必须使用新版本缓存');
      await server.stopWebConsole();

      const secondInfo = await server.startWebConsole();
      const secondCatalog = await request(secondInfo.port, '/api/plugin-catalog', { cookie });
      assert.ok(secondCatalog.body.items.some(item => item.name === '默认目录插件'));
      assert.ok(!secondCatalog.body.items.some(item => item.name === '注入目录插件'));
      assert.equal(defaultCatalogCalls, 2, 'stop 与下一次 start 都不得保留旧目录缓存');
      const secondVersion = await request(secondInfo.port, '/api/version/check', { cookie });
      assert.equal(secondVersion.body.cached, false, '版本缓存必须随 transport 重置');
      await server.stopWebConsole();
    } finally {
      await server.stopWebConsole();
      ConfigControl.closeWatchers();
      childProcess.spawn = realSpawn;
      https.request = realRequest;
      dns.lookup = realLookup;
      syncBuiltinESMExports();
    }
    // The full server import creates unrelated long-lived resources; all
    // assertions and shutdown hooks above have completed in this isolated child.
    process.exit(0);
  `], {
    env: { ...process.env, CRYSTELF_DATA_DIR: dir },
    encoding: 'utf8',
    timeout: 40_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
});
