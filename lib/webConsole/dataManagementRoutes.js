import { createRouteUtils } from './routeUtils.js';

function readObjectBody(parseRequestBody) {
  return async function readOptionalObjectBody(req) {
    let body;
    try {
      body = await parseRequestBody(req);
    } catch (error) {
      if (Number(error?.statusCode) >= 400) throw error;
      const bad = new Error('请求体不是合法 JSON');
      bad.statusCode = 400;
      bad.code = 'DATA_MANAGEMENT_REQUEST_BODY_INVALID';
      throw bad;
    }
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  };
}

export function createDataManagementRoutes(options = {}) {
  const {
    buildDataManagementOverviewPayload,
    previewDataManagementCleanupPayload,
    exportDataManagementPayload,
    applyDataManagementCleanupPayload,
    importDataManagementPayload,
    listDataManagementBackupsPayload,
    getDataManagementBackupPayload,
    parseRequestBody,
    sendJson,
    recordWebConsoleOperation,
  } = options;
  const { rejectReadOnly, sendRouteError } = createRouteUtils(options);
  const readOptionalObjectBody = readObjectBody(parseRequestBody);

  function recordAudit(req, url, action, details = {}) {
    if (typeof recordWebConsoleOperation !== 'function') return;
    try {
      recordWebConsoleOperation({
        action,
        method: String(req?.method || 'POST').toUpperCase(),
        path: url.pathname,
        statusCode: 200,
        clientIp: String(req?.socket?.remoteAddress || '').trim(),
        userAgent: String(req?.headers?.['user-agent'] || '').trim(),
        details,
      });
    } catch {
      // 审计失败不阻断已完成的备份/清理动作
    }
  }

  async function handle(req, res, url) {
    if (url.pathname === '/api/data-management/overview' && req.method === 'GET') {
      try {
        sendJson(res, await buildDataManagementOverviewPayload());
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/data-management/backups' && req.method === 'GET') {
      try {
        sendJson(res, listDataManagementBackupsPayload());
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/data-management/backup' && req.method === 'GET') {
      try {
        sendJson(res, getDataManagementBackupPayload({ id: url.searchParams.get('id') || '' }));
      } catch (error) {
        sendRouteError(res, error, 404);
      }
      return true;
    }

    if (url.pathname === '/api/data-management/preview' && req.method === 'POST') {
      try {
        const body = await readOptionalObjectBody(req);
        sendJson(res, await previewDataManagementCleanupPayload(body));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/data-management/export' && req.method === 'POST') {
      try {
        const body = await readOptionalObjectBody(req);
        const result = await exportDataManagementPayload(body);
        recordAudit(req, url, 'data_management_export', {
          datasets: Array.isArray(result?.document?.datasets) ? result.document.datasets : [],
          counts: result?.counts || {},
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/data-management/cleanup' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await applyDataManagementCleanupPayload(body);
        recordAudit(req, url, 'data_management_cleanup', {
          deleted: result?.deleted || {},
          backupId: result?.backup?.id || '',
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/data-management/import' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await importDataManagementPayload(body);
        recordAudit(req, url, 'data_management_import', {
          created: result?.imported?.created || 0,
          updated: result?.imported?.updated || 0,
          skipped: result?.imported?.skipped || 0,
          totalInput: result?.imported?.totalInput || 0,
          backupId: result?.backup?.id || '',
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    return false;
  }

  return { handle };
}
