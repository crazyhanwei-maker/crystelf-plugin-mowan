import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createWebConsoleAuth } from './webConsoleAuth.js';
import { createRouteUtils } from './routeUtils.js';

const ADMIN_TOKEN = 'admin-test-token';

function createAuth(configOverrides = {}) {
  const config = {
    authToken: ADMIN_TOKEN,
    readOnly: false,
    ...configOverrides,
  };
  const auth = createWebConsoleAuth({
    crypto,
    getWebConsoleConfig: () => config,
    parseRequestBody: async req => req.body || {},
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
