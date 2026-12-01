// Root 终端：口令解锁持久 shell，会话内保留工作目录和环境变量。
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import iconv from 'iconv-lite';
import { createRouteUtils } from './routeUtils.js';

const TERMINAL_SESSION_TTL_MS = 60 * 60 * 1000;
const TERMINAL_UNLOCK_WINDOW_MS = 10 * 60 * 1000;
const TERMINAL_UNLOCK_MAX_FAILURES = 5;
const TERMINAL_UNLOCK_BLOCK_MS = 15 * 60 * 1000;
const TERMINAL_OUTPUT_MAX_CHARS = 60000;
const TERMINAL_COMMAND_TIMEOUT_MS = 120 * 1000;
const TERMINAL_HISTORY_MAX = 200;
const TERMINAL_AUDIT_FILE = path.join(process.cwd(), 'data', 'crystelf', 'debug', 'terminal-audit.log');
const TERMINAL_BUFFER_MAX = 400000;
const isWindows = process.platform === 'win32';
const terminalCommands = [
  'dir', 'cd', 'echo', 'type', 'cls', 'del', 'copy', 'move', 'mkdir', 'rmdir', 'ren',
  'ping', 'ipconfig', 'netstat', 'tasklist', 'taskkill', 'systeminfo', 'where', 'whoami',
  'node', 'npm', 'pnpm', 'git', 'curl', 'certutil', 'findstr', 'more', 'attrib', 'chkdsk',
  'ls', 'cat', 'pwd', 'grep', 'rm', 'cp', 'mv', 'touch', 'ps', 'kill', 'df', 'du',
];

function terminateTerminalChild(child) {
  if (!child?.pid) return;
  const killShell = () => { try { child.kill('SIGKILL'); } catch {} };
  if (!isWindows) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { killShell(); }
    return;
  }
  // taskkill uses a PID. Only start it while the shell is still alive.
  if (child.exitCode !== null || child.signalCode !== null) return;
  return new Promise(resolve => {
    let killer;
    try {
      killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      killShell();
      resolve();
      return;
    }
    const timeout = setTimeout(() => {
      try { killer.kill(); } catch {}
      finish(1);
    }, 5000);
    let finished = false;
    function finish(code) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (code !== 0 && child.exitCode === null && child.signalCode === null) killShell();
      resolve();
    }
    killer.once('exit', finish);
    killer.once('error', () => finish(1));
  });
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function cleanOutput(text) {
  return text.replace(/\r/g, '').split('\n').map(line => line.replace(/^[A-Za-z]:\\[^>]*>/, '')).join('\n');
}

