export function createRouteUtils(options = {}) {
  const getWebConsoleConfig = typeof options.getWebConsoleConfig === 'function'
    ? options.getWebConsoleConfig
    : (() => ({ readOnly: false }));
  const sendJson = typeof options.sendJson === 'function' ? options.sendJson : (() => {});
  const getHttpErrorStatus = typeof options.getHttpErrorStatus === 'function'
    ? options.getHttpErrorStatus
    : ((error, fallbackStatus = 500) => Number(error?.statusCode || fallbackStatus));

  function rejectReadOnly(req, res, routeOptions = {}) {
    const allowBootstrap = routeOptions.allowBootstrap === true;
    // 默认只锁修改类操作，纯读取请求放行。个别 GET 会带凭据外呼（API 连接测试等），
    // 这类路由显式传 blockGet/strict 在只读模式下也拒绝，不要改全局 GET 语义。
    const blockGet = routeOptions.blockGet === true || routeOptions.strict === true;
    if (!allowBootstrap && !blockGet && (req?.method === 'GET' || req?.method === 'HEAD')) {
      return false;
    }
    if (getWebConsoleConfig().readOnly && !allowBootstrap) {
      sendJson(res, { success: false, error: 'Read-only mode' }, 403);
      return true;
    }
    return false;
  }

  function sendRouteError(res, error, fallbackStatus = 500, routeOptions = {}) {
    const payload = {
      success: false,
      error: error.message,
    };
    if (routeOptions.includeCode !== false) {
      payload.code = error.code || '';
    }
    if (routeOptions.includeDetails === true && error.details) {
      Object.assign(payload, error.details);
    }
    return sendJson(res, payload, getHttpErrorStatus(error, fallbackStatus));
  }

  return {
    rejectReadOnly,
    sendRouteError,
  };
}
