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

  function createDrainTimeoutError(pendingCount) {
    const error = new Error(
      `Web 控制台请求排空超时（${drainTimeoutMs}ms 内仍有 ${pendingCount} 个请求未结束）。`
      + '需等待未结束请求完成后再试；控制台将保持锁定。',
    );
    error.code = 'WEB_CONSOLE_DRAIN_TIMEOUT';
    error.timeoutMs = drainTimeoutMs;
    error.phase = 'drain';
    error.pendingRequests = pendingCount;
    return error;
  }

  async function waitForRequestDrain(state) {
    const pending = Promise.allSettled(state.requests);
    if (!state.requests.size) return pending;
    // 已挂起的 handler 可能永不 settle：给 allSettled 再设一道 drainTimeoutMs 上限，
    // 否则第一次 stop 只能等总关闭超时，期间数据目录一直被占用。
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(createDrainTimeoutError(state.requests.size)), drainTimeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function drainHttp(state) {
    const { server, sockets } = state;
    if (server?.listening) {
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
      } finally {
        clearTimeout(timeout);
      }
    }
    // 即使 server 已不监听（第一次 drain 超时后重试），也必须在释放锁前确认
    // 异步 handler 真正结束：关闭 socket 不代表 handler 不再写数据。
    await waitForRequestDrain(state);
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

  function createShutdownBusyError(phase = 'onStop') {
    const error = new Error(
      `Web 控制台正在执行 ${phase} 关闭钩子；数据目录仍保持锁定，请等待当前关闭完成或失败后重试。`,
    );
    error.code = 'WEB_CONSOLE_SHUTDOWN_BUSY';
    error.phase = phase;
    return error;
  }

  function releaseRuntimeState(state) {
    if (!state.released) {
      state.release();
      state.released = true;
    }
    if (runtime === state) runtime = null;
  }

  async function shutdown(state) {
    state.stopping = true;
    currentInfo = null;
    // onStop 已成功后不再重复执行任何关闭阶段；旧链虽然超时，但工作已经实际完成。
    if (state.onStopCompleted) {
      releaseRuntimeState(state);
      return;
    }
    // 一个实例最多只有一个在途关闭钩子。超时不会取消 Promise，重试必须等它真正收口。
    if (state.onStopPending) throw createShutdownBusyError('onStop');
    if (state.onStoppingPending) throw createShutdownBusyError('onStopping');
    let phase = 'drain';
    // Promise.race 超时不会取消内层异步链：用取消标志阻止迟到的 onStop/清理，
    // 否则用户重试 start 后，旧链可能把新控制台关掉。
    let cancelled = false;
    let drainSettled = false;
    let servicesSettled = false;
    let timer;
    const updatePhase = () => {
      if (!drainSettled) phase = 'drain';
      else if (!servicesSettled) phase = 'onStopping';
      else phase = 'onStop';
    };
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        cancelled = true;
        reject(createShutdownTimeoutError(phase));
      }, shutdownTimeoutMs);
      timer.unref?.();
    });
    const operation = (async () => {
      const httpDrain = drainHttp(state).finally(() => {
        drainSettled = true;
        updatePhase();
      });
      let stopServices;
      stopServices = Promise.resolve().then(() => options.onStopping?.(state.handler)).finally(() => {
        servicesSettled = true;
        updatePhase();
        if (state.onStoppingPending === stopServices) state.onStoppingPending = null;
      });
      state.onStoppingPending = stopServices;
      const results = await Promise.allSettled([httpDrain, stopServices]);
      if (cancelled) return;
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      if (cancelled) return;
      updatePhase();
      const onStop = Promise.resolve()
        .then(() => options.onStop?.(state.handler))
        .then(
          () => {
            state.onStopCompleted = true;
            // 外层 stop 可能已超时，但迟到的成功仍代表关闭钩子实际完成。
            // 立即释放旧实例；releaseRuntimeState 只清理 runtime===state，不会误关新实例。
            if (cancelled) releaseRuntimeState(state);
          },
          error => {
            state.onStopCompleted = false;
            throw error;
          },
        )
        .finally(() => {
          if (state.onStopPending === onStop) state.onStopPending = null;
        });
      state.onStopPending = onStop;
      await onStop;
      // 成功可能恰好发生在外层超时前后：只要钩子已完成就自动收尾，避免竞态漏释放。
      if (state.onStopCompleted) releaseRuntimeState(state);
      if (cancelled) return;
    })();
    try {
      await Promise.race([operation, timeout]);
    } finally {
      clearTimeout(timer);
    }
    // 超时/失败时故意不执行到这里：保留 state 与目录所有权，允许再次 stop 重试。
    releaseRuntimeState(state);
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
      released: false,
      server: null,
      stopping: false,
      onStoppingPending: null,
      onStopPending: null,
      onStopCompleted: false,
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
      state.handler = createHandler();
      const server = createTrackedServer(state, state.handler);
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