export function createTerminalRoutes(options = {}) {
  const {
    ConfigControl,
    getWebConsoleConfig,
    parseRequestBody,
    sendJson,
    getHttpErrorStatus,
    logger,
    webConsoleAuth,
    terminalCwd = process.cwd(),
    terminalAuditFile = TERMINAL_AUDIT_FILE,
    terminalSessionTtlMs = TERMINAL_SESSION_TTL_MS,
    spawnTerminalShell = spawn,
    stopTerminalShell = terminateTerminalChild,
  } = options;
  const { rejectReadOnly } = createRouteUtils(options);
  const terminalSessions = new Map();
  const terminalUnlockAttempts = new Map();
  const terminalHistory = [];
  const stoppingChildren = new Set();
  const rootCwd = path.resolve(terminalCwd);
  let closed = false;
  let sessionPolicyTimer;

  function getUnlockAttemptKey(req) {
    return String(req?.socket?.remoteAddress || 'unknown').trim() || 'unknown';
  }

  function getUnlockAttemptState(key, now = Date.now()) {
    for (const [candidate, state] of terminalUnlockAttempts) {
      const expiresAt = Math.max(
        Number(state.blockedUntil || 0),
        Number(state.windowStartedAt || 0) + TERMINAL_UNLOCK_WINDOW_MS,
      );
      if (expiresAt <= now) terminalUnlockAttempts.delete(candidate);
    }
    return terminalUnlockAttempts.get(key) || { failures: 0, windowStartedAt: now, blockedUntil: 0 };
  }

  function recordUnlockFailure(key, state, now = Date.now()) {
    const sameWindow = now - Number(state.windowStartedAt || 0) < TERMINAL_UNLOCK_WINDOW_MS;
    const failures = (sameWindow ? Number(state.failures || 0) : 0) + 1;
    const next = {
      failures,
      windowStartedAt: sameWindow ? Number(state.windowStartedAt) : now,
      blockedUntil: failures >= TERMINAL_UNLOCK_MAX_FAILURES ? now + TERMINAL_UNLOCK_BLOCK_MS : 0,
    };
    terminalUnlockAttempts.set(key, next);
    return next;
  }

  function getExpectedToken(config = getWebConsoleConfig?.()) {
    return String(config?.authToken ?? ConfigControl?.get('config')?.webConsoleToken ?? '').trim();
  }

  function getAuthSession(req) {
    if (!webConsoleAuth) return { authorized: true, sessionId: null };
    return webConsoleAuth.parseWebConsoleSession(req);
  }

  function pruneSessions() {
    if (!terminalSessions.size) return;
    const now = Date.now();
    const config = getWebConsoleConfig?.();
    const expectedToken = getExpectedToken(config);
    for (const [token, session] of terminalSessions) {
      if (config?.readOnly || !expectedToken || session.authToken !== expectedToken || session.expiresAt <= now) {
        destroySession(token);
      }
    }
  }

  function refreshSession(token, session) {
    session.expiresAt = Date.now() + terminalSessionTtlMs;
    clearTimeout(session.expiryTimer);
    session.expiryTimer = setTimeout(() => destroySession(token), terminalSessionTtlMs);
    session.expiryTimer.unref?.();
  }

  function destroySession(token, { timedOut = false } = {}) {
    const session = terminalSessions.get(token);
    if (!session) return;
    terminalSessions.delete(token);
    clearTimeout(session.expiryTimer);
    session.releaseAuth?.();
    if (!terminalSessions.size) {
      clearInterval(sessionPolicyTimer);
      sessionPolicyTimer = null;
    }
    const pending = session.pending;
    session.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve({ code: -1, output: '', timedOut, dead: true });
    }
    const child = session.child;
    if (child) {
      let stopping;
      try {
        stopping = Promise.resolve(stopTerminalShell(child)).catch(() => {});
      } catch {
        stopping = Promise.resolve();
      }
      stopping = stopping.finally(() => {
        child.stdin.destroy?.();
        child.stdout.destroy?.();
        child.stderr.destroy?.();
      });
      stoppingChildren.add(stopping);
      void stopping.then(() => stoppingChildren.delete(stopping));
    }
  }

  async function closeTerminalSessions() {
    closed = true;
    for (const token of terminalSessions.keys()) destroySession(token);
    await Promise.all(stoppingChildren);
  }

  function writeAudit(entry) {
    if (!terminalAuditFile) return;
    try {
      const line = `${JSON.stringify({ time: new Date().toISOString(), ...entry }, null, 2)}\n`;
      fs.mkdir(path.dirname(terminalAuditFile), { recursive: true })
        .then(() => fs.appendFile(terminalAuditFile, line, 'utf8'))
        .catch(() => {});
    } catch {
      // 审计失败不影响主流程
    }
  }

  function getUsableSession(token, req) {
    const auth = getAuthSession(req);
    const session = terminalSessions.get(token);
    return auth.authorized && session?.ready && session.authSessionId === auth.sessionId ? session : null;
  }

  function writeToShell(session, text) {
    // Windows cmd 管道的输入、输出都按 GBK 处理。
    session.child.stdin.write(isWindows ? iconv.encode(`${text}\r\n`, 'gbk') : `${text}\n`);
  }

  function appendOutput(session, pending, text) {
    session.buffer += text;
    if (session.buffer.length > TERMINAL_BUFFER_MAX) {
      const dropped = session.buffer.length - TERMINAL_BUFFER_MAX / 2;
      session.buffer = session.buffer.slice(dropped);
      pending.droppedChars += dropped;
    }
  }

  function collectStdout(token, session, pending, text) {
    // Only stdout contains the protocol trailer. Keep split markers across chunks
    // and keep stderr out of the exit-code and cwd lines.
    const marker = `${pending.sentinel} `;
    pending.stdoutTail += text;
    const idx = pending.stdoutTail.indexOf(marker);
    if (idx === -1) {
      let keep = Math.min(marker.length - 1, pending.stdoutTail.length);
      while (keep && !pending.stdoutTail.endsWith(marker.slice(0, keep))) keep--;
      const end = pending.stdoutTail.length - keep;
      appendOutput(session, pending, pending.stdoutTail.slice(0, end));
      pending.stdoutTail = pending.stdoutTail.slice(end);
      return;
    }
    appendOutput(session, pending, pending.stdoutTail.slice(0, idx));
    pending.stdoutTail = pending.stdoutTail.slice(idx);
    const codeEnd = pending.stdoutTail.indexOf('\n');
    const trailerEnd = pending.stdoutTail.indexOf(`${pending.sentinel}_END`, codeEnd + 1);
    if (codeEnd < 0 || trailerEnd < 0) {
      if (pending.stdoutTail.length > TERMINAL_BUFFER_MAX) destroySession(token);
      return;
    }
    const code = pending.stdoutTail.slice(marker.length, codeEnd).trim();
    const cwdText = pending.stdoutTail.slice(codeEnd + 1, trailerEnd);
    const reportedCwd = (isWindows ? cleanOutput(cwdText) : cwdText).replace(/\n$/, '');
    session.cwd = path.isAbsolute(reportedCwd) ? reportedCwd : null;
    const output = cleanOutput(session.buffer).replace(/^\n+|\n+$/g, '');
    session.buffer = '';
    clearTimeout(pending.timer);
    session.pending = null;
    pending.resolve({
      code: /^-?\d+$/.test(code) ? Number(code) : -1,
      output: output.slice(0, TERMINAL_OUTPUT_MAX_CHARS),
      timedOut: false,
      dead: false,
    });
  }

  function runInShell(token, session, command, timeoutMs = TERMINAL_COMMAND_TIMEOUT_MS) {
    if (session.pending) return Promise.resolve({ busy: true });
    if (!session.child || terminalSessions.get(token) !== session) return Promise.resolve({ dead: true });
    return new Promise(resolve => {
      const sentinel = `__TS_${crypto.randomBytes(12).toString('hex')}__`;
      session.buffer = '';
      session.pending = {
        sentinel,
        stdoutTail: '',
        droppedChars: 0,
        sentUpTo: 0,
        resolve,
        timer: setTimeout(() => destroySession(token, { timedOut: true }), timeoutMs),
      };
      try {
        if (command) writeToShell(session, command);
        // 同时记录命令退出码与 shell 当前目录。补全请求只读取已记录的目录。
        writeToShell(session, isWindows
          ? `echo ${sentinel} %errorlevel%&cd&echo ${sentinel}_END`
          : `printf '${sentinel} %s\\n' "$?"; command pwd -P; printf '${sentinel}_END\\n'`);
      } catch {
        destroySession(token);
      }
    });
  }

  async function startShell(token, session) {
    const child = spawnTerminalShell(isWindows ? 'cmd.exe' : 'sh', isWindows ? ['/D', '/Q', '/K'] : [], {
      cwd: rootCwd,
      env: process.env,
      windowsHide: true,
      detached: !isWindows,
    });
    session.child = child;
    const stdoutDecoder = iconv.getDecoder(isWindows ? 'gbk' : 'utf8');
    const stderrDecoder = iconv.getDecoder(isWindows ? 'gbk' : 'utf8');
    child.stdout.on('data', chunk => {
      const text = stdoutDecoder.write(chunk);
      if (session.pending) collectStdout(token, session, session.pending, text);
    });
    child.stderr.on('data', chunk => {
      const text = stderrDecoder.write(chunk);
      if (session.pending) appendOutput(session, session.pending, text);
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('error', () => destroySession(token));
    }
    child.once('error', () => destroySession(token));
    child.once('exit', () => destroySession(token));
    child.once('close', () => destroySession(token));
    child.stdin.on('error', () => destroySession(token));
    const result = await runInShell(token, session, '', 15000);
    if (result.dead) throw new Error(result.timedOut ? '终端进程启动超时' : '终端进程启动失败');
    session.ready = true;
  }

  async function completePath(session, lastToken) {
    if (!session.cwd || /[\u0000-\u001f\u007f]/.test(lastToken)) return [];
    const slashIdx = Math.max(lastToken.lastIndexOf('/'), lastToken.lastIndexOf('\\'));
    const prefix = lastToken.slice(0, slashIdx + 1);
    const partial = lastToken.slice(slashIdx + 1).toLowerCase();
    const dirPrefix = prefix.replace(/[\\/]/g, path.sep);
    if (isWindows && (/^[A-Za-z]:[^\\]/.test(dirPrefix) || /^[\\]{2}/.test(dirPrefix))) return [];
    try {
      const realRoot = await fs.realpath(rootCwd);
      // Verify the live cwd and requested directory independently, including symlink resolution.
      if (!isWithin(rootCwd, session.cwd) && !isWithin(realRoot, session.cwd)) return [];
      const cwd = await fs.realpath(session.cwd);
      if (!isWithin(realRoot, cwd)) return [];
      const dir = path.resolve(cwd, dirPrefix || '.');
      if (!isWithin(realRoot, dir) && !isWithin(rootCwd, dir)) return [];
      const realDir = await fs.realpath(dir);
      if (!isWithin(realRoot, realDir)) return [];
      return (await fs.readdir(realDir))
        .filter(name => name.toLowerCase().startsWith(partial) && name.toLowerCase() !== partial)
        .sort()
        .slice(0, 30)
        .map(name => `${prefix}${name}`);
    } catch {
      return [];
    }
  }

  function sendLocked(res, error = '终端未解锁或会话已过期') {
    sendJson(res, { success: false, error, code: 'TERMINAL_LOCKED' }, 403);
    return true;
  }

  async function handle(req, res, url) {
    const route = url.pathname;
    if (!route.startsWith('/api/terminal/')) return false;
    pruneSessions();
    const token = String(req?.headers?.['x-terminal-session'] || '');
    const session = getUsableSession(token, req);
    if (route === '/api/terminal/status') {
      sendJson(res, {
        success: true,
        unlocked: Boolean(session),
        expiresAt: session ? new Date(session.expiresAt).toISOString() : '',
        platform: process.platform,
        cwd: session?.cwd || rootCwd,
      });
      return true;
    }

    if (route === '/api/terminal/lock' && req.method === 'POST') {
      if (session) destroySession(token);
      sendJson(res, { success: true });
      return true;
    }

    if (route === '/api/terminal/unlock' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      if (closed) return sendLocked(res);
      try {
        const body = await parseRequestBody(req);
        pruneSessions();
        if (rejectReadOnly(req, res)) return true;
        const auth = getAuthSession(req);
        if (closed || !auth.authorized) return sendLocked(res);
        const unlockKey = getUnlockAttemptKey(req);
        const now = Date.now();
        const attemptState = getUnlockAttemptState(unlockKey, now);
        if (Number(attemptState.blockedUntil || 0) > now) {
          const retryAfterSeconds = Math.max(1, Math.ceil((attemptState.blockedUntil - now) / 1000));
          writeAudit({ action: 'unlock', ok: false, ip: req.socket?.remoteAddress || '', rateLimited: true });
          sendJson(res, {
            success: false,
            error: `解锁尝试过于频繁，请 ${retryAfterSeconds} 秒后再试。`,
            code: 'TERMINAL_UNLOCK_RATE_LIMITED',
            retryAfterSeconds,
          }, 429);
          return true;
        }
        const expected = getExpectedToken();
        const password = String(body?.password || '');
        const passwordDigest = crypto.createHash('sha256').update(password).digest();
        const expectedDigest = crypto.createHash('sha256').update(String(expected || '')).digest();
        if (!expected || !crypto.timingSafeEqual(passwordDigest, expectedDigest)) {
          const nextAttempt = recordUnlockFailure(unlockKey, attemptState, now);
          writeAudit({
            action: 'unlock',
            ok: false,
            ip: req.socket?.remoteAddress || '',
            failures: nextAttempt.failures,
            blocked: Number(nextAttempt.blockedUntil || 0) > now,
          });
          sendJson(res, { success: false, error: '口令不正确，无法解锁终端。' }, 403);
          return true;
        }
        terminalUnlockAttempts.delete(unlockKey);

        const current = getUsableSession(token, req);
        const sessionToken = current ? token : crypto.randomBytes(24).toString('base64url');
        const unlocked = current || { authToken: expected, authSessionId: auth.sessionId, ip: req.socket?.remoteAddress || '' };
        if (!current) {
          terminalSessions.set(sessionToken, unlocked);
          refreshSession(sessionToken, unlocked);
          if (!sessionPolicyTimer) {
            sessionPolicyTimer = setInterval(pruneSessions, 1000);
            sessionPolicyTimer.unref?.();
          }
          try {
            if (auth.sessionId) {
              unlocked.releaseAuth = webConsoleAuth.watchWebConsoleSession(auth.sessionId, Number(auth.session.exp), () => destroySession(sessionToken));
            }
            if (!terminalSessions.has(sessionToken)) return sendLocked(res);
            await startShell(sessionToken, unlocked);
          } catch (error) {
            destroySession(sessionToken);
            sendJson(res, { success: false, error: error.message }, 500);
            return true;
          }
        }
        pruneSessions();
        if (rejectReadOnly(req, res)) return true;
        if (getUsableSession(sessionToken, req) !== unlocked) return sendLocked(res);
        refreshSession(sessionToken, unlocked);
        writeAudit({ action: 'unlock', ok: true, ip: unlocked.ip });
        sendJson(res, { success: true, data: { token: sessionToken, expiresAt: new Date(unlocked.expiresAt).toISOString() } });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }

    if ((route === '/api/terminal/exec' || route === '/api/terminal/complete') && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      if (!session) return sendLocked(res);
      try {
        const body = await parseRequestBody(req);
        pruneSessions();
        if (rejectReadOnly(req, res)) return true;
        if (getUsableSession(token, req) !== session) return sendLocked(res);
        if (session.pending) {
          sendJson(res, { success: false, error: '上一条命令还在执行中，请稍候。', code: 'TERMINAL_BUSY' }, 409);
          return true;
        }
        if (route === '/api/terminal/complete') {
          const input = String(body?.input || '');
          const lastToken = input.match(/\S*$/)?.[0] || '';
          let candidates;
          if (input.trimStart() === lastToken && !/[\\/]/.test(lastToken)) {
            const history = terminalHistory.map(item => item.command).filter(command => !/\s/.test(command));
            candidates = [...new Set([...terminalCommands, ...history])]
              .filter(command => command.toLowerCase().startsWith(lastToken.toLowerCase()) && command !== lastToken)
              .sort();
          } else {
            candidates = await completePath(session, lastToken);
          }
          pruneSessions();
          if (rejectReadOnly(req, res)) return true;
          if (getUsableSession(token, req) !== session) return sendLocked(res);
          sendJson(res, { success: true, data: { candidates, lastToken } });
          return true;
        }

        const command = String(body?.command || '').trim();
        if (!command) {
          sendJson(res, { success: false, error: '命令不能为空。' }, 400);
          return true;
        }
        refreshSession(token, session);
        const startedAt = Date.now();
        const result = await runInShell(token, session, command);
        pruneSessions();
        if (rejectReadOnly(req, res)) return true;
        if (result.dead || getUsableSession(token, req) !== session) {
          return sendLocked(res, result.timedOut ? '命令超时（120 秒），终端进程已被强制终止，请重新解锁。' : '终端进程已退出，请重新解锁。');
        }
        const elapsedMs = Date.now() - startedAt;
        terminalHistory.push({ time: new Date().toISOString(), command, code: result.code, elapsedMs });
        if (terminalHistory.length > TERMINAL_HISTORY_MAX) terminalHistory.shift();
        writeAudit({ action: 'exec', command: command.slice(0, 500), code: result.code, elapsedMs, ip: session.ip });
        sendJson(res, { success: true, data: { command, code: result.code, output: result.output, timedOut: false, elapsedMs } });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }

    if (route === '/api/terminal/history') {
      if (!session) return sendLocked(res);
      sendJson(res, { success: true, items: terminalHistory.slice(-50).reverse() });
      return true;
    }

    if (route === '/api/terminal/output' && req.method === 'GET') {
      if (!session) return sendLocked(res);
      const { pending, buffer } = session;
      if (!pending) {
        sendJson(res, { success: true, data: { chunk: '', done: true, finished: null } });
        return true;
      }
      const chunk = buffer.slice(Math.max(0, pending.sentUpTo - pending.droppedChars));
      pending.sentUpTo = pending.droppedChars + buffer.length;
      sendJson(res, { success: true, data: { chunk: cleanOutput(chunk), done: false, finished: null } });
      return true;
    }

    return false;
  }

  logger?.info?.('[webConsole] Root 终端路由已装载（口令解锁 · 持久 shell 会话）');
  return { handle, closeTerminalSessions };
}
