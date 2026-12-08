import { createHash, timingSafeEqual } from 'node:crypto';
import { createRouteUtils } from './routeUtils.js';
import { parseChangelog } from '../system/changelogRenderer.js';
import Version from '../system/version.js';

export function createSettingsRoutes(options = {}) {
  const {
    buildApiSettingsPayload,
    buildEditableConfigPayload,
    buildFeatureToggleHelpPreviewPayload,
    buildLocalMemeScanPayload,
    buildOverviewPayload,
    buildPluginSettingsPayload,
    buildPrivateAiSafetyPayload,
    buildSkillConfigEditorPayload,
    ConfigControl,
    generateKnowledgeBaseFromWebPayload,
    getHttpErrorStatus,
    getSkillSecretSourceConfigs,
    logger,
    listPersonaPresets,
    savePersonaPreset,
    getPersonaPreset,
    deletePersonaPreset,
    manageFeatureToggle,
    parseRequestBody,
    precheckApiSettings,
    precheckPluginSettings,
    clearPrivateAiSafetyRecordsPayload,
    clearPrivateAiSafetyReviewCachePayload,
    recordWebConsoleOperation,
    pullRemoteMemeToLocal,
    restoreMaskedSkillConfigSecrets,
    saveApiSettings,
    saveEditableConfig,
    savePluginSettings,
    sendJson,
    testApiTargetConnection,
    testApiConnection,
    testImageApiConnection,
    testImageGenerationRuntime,
    testImageMonitorApiConnection,
    testMemeApiConnection,
    testSearchApiConnection,
    toggleFeatureState,
    unblockPrivateAiSafetyPayload,
    validateSkillConfigPayload,
    buildStorageOverview,
    previewStorageCleanup,
    applyStorageCleanup,
  } = options;

  const routeUtils = createRouteUtils(options);
  const readOnlyDisableAttempts = new Map();
  const READ_ONLY_DISABLE_WINDOW_MS = 10 * 60 * 1000;
  const READ_ONLY_DISABLE_MAX_FAILURES = 5;
  const READ_ONLY_DISABLE_BLOCK_MS = 15 * 60 * 1000;

  function securePasswordEqual(left = '', right = '') {
    const leftDigest = createHash('sha256').update(String(left)).digest();
    const rightDigest = createHash('sha256').update(String(right)).digest();
    return timingSafeEqual(leftDigest, rightDigest);
  }

  function getReadOnlyDisableAttemptState(key, now = Date.now()) {
    for (const [candidate, state] of readOnlyDisableAttempts) {
      const expiresAt = Math.max(
        Number(state.blockedUntil || 0),
        Number(state.windowStartedAt || 0) + READ_ONLY_DISABLE_WINDOW_MS,
      );
      if (expiresAt <= now) readOnlyDisableAttempts.delete(candidate);
    }
    return readOnlyDisableAttempts.get(key) || { failures: 0, windowStartedAt: now, blockedUntil: 0 };
  }

  function recordReadOnlyDisableFailure(key, state, now = Date.now()) {
    const sameWindow = now - Number(state.windowStartedAt || 0) < READ_ONLY_DISABLE_WINDOW_MS;
    const failures = (sameWindow ? Number(state.failures || 0) : 0) + 1;
    const next = {
      failures,
      windowStartedAt: sameWindow ? Number(state.windowStartedAt) : now,
      blockedUntil: failures >= READ_ONLY_DISABLE_MAX_FAILURES ? now + READ_ONLY_DISABLE_BLOCK_MS : 0,
    };
    readOnlyDisableAttempts.set(key, next);
    return next;
  }

  function rejectReadOnly(req, res, routeOptions = false) {
    const options = typeof routeOptions === 'boolean'
      ? { allowBootstrap: routeOptions }
      : (routeOptions || {});
    return routeUtils.rejectReadOnly(req, res, options);
  }

  // 带凭据外呼的 GET 测试（test/test-image/test-search 等）在只读模式下也必须拒绝；
  // 只对显式声明的路由生效，保持其他全局 GET 只读放行语义不变。
  function rejectReadOnlySideEffect(req, res) {
    return rejectReadOnly(req, res, { blockGet: true });
  }

  async function handle(req, res, url, context = {}) {
    const bootstrapMode = context.bootstrapMode === true;
    if (url.pathname === '/api/update-log') {
      // 更新日志：从 GIT.md 更新记录章节解析，只读接口
      try {
        sendJson(res, { success: true, currentVersion: Version.ver, versions: parseChangelog() });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, currentVersion: Version.ver, versions: [] }, 500);
      }
      return true;
    }
    if (url.pathname === '/api/persona-presets') {
      sendJson(res, { success: true, data: listPersonaPresets() });
      return true;
    }
    if (url.pathname === '/api/persona-presets/get') {
      try {
        const name = url.searchParams.get('name') || '';
        sendJson(res, { success: true, data: getPersonaPreset({ name }) });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 404));
      }
      return true;
    }
    if (url.pathname === '/api/persona-presets/save' && req.method === 'POST') {
      if (rejectReadOnly(req, res, bootstrapMode)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, { success: true, data: savePersonaPreset(body) });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 400));
      }
      return true;
    }
    if (url.pathname === '/api/persona-presets/delete' && req.method === 'POST') {
      if (rejectReadOnly(req, res, bootstrapMode)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, { success: true, data: deletePersonaPreset(body) });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 404));
      }
      return true;
    }
    if (url.pathname === '/api/config/editable') {
      sendJson(res, buildEditableConfigPayload());
      return true;
    }
    if (url.pathname === '/api/web-console/read-only/disable' && req.method === 'POST') {
      // 解除只读的专用口：不经过 rejectReadOnly，但必须校验登录口令并限制暴力尝试。
      try {
        const body = await parseRequestBody(req);
        const password = String(body?.password || '');
        const expected = String(ConfigControl.get('config')?.webConsoleToken || '');
        const attemptKey = String(req?.socket?.remoteAddress || 'unknown').trim() || 'unknown';
        const now = Date.now();
        const attemptState = getReadOnlyDisableAttemptState(attemptKey, now);
        if (Number(attemptState.blockedUntil || 0) > now) {
          const retryAfterSeconds = Math.max(1, Math.ceil((attemptState.blockedUntil - now) / 1000));
          sendJson(res, {
            success: false,
            error: `口令尝试过于频繁，请 ${retryAfterSeconds} 秒后再试。`,
            code: 'READ_ONLY_DISABLE_RATE_LIMITED',
            retryAfterSeconds,
          }, 429);
          return true;
        }
        if (!expected || !password || !securePasswordEqual(password, expected)) {
          recordReadOnlyDisableFailure(attemptKey, attemptState, now);
          sendJson(res, { success: false, error: '登录口令不正确，无法关闭只读模式。' }, 403);
          return true;
        }
        readOnlyDisableAttempts.delete(attemptKey);
        const currentConfig = ConfigControl.get('config') || {};
        await ConfigControl.set('config', { ...currentConfig, webConsoleReadOnly: false });
        if (typeof recordWebConsoleOperation === 'function') {
          recordWebConsoleOperation({
            action: 'web_console_readonly_disable',
            method: 'POST',
            path: '/api/web-console/read-only/disable',
            clientIp: String(req?.socket?.remoteAddress || '').trim(),
            userAgent: String(req?.headers?.['user-agent'] || '').trim(),
            statusCode: 200,
            details: { webConsoleReadOnly: false },
          });
        }
        sendJson(res, { success: true, data: { webConsoleReadOnly: false } });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    // ===== 日志与存储清理（第一版：插件调试日志 + 临时文件）=====
    // 预览只读；执行必须带 confirm:true，且写审计日志。类别白名单与路径边界在 storageCleanupConsole 里。
    if (url.pathname === '/api/system/storage/overview' && req.method === 'GET') {
      try {
        sendJson(res, { success: true, data: await buildStorageOverview() });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/system/storage/cleanup/preview' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, { success: true, data: await previewStorageCleanup(body) });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/system/storage/cleanup/apply' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        const result = await applyStorageCleanup(body);
        if (typeof recordWebConsoleOperation === 'function') {
          recordWebConsoleOperation({
            action: 'storage_cleanup_apply',
            method: 'POST',
            path: '/api/system/storage/cleanup/apply',
            clientIp: String(req?.socket?.remoteAddress || '').trim(),
            userAgent: String(req?.headers?.['user-agent'] || '').trim(),
            statusCode: 200,
            details: {
              category: result.category,
              retentionDays: result.retentionDays,
              processed: result.processed,
              freedBytes: result.freedBytes,
              failures: result.failures.length,
            },
          });
        }
        sendJson(res, { success: true, data: result });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings') {
      // 读取配置在只读模式下放行（只读只锁修改）
      sendJson(res, await buildPluginSettingsPayload());
      return true;
    }
    if (url.pathname === '/api/api-settings') {
      sendJson(res, buildApiSettingsPayload());
      return true;
    }
    if (url.pathname === '/api/api-settings/precheck' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, precheckApiSettings(body));
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/api-settings/save' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        const saved = await saveApiSettings(body);
        sendJson(res, {
          success: true,
          data: saved,
          historyPersisted: saved?.historyPersisted !== false,
          historyWarning: saved?.historyWarning || '',
        });
      } catch (error) {
        sendJson(
          res,
          { success: false, error: error.message, code: error.code || '' },
          getHttpErrorStatus(error, 500),
        );
      }
      return true;
    }
    if (url.pathname === '/api/api-settings/test') {
      if (rejectReadOnlySideEffect(req, res)) return true;
      sendJson(res, await testApiConnection());
      return true;
    }
    if (url.pathname === '/api/api-settings/test-target') {
      if (rejectReadOnlySideEffect(req, res)) return true;
      try {
        const body = req.method === 'POST' ? await parseRequestBody(req) : {};
        const target = body?.target || url.searchParams.get('target') || 'ai-main';
        const role = body?.role || url.searchParams.get('role') || 'primary';
        const draft = body?.payload !== undefined ? body.payload : (body?.draft ?? null);
        sendJson(res, await testApiTargetConnection(target, role, draft));
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/api-settings/test-image') {
      if (rejectReadOnlySideEffect(req, res)) return true;
      sendJson(res, await testImageApiConnection());
      return true;
    }
    if (url.pathname === '/api/api-settings/test-image-runtime' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await testImageGenerationRuntime(body));
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/api-settings/test-image-monitor') {
      if (rejectReadOnlySideEffect(req, res)) return true;
      sendJson(res, await testImageMonitorApiConnection());
      return true;
    }
    if (url.pathname === '/api/api-settings/test-search') {
      if (rejectReadOnlySideEffect(req, res)) return true;
      sendJson(res, await testSearchApiConnection());
      return true;
    }
    if (url.pathname === '/api/api-settings/test-meme' && req.method === 'POST') {
      if (rejectReadOnlySideEffect(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await testMemeApiConnection(body));
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, 500);
      }
      return true;
    }
    if (url.pathname === '/api/api-settings/test-meme') {
      if (rejectReadOnlySideEffect(req, res)) return true;
      sendJson(res, await testMemeApiConnection({
        character: url.searchParams.get('character'),
        emotion: url.searchParams.get('emotion'),
      }));
      return true;
    }
    if (url.pathname === '/api/api-settings/meme-local-scan' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await buildLocalMemeScanPayload(body));
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, 500);
      }
      return true;
    }
    if (url.pathname === '/api/api-settings/meme-pull' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await pullRemoteMemeToLocal(body));
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, 500);
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/knowledge-generate' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await generateKnowledgeBaseFromWebPayload(body));
      } catch (error) {
        logger.error(`[knowledge-generate] failed: ${error.stack || error.message}`);
        sendJson(
          res,
          { success: false, error: error.message, code: error.code || '' },
          getHttpErrorStatus(error, 500),
        );
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/skills-config') {
      sendJson(res, { success: true, data: buildSkillConfigEditorPayload() });
      return true;
    }
    if (url.pathname === '/api/plugin-settings/skills-config/validate' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        const config = validateSkillConfigPayload(body?.config || {});
        const definitions = Array.isArray(config.definitions) ? config.definitions : [];
        const toolCount = definitions.reduce((sum, item) => sum + (Array.isArray(item?.tools) ? item.tools.length : 0), 0);
        sendJson(res, {
          success: true,
          data: {
            config,
            summary: {
              definitionCount: definitions.length,
              toolCount,
            },
          },
        });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/skills-config/save' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        const sourceConfigs = getSkillSecretSourceConfigs(body?.source);
        const restoredConfig = restoreMaskedSkillConfigSecrets(body?.config || {}, sourceConfigs);
        const config = validateSkillConfigPayload(restoredConfig);
        await ConfigControl.set('skills', config);
        sendJson(res, {
          success: true,
          data: buildSkillConfigEditorPayload(),
          settings: await buildPluginSettingsPayload(),
        });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/skills-config/reset' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        await ConfigControl.set('skills', {});
        sendJson(res, {
          success: true,
          data: buildSkillConfigEditorPayload(),
          settings: await buildPluginSettingsPayload(),
        });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/private-ai-safety') {
      try {
        sendJson(res, await buildPrivateAiSafetyPayload());
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/private-ai-safety/unblock' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await unblockPrivateAiSafetyPayload(body));
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/private-ai-safety/clear-records' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, await clearPrivateAiSafetyRecordsPayload(body));
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/private-ai-safety/clear-cache' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await clearPrivateAiSafetyReviewCachePayload());
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/config/save' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        const saved = await saveEditableConfig(body);
        sendJson(res, {
          success: true,
          data: saved,
          historyPersisted: saved?.historyPersisted !== false,
          historyWarning: saved?.historyWarning || '',
        });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/precheck' && req.method === 'POST') {
      if (rejectReadOnly(req, res, bootstrapMode)) return true;
      try {
        const body = await parseRequestBody(req);
        sendJson(res, precheckPluginSettings({
          ...body,
          bootstrapMode,
        }));
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/save' && req.method === 'POST') {
      if (rejectReadOnly(req, res, bootstrapMode)) return true;
      try {
        const body = await parseRequestBody(req);
        const saved = await savePluginSettings({
          ...body,
          bootstrapMode,
        });
        sendJson(res, {
          success: true,
          data: saved,
          historyPersisted: saved?.historyPersisted !== false,
          historyWarning: saved?.historyPersisted === false
            ? String(saved.historyWarning || '配置历史记录写入失败')
            : '',
        });
      } catch (error) {
        sendJson(res, { success: false, error: error.message, code: error.code || '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/feature-manage' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        const result = await manageFeatureToggle(String(body?.action || ''));
        sendJson(res, { success: true, data: result, settings: await buildPluginSettingsPayload(), overview: buildOverviewPayload() });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    if (url.pathname === '/api/plugin-settings/help-preview') {
      try {
        sendJson(res, { success: true, data: await buildFeatureToggleHelpPreviewPayload() });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, 500);
      }
      return true;
    }
    if (url.pathname === '/api/features/toggle' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await parseRequestBody(req);
        if (!body.feature || typeof body.enabled !== 'boolean') {
          sendJson(res, { success: false, error: 'Bad request' }, 400);
          return true;
        }
        await toggleFeatureState(String(body.feature), body.enabled);
        sendJson(res, { success: true, features: buildOverviewPayload().features });
      } catch (error) {
        sendJson(res, { success: false, error: error.message }, 500);
      }
      return true;
    }
    if (url.pathname === '/api/tts/models/refresh' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const { refreshTtsModelsAndGetSummary } = await import('../ai/ttsRegistry.js');
        const result = await refreshTtsModelsAndGetSummary();
        sendJson(res, {
          success: Boolean(result?.success),
          error: result?.success ? '' : (result?.error || '刷新失败'),
          count: result?.count || 0,
          summary: result?.summary || '',
        });
      } catch (error) {
        logger.error(`[tts-models-refresh] failed: ${error.stack || error.message}`);
        sendJson(res, { success: false, error: error.message, count: 0, summary: '' }, getHttpErrorStatus(error, 500));
      }
      return true;
    }
    return false;
  }

  return {
    handle,
  };
}
