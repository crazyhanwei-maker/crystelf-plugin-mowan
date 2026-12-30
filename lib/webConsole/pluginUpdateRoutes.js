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
      bad.code = 'PLUGIN_UPDATE_REQUEST_BODY_INVALID';
      throw bad;
    }
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  };
}

export function createPluginUpdateRoutes(options = {}) {
  const {
    buildPluginUpdateOverviewPayload,
    previewPluginUpdatePayload,
    applyPluginUpdatePayload,
    getPluginUpdateTaskPayload,
    restartWebConsolePayload,
    getPluginUpdateBackupsPayload,
    previewPluginUpdateBackupRestorePayload,
    restorePluginUpdateBackupPayload,
    cleanupPluginUpdateBackupsPayload,
    updatePluginUpdateBackupSettingsPayload,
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
      // 审计失败不能阻断已完成的更新/重启动作
    }
  }

  async function handle(req, res, url) {
    if (url.pathname === '/api/plugin-update/overview' && req.method === 'GET') {
      try {
        const refresh = url.searchParams.get('refresh');
        const result = await buildPluginUpdateOverviewPayload({
          refresh: refresh === '1' || refresh === 'true',
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/task' && req.method === 'GET') {
      try {
        sendJson(res, getPluginUpdateTaskPayload());
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/preview' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await previewPluginUpdatePayload(body);
        recordAudit(req, url, 'plugin_update_preview', {
          remote: result?.remote?.name || '',
          state: result?.state || '',
          fileCount: result?.fileCount || 0,
          collisionCount: result?.collisions?.all?.length || 0,
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/apply' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await applyPluginUpdatePayload(body);
        recordAudit(req, url, 'plugin_update_apply', {
          remote: result?.job?.remote?.name || body?.remote || '',
          branch: result?.job?.branch || '',
          jobId: result?.job?.id || '',
          accepted: result?.accepted === true,
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/restart' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await restartWebConsolePayload(body);
        recordAudit(req, url, 'plugin_update_restart', {
          restartMode: result?.restartMode || '',
          scheduled: result?.scheduled === true,
          exitDelayMs: result?.exitDelayMs || 0,
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/backups' && req.method === 'GET') {
      try {
        const result = getPluginUpdateBackupsPayload();
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/backups/preview') {
      // 预览只读，只读模式也允许；POST 便于传递多选文件列表
      try {
        let body = {};
        if (req.method === 'POST') {
          body = await readOptionalObjectBody(req);
        } else {
          const id = url.searchParams.get('id') || '';
          body = { id };
        }
        const result = await previewPluginUpdateBackupRestorePayload(body);
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/backups/restore' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await restorePluginUpdateBackupPayload(body);
        recordAudit(req, url, 'plugin_update_backup_restore', {
          backupId: result?.id || body?.id || '',
          restoredCount: result?.restored?.length || 0,
          deletedCount: result?.deleted?.length || 0,
          skippedCount: result?.skipped?.length || 0,
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/backups/cleanup' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await cleanupPluginUpdateBackupsPayload(body);
        recordAudit(req, url, 'plugin_update_backup_cleanup', {
          explicit: result?.explicit === true,
          deletedCount: result?.deleted?.length || 0,
          freedBytes: result?.totalFreedBytes || 0,
          retentionDays: result?.retentionDays || 0,
        });
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/plugin-update/backups/settings' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await updatePluginUpdateBackupSettingsPayload(body);
        recordAudit(req, url, 'plugin_update_backup_settings', {
          retentionDays: result?.settings?.retentionDays || 0,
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
