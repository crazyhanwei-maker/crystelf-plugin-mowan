import { createRouteUtils } from './routeUtils.js';

// /zcode/inspect 用同一个 POST 既做只读投影，也做工作流/权限规则/MCP 的变更。
// 只读模式只能放行纯读取，不能因为路由名叫 inspect 就把变更一起放过去。
export function isAgentWorkbenchInspectMutation(payload = {}) {
  const action = String(payload?.action || 'all');
  const operation = String(payload?.operation || '');
  if (action === 'mcp') {
    // 只有空 operation + mode:'status' 是纯读取；默认（缺省）和 connect 都会启动
    // app-server/MCP 进程，可能执行 initialize/tools/list 甚至等待 OAuth，必须按写操作处理。
    if (operation) return true;
    return String(payload?.mode || 'connect') !== 'status';
  }
  if (action === 'workflow') return operation === 'delete' || operation === 'move';
  if (action === 'permissions') return operation === 'revoke';
  return false;
}

export function createAgentWorkbenchRoutes(options = {}) {
  const {
    buildAgentWorkbenchPayload,
    buildAgentWorkbenchVariantIntelligence,
    buildAgentWorkbenchModelBadges,
    buildAgentWorkbenchNativePayload,
    buildAgentWorkbenchUsageStats,
    addAgentWorkbenchCustomWorkspace,
    saveAgentWorkbenchProject,
    deleteAgentWorkbenchProject,
    browseAgentWorkbenchWorkspaces,
    archiveAgentWorkbenchTask,
    batchManageAgentWorkbenchTasks,
    backgroundAgentWorkbenchSession,
    cancelAgentWorkbenchTask,
    clearAgentWorkbenchZcodeState,
    closeAgentWorkbenchOpenCode,
    closeAgentWorkbenchOpenCodeRuntime,
    closeAgentWorkbenchTerminal,
    createAgentWorkbenchTask,
    createAgentWorkbenchTerminal,
    executeAgentWorkbenchSessionCommand,
    getAgentWorkbenchSessionDiff,
    getAgentWorkbenchSessionHistory,
    listAgentWorkbenchOpenCodeRuntimes,
    listAgentWorkbenchZcodeCapabilities,
    listAgentWorkbenchBackups,
    restoreAgentWorkbenchBackup,
    testAgentWorkbenchZcodeMcp,
    inspectAgentWorkbenchZcode,
    manageAgentWorkbenchOpenCodeMcp,
    listAgentWorkbenchProviderPresets,
    refreshAgentWorkbenchZcodeSessionState,
    getAgentWorkbenchTaskGitState,
    getAgentWorkbenchWorkspaceGitState,
    manageAgentWorkbenchWorkspaceGit,
    getAgentWorkbenchTask,
    getAgentWorkbenchTaskMessages,
    exportAgentWorkbenchTask,
    fetchAgentWorkbenchProviderModels,
    testAgentWorkbenchProvider,
    importAgentWorkbenchTask,
    setAgentWorkbenchTaskPinned,
    setAgentWorkbenchTaskPriority,
    stopAllAgentWorkbenchTasks,
    listAgentWorkbenchTerminals,
    manageAgentWorkbenchSession,
    manageAgentWorkbenchTaskGit,
    manageAgentWorkbenchWorktree,
    manageAgentWorkbenchFollowUps,
    parseRequestBody,
    readAgentWorkspaceImage,
    replyAgentWorkbenchPermission,
    replyAgentWorkbenchQuestion,
    rejectAgentWorkbenchQuestion,
    retryAgentWorkbenchTask,
    resumeAgentWorkbenchTask,
    resizeAgentWorkbenchTerminal,
    restoreAgentWorkbenchDiffFile,
    runAgentWorkbenchZcodeCheckpoint,
    saveAgentWorkbenchConfig,
    searchAgentWorkbenchWorkspace,
    sendJson,
    sendAgentWorkbenchTerminalInput,
    setAgentWorkbenchZcodeGoal,
    subscribeAgentWorkbenchEvents,
    updateAgentWorkbenchZcodeSessionConfig,
  } = options;
  const { rejectReadOnly, sendRouteError } = createRouteUtils(options);

  // 可选请求体：空 body 视为 {}，JSON null/数组也按 {} 处理；
  // 损坏 JSON 明确 400，不能落成 TypeError 后被路由兜底成 409。
  // 请求体过大等已带 statusCode/code 的错误必须原样抛出（例如 413），不能改写成 400。
  async function readOptionalObjectBody(req) {
    let payload;
    try {
      payload = await parseRequestBody(req);
    } catch (error) {
      if (error && Number(error.statusCode) >= 400) throw error;
      throw Object.assign(new Error('请求体不是合法的 JSON'), {
        statusCode: 400,
        code: 'AGENT_REQUEST_BODY_INVALID',
        cause: error,
      });
    }
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  }

  async function handle(req, res, url) {
    if (url.pathname === '/api/agent-workbench/events' && req.method === 'GET') {
      subscribeAgentWorkbenchEvents(req, res);
      return true;
    }
    // 思考档位智能：models.dev 表驱动收缩 + 协议语义换算（自定义值永远放行，新模型不等表更新）
    if (url.pathname === '/api/agent-workbench/variant-intelligence' && req.method === 'GET') {
      try {
        sendJson(res, buildAgentWorkbenchVariantIntelligence({
          model: url.searchParams.get('model') || '',
          providerId: url.searchParams.get('providerId') || '',
          providerProtocol: url.searchParams.get('providerProtocol') || '',
          mainProtocol: url.searchParams.get('mainProtocol') || '',
        }));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    // 模型徽章（视觉/上下文窗口）：models.dev 查表，管理模型的模型列表用
    if (url.pathname === '/api/agent-workbench/zcode/capabilities' && req.method === 'GET') {
      try {
        sendJson(res, await listAgentWorkbenchZcodeCapabilities(url.searchParams.get('workspace') || '', {
          taskId: url.searchParams.get('task') || '',
          force: url.searchParams.get('force') === '1',
        }));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/zcode/mcp-test' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await testAgentWorkbenchZcodeMcp(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    // ZCode app-server 查询：纯读取放行；工作流/权限/MCP 变更在只读模式下必须拒绝
    if (url.pathname === '/api/agent-workbench/zcode/inspect' && req.method === 'POST') {
      try {
        const payload = await readOptionalObjectBody(req);
        if (isAgentWorkbenchInspectMutation(payload) && rejectReadOnly(req, res)) return true;
        sendJson(res, await inspectAgentWorkbenchZcode(payload));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    // OpenCode MCP：状态、连接、断开、OAuth 授权
    if (url.pathname === '/api/agent-workbench/opencode/mcp' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await manageAgentWorkbenchOpenCodeMcp(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    // 运行时内置供应商预设（模型列表来自 ZCode 产物 zcode-builtin.json）
    if (url.pathname === '/api/agent-workbench/provider-presets' && req.method === 'GET') {
      try {
        sendJson(res, await listAgentWorkbenchProviderPresets({ refresh: url.searchParams.get('refresh') === '1' }));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/model-badges' && req.method === 'GET') {
      try {
        sendJson(res, buildAgentWorkbenchModelBadges((url.searchParams.get('models') || '').split(',')));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    // 供应商模型列表：管理模型里「获取模型」直接向供应商 /v1/models 拉取（草稿密钥可用，未填则回退已保存密钥）
    if (url.pathname === '/api/agent-workbench/provider-models' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await fetchAgentWorkbenchProviderModels(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 502);
      }
      return true;
    }
    // 供应商连接测试：发一次最小对话请求，验证地址/密钥/协议/模型
    if (url.pathname === '/api/agent-workbench/provider-test' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await testAgentWorkbenchProvider(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 502);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/workspace-image' && req.method === 'GET') {
      // 回复中 Markdown 相对路径图片的加载端点（img 标签同源自动带登录 Cookie）
      try {
        const image = readAgentWorkspaceImage(url.searchParams.get('path') || '');
        res.writeHead(200, {
          'Content-Type': image.mime,
          'Content-Length': image.buffer.length,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          // 即使未来放行新的图片类型，也不允许同源脚本/表单执行。
          'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(image.buffer);
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500, { includeDetails: true });
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench' && req.method === 'GET') {
      try {
        sendJson(res, await buildAgentWorkbenchPayload({
          force: url.searchParams.get('force') === '1',
          taskId: url.searchParams.get('task') || '',
          query: url.searchParams.get('q') || '',
          status: url.searchParams.get('status') || '',
          provider: url.searchParams.get('provider') || '',
          workspace: url.searchParams.get('workspace') || '',
          includeArchived: url.searchParams.get('archived') === '1',
          limit: url.searchParams.get('limit') || '',
          deepSearch: url.searchParams.get('deep') === '1',
        }));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/stats' && req.method === 'GET') {
      try {
        sendJson(res, { success: true, stats: buildAgentWorkbenchUsageStats() });
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/import' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, { success: true, task: importAgentWorkbenchTask(await readOptionalObjectBody(req)) }, 201);
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 400);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/backups' && req.method === 'GET') {
      try {
        sendJson(res, { success: true, items: listAgentWorkbenchBackups() });
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/backups/restore' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        if (payload?.confirmed !== true) {
          sendRouteError(res, Object.assign(new Error('恢复 Agent 会话数据需要确认'), {
            statusCode: 428,
            code: 'AGENT_BACKUP_CONFIRMATION_REQUIRED',
          }), 428);
          return true;
        }
        sendJson(res, { success: true, ...(await restoreAgentWorkbenchBackup(payload.name || '')) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 400, { includeDetails: true });
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/native' && req.method === 'GET') {
      try {
        sendJson(res, await buildAgentWorkbenchNativePayload(
          url.searchParams.get('workspace') || '',
          url.searchParams.get('task') || '',
        ));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/opencode/close' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        if (payload.confirmed !== true) {
          sendRouteError(res, new Error('关闭 OpenCode 服务需要确认'), 428);
          return true;
        }
        sendJson(res, await closeAgentWorkbenchOpenCode());
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/zcode/cleanup-state' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        // null/空 body 按无 force 处理；force 只清理确认无 app-server 关闭标记的目录
        const payload = await readOptionalObjectBody(req);
        if (payload.confirmed !== true) {
          sendRouteError(res, new Error('清理 ZCode 会话状态需要确认'), 428);
          return true;
        }
        sendJson(res, await clearAgentWorkbenchZcodeState({ force: payload.force === true }));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/opencode/runtimes' && req.method === 'GET') {
      try {
        sendJson(res, await listAgentWorkbenchOpenCodeRuntimes());
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    const runtimeCloseMatch = url.pathname.match(/^\/api\/agent-workbench\/opencode\/runtimes\/([A-Za-z0-9_-]+)\/close$/);
    if (runtimeCloseMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await closeAgentWorkbenchOpenCodeRuntime(runtimeCloseMatch[1], await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/settings' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await saveAgentWorkbenchConfig(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500, { includeDetails: true });
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/workspaces/git' && req.method === 'GET') {
      try {
        sendJson(res, await getAgentWorkbenchWorkspaceGitState(url.searchParams.get('workspaceId') || ''));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/workspaces/git/branch' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        sendJson(res, await manageAgentWorkbenchWorkspaceGit(body.workspaceId || '', 'branch', body));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/workspaces/browse' && req.method === 'GET') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, browseAgentWorkbenchWorkspaces(url.searchParams.get('path') || ''));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/workspaces/custom' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await addAgentWorkbenchCustomWorkspace(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/projects' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await saveAgentWorkbenchProject(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/projects/delete' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await deleteAgentWorkbenchProject(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/tasks' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, {
          success: true,
          task: await createAgentWorkbenchTask(await readOptionalObjectBody(req)),
        }, 202);
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    const permissionMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/permissions\/([A-Za-z0-9_-]+)$/);
    if (permissionMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, {
          success: true,
          task: await replyAgentWorkbenchPermission(permissionMatch[1], {
            ...(await readOptionalObjectBody(req)),
            requestId: permissionMatch[2],
          }),
        });
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const questionMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/questions\/([A-Za-z0-9_-]+)\/(reply|reject)$/);
    if (questionMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        const handler = questionMatch[3] === 'reply' ? replyAgentWorkbenchQuestion : rejectAgentWorkbenchQuestion;
        sendJson(res, {
          success: true,
          task: await handler(questionMatch[1], {
            ...payload,
            requestId: questionMatch[2],
          }),
        });
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    // ZCode 会话控制：目标 / 检查点（回退、分叉）/ 中途切换模式与模型
    const zcodeGoalMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/goal$/);
    if (zcodeGoalMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, {
          success: true,
          task: await setAgentWorkbenchZcodeGoal(zcodeGoalMatch[1], await readOptionalObjectBody(req)),
        }, 202);
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    const zcodeCheckpointMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/checkpoint$/);
    if (zcodeCheckpointMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, {
          success: true,
          task: await runAgentWorkbenchZcodeCheckpoint(zcodeCheckpointMatch[1], await readOptionalObjectBody(req)),
        }, 202);
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    const zcodeSessionConfigMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/session\/config$/);
    if (zcodeSessionConfigMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, {
          success: true,
          task: updateAgentWorkbenchZcodeSessionConfig(zcodeSessionConfigMatch[1], await readOptionalObjectBody(req)),
        });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    const sessionActionMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/session\/(rename|fork|delete|delete-message|summarize|revert|unrevert)$/);
    if (sessionActionMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await manageAgentWorkbenchSession(sessionActionMatch[1], sessionActionMatch[2], await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const backgroundMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/session\/background$/);
    if (backgroundMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await backgroundAgentWorkbenchSession(backgroundMatch[1]));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const commandMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/command$/);
    if (commandMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await executeAgentWorkbenchSessionCommand(commandMatch[1], await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const diffMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/diff$/);
    if (diffMatch && req.method === 'GET') {
      try {
        sendJson(res, await getAgentWorkbenchSessionDiff(diffMatch[1]));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const historyMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/history$/);
    if (historyMatch && req.method === 'GET') {
      try {
        sendJson(res, await getAgentWorkbenchSessionHistory(historyMatch[1], {
          limit: url.searchParams.get('limit'),
        }));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    const diffRestoreMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/diff\/restore$/);
    if (diffRestoreMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await restoreAgentWorkbenchDiffFile(diffRestoreMatch[1], await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const gitMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/git(?:\/(stage|unstage|commit|branch|undo))?$/);
    if (gitMatch && req.method === 'GET' && !gitMatch[2]) {
      try {
        sendJson(res, await getAgentWorkbenchTaskGitState(gitMatch[1]));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 404);
      }
      return true;
    }
    if (gitMatch && req.method === 'POST' && gitMatch[2]) {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, await manageAgentWorkbenchTaskGit(gitMatch[1], gitMatch[2], await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    const worktreeMatch = url.pathname.match(/^\/api\/agent-workbench\/worktrees\/(create|reset|remove)$/);
    if (worktreeMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        sendJson(res, await manageAgentWorkbenchWorktree(payload.workspaceId || '', worktreeMatch[1], payload));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/search' && req.method === 'POST') {
      // 只读查询使用 POST（查询词在 body）：readOnly 模式应放行，但维护/关闭由
      // searchAgentWorkbenchWorkspace 的 guardRead 统一拒绝，不能在关闭后启动 OpenCode。
      try {
        sendJson(res, await searchAgentWorkbenchWorkspace(await readOptionalObjectBody(req)));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/terminals' && req.method === 'GET') {
      sendJson(res, { success: true, terminals: listAgentWorkbenchTerminals(url.searchParams.get('workspace') || '') });
      return true;
    }
    if (url.pathname === '/api/agent-workbench/terminals' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, { success: true, terminal: await createAgentWorkbenchTerminal(await readOptionalObjectBody(req)) }, 202);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const terminalActionMatch = url.pathname.match(/^\/api\/agent-workbench\/terminals\/([A-Za-z0-9_-]+)\/(input|resize|close)$/);
    if (terminalActionMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        const handlers = { input: sendAgentWorkbenchTerminalInput, resize: resizeAgentWorkbenchTerminal, close: closeAgentWorkbenchTerminal };
        sendJson(res, { success: true, terminal: await handlers[terminalActionMatch[2]](terminalActionMatch[1], payload) });
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }
    const zcodeStateMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/zcode-state$/);
    if (zcodeStateMatch && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'POST' && rejectReadOnly(req, res)) return true;
      try {
        // POST 是主动刷新：更新内存并落库；旧 GET 客户端只做只读读取，不写任务索引
        sendJson(res, await refreshAgentWorkbenchZcodeSessionState(zcodeStateMatch[1], {
          persist: req.method === 'POST',
        }));
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/tasks/stop-all' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, { success: true, ...await stopAllAgentWorkbenchTasks(await readOptionalObjectBody(req)) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 500, { includeDetails: true });
      }
      return true;
    }
    const pinMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/pin$/);
    if (pinMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        sendJson(res, { success: true, ...setAgentWorkbenchTaskPinned(pinMatch[1], payload.pinned !== false) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 409);
      }
      return true;
    }
    const priorityMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/priority$/);
    if (priorityMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        sendJson(res, { success: true, ...setAgentWorkbenchTaskPriority(priorityMatch[1], payload.priority) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 409);
      }
      return true;
    }
    const messagesMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/messages$/);
    if (messagesMatch && req.method === 'GET') {
      try {
        sendJson(res, {
          success: true,
          ...getAgentWorkbenchTaskMessages(messagesMatch[1], {
            before: url.searchParams.get('before') || '',
            limit: url.searchParams.get('limit') || '',
          }),
        });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 404);
      }
      return true;
    }
    const followUpsMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/follow-ups$/);
    if (followUpsMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const task = manageAgentWorkbenchFollowUps(followUpsMatch[1], await readOptionalObjectBody(req));
        sendJson(res, { success: true, task });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 400);
      }
      return true;
    }
    const taskMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)(?:\/(cancel|resume|retry))?$/);
    if (taskMatch && req.method === 'GET' && !taskMatch[2]) {
      try {
        sendJson(res, { success: true, task: getAgentWorkbenchTask(taskMatch[1]) });
      } catch (error) {
        sendRouteError(res, error, 404);
      }
      return true;
    }
    if (url.pathname === '/api/agent-workbench/tasks/batch' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const payload = await readOptionalObjectBody(req);
        sendJson(res, { success: true, ...await batchManageAgentWorkbenchTasks(payload) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 400, { includeDetails: true });
      }
      return true;
    }
    const archiveMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/(archive|unarchive)$/);
    if (archiveMatch && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, { success: true, ...archiveAgentWorkbenchTask(archiveMatch[1], archiveMatch[2] === 'archive') });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 409);
      }
      return true;
    }
    const exportMatch = url.pathname.match(/^\/api\/agent-workbench\/tasks\/([A-Za-z0-9_-]+)\/export$/);
    if (exportMatch && req.method === 'GET') {
      try {
        sendJson(res, { success: true, ...exportAgentWorkbenchTask(exportMatch[1]) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 404);
      }
      return true;
    }
    if (taskMatch && taskMatch[2] === 'cancel' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        sendJson(res, { success: true, ...(await cancelAgentWorkbenchTask(taskMatch[1])) });
      } catch (error) {
        sendRouteError(res, error, 404);
      }
      return true;
    }
    if (taskMatch && taskMatch[2] === 'resume' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        // 与 retry 一致：确认旧进程已退出后可用 force 恢复 app-server 关闭失败的任务
        const payload = await readOptionalObjectBody(req);
        sendJson(res, { success: true, ...resumeAgentWorkbenchTask(taskMatch[1], { force: payload.force === true }) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 409);
      }
      return true;
    }
    if (taskMatch && taskMatch[2] === 'retry' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        // 前端确认旧进程已退出后可用 force 重试 app-server 关闭失败的任务；
        // 空/null body 按无 force 处理，损坏 JSON 明确 400
        const payload = await readOptionalObjectBody(req);
        sendJson(res, { success: true, ...retryAgentWorkbenchTask(taskMatch[1], { force: payload.force === true }) });
      } catch (error) {
        sendRouteError(res, error, error.statusCode || 409);
      }
      return true;
    }
    return false;
  }

  return { handle };
}
