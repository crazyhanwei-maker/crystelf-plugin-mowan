import { createRouteUtils } from './routeUtils.js';

export function createConfigBackupRoutes(options = {}) {
  const {
    buildConfigBackupPayload,
    buildConfigHistoryPayload,
    buildConfigRestorePreviewPayload,
    parseRequestBody,
    restoreConfigBackupPayload,
    rollbackConfigHistoryPayload,
    sendJson,
    sendText,
  } = options;

  const { rejectReadOnly, sendRouteError } = createRouteUtils(options);
  const logger = options.logger || globalThis.logger;

  function sendConfigBackupError(res, error, routeLabel = '') {
    const statusCode = Number(error?.statusCode) || 500;
    // 日志保留状态码与业务 code，便于区分参数错误(400/409)和服务端故障(500)。
    logger?.warn?.(
      `[crystelf-plugin] 配置备份接口失败${routeLabel ? ` ${routeLabel}` : ''}: `
      + `HTTP ${statusCode} ${error?.code || ''} ${error?.message || ''}`.trim(),
    );
    sendRouteError(res, error, statusCode, { includeDetails: true });
  }

  async function handle(req, res, url) {
    if (url.pathname === '/api/config-backup') {
      // 只读导出与历史查看是读操作，不拦（只读模式只锁修改类接口）
      sendText(res, JSON.stringify(buildConfigBackupPayload(), null, 2), 200, 'application/json; charset=utf-8');
      return true;
    }
    if (url.pathname === '/api/config-history') {
      try {
        sendJson(res, await buildConfigHistoryPayload({
          limit: url.searchParams.get('limit'),
        }));
      } catch (error) {
        sendConfigBackupError(res, error, 'config-history');
      }
      return true;
    }
    if (url.pathname === '/api/config-history/rollback' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await rollbackConfigHistoryPayload(body));
      } catch (error) {
        sendConfigBackupError(res, error, 'config-history/rollback');
      }
      return true;
    }
    if (url.pathname === '/api/config-restore-preview' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, buildConfigRestorePreviewPayload(body));
      } catch (error) {
        sendConfigBackupError(res, error, 'config-restore-preview');
      }
      return true;
    }
    if (url.pathname === '/api/config-restore' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await restoreConfigBackupPayload(body));
      } catch (error) {
        sendConfigBackupError(res, error, 'config-restore');
      }
      return true;
    }
    return false;
  }

  return {
    handle,
  };
}
