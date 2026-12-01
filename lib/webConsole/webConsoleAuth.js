import { isIP } from 'node:net';
import { consumeWebConsoleLoginTicket } from './loginTicketStore.js';
import { getDefaultSessionRevocationStore } from './sessionRevocationStore.js';
import { normalizeWebConsoleIpAddress, normalizeWebConsoleTrustedProxies } from './webConsoleConfig.js';

export function createWebConsoleAuth(options = {}) {
  const crypto = options.crypto;
  const logger = options.logger || globalThis.logger || console;
  const getWebConsoleConfig = typeof options.getWebConsoleConfig === 'function'
    ? options.getWebConsoleConfig
    : (() => ({ authToken: '' }));
  const createHttpError = typeof options.createHttpError === 'function'
    ? options.createHttpError
    : ((statusCode = 500, message = 'Internal Server Error', code = '') => {
        const error = new Error(String(message || 'Internal Server Error'));
        error.statusCode = Math.min(599, Math.max(400, Number(statusCode || 500)));
        if (code) error.code = String(code);
        return error;
      });
  const parseRequestBody = typeof options.parseRequestBody === 'function'
    ? options.parseRequestBody
    : (async () => ({}));
  const sendJson = typeof options.sendJson === 'function'
    ? options.sendJson
    : (() => {});
  const notifyLoginSuccess = typeof options.notifyLoginSuccess === 'function'
    ? options.notifyLoginSuccess
    : null;
  const WEB_CONSOLE_SESSION_MAX_AGE_SECONDS = Math.max(1, Number(options.sessionMaxAgeSeconds || 12 * 60 * 60) || (12 * 60 * 60));
  const WEB_CONSOLE_LOGIN_WINDOW_MS = Math.max(1, Number(options.loginWindowMs || 10 * 60 * 1000) || (10 * 60 * 1000));
  const WEB_CONSOLE_LOGIN_MAX_FAILURES = Math.max(1, Number(options.loginMaxFailures || 5) || 5);
  const WEB_CONSOLE_LOGIN_BLOCK_MS = Math.max(1, Number(options.loginBlockMs || 15 * 60 * 1000) || (15 * 60 * 1000));
  const webConsoleLoginAttempts = new Map();
  const revokedSessions = new Map();
  const sessionObservers = new Map();
  const getRevocationStore = () => options.revocationStore || getDefaultSessionRevocationStore();
  const sessionRecheckMs = 1000;
  let lastSessionToken;
  let sessionRecheckTimer;

  function checkSessionToken() {
    const token = getWebConsoleConfig().authToken;
    if (token !== lastSessionToken) {
      lastSessionToken = token;
      for (const observers of sessionObservers.values()) {
        for (const invalidate of [...observers]) invalidate();
      }
    }
    return token;
  }

  function pruneRevokedSessions(now = Date.now()) {
    for (const [id, expiresAt] of revokedSessions) {
      if (expiresAt <= now) revokedSessions.delete(id);
    }
    try {
      getRevocationStore()?.prune?.(now);
    } catch (error) {
      logger.warn?.(`[webConsole] 清理持久化会话撤销失败：${error.message}`);
    }
  }

  function isSessionRevoked(sessionId, now = Date.now()) {
    if (revokedSessions.has(sessionId)) return true;
    try {
      return getRevocationStore()?.has?.(sessionId, now) === true;
    } catch (error) {
      logger.warn?.(`[webConsole] 读取持久化会话撤销失败，按已撤销处理：${error.message}`);
      return true;
    }
  }

  function assertRevocationStoreAvailable() {
    const store = getRevocationStore();
    if (store?.unavailable !== true) return;
    const error = createHttpError(
      503,
      '会话撤销存储不可用，暂时无法创建新登录会话；请修复会话撤销文件后重启控制台',
      'SESSION_REVOCATION_STORE_UNAVAILABLE',
    );
    error.cause = store.error;
    throw error;
  }

  const WEB_CONSOLE_AUTH_COOKIE = 'crystelf_web_console_auth';
  
  function getTrustedProxySet() {
    return new Set(normalizeWebConsoleTrustedProxies(getWebConsoleConfig().webConsoleTrustedProxies));
  }

  function canTrustForwardedHeaders(req) {
    const remoteAddress = normalizeWebConsoleIpAddress(getSocketRemoteAddress(req));
    // Forwarded scheme/host are security-relevant (Secure cookie + Origin
    // comparison). Loopback is not a trust boundary by itself: a local reverse
    // proxy must be listed explicitly so arbitrary local requests cannot spoof
    // X-Forwarded-Host/Proto.
    return getTrustedProxySet().has(remoteAddress);
  }

  function isSecureRequest(req) {
    const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (canTrustForwardedHeaders(req) && forwardedProto === 'https') return true;
    return Boolean(req?.socket?.encrypted);
  }

  function getRequestOrigin(req) {
    const forwardedHost = canTrustForwardedHeaders(req)
      ? String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim()
      : '';
    const host = forwardedHost || String(req?.headers?.host || '').trim();
    if (!host || /[\s/@\\?#]/.test(host)) return '';
    try {
      const parsed = new URL(`${isSecureRequest(req) ? 'https' : 'http'}://${host}`);
      if (!parsed.host || parsed.username || parsed.password) return '';
      // URL.origin canonicalizes host case and removes the default :443 port.
      return parsed.origin;
    } catch {
      return '';
    }
  }

  function getSocketRemoteAddress(req) {
    return String(req?.socket?.remoteAddress || '').trim();
  }

  function getRequestClientAddress(req) {
    const socketAddress = normalizeWebConsoleIpAddress(getSocketRemoteAddress(req));
    const trustedProxies = getTrustedProxySet();
    if (!trustedProxies.has(socketAddress)) return socketAddress;

    const forwardedFor = String(req?.headers?.['x-forwarded-for'] || '')
      .split(',')
      .map(normalizeWebConsoleIpAddress)
      .filter(Boolean);
    for (let index = forwardedFor.length - 1; index >= 0; index -= 1) {
      const address = forwardedFor[index];
      if (trustedProxies.has(address)) continue;
      // A malformed right-most hop cannot be trusted as a client identity.
      return isIP(address) ? address : socketAddress;
    }
    return socketAddress;
  }

  function hasForwardedClientHeaders(req) {
    const xForwardedFor = String(req?.headers?.['x-forwarded-for'] || '').trim();
    const xRealIp = String(req?.headers?.['x-real-ip'] || '').trim();
    const forwarded = String(req?.headers?.forwarded || '').trim();
    const cfConnectingIp = String(req?.headers?.['cf-connecting-ip'] || '').trim();
    return Boolean(xForwardedFor || xRealIp || forwarded || cfConnectingIp);
  }

  function isLoopbackAddress(value = '') {
    const normalized = normalizeWebConsoleIpAddress(value);
    return normalized === '::1'
      || normalized === 'localhost'
      || (isIP(normalized) === 4 && normalized.startsWith('127.'));
  }
  
  function isBootstrapSetupRequest(req) {
    const { authToken } = getWebConsoleConfig();
    if (authToken) {
      return false;
    }
    // Bootstrap must come from a direct local connection, not via any proxy headers.
    if (!isLoopbackAddress(getSocketRemoteAddress(req))) {
      return false;
    }
    return !hasForwardedClientHeaders(req);
  }
  
  function isBootstrapApiPath(pathname = '') {
    const normalized = String(pathname || '').trim();
    return normalized === '/api/auth/status'
      || normalized === '/api/overview'
      || normalized === '/api/config/editable'
      || normalized === '/api/plugin-settings'
      || normalized === '/api/plugin-settings/precheck'
      || normalized === '/api/plugin-settings/save';
  }
  
  function parseCookieHeader(headerValue = '') {
    const decodeCookieValue = (value = '') => {
      try {
        return decodeURIComponent(value);
      } catch {
        return String(value || '');
      }
    };
  
    return String(headerValue || '')
      .split(';')
      .map(item => item.trim())
      .filter(Boolean)
      .reduce((acc, item) => {
        const index = item.indexOf('=');
        if (index <= 0) {
          return acc;
        }
        const key = item.slice(0, index).trim();
        const value = item.slice(index + 1).trim();
        if (key) {
          acc[key] = decodeCookieValue(value);
        }
        return acc;
      }, {});
  }
  
  function getWebConsoleAuthCookieValue(req) {
    const cookies = parseCookieHeader(req?.headers?.cookie || '');
    return String(cookies[WEB_CONSOLE_AUTH_COOKIE] || '').trim();
  }
  
  function safeTimingEqual(left = '', right = '') {
    // 先做定长摘要，避免长度差异在 timingSafeEqual 之前泄露口令长度。
    const leftBuffer = crypto.createHash('sha256').update(String(left || '')).digest();
    const rightBuffer = crypto.createHash('sha256').update(String(right || '')).digest();
    return crypto.timingSafeEqual(leftBuffer, rightBuffer);
  }
  
  function toBase64Url(value) {
    return Buffer.from(String(value || ''), 'utf8').toString('base64url');
  }
  
  function fromBase64Url(value) {
    return Buffer.from(String(value || ''), 'base64url').toString('utf8');
  }
  
  function getWebConsoleSessionSecret(authToken = '') {
    return crypto
      .createHash('sha256')
      .update(`crystelf-web-console|${process.cwd()}|${String(authToken || '').trim()}`)
      .digest();
  }
  
  function signWebConsoleSessionPayload(payload, authToken = '') {
    return crypto
      .createHmac('sha256', getWebConsoleSessionSecret(authToken))
      .update(String(payload || ''))
      .digest('base64url');
  }
  
  function createWebConsoleSession(authToken = '') {
    const sessionPayload = {
      v: 1,
      exp: Date.now() + (WEB_CONSOLE_SESSION_MAX_AGE_SECONDS * 1000),
      nonce: crypto.randomBytes(18).toString('base64url'),
      csrf: crypto.randomBytes(18).toString('base64url'),
    };
    const encodedPayload = toBase64Url(JSON.stringify(sessionPayload));
    const signature = signWebConsoleSessionPayload(encodedPayload, authToken);
    return `${encodedPayload}.${signature}`;
  }
  
  function parseWebConsoleSession(req) {
    const authToken = checkSessionToken();
    const rawCookie = getWebConsoleAuthCookieValue(req);
    if (!authToken || !rawCookie) {
      return { authorized: false, session: null };
    }
  
    const [encodedPayload, signature, extra] = rawCookie.split('.');
    if (!encodedPayload || !signature || extra !== undefined) {
      return { authorized: false, session: null };
    }
  
    const expectedSignature = signWebConsoleSessionPayload(encodedPayload, authToken);
    if (!safeTimingEqual(signature, expectedSignature)) {
      return { authorized: false, session: null };
    }
  
    try {
      const session = JSON.parse(fromBase64Url(encodedPayload));
      if (!session || typeof session !== 'object' || session.v !== 1
        || (Object.hasOwn(session, 'role') && session.role !== 'admin')) {
        return { authorized: false, session: null };
      }
      const now = Date.now();
      const expiresAt = Number(session.exp);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        return { authorized: false, session: null };
      }
      if (typeof session.csrf !== 'string' || !session.csrf) {
        return { authorized: false, session: null };
      }
      pruneRevokedSessions(now);
      if (isSessionRevoked(encodedPayload, now)) {
        return { authorized: false, session: null };
      }
      return { authorized: true, session, sessionId: encodedPayload };
    } catch {
      return { authorized: false, session: null };
    }
  }
  
  function buildWebConsoleAuthCookie(req, sessionValue) {
    const parts = [
      `${WEB_CONSOLE_AUTH_COOKIE}=${encodeURIComponent(String(sessionValue || '').trim())}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${WEB_CONSOLE_SESSION_MAX_AGE_SECONDS}`,
    ];
    if (isSecureRequest(req)) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }
  
  function buildWebConsoleAuthCookieClearHeader(req) {
    const parts = [
      `${WEB_CONSOLE_AUTH_COOKIE}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      'Max-Age=0',
    ];
    if (isSecureRequest(req)) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }
  
  function extractOriginFromHeaderValue(value = '') {
    try {
      return new URL(String(value || '').trim()).origin;
    } catch {
      return '';
    }
  }
  
  function isSameOriginRequest(req) {
    const requestOrigin = getRequestOrigin(req);
    if (!requestOrigin) {
      return false;
    }
    const originHeader = extractOriginFromHeaderValue(req?.headers?.origin || '');
    if (originHeader) {
      return originHeader === requestOrigin;
    }
    const refererOrigin = extractOriginFromHeaderValue(req?.headers?.referer || '');
    if (refererOrigin) {
      return refererOrigin === requestOrigin;
    }
    return false;
  }
  
  function requireSameOrigin(req, res) {
    if (isSameOriginRequest(req)) {
      return true;
    }
    sendJson(res, { success: false, error: '跨站请求已被拒绝' }, 403);
    return false;
  }
  
  function requireCsrf(req, res) {
    const authState = parseWebConsoleSession(req);
    if (!authState.authorized || !authState.session?.csrf) {
      sendJson(res, { success: false, error: '未登录或登录已失效' }, 401);
      return false;
    }
    const csrfHeader = String(req?.headers?.['x-crystelf-csrf'] || '').trim();
    if (!csrfHeader || !safeTimingEqual(csrfHeader, String(authState.session.csrf))) {
      sendJson(res, { success: false, error: '请求校验失败，请刷新页面后重试' }, 403, {
        'X-Crystelf-CSRF-Invalid': '1',
      });
      return false;
    }
    return true;
  }
  
  function isAuthorized(req) {
    return parseWebConsoleSession(req).authorized === true;
  }
  
  function requireAuth(req, res) {
    if (isAuthorized(req)) return true;
    sendJson(res, { success: false, error: '未登录或登录已失效' }, 401);
    return false;
  }
  
  function revokeWebConsoleSession(req) {
    const { authorized, session, sessionId } = parseWebConsoleSession(req);
    if (!authorized) return { success: false, revoked: false };
    revokedSessions.set(sessionId, Number(session.exp));
    let persistenceError = null;
    try {
      getRevocationStore()?.revoke?.(sessionId, Number(session.exp));
    } catch (error) {
      // Keep the current process revoked and make the persistence failure visible
      // to the route so logout cannot report a false success.
      logger.warn?.(`[webConsole] 持久化会话撤销失败：${error.message}`);
      persistenceError = new Error('注销失败：会话撤销状态未能持久化，旧会话可能在重启后重新生效');
      persistenceError.code = 'SESSION_REVOCATION_PERSISTENCE_FAILED';
      persistenceError.cause = error;
    }
    for (const invalidate of [...(sessionObservers.get(sessionId) || [])]) invalidate();
    if (persistenceError) throw persistenceError;
    return { success: true, revoked: true };
  }

  function watchWebConsoleSession(sessionId, expiresAt, onInvalidated) {
    let observers = sessionObservers.get(sessionId);
    if (!observers) {
      observers = new Set();
      sessionObservers.set(sessionId, observers);
    }
    let expiryTimer;
    function stop() {
      clearTimeout(expiryTimer);
      if (!observers.delete(invalidate)) return;
      if (observers.size === 0) sessionObservers.delete(sessionId);
      if (sessionObservers.size === 0 && sessionRecheckTimer) {
        clearInterval(sessionRecheckTimer);
        sessionRecheckTimer = null;
      }
    }
    function invalidate() {
      stop();
      onInvalidated();
    }
    function scheduleExpiry() {
      const remainingMs = expiresAt - Date.now();
      if (remainingMs <= 0) return invalidate();
      expiryTimer = setTimeout(scheduleExpiry, Math.min(remainingMs, 2_147_483_647));
      expiryTimer.unref?.();
    }
    observers.add(invalidate);
    if (!sessionRecheckTimer) {
      sessionRecheckTimer = setInterval(checkSessionToken, sessionRecheckMs);
      sessionRecheckTimer.unref?.();
    }
    scheduleExpiry();
    return stop;
  }

  function bindWebConsoleAuthStream(req, res, subscribe) {
    const { authorized, session, sessionId } = parseWebConsoleSession(req);
    if (!authorized) {
      sendJson(res, { success: false, error: '未登录或登录已失效' }, 401);
      return;
    }

    const originalWrite = res.write;
    let release;
    let unsubscribe;
    let disposed = false;
    function dispose() {
      if (disposed) return;
      disposed = true;
      res.removeListener('close', dispose);
      res.removeListener('finish', dispose);
      release?.();
      if (typeof unsubscribe === 'function') unsubscribe();
      if (res.write === guardedWrite) res.write = originalWrite;
    }
    function closeStream() {
      dispose();
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    function guardedWrite(...args) {
      // Revalidate before every event, even if the idle recheck has not run yet.
      checkSessionToken();
      if (disposed || Number(session.exp) <= Date.now() || isSessionRevoked(sessionId)) {
        closeStream();
        return false;
      }
      return originalWrite.apply(res, args);
    }

    res.once('close', dispose);
    res.once('finish', dispose);
    res.write = guardedWrite;
    release = watchWebConsoleSession(sessionId, Number(session.exp), closeStream);
    if (disposed) return;
    try {
      unsubscribe = subscribe(req, res);
      if (disposed && typeof unsubscribe === 'function') unsubscribe();
    } catch (error) {
      dispose();
      throw error;
    }
  }

  function normalizeWebConsoleRedirectPath(value = '/index.html') {
    const normalized = String(value || '').trim();
    // 站内相对路径：拒绝 //host、反斜杠（浏览器按 / 处理会变成 //host）和控制字符；
    // 路径部分的编码斜杠/反斜杠也拒绝，避免 /%5Cevil.com、/%2F%2Fevil.com 绕过；
    // 查询串中的 %2F 是正常搜索内容，不能因此丢弃整个回跳。
    const pathPart = normalized.split(/[?#]/, 1)[0];
    if (!normalized.startsWith('/')
      || normalized.startsWith('//')
      || normalized.includes('\\')
      || /[\u0000-\u001f\u007f]/.test(normalized)
      || /%(?:2f|5c)/i.test(pathPart)) {
      return '/index.html';
    }
    // 回填 Location 头只接受 latin-1：中文/空格等未编码字符会让 Node 抛 ERR_INVALID_CHAR。
    // encodeURI 保留 / ? & = # 等分隔符；它会把已有的合法 %xx 再编码成 %25xx，
    // 这里还原一次，避免 /agent-workbench.html?q=a%2Fb 这类回跳被二次编码。
    try {
      return encodeURI(normalized).replace(/%25([0-9a-f]{2})/gi, '%$1');
    } catch {
      // 孤立代理项等无法编码的输入直接回首页，避免登录回跳抛错。
      return '/index.html';
    }
  }

  function buildLoginAttemptStatus(req) {
    const now = Date.now();
    const clientIp = getClientIp(req);
    const attemptState = getLoginAttemptState(clientIp, now);
    const failures = Math.max(0, Number(attemptState.failures || 0));
    const blockedUntilMs = Math.max(0, Number(attemptState.blockedUntil || 0));
    const blocked = blockedUntilMs > now;
    return {
      clientIp,
      failures,
      maxFailures: WEB_CONSOLE_LOGIN_MAX_FAILURES,
      remainingFailures: Math.max(0, WEB_CONSOLE_LOGIN_MAX_FAILURES - failures),
      blocked,
      blockedUntil: blocked ? new Date(blockedUntilMs).toISOString() : '',
      retryAfterSeconds: blocked ? Math.max(1, Math.ceil((blockedUntilMs - now) / 1000)) : 0,
      windowStartedAt: attemptState.windowStartedAt ? new Date(Number(attemptState.windowStartedAt)).toISOString() : '',
      windowMs: WEB_CONSOLE_LOGIN_WINDOW_MS,
      blockMs: WEB_CONSOLE_LOGIN_BLOCK_MS,
    };
  }
  
  function buildAuthStatusPayload(req) {
    const config = getWebConsoleConfig();
    const authState = parseWebConsoleSession(req);
    const authorized = authState.authorized === true;
    const bootstrapMode = isBootstrapSetupRequest(req);
  
    return {
      success: true,
      loginConfigured: Boolean(config.authToken),
      authorized,
      bootstrapMode,
      mustChangeToken: bootstrapMode,
      readOnly: config.readOnly === true,
      canRead: authorized || bootstrapMode,
      canWrite: bootstrapMode || (authorized && config.readOnly !== true),
      csrfToken: authorized ? String(authState.session?.csrf || '') : '',
      loginAttempts: buildLoginAttemptStatus(req),
    };
  }
  
  function getClientIp(req) {
    // Only an exactly configured proxy may influence the rate-limit identity.
    // Walk XFF from right to left so client-controlled left entries cannot
    // replace the hop appended by the trusted reverse proxy.
    return getRequestClientAddress(req) || 'unknown';
  }
  
  function pruneLoginAttempts(now = Date.now()) {
    for (const [key, value] of webConsoleLoginAttempts.entries()) {
      if (!value) {
        webConsoleLoginAttempts.delete(key);
        continue;
      }
      const resetsAt = value.blockedUntil || value.windowStartedAt + WEB_CONSOLE_LOGIN_WINDOW_MS;
      if (resetsAt <= now) webConsoleLoginAttempts.delete(key);
    }
  }
  
  function getLoginAttemptState(ip, now = Date.now()) {
    pruneLoginAttempts(now);
    return webConsoleLoginAttempts.get(ip) || { failures: 0, windowStartedAt: now, blockedUntil: 0 };
  }
  
  function ensureLoginAttemptAllowed(req) {
    const now = Date.now();
    const ip = getClientIp(req);
    const state = getLoginAttemptState(ip, now);
    if (Number(state.blockedUntil || 0) > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((state.blockedUntil - now) / 1000));
      const error = createHttpError(429, `登录尝试过于频繁，请 ${retryAfterSeconds} 秒后再试`, 'LOGIN_RATE_LIMITED');
      error.headers = { 'Retry-After': String(retryAfterSeconds) };
      throw error;
    }
    return { ip, state, now };
  }
  
  function recordLoginFailure(ip, state, now = Date.now()) {
    const next = {
      failures: Number(state?.failures || 0) + 1,
      windowStartedAt: state?.windowStartedAt ?? now,
      blockedUntil: 0,
    };
    if (next.failures >= WEB_CONSOLE_LOGIN_MAX_FAILURES) {
      next.blockedUntil = now + WEB_CONSOLE_LOGIN_BLOCK_MS;
    }
    webConsoleLoginAttempts.set(ip, next);
    return next;
  }
  
  function clearLoginFailures(ip) {
    webConsoleLoginAttempts.delete(ip);
  }
  
  async function loginWebConsole(req) {
    ensureLoginAttemptAllowed(req);
    const body = await parseRequestBody(req);
    const config = getWebConsoleConfig();
    const { ip, state, now } = ensureLoginAttemptAllowed(req);
    const providedToken = String(body?.token || '').trim();
  
    if (!config.authToken) {
      throw createHttpError(400, '控制台尚未配置登录口令', 'NO_AUTH_TOKEN');
    }
    // 存储不可用时 createUnavailableSessionRevocationStore 会把新会话立即判为
    // 已撤销；继续登录只会得到“登录成功但马上 401”的死循环，必须直接拒绝。
    assertRevocationStoreAvailable();
    if (!providedToken) {
      throw createHttpError(400, '请输入控制台登录口令', 'TOKEN_REQUIRED');
    }
    if (!safeTimingEqual(providedToken, config.authToken)) {
      recordLoginFailure(ip, state, now);
      throw createHttpError(401, '控制台登录口令错误', 'TOKEN_INVALID');
    }
  
    clearLoginFailures(ip);
    const sessionValue = createWebConsoleSession(config.authToken);

    if (notifyLoginSuccess) {
      try {
        await notifyLoginSuccess({ req, ip, method: 'token' });
      } catch (error) {
        // 通知失败不影响登录流程
      }
    }

    return {
      payload: buildAuthStatusPayload({
        ...req,
        headers: {
          ...(req.headers || {}),
          cookie: `${WEB_CONSOLE_AUTH_COOKIE}=${encodeURIComponent(sessionValue)}`,
        },
      }),
      headers: {
        'Set-Cookie': buildWebConsoleAuthCookie(req, sessionValue),
      },
    };
  }

  async function loginWebConsoleWithTicket(req, ticket = '') {
    const config = getWebConsoleConfig();
    if (!config.authToken) {
      throw createHttpError(400, '控制台尚未配置登录口令', 'NO_AUTH_TOKEN');
    }
    assertRevocationStoreAvailable();

    const consumed = consumeWebConsoleLoginTicket(ticket);
    if (!consumed.ok) {
      throw createHttpError(
        consumed.code === 'LOGIN_TICKET_REQUIRED' ? 400 : 401,
        consumed.error || '一次性登录链接无效',
        consumed.code || 'LOGIN_TICKET_INVALID',
      );
    }

    clearLoginFailures(getClientIp(req));
    const sessionValue = createWebConsoleSession(config.authToken);

    if (notifyLoginSuccess) {
      try {
        await notifyLoginSuccess({ req, ip: getRequestClientAddress(req), method: 'ticket' });
      } catch (error) {
        // 通知失败不影响登录流程
      }
    }

    return {
      payload: {
        ...buildAuthStatusPayload({
          ...req,
          headers: {
            ...(req.headers || {}),
            cookie: `${WEB_CONSOLE_AUTH_COOKIE}=${encodeURIComponent(sessionValue)}`,
          },
        }),
        loginTicket: {
          consumed: true,
          createdAt: consumed.createdAt || '',
          expiresAt: consumed.expiresAt || '',
        },
      },
      headers: {
        'Set-Cookie': buildWebConsoleAuthCookie(req, sessionValue),
      },
    };
  }

  return {
    isSecureRequest,
    getRequestOrigin,
    getSocketRemoteAddress,
    getRequestClientAddress,
    hasForwardedClientHeaders,
    isLoopbackAddress,
    isBootstrapSetupRequest,
    isBootstrapApiPath,
    parseWebConsoleSession,
    buildWebConsoleAuthCookie,
    buildWebConsoleAuthCookieClearHeader,
    requireSameOrigin,
    requireCsrf,
    isAuthorized,
    requireAuth,
    revokeWebConsoleSession,
    watchWebConsoleSession,
    bindWebConsoleAuthStream,
    normalizeWebConsoleRedirectPath,
    buildLoginAttemptStatus,
    buildAuthStatusPayload,
    getClientIp,
    loginWebConsole,
    loginWebConsoleWithTicket,
  };
}
