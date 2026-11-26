import { getWebConsoleDisplayUrl } from './webConsoleConfig.js';
import { acquireInstanceLock } from './instanceLock.js';

export function maskLoginTokenForLog(token = '') {
  const value = String(token || '').trim();
  if (!value) {
    return '(empty)';
  }
  const crystelfPrefix = 'crystelf-';
  if (value.startsWith(crystelfPrefix)) {
    const rest = value.slice(crystelfPrefix.length);
    if (rest.length <= 4) {
      return `${crystelfPrefix}****`;
    }
    return `${crystelfPrefix}${rest.slice(0, 4)}****`;
  }
  if (value.length <= 6) {
    return `****(len=${value.length})`;
  }
  return `${value.slice(0, 2)}****(len=${value.length})`;
}

export function createWebConsoleRuntime(options = {}) {
  const http = options.http;
  const fs = options.fs;
  const publicDir = String(options.publicDir || '');
  const logger = options.logger || { info: () => {} };
  const getWebConsoleConfig = typeof options.getWebConsoleConfig === 'function'
    ? options.getWebConsoleConfig
    : (() => ({ enabled: false }));
  const createHandler = typeof options.createHandler === 'function'
    ? options.createHandler
    : (() => ((req, res) => res.end()));
  const ensureWebConsoleAuthToken = typeof options.ensureWebConsoleAuthToken === 'function'
    ? options.ensureWebConsoleAuthToken
    : (async () => ({ token: '', generated: false }));
  const notifyMaster = typeof options.notifyMaster === 'function'
    ? options.notifyMaster
    : null;
  const buildStartupSelfCheckPayload = typeof options.buildStartupSelfCheckPayload === 'function'
    ? options.buildStartupSelfCheckPayload
    : null;
  const formatStartupSelfCheckLines = typeof options.formatStartupSelfCheckLines === 'function'
    ? options.formatStartupSelfCheckLines
    : null;
  const instanceLockFile = String(options.instanceLockFile || '').trim();
  const instanceLockStaleMs = Math.max(1000, Number(options.instanceLockStaleMs || 0) || 90000);
  const instanceLockHeartbeatMs = Math.max(1000, Number(options.instanceLockHeartbeatMs || 0) || 15000);

  const drainTimeoutMs = Number(options.drainTimeoutMs) > 0 ? Number(options.drainTimeoutMs) : 5000;
  // 关闭总超时：drain / onStopping / onStop 中任何一个挂起都不能永久锁住数据目录。
  const shutdownTimeoutMs = Math.max(1000, Number(options.shutdownTimeoutMs) > 0 ? Number(options.shutdownTimeoutMs) : 45_000);
  const acquireOwnership = options.acquireOwnership || (() => {
    if (!instanceLockFile) return () => {};
    return acquireInstanceLock({
      lockFile: instanceLockFile,
      staleMs: instanceLockStaleMs,
      heartbeatMs: instanceLockHeartbeatMs,
      logger,
    }).release;
  });
  let runtime = null;
  let currentInfo = null;
  let transitions = Promise.resolve();

  function serialize(operation) {
    const next = transitions.then(operation);
    transitions = next.catch(() => {});
    return next;
  }

  function listen(server, port, host) {
    return new Promise((resolve, reject) => {
      function onError(error) {
        server.off('listening', onListening);
        reject(error);
      }
      function onListening() {
        server.off('error', onError);
        resolve();
      }
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(port, host);
      } catch (error) {
        server.off('error', onError);
        onError(error);
      }
    });
  }

  function createTrackedServer(state, handler) {
    const server = http.createServer((req, res) => {
      if (state.stopping) {
        res.writeHead(503, { Connection: 'close' });
        res.end();
        return;
      }
      const writeHead = res.writeHead;
      res.writeHead = function (statusCode, ...args) {
        // Headers passed directly to writeHead are not returned by getHeader().
        const headers = typeof args[0] === 'string' ? args[1] : args[0];
        const contentType = Object.entries(headers || {}).find(([key]) => key.toLowerCase() === 'content-type')?.[1]
          || res.getHeader('Content-Type');
        if (String(contentType || '').toLowerCase().startsWith('text/event-stream')) {
          state.eventStreams.add(res);
        }
        return writeHead.call(this, statusCode, ...args);
      };
      const removeResponse = () => state.eventStreams.delete(res);
      res.once('finish', removeResponse);
      res.once('close', removeResponse);
      const pending = Promise.resolve().then(() => handler(req, res)).catch(error => {
        logger.error?.(`[webConsole] 请求处理失败: ${error.message}`);
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(500);
          res.end();
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
      state.requests.add(pending);
      void pending.finally(() => {
        state.requests.delete(pending);
        // A request already in progress can subscribe after shutdown starts.
        if (state.stopping) {
          closeEventStreams(state);
          server.closeIdleConnections?.();
        }
      });
    });
    server.on('connection', socket => {
      state.sockets.add(socket);
      socket.once('close', () => state.sockets.delete(socket));
    });
    return server;
  }

  function closeEventStreams(state) {
    for (const res of state.eventStreams) {
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }

  async function drainHttp(state) {
    const { server, sockets, requests } = state;
    if (!server?.listening) return;
    const closed = new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    const timeout = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, drainTimeoutMs);
    timeout.unref?.();
    try {
      closeEventStreams(state);
      server.closeIdleConnections?.();
      await closed;
      // A closed client socket does not mean its asynchronous writes have settled.
      await Promise.allSettled(requests);
    } finally {
      clearTimeout(timeout);
    }
  }

  function createShutdownTimeoutError(phase) {
    const error = new Error(
      `Web 控制台关闭超时（${shutdownTimeoutMs}ms${phase ? `，阶段：${phase}` : ''}）。`
      + '数据目录仍保持锁定，可稍后重试停止。',
    );
    error.code = 'WEB_CONSOLE_SHUTDOWN_TIMEOUT';
    error.timeoutMs = shutdownTimeoutMs;
    error.phase = phase;
    return error;
  }

  async function shutdown(state) {
    state.stopping = true;
    currentInfo = null;
    let phase = 'drain';
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(createShutdownTimeoutError(phase)), shutdownTimeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([
        (async () => {
          const httpDrain = drainHttp(state);
          phase = 'onStopping';
          const stopServices = Promise.resolve().then(() => options.onStopping?.());
          const results = await Promise.allSettled([httpDrain, stopServices]);
          const failure = results.find(result => result.status === 'rejected');
          if (failure) throw failure.reason;
          phase = 'onStop';
          await options.onStop?.();
        })(),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
    // 超时/失败时故意不执行到这里：保留 state 与目录所有权，允许再次 stop 重试。
    state.release();
    runtime = null;
  }

  function getStartupSelfCheckSnapshot() {
    return currentInfo?.startupSelfCheck || null;
  }

  function logStartupSelfCheck(payload = {}) {
    const lines = typeof formatStartupSelfCheckLines === 'function'
      ? formatStartupSelfCheckLines(payload)
      : [];
    const fallbackLines = lines.length > 0
      ? lines
      : [`[webConsole] Startup self-check: ${payload?.summary?.status || 'unknown'}`];

    for (const line of fallbackLines) {
      if (/\bERROR\b/.test(line)) {
        logger.error(line);
      } else if (/\bWARN\b/.test(line) || /warnings=[1-9]/.test(line)) {
        logger.warn(line);
      } else {
        logger.info(line);
      }
    }
  }

  async function startInternal() {
    if (currentInfo) return currentInfo;
    if (runtime) await shutdown(runtime);

    let appConfig = getWebConsoleConfig();
    if (appConfig.enabled === false) return null;

    const state = {
      release: acquireOwnership(),
      server: null,
      stopping: false,
      sockets: new Set(),
      eventStreams: new Set(),
      requests: new Set(),
    };
    runtime = state;

    try {
      appConfig = getWebConsoleConfig();
      if (appConfig.enabled === false) {
        await shutdown(state);
        return null;
      }
      const tokenState = await ensureWebConsoleAuthToken();
      if (!appConfig.authToken && tokenState.token) {
        appConfig = { ...appConfig, authToken: tokenState.token };
      }
      if (!appConfig.authToken) throw new Error('控制台启动前必须先设置 webConsoleToken');
      await fs.promises.mkdir(publicDir, { recursive: true });

      const host = appConfig.host;
      const server = createTrackedServer(state, createHandler());
      state.server = server;
      let port = appConfig.port;
      for (;;) {
        try {
          await listen(server, port, host);
          break;
        } catch (error) {
          if (error?.code !== 'EADDRINUSE' || !appConfig.portAutoIncrement || port >= 65535) throw error;
          port += 1;
        }
      }
      server.on('error', error => logger.error?.(`[webConsole] HTTP 服务错误: ${error.message}`));
      port = server.address()?.port || port;
      const info = { host, port, url: getWebConsoleDisplayUrl({ host, port }) };
      await options.onStart?.();
      return await finishStartup(appConfig, info, tokenState);
    } catch (error) {
      if (runtime === state) {
        try {
          await shutdown(state);
        } catch (shutdownError) {
          logger.error?.(`[webConsole] 启动失败后的清理未完成，数据目录仍保持锁定: ${shutdownError.message}`);
        }
      }
      throw error;
    }
  }

  async function finishStartup(appConfig, info, tokenState) {
    let startupInfo = { ...info, authTokenGenerated: tokenState.generated === true };
    const { host } = info;
    logger.info(`[webConsole] Web console is running at ${info.url}`);
    logger.info(`[webConsole] Listen host: ${host}`);
    logger.info(`[webConsole] Login token: ${maskLoginTokenForLog(appConfig.authToken)}`);
    if (tokenState.generated) {
      logger.info('[webConsole] Login token was generated automatically and saved to config.webConsoleToken');
      if (notifyMaster) {
        Promise.resolve().then(() => notifyMaster(
          [
            '🔐 魔丸控制台首次初始化',
            '━━━━━━━━━━━━━━',
            `访问地址：${info.url}`,
            `登录口令：${appConfig.authToken}`,
            '',
            '口令已自动保存到配置文件，登录后可在设置中修改。',
          ].join('\n'),
          { label: '口令生成通知' },
        )).catch(() => {});
      }
    }
    if (buildStartupSelfCheckPayload) {
      try {
        const startupSelfCheck = await buildStartupSelfCheckPayload({
          appConfig,
          info: startupInfo,
          tokenState,
          publicDir,
        });
        startupInfo = { ...startupInfo, startupSelfCheck };
        logStartupSelfCheck(startupSelfCheck);
      } catch (error) {
        logger.warn(`[webConsole] Startup self-check failed: ${error.message}`);
      }
    }
    currentInfo = startupInfo;
    return currentInfo;
  }

  function start() {
    return serialize(startInternal);
  }

  function stop() {
    return serialize(() => runtime ? shutdown(runtime) : undefined);
  }

  function getInfo() {
    return currentInfo;
  }

  return {
    start,
    stop,
    getInfo,
    getStartupSelfCheckSnapshot,
  };
}
