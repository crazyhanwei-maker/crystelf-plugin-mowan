import fs from 'fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createQqSimulatorConsole } from '../lib/webConsole/qqSimulatorConsole.js';
import { renderStatusImage } from '../lib/system/statusImageRenderer.js';
import { closeSharedPuppeteerBrowser } from '../lib/system/puppeteerRenderer.js';
import { resolveWebConsoleLoginBaseUrl } from '../lib/webConsole/publicUrlResolver.js';
import {
  buildArkAgentPlanImageRequest,
  buildArkAgentPlanImageUrl,
  normalizeImageSizeValue,
  supportsImageOperation,
} from '../lib/ai/imageApi.js';
import axios from 'axios';
import { ImageProcessor } from '../lib/ai/imageProcessor.js';
import { getImageDimensions, getImagePixelCount } from '../lib/ai/imageDimensions.js';
import { buildImageFallbackConfig } from '../lib/ai/apiFallback.js';
import { createApiSettingsConsole } from '../lib/webConsole/apiSettingsConsole.js';
import { createPersistentMd5Store } from '../lib/imageMonitor/persistentMd5Store.js';
import { evaluateSpamMessageWindow } from '../lib/groupManagement/contentModerationRuntime.js';
import { buildChatCompletionMessages, resolveChatModel, runChat, shouldForceSearch } from '../lib/ai/chatEngine.js';
import { shouldAutoDelegateLocalAgent, shouldPreferLocalAgent } from '../lib/ai/agentAutoConfig.js';
import { getBuiltinTools } from '../lib/ai/toolRegistry.js';
import AiCaller from '../lib/ai/aiCaller.js';
import { MemoryDistiller } from '../lib/humanize/memoryDistiller.js';
import { RateLimiter } from '../lib/ai/sessionManager.js';
import {
  buildSdWebUiApiUrl,
  buildSdWebUiRequest,
  normalizeSdWebUiSettings,
} from '../lib/ai/sdWebUiApi.js';
import {
  discoverYunzaiCommandsFromLoader,
  executeYunzaiCommandBridge,
  getYunzaiCommandBridgeTool,
  resetYunzaiCommandBridgeRuntimeCache,
} from '../lib/ai/yunzaiCommandBridge.js';
import {
  buildAgentProcessEnv,
  buildAgentDefaultModelSelection,
  buildAgentRunCommand,
  buildOpenCodeModelSelection,
  splitFinalOutputSegments,
  extractAgentJsonError,
  extractOpenCodeSessionId,
  getAgentWorkspaceOptions,
  hasCompletedOpenCodeAssistantTurn,
  normalizeAgentWorkbenchConfig,
  normalizeUsage,
  parseAgentProviderModelList,
  resolveTaskContextLimit,
  shouldAutoCompactZcodeContext,
} from '../lib/webConsole/agentWorkbenchConsole.js';
import {
  buildBundledOpenCodeEnvironment,
  buildOpenCodeConfig,
  isBundledOpenCodeBootstrapError,
  resolveBundledOpenCodeBootstrapCommand,
} from '../lib/webConsole/bundledOpenCodeRuntime.js';
import { createBotAdapterWatchdog, getOnlineBotIds } from '../lib/webConsole/botAdapterWatchdog.js';
import { buildBridgeTaskPayload, buildFollowUpHint, taskHasFileChanges } from '../lib/agent/agentChatBridge.js';
import { materializeZcodeAttachments } from '../lib/webConsole/bundledZcodeRuntime.js';
import { buildZcodeProtocolMcpServers } from '../lib/webConsole/zcodeAppServer.js';
import Message from '../lib/yunzai/message.js';
import YunzaiUtils from '../lib/yunzai/utils.js';

globalThis.logger ||= {
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
};

const root = process.cwd();

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function logPass(message) {
  console.log(`✓ ${message}`);
}

async function checkYunzaiCommandBridge() {
  const replies = [];
  let queryRuns = 0;
  let updateRuns = 0;
  class MockTargetPlugin {
    constructor() {
      this.name = 'miao-plugin';
      this.dsc = '测试目标插件';
      this.event = 'message';
      this.priority = 500;
      this.rule = [
        { reg: /^#查询面板$/, fnc: 'queryPanel' },
        { reg: /^#更新面板$/, fnc: 'updatePanel', permission: 'master' },
        { reg: /^#执行终端命令 (.+)$/, fnc: 'executeShell', permission: 'master' },
        { reg: /^[\s\S]*$/, fnc: 'broadListener' },
      ];
    }

    async queryPanel(e) {
      queryRuns += 1;
      await e.reply('面板查询成功');
      return true;
    }

    async updatePanel(e) {
      updateRuns += 1;
      await e.reply('面板更新成功');
      return true;
    }

    async broadListener() {
      throw new Error('宽泛监听不应被桥接调用');
    }

    async executeShell() {
      throw new Error('终端命令不应被桥接调用');
    }
  }
  class MockCrystelfPlugin extends MockTargetPlugin {}
  const targetPlugin = new MockTargetPlugin();
  const loader = {
    priority: [
      {
        key: 'miao-plugin/index.js',
        name: 'miao-plugin',
        plugin: targetPlugin,
        class: MockTargetPlugin,
        priority: 500,
      },
      {
        key: 'crystelf-plugin/index.js',
        name: 'crystelf-plugin',
        plugin: new MockCrystelfPlugin(),
        class: MockCrystelfPlugin,
        priority: -1111,
      },
    ],
  };
  const commands = discoverYunzaiCommandsFromLoader(loader);
  assert(commands.length === 4, '命令桥接没有读取目标插件规则或错误读取了灵晶自身规则');
  const queryCommand = commands.find(item => item.fnc === 'queryPanel');
  const updateCommand = commands.find(item => item.fnc === 'updatePanel');
  const broadCommand = commands.find(item => item.fnc === 'broadListener');
  const shellCommand = commands.find(item => item.fnc === 'executeShell');
  assert(queryCommand?.eligible === true, '明确查询命令没有标记为可授权');
  assert(updateCommand?.defaultMode === 'confirm', '主人更新命令没有默认要求二次确认');
  assert(broadCommand?.eligible === false, '宽泛监听被错误标记为可授权');
  assert(shellCommand?.eligible === false, '终端执行命令被错误标记为可授权');

  const config = {
    enabled: true,
    confirmationTimeoutMs: 60000,
    maxCommandLength: 200,
    policies: [
      { id: queryCommand.id, enabled: true, mode: 'direct' },
      { id: updateCommand.id, enabled: true, mode: 'direct' },
    ],
  };
  const baseEvent = {
    msg: '帮我查询面板',
    raw_message: '帮我查询面板',
    message: [{ type: 'text', text: '帮我查询面板' }],
    message_type: 'group',
    post_type: 'message',
    group_id: 10001,
    user_id: 20002,
    isGroup: true,
    isMaster: true,
    sender: { role: 'owner', nickname: '测试用户' },
    member: { is_owner: true, is_admin: false },
    reply: async message => replies.push(String(message)),
  };
  const toolCtx = {
    sessionId: 'group:10001',
    groupId: 10001,
    userId: 20002,
    event: baseEvent,
    targetMessage: { content: '帮我查询面板' },
  };
  const tool = await getYunzaiCommandBridgeTool(toolCtx, { loader, config });
  assert(tool?.name === 'run_yunzai_command', '启用且已授权时没有注册命令桥接工具');
  assert(tool.parameters.properties.command_id.enum.length === 2, '命令桥接工具暴露了未授权规则');

  const directResult = await executeYunzaiCommandBridge({
    command_id: queryCommand.id,
    command: '#查询面板',
  }, toolCtx, { loader, config });
  assert(directResult.success === true && queryRuns === 1, '直接桥接命令没有执行目标插件函数');
  assert(baseEvent.msg === '帮我查询面板', '桥接命令污染了原始消息事件');
  assert(replies.includes('面板查询成功'), '目标插件回复没有发送到原会话');

  const deniedResult = await executeYunzaiCommandBridge({
    command_id: updateCommand.id,
    command: '#更新面板',
  }, {
    ...toolCtx,
    userId: 30003,
    event: {
      ...baseEvent,
      user_id: 30003,
      isMaster: false,
      sender: { role: 'member', nickname: '普通用户' },
      member: { is_owner: false, is_admin: false },
    },
    targetMessage: { content: '帮我更新面板' },
  }, { loader, config });
  assert(deniedResult.reason === 'permission' && updateRuns === 0, '普通用户绕过了目标命令权限检查');

  const prepareResult = await executeYunzaiCommandBridge({
    command_id: updateCommand.id,
    command: '#更新面板',
  }, { ...toolCtx, targetMessage: { content: '帮我更新面板' } }, { loader, config });
  assert(prepareResult.confirmationRequired === true && updateRuns === 0, '高风险命令没有等待用户二次确认');
  const confirmEvent = { ...baseEvent, msg: '确认执行', reply: baseEvent.reply };
  const confirmResult = await executeYunzaiCommandBridge({
    command_id: updateCommand.id,
    command: '#更新面板',
  }, {
    ...toolCtx,
    event: confirmEvent,
    targetMessage: { content: '确认执行' },
  }, { loader, config });
  assert(confirmResult.success === true && updateRuns === 1, '同一用户明确确认后没有执行高风险命令');
  resetYunzaiCommandBridgeRuntimeCache();
  logPass('Yunzai LLM 命令桥接隔离、授权与二次确认正常');
}

async function checkAgentWorkbenchAppServerWiring() {
  const servers = buildZcodeProtocolMcpServers({
    mcpServers: {
      local: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { TOKEN: 'x' } },
      remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
      broken: { type: 'stdio', command: '' },
    },
  });
  assert(servers.length === 2, 'ZCode MCP 协议转换没有过滤无效配置');
  assert(servers[0].name === 'local' && servers[0].command === 'node' && servers[0].env[0].value === 'x', 'ZCode stdio MCP 转换错误');
  assert(servers[1].type === 'http' && servers[1].headers[0].name === 'Authorization', 'ZCode HTTP MCP 转换错误');
  const workbenchSource = await fs.readFile(path.join(root, 'lib/webConsole/public/agent-workbench.js'), 'utf8');
  const modelManagerSource = await fs.readFile(path.join(root, 'lib/webConsole/public/agent-workbench-model-manager.js'), 'utf8');
  const backendSource = await fs.readFile(path.join(root, 'lib/webConsole/agentWorkbenchConsole.js'), 'utf8');
  const appServerSource = await fs.readFile(path.join(root, 'lib/webConsole/zcodeAppServer.js'), 'utf8');
  const appServerSessionSource = await fs.readFile(path.join(root, 'lib/webConsole/zcodeAppServerSession.js'), 'utf8');
  const zcodeRuntimeSource = await fs.readFile(path.join(root, 'lib/webConsole/bundledZcodeRuntime.js'), 'utf8');
  const routesSource = await fs.readFile(path.join(root, 'lib/webConsole/agentWorkbenchRoutes.js'), 'utf8');
  const diffHelperStart = workbenchSource.indexOf('const AGENT_UNTRACKED_DIFF_MARKER');
  const diffHelperEnd = workbenchSource.indexOf('\nfunction renderUsageMeta', diffHelperStart);
  assert(diffHelperStart > 0 && diffHelperEnd > diffHelperStart, '未找到 diff 渲染函数');
  const escapeDiffHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
  const renderDiffText = new Function(
    'escapeHtml',
    `${workbenchSource.slice(diffHelperStart, diffHelperEnd)}; return renderDiffText;`,
  )(escapeDiffHtml);
  const untrackedDiffHtml = renderDiffText('diff --git a/demo.txt b/demo.txt\n@@ -0,0 +1 @@\n+hello\n\n未跟踪的新文件（Git diff 不包含内容）：\n- demo.txt');
  assert(untrackedDiffHtml.includes('agent-diff-untracked'), '未跟踪文件提示没有独立渲染');
  assert(!/agent-diff-row is-deleted[^>]*>[\s\S]{0,200}demo\.txt/.test(untrackedDiffHtml), '未跟踪文件名被误渲染成删除行');
  assert(workbenchSource.includes('data-zcode-runtime-refresh'), 'ZCode 运行状态缺少 app-server 刷新入口');
  assert(workbenchSource.includes('data-zcode-mcp-refresh'), 'ZCode 运行状态缺少独立 MCP 刷新入口');
  assert(workbenchSource.includes('data-zcode-mcp-reconnect') && workbenchSource.includes('reconnectZcodeMcpState'), 'ZCode MCP 缺少重连流程');
  assert(workbenchSource.includes('data-zcode-mcp-disconnect') && workbenchSource.includes('disconnectZcodeMcpState'), 'ZCode MCP 缺少断开流程');
  assert(workbenchSource.includes('data-zcode-workflow-get') && workbenchSource.includes('data-zcode-workflow-runs'), '工作流缺少详情或运行记录入口');
  assert(workbenchSource.includes('data-zcode-workflow-delete') && workbenchSource.includes('data-zcode-workflow-move'), '工作流缺少删除/移动管理入口');
  assert(workbenchSource.includes('data-zcode-workflow-command="resume"'), '工作流运行缺少恢复命令入口');
  assert(workbenchSource.includes('data-zcode-checkpoint-action') && workbenchSource.includes('submitZcodeCheckpoint'), '检查点缺少回退/分叉入口');
  assert(workbenchSource.includes('agent-zcode-runtime-mode') && backendSource.includes("zcodeRuntimeMode"), 'ZCode 运行时模式没有贯通前后端');
  assert(workbenchSource.includes('data-event-level-filter') && workbenchSource.includes('data-event-search') && workbenchSource.includes('data-event-copy'), '执行记录缺少级别筛选/搜索/复制');
  assert(workbenchSource.includes('data-tool-copy') && workbenchSource.includes('data-tool-download') && workbenchSource.includes('data-tool-expand'), '工具输出缺少复制/下载/展开');
  assert(workbenchSource.includes('formatAgentToolPayload'), '工具输出缺少 JSON 美化');
  assert(appServerSessionSource.includes("interaction/requestPermission") && appServerSessionSource.includes('replyPermission'), 'app-server 运行时缺少工具级权限审批');
  assert(appServerSessionSource.includes('PERMISSION_REQUEST_TIMEOUT_MS') && appServerSessionSource.includes('onPermissionExpired'), '权限请求缺少超时自动拒绝');
  assert(appServerSessionSource.includes('SESSION_EVENTS_RETRY_MS') && appServerSessionSource.includes('normalizeTurnUsage'), 'app-server 事件重试或用量兜底缺失');
  assert(appServerSessionSource.includes('runZcodeAppServerForkTask') && appServerSessionSource.includes("session/fork"), 'app-server 原生分叉缺失');
  assert(appServerSessionSource.includes("session/goal") && appServerSessionSource.includes("session/compact"), 'app-server 原生目标/压缩缺失');
  assert(appServerSessionSource.includes('session.titleUpdated') && backendSource.includes('titleCustom'), '会话标题同步缺失');
  assert(backendSource.includes("nativeControl: { type: 'compact'") && backendSource.includes('useNativeGoal'), '原生目标/压缩没有接入任务层');
  assert(backendSource.includes('非图片附件') && workbenchSource.includes('message.events'), '附件回退提示或消息事件留档缺失');
  assert(appServerSessionSource.includes("toolCalls.has(toolCallId)") && appServerSessionSource.includes("AGENT_ZCODE_TASK_CANCELED"), 'app-server 缺少本轮工具过滤或启动取消保护');
  assert(backendSource.includes('failQueuedFollowUps') && backendSource.includes('followUpCleanupNeeded'), '失败/中断后的排队跟进没有收口');
  assert(backendSource.includes('runningZcodeCount') && backendSource.includes('zcodeLimit'), 'ZCode 总并发闸门缺失');
  assert(workbenchSource.includes('autoRejectAfterMs')
    && workbenchSource.includes('本项目始终允许此命令')
    && workbenchSource.includes('本项目始终允许此操作')
    && workbenchSource.includes('本会话始终允许此操作')
    && workbenchSource.includes('item.scope'), '权限卡缺少超时提示或作用域文案');
  assert(workbenchSource.includes('data-tool-file-name') && workbenchSource.includes('agent-event-kind'), '工具下载文件名或事件类型渲染缺失');
  assert(backendSource.includes("action === 'permissions'") && workbenchSource.includes('data-zcode-permission-revoke'), 'ZCode 权限规则管理入口缺失');
  assert(workbenchSource.includes('pollZcodeMcpAuthorization') && workbenchSource.includes('data-zcode-mcp-auth'), 'ZCode MCP OAuth 授权轮询缺失');
  assert(workbenchSource.includes('getCachedToolPayloadText') && appServerSessionSource.includes("'permission.resolved'"), '完整工具复制/下载或权限事件回放缺失');
  assert(backendSource.includes('hasBusyZcodeStateTask(selectedTask)') && backendSource.includes('AGENT_SESSION_COMPACTING') && backendSource.includes('otherActive >= zcodeLimit'), '权限规则空闲保护或压缩并发闸门缺失');
  assert(backendSource.includes('hasBusyZcodeStateTask(task, task.id)') && backendSource.includes('AGENT_ZCODE_STATE_BUSY'), '手动压缩缺少同状态目录互斥');
  assert(workbenchSource.includes('getLiveOutputPreview') && workbenchSource.includes('suppressDuplicateTail'), '分段输出重复/状态气泡保护缺失');
  assert(appServerSessionSource.includes('expectCompact') && appServerSessionSource.includes('discardPendingRequest'), '轮次中自动压缩保护或 resolved 请求清理缺失');
  assert(backendSource.includes("apiKey: options.includeSecrets === true ? ''") && backendSource.includes('stripStoredSecrets'), '任务元数据仍可能明文落盘 API Key');
  assert(zcodeRuntimeSource.includes('scrubZcodeTaskProviderConfigs') && backendSource.includes('scrubZcodeTaskProviderConfigs'), '崩溃残留的明文 provider 配置缺少启动清扫');
  assert(zcodeRuntimeSource.includes('getBundledZcodeSharedDataRoot') && zcodeRuntimeSource.includes('env.ZCODE_DATA_BASE_DIR = sharedDataRoot') && appServerSource.includes('sharedDataRoot: getBundledZcodeSharedDataRoot'), 'MCP OAuth 凭证没有在状态检查与任务间共享');
  assert(appServerSource.includes('onNotification') && appServerSessionSource.includes('processedEventSeqs') && appServerSessionSource.includes('lastPushSeq'), 'app-server session/event 推送去重或丢行补拉缺失');
  assert(backendSource.includes('buildTaskMessagesSignature') && backendSource.includes('_streamMessagesSignature'), '消息签名仍可能漏掉中间消息更新');
  assert(workbenchSource.includes('hasOwnProperty.call(task, \'messages\')') && workbenchSource.includes('AGENT_ATTACHMENT_MAX_TOTAL_BYTES'), '任务更新消息合并或附件总大小限制缺失');
  assert(backendSource.includes('AGENT_ATTACHMENT_TOTAL_BYTES_LIMIT') && backendSource.includes('AGENT_ATTACHMENTS_TOTAL_TOO_LARGE'), '后端缺少附件总大小限制');
  assert(backendSource.includes('assertZcodeAttachmentSupport') && backendSource.includes('AGENT_ZCODE_ATTACHMENT_UNSUPPORTED'), 'ZCode 非图片附件仍可能被静默丢弃');
  assert(backendSource.includes('canUseAppServerAttachments') && appServerSessionSource.includes('attachmentRecords'), 'app-server 原生附件未接入');
  assert(backendSource.includes('AGENT_FOLLOW_UP_LIMIT_REACHED') && backendSource.includes('currentFollowUps.length >= AGENT_FOLLOW_UP_LIMIT'), '排队跟进超限仍可能被静默截断');
  assert(backendSource.includes('AGENT_STREAM_MAX_BUFFER_BYTES') && backendSource.includes('__crystelfSseOverflowTimer'), 'SSE 背压/慢客户端保护缺失');
  assert(backendSource.includes('materializeTaskAttachments') && backendSource.includes('agent-workbench-attachments'), '附件没有独立分片落盘');
  assert(backendSource.includes('resolveProviderApiKey') && backendSource.includes('AGENT_PROVIDER_KEY_BASE_MISMATCH'), '供应商测试仍可能把旧密钥发往新地址');
  assert(/provider-models'[\s\S]{0,160}rejectReadOnly/.test(routesSource) && /provider-test'[\s\S]{0,160}rejectReadOnly/.test(routesSource), '供应商测试路由缺少只读保护');
  assert(routesSource.includes('isAgentWorkbenchInspectMutation') && /zcodeStateMatch[\s\S]{0,180}rejectReadOnly/.test(routesSource), '只读模式仍可经 zcode/inspect 或 zcode-state 修改状态');
  assert(backendSource.includes('quarantineCorruptFile') && backendSource.includes('.corrupt-'), '任务存储损坏没有隔离备份');
  assert(backendSource.includes('workspaceMissing') && backendSource.includes('AGENT_WORKSPACE_NOT_FOUND'), '未知工作区仍可能静默改绑');
  assert(backendSource.includes('inheritCustomApiKey') && backendSource.includes('nextBase === currentBase'), '自定义 API 密钥没有绑定 Base URL');
  assert(backendSource.includes('findPreviousModelProvider') && backendSource.includes('pickUniqueModelProvider'), '供应商改名后无法按唯一 Base URL 继承密钥');
  assert(backendSource.includes('reuseApiKey') && backendSource.includes('AGENT_PROVIDER_KEY_BASE_MISMATCH'), '改 Base URL 仍可能静默清空密钥');
  assert(modelManagerSource.includes('collectProviderKeyConflicts') && modelManagerSource.includes('reuseApiKey') && modelManagerSource.includes('AGENT_PROVIDER_KEY_BASE_MISMATCH'), '供应商弹窗未对 Base URL 变更做显式确认');
  assert(/settings'[\s\S]{0,320}includeDetails/.test(routesSource), '供应商 Base URL 变更错误没有返回冲突详情');
  assert(backendSource.includes('getTaskRunDirectoryKey') && backendSource.includes('AGENT_WORKSPACE_BUSY'), '同工作区并发或 Git/Worktree 保护缺失');
  assert(workbenchSource.includes('updateAttentionCountdowns') && workbenchSource.includes('data-attention-expires') && !workbenchSource.includes("optionIndex === 0 && !question.multiple ? 'checked'"), '问答卡片仍默认选中或缺少倒计时');
  assert(workbenchSource.includes('持续授权') && workbenchSource.includes('replyAgentPermission'), '始终允许缺少二次确认');
  assert(workbenchSource.includes('restoreConversationViewState') && workbenchSource.includes('listScrollTop'), '会话重建未保留滚动/选区/列表位置');
  assert(workbenchSource.includes('agent-global-status') && workbenchSource.includes('setStreamConnectionState'), '全局错误提示或 SSE 连接状态缺失');
  assert(workbenchSource.includes('deepSearchSessions') && backendSource.includes('searchLimited'), '搜索覆盖提示或继续搜索缺失');
  assert(backendSource.includes('AGENT_ZCODE_STATE_BUSY') && backendSource.includes('ZCode 会话状态已清理'), 'ZCode 状态清理缺少运行保护或会话重置');
  assert(workbenchSource.includes('会话不在当前筛选结果中') && workbenchSource.includes('streamReadyCount'), '筛选占位或 SSE 重连补拉缺失');
  assert(appServerSessionSource.includes('会话模式同步失败') && appServerSessionSource.includes('syncWarnings'), '模型/模式同步失败仍被静默忽略');
  assert(appServerSessionSource.includes('Unsupported app-server request') && appServerSessionSource.includes('onSessionClosed?.()'), '未知反向请求或分叉取消清理缺失');
  assert(appServerSessionSource.includes('interaction/requestUserInput') && appServerSessionSource.includes('replyQuestion'), 'app-server 运行时缺少 AskUserQuestion 应答');
  assert(appServerSessionSource.includes('session/stop'), 'app-server 运行时缺少停止流程');
  assert(backendSource.includes('AGENT_ZCODE_APP_SERVER_METHOD_UNSUPPORTED'), 'app-server 方法不支持时缺少 CLI 回退');
  assert(backendSource.includes('onPermissionRequest') && backendSource.includes('onQuestionRequest') && backendSource.includes('pendingPermissions'), '任务层没有接收 app-server 权限/问答请求');
  assert(backendSource.includes('promoteZcodeQueuedFollowUp'), 'ZCode 运行中跟进没有排队/续轮机制');
  assert(workbenchSource.includes('zcodeQueuedFollowUp') && workbenchSource.includes('排队发送'), '前端没有提示 ZCode 跟进会排队');
  assert(backendSource.includes("operation === 'disconnect'") && appServerSource.includes('disconnectZcodeAppServerPool'), 'ZCode MCP 断开没有释放检查进程');
  assert(backendSource.includes("operation === 'delete' || operation === 'move'") && backendSource.includes("payload.confirmed !== true"), '工作流删除/移动缺少确认校验');
  assert(appServerSource.includes('getBundledZcodeWorkflow') && appServerSource.includes('manageBundledZcodeWorkflow'), 'app-server 工作流详情/管理函数缺失');
  assert(workbenchSource.includes('pollOpenCodeMcpAuth'), 'OpenCode MCP 授权缺少完成授权轮询');
  assert(workbenchSource.includes("addEventListener('pointerdown'"), '模型列表缺少触屏拖拽入口');
  assert(workbenchSource.includes('data-opencode-mcp-action'), 'OpenCode MCP 缺少连接/断开/授权入口');
  assert(backendSource.includes('agent-workbench-messages'), '会话消息没有迁移到任务分片');
  assert(backendSource.includes('fetchRemoteText'), '供应商预设同步缺少代理感知请求');
  assert(backendSource.includes('beginZcodeLiveTool') && backendSource.includes('finalizeZcodeLiveTools'), 'ZCode 实时工具调用没有接入');
  assert(workbenchSource.includes('agent-message-live-tools'), '前端没有渲染 ZCode 实时工具卡片');
  assert(appServerSource.includes('APP_SERVER_POOL_IDLE_MS'), 'app-server 缺少进程池复用');
  assert(appServerSource.includes('methodNotFound'), 'app-server 缺少方法不支持的兼容降级');
  assert(modelManagerSource.includes('data-manager-test-mode'), '模型连接测试缺少流式/工具模式选择');
  assert(modelManagerSource.includes('data-manager-bulk-clear'), '模型批量编辑缺少清空参数');
  assert(modelManagerSource.includes('data-manager-model-drag'), '模型列表缺少拖拽排序入口');
  assert(modelManagerSource.includes('data-manager-preset-sync'), '模型管理缺少运行时预设同步');
  logPass('Agent app-server/MCP 深度检查、模型管理增强入口正常');
}

function checkAgentWorkbenchSafety() {
  const config = normalizeAgentWorkbenchConfig({});
  assert(config.enabled === false, 'Agent 工作台安全默认值不是关闭');
  assert(config.writeEnabled === false, 'Agent 实际修改默认值不是关闭');
  assert(config.allowNetwork === false && config.allowAllDirectories === false && config.allowTerminal === false, 'Agent 高权限默认值不是关闭');
  assert(config.maxConcurrentTasks === 1, 'Agent 工作台默认并发不是 1');
  assert(config.maxOpenCodeRuntimes === 2 && config.runtimeIdleTimeoutMs === 300000, 'Agent OpenCode 运行时回收默认配置错误');
  assert(config.autoCompactEnabled === true && config.autoCompactThreshold === 80, 'Agent 自动上下文压缩默认配置错误');
  assert(config.compactModel === '' && config.compactProviderId === '', 'Agent 压缩模型默认应回退当前或默认模型');
  assert(config.writableWorkspaces.plugin === true && config.writableWorkspaces.plugins === false && config.writableWorkspaces.yunzai === false, 'Agent 写入目录默认授权范围错误');
  const workspaces = getAgentWorkspaceOptions({
    pluginRoot: root,
    yunzaiRoot: root,
    pluginsRoot: path.join(root, 'plugins'),
  });
  assert(workspaces.length >= 1 && workspaces[0].id === 'plugin', 'Agent 工作目录白名单没有包含插件目录');
  const command = buildAgentRunCommand({
    providerId: 'opencode',
    workspacePath: root,
    mode: 'patch',
    prompt: '检查测试文件并给出补丁建议',
    title: 'Agent 安全烟测',
    model: 'provider/model',
    variant: 'high',
  });
  const argsText = command.args.join('\n');
  assert(command.providerId === 'opencode', 'Agent 提供方规范化失败');
  assert(argsText.includes('--pure') && argsText.includes('--agent') && argsText.includes('plan'), 'Agent 没有固定使用 pure plan 模式');
  assert(argsText.includes('--variant') && argsText.includes('high'), 'Agent 思考等级没有传给 OpenCode');
  assert(!argsText.includes('--auto') && !argsText.includes('--dangerously-skip-permissions'), 'Agent 命令包含自动批准危险参数');
  assert(argsText.includes('不要实际应用补丁'), '补丁建议模式没有禁止直接应用补丁');
  const customVariantCommand = buildAgentRunCommand({
    providerId: 'opencode',
    workspacePath: root,
    mode: 'analyze',
    prompt: '验证非标准思考强度参数',
    variant: 'Ultra-Pro',
  });
  assert(customVariantCommand.args.includes('Ultra-Pro'), 'Agent 自定义思考强度没有按原值传递');
  const privilegedCommand = buildAgentRunCommand({
    providerId: 'opencode',
    workspacePath: root,
    mode: 'analyze',
    prompt: '联网检查指定文档并对比工作目录外的配置',
    allowNetwork: true,
    allowAllDirectories: true,
  });
  const privilegedArgsText = privilegedCommand.args.join('\n');
  assert(privilegedArgsText.includes('已授予联网权限') && privilegedArgsText.includes('已授予全目录权限'), 'Agent 高权限提示没有传入任务');
  assert(!argsText.includes('--session'), '新 Agent 会话不应携带续接参数');
  const continuedCommand = buildAgentRunCommand({
    providerId: 'opencode',
    workspacePath: root,
    mode: 'analyze',
    prompt: '继续检查上一轮提到的文件',
    sessionId: 'ses_056f03688ffeNUpq71A0wFRNwd',
  });
  const continuedArgsText = continuedCommand.args.join('\n');
  assert(continuedArgsText.includes('--session') && continuedArgsText.includes('ses_056f03688ffeNUpq71A0wFRNwd'), 'Agent 多轮会话没有使用 OpenCode session ID');
  assert(!continuedArgsText.includes('--title'), '续接 OpenCode 会话时不应重新设置标题');
  assert(extractOpenCodeSessionId('{"type":"text","sessionID":"ses_056f03688ffeNUpq71A0wFRNwd","part":{"type":"text","text":"完成"}}') === 'ses_056f03688ffeNUpq71A0wFRNwd', 'OpenCode session ID 没有从 JSONL 输出中提取');
  let invalidSessionRejected = false;
  try {
    buildAgentRunCommand({
      providerId: 'opencode',
      workspacePath: root,
      mode: 'analyze',
      prompt: '非法会话测试',
      sessionId: 'ses_invalid;command',
    });
  } catch (error) {
    invalidSessionRejected = error?.code === 'AGENT_SESSION_ID_INVALID';
  }
  assert(invalidSessionRejected, '非法 OpenCode session ID 没有被拒绝');
  const editCommand = buildAgentRunCommand({
    providerId: 'opencode',
    workspacePath: root,
    mode: 'edit',
    prompt: '修复测试文件中的错误',
    title: 'Agent 写入烟测',
  });
  const editArgsText = editCommand.args.join('\n');
  assert(editArgsText.includes('--agent') && editArgsText.includes('build'), '实际修改模式没有使用 OpenCode build Agent');
  assert(editArgsText.includes('直接在当前工作目录内创建或修改'), '实际修改模式没有写入安全提示');
  assert(!editArgsText.includes('--auto') && !editArgsText.includes('--dangerously-skip-permissions'), '实际修改模式包含自动批准危险参数');
  const fullCommand = buildAgentRunCommand({
    providerId: 'opencode',
    workspacePath: root,
    mode: 'full',
    prompt: '以完全访问模式执行测试任务',
    title: 'Agent 完全访问烟测',
  });
  const fullArgsText = fullCommand.args.join('\n');
  assert(fullArgsText.includes('--agent') && fullArgsText.includes('build'), '完全访问模式没有使用 OpenCode build Agent');
  assert(fullArgsText.includes('完全访问模式') && fullArgsText.includes('执行终端命令'), '完全访问模式没有传入完整安全提示');
  assert(!fullArgsText.includes('--auto') && !fullArgsText.includes('--dangerously-skip-permissions'), '完全访问模式包含不受控的自动批准参数');
  const processEnv = buildAgentProcessEnv({
    HOME: path.join(root, 'temp', 'missing-agent-home'),
    USERPROFILE: path.join(root, 'temp', 'missing-agent-home'),
    PATH: process.env.PATH || '',
  }, {
    fallbackRoot: path.join(root, 'temp', 'agent-workbench-smoke'),
  });
  assert(processEnv.XDG_CONFIG_HOME?.endsWith(path.join('agent-workbench-smoke', 'agent-cli-runtime', 'config')), 'Agent CLI 不可写配置目录没有切换到插件私有目录');
  assert(processEnv.XDG_DATA_HOME?.endsWith(path.join('agent-workbench-smoke', 'agent-cli-runtime', 'data')), 'Agent CLI 不可写数据目录没有切换到插件私有目录');
  assert(processEnv.XDG_STATE_HOME?.endsWith(path.join('agent-workbench-smoke', 'agent-cli-runtime', 'state')), 'Agent CLI 不可写状态目录没有切换到插件私有目录');
  assert(processEnv.XDG_CACHE_HOME?.endsWith(path.join('agent-workbench-smoke', 'agent-cli-runtime', 'cache')), 'Agent CLI 不可写缓存目录没有切换到插件私有目录');
  const forcedPrivateEnv = buildAgentProcessEnv({
    HOME: root,
    USERPROFILE: root,
    PATH: process.env.PATH || '',
  }, {
    fallbackRoot: path.join(root, 'temp', 'agent-workbench-smoke', 'forced'),
    forcePrivateRuntime: true,
  });
  assert(forcedPrivateEnv.XDG_CONFIG_HOME?.includes(path.join('forced', 'agent-cli-runtime', 'config')), '内置 OpenCode 探测没有强制使用插件私有配置目录');
  assert(forcedPrivateEnv.HOME?.includes(path.join('forced', 'agent-cli-runtime', 'home')), '内置 OpenCode 探测没有强制使用插件私有 HOME 目录');
  assert(forcedPrivateEnv.USERPROFILE === forcedPrivateEnv.HOME, '内置 OpenCode 的 Windows 用户目录没有隔离');
  assert(extractAgentJsonError('{"type":"error","error":{"data":{"message":"Unsupported OpenCode model"}}}') === 'Unsupported OpenCode model', 'Agent JSON 错误事件没有被识别');
  const bundledRuntime = buildBundledOpenCodeEnvironment({
    aiConfig: {
      baseApi: 'https://chat.example.com/v1',
      apiKey: 'test-key',
      modelType: 'gpt-5.4-mini',
      userAgent: 'crystelf-agent-smoke',
    },
    runtimeRoot: path.join(root, 'temp', 'agent-workbench-smoke', 'runtime'),
  });
  assert(bundledRuntime.config.model === 'crystelf-chat/gpt-5.4-mini', '内置 OpenCode 默认模型路由错误');
  assert(bundledRuntime.config.provider['crystelf-chat'].options.baseURL === 'https://chat.example.com/v1', '内置 OpenCode 没有使用聊天 API 地址');
  assert(bundledRuntime.env.OPENCODE_CONFIG_CONTENT.includes('crystelf-agent-smoke'), '内置 OpenCode 没有传入自定义 User-Agent');
  assert(bundledRuntime.env.HOME?.endsWith(path.join('runtime', 'home')), '内置 OpenCode 没有使用插件私有 HOME 目录');
  assert(bundledRuntime.env.USERPROFILE === bundledRuntime.env.HOME, '内置 OpenCode 的 USERPROFILE 没有隔离');
  assert(bundledRuntime.config.permission.edit === 'deny' && bundledRuntime.config.permission.write === 'deny', '只读 Agent 没有禁用 edit/write 权限');
  const customRuntime = buildBundledOpenCodeEnvironment({
    aiConfig: {
      baseApi: 'https://default-chat.example.com/v1',
      apiKey: 'default-key',
      modelType: 'default-model',
    },
    customApi: {
      enabled: true,
      baseApi: 'https://custom-agent.example.com/v1',
      apiKey: 'custom-key',
      model: 'custom-model',
      userAgent: 'custom-agent-smoke',
    },
    runtimeRoot: path.join(root, 'temp', 'agent-workbench-smoke', 'custom-runtime'),
  });
  assert(customRuntime.config.provider['crystelf-chat'].options.baseURL === 'https://custom-agent.example.com/v1', 'Agent 自定义 API 地址没有覆盖默认聊天 API');
  assert(customRuntime.config.provider['crystelf-chat'].options.apiKey === 'custom-key', 'Agent 自定义 API 密钥没有生效');
  assert(customRuntime.config.model === 'crystelf-chat/custom-model', 'Agent 自定义 API 默认模型没有生效');
  assert(customRuntime.env.OPENCODE_CONFIG_CONTENT.includes('custom-agent-smoke'), 'Agent 自定义 API User-Agent 没有生效');
  assert(isBundledOpenCodeBootstrapError("Error: opencode-ai's postinstall script was not run") === true, 'OpenCode 缺失运行文件错误没有被识别');
  assert(isBundledOpenCodeBootstrapError('普通网络连接失败') === false, '普通错误被误判为 OpenCode 运行文件缺失');
  assert(resolveBundledOpenCodeBootstrapCommand({ rootPath: path.join(root, 'temp', 'missing-opencode') }) === null, '缺少 OpenCode 安装脚本时不应创建补全命令');
  const writableRuntime = buildBundledOpenCodeEnvironment({
    aiConfig: { baseApi: 'https://chat.example.com/v1', apiKey: 'test-key', modelType: 'gpt-5.4-mini' },
    writeMode: true,
    runtimeRoot: path.join(root, 'temp', 'agent-workbench-smoke', 'write-runtime'),
  });
  // 权限模型已重构：顶层 permission 恒为 deny 基线，实际权限在 agent 档位上定义
  assert(writableRuntime.config.permission.edit === 'deny' && writableRuntime.config.permission.write === 'deny', '顶层权限基线应为 deny，防止逃逸调用拿到过大权限');
  const writeTier = writableRuntime.config.agent['crystelf-write'];
  assert(writeTier?.permission?.edit === 'allow', '实际修改 Agent 没有在 crystelf-write 档开放文件编辑权限');
  assert(writeTier?.permission?.bash === 'deny', '实际修改 Agent 未授权终端时应在 crystelf-write 档禁用 bash');
  const fullRuntime = buildBundledOpenCodeEnvironment({
    aiConfig: { baseApi: 'https://chat.example.com/v1', apiKey: 'test-key', modelType: 'gpt-5.4-mini' },
    writeMode: true,
    fullAccess: true,
    runtimeRoot: path.join(root, 'temp', 'agent-workbench-smoke', 'full-runtime'),
  });
  const fullTier = fullRuntime.config.agent['crystelf-full'];
  assert(fullTier?.permission?.bash === 'allow' && fullTier?.permission?.edit === 'allow', '完全访问 Agent 没有在 crystelf-full 档开放编辑与终端权限');
  const privilegedRuntime = buildBundledOpenCodeEnvironment({
    aiConfig: { baseApi: 'https://chat.example.com/v1', apiKey: 'test-key', modelType: 'gpt-5.4-mini' },
    writeMode: true,
    allowNetwork: true,
    allowAllDirectories: true,
    runtimeRoot: path.join(root, 'temp', 'agent-workbench-smoke', 'privileged-runtime'),
  });
  assert(privilegedRuntime.config.agent['crystelf-write']?.permission?.webfetch === 'allow', 'Agent 联网权限没有在写入档开放网页工具');
  assert(privilegedRuntime.config.agent['crystelf-write']?.permission?.external_directory === 'allow', 'Agent 全目录权限没有在写入档开放外部目录');
  assert(privilegedRuntime.config.agent['crystelf-write']?.permission?.bash === 'deny', 'Agent 高权限配置意外开放了终端命令');
  const terminalRuntime = buildBundledOpenCodeEnvironment({
    aiConfig: { baseApi: 'https://chat.example.com/v1', apiKey: 'test-key', modelType: 'gpt-5.4-mini' },
    writeMode: true,
    allowTerminal: true,
    runtimeRoot: path.join(root, 'temp', 'agent-workbench-smoke', 'terminal-runtime'),
  });
  assert(terminalRuntime.config.agent['crystelf-write']?.permission?.bash === 'ask', '受控终端没有设置为逐项审批');
  assert(terminalRuntime.config.agent['crystelf-write']?.permission?.edit === 'allow', '受控终端不应关闭文件编辑权限');
  const configuredSummaryModel = buildAgentDefaultModelSelection({
    aiConfig: { modelType: 'gpt-5.4-mini' },
  });
  assert(configuredSummaryModel?.providerID === 'crystelf-chat' && configuredSummaryModel?.modelID === 'gpt-5.4-mini', 'Agent 上下文压缩没有使用 AI 默认模型');
  const customSummaryModel = buildAgentDefaultModelSelection({
    customApi: { enabled: true, model: 'custom-agent-model' },
    aiConfig: { modelType: 'gpt-5.4-mini' },
  });
  assert(customSummaryModel?.modelID === 'custom-agent-model', 'Agent 上下文压缩没有优先使用自定义 API 模型');
  assert(buildAgentDefaultModelSelection({ aiConfig: {} }) === null, '没有配置模型时不应伪造固定模型选择');
  logPass('Agent 工作台分析、受控写入、目录白名单与安全默认值正常');
}

// ZCode 图片附件：data URL 必须落盘成 CLI 可读文件（--attach），
// 非图片类型、远程 URL、缺少状态目录时都不应落盘
async function checkZcodePromptAttachments() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crystelf-zcode-attach-'));
  try {
    const image = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const dataUrl = `data:image/png;base64,${image.toString('base64')}`;
    const written = materializeZcodeAttachments([
      { name: '看图.png', mime: 'image/png', url: dataUrl },
      { name: '看图.png', mime: 'image/png', url: dataUrl },
      { name: 'note.txt', mime: 'text/plain', url: `data:text/plain;base64,${Buffer.from('hi').toString('base64')}` },
      { name: 'remote.png', mime: 'image/png', url: 'https://example.com/a.png' },
    ], tempRoot);
    assert(written.length === 2, `图片附件落盘数量异常：${written.length}`);
    assert(written.every(item => item.startsWith(path.join(tempRoot, 'attachments'))), '附件没有写到任务状态目录的 attachments 下');
    assert(new Set(written.map(item => path.basename(item).toLowerCase())).size === written.length, '同名附件互相覆盖');
    const contents = await Promise.all(written.map(item => fs.readFile(item)));
    assert(contents.every(buffer => buffer.equals(image)), '落盘内容与 data URL 不一致');
    assert(materializeZcodeAttachments([{ name: 'a.png', mime: 'image/png', url: dataUrl }], '').length === 0, '缺少状态目录时不应落盘');
    logPass('ZCode 图片附件落盘（--attach）正常');
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => { });
  }
}

async function checkAgentWorkbenchSlashCommands() {
  const [script, html, css, consoleSource, routesSource, runtimeSource, weixinSource, modelManagerSource] = await Promise.all([
    fs.readFile(path.join(root, 'lib', 'webConsole', 'public', 'agent-workbench.js'), 'utf8'),
    fs.readFile(path.join(root, 'lib', 'webConsole', 'public', 'agent-workbench.html'), 'utf8'),
    fs.readFile(path.join(root, 'lib', 'webConsole', 'public', 'agent-workbench.css'), 'utf8'),
    fs.readFile(path.join(root, 'lib', 'webConsole', 'agentWorkbenchConsole.js'), 'utf8'),
    fs.readFile(path.join(root, 'lib', 'webConsole', 'agentWorkbenchRoutes.js'), 'utf8'),
    fs.readFile(path.join(root, 'lib', 'webConsole', 'bundledZcodeRuntime.js'), 'utf8'),
    fs.readFile(path.join(root, 'apps', 'weixin-ilink.js'), 'utf8'),
    fs.readFile(path.join(root, 'lib', 'webConsole', 'public', 'agent-workbench-model-manager.js'), 'utf8'),
  ]);
  const runTaskStart = script.indexOf('async function runTask');
  const slashDispatch = script.indexOf('let slashCommand = parseSlashCommand(prompt);', runTaskStart);
  const normalTaskRequest = script.indexOf("agentPostJson('/api/agent-workbench/tasks'", runTaskStart);
  // 桥侧斜杠指令不能拦群聊：群里的 #重置会话 属于 AI 群聊（清群历史），
  // 规则若声明 permission:master，内核会对普通群员回“暂无权限”并中断分发
  const bridgeSlashRule = weixinSource.split(/\r?\n/).find(line => line.includes("fnc: 'qqSlashCommand'")) || '';
  assert(!/permission:\s*'master'/.test(bridgeSlashRule), 'qqSlashCommand 规则声明了 permission:master，会吞掉群聊的 #重置会话');
  const bridgeSlashStart = weixinSource.indexOf('async qqSlashCommand');
  assert(bridgeSlashStart > 0, '缺少 qqSlashCommand 处理函数');
  const bridgeSlashBody = weixinSource.slice(bridgeSlashStart, bridgeSlashStart + 900);
  // 群里只放行 #重置会话/#重置对话 给 AI 群聊；#模型/#压缩 等桥指令对主人仍要生效
  assert(/e\?\.isGroup[\s\S]{0,320}重置会话[\s\S]{0,120}return false/.test(bridgeSlashBody), 'qqSlashCommand 没有把群聊的 #重置会话 放行给 AI 群聊');
  assert(/e\?\.isGroup[\s\S]{0,520}if \(!e\.isMaster\) return false/.test(bridgeSlashBody), 'qqSlashCommand 在群聊里没有为非主人放行');
  assert(bridgeSlashRule.includes('模型') && bridgeSlashRule.includes('压缩'), 'qqSlashCommand 规则没有覆盖 #模型/#压缩');
  assert(html.includes('id="agent-slash-menu"') && html.includes('data-plus-action="slash"'), 'Agent 输入区没有斜杠命令入口');
  assert(!html.includes('id="agent-notify-toggle"'), '输入框桌面提醒开关应移除');
  assert(html.includes('id="agent-notify-desktop"'), '设置面板缺少桌面提醒开关');
  assert(script.includes("getItem(agentNotifyStorageKey) !== '0'"), '桌面提醒默认状态应为开启');
  assert(script.includes("agentNotifyStorageKey, '0'") && script.includes("agentNotifyStorageKey, '1'"), '桌面提醒设置没有持久化');
  assert(css.includes('.agent-slash-menu') && css.includes('.agent-slash-item.is-active'), 'Agent 斜杠命令菜单缺少桌面或键盘选中样式');
  assert(css.includes('.agent-model-manager-rail > #agent-model-manager-list') && css.includes('display: contents'), '手机端供应商标签没有脱离列表包装层横向排列');
  assert(css.includes('.agent-session-tools #agent-session-import') && css.includes('.agent-sidebar-section .agent-mode-field'), '手机端侧栏导入按钮或任务模式去重样式缺失');
  assert(css.includes('.agent-workspace-files #agent-file-refresh-btn') && css.includes('.agent-workspace-files #agent-file-up-btn'), '任务上下文文件导航缺少移动端紧凑样式');
  assert(css.includes('.agent-plan-confirm-actions') && css.includes('grid-template-columns: 1fr 1fr'), '计划确认卡缺少手机端等宽按钮布局');
  assert(css.includes('.agent-chat-actions .agent-actions-toggle') && css.includes('flex: 0 0 36px'), '会话头部更多操作按钮缺少手机端固定尺寸');
  assert(html.includes('id="agent-custom-workspace-field"') && script.includes('<option value="__custom__">'), '工作目录缺少自定义目录入口');
  assert(routesSource.includes('/api/agent-workbench/workspaces/custom') && consoleSource.includes('async function addCustomWorkspace'), '工作台缺少自定义工作目录接口');
  assert(routesSource.includes('/api/agent-workbench/workspaces/browse') && consoleSource.includes('function listWorkspaceDirectories'), '工作台缺少工作目录浏览接口');
  assert(html.includes('agent-workspace-picker-mask') && script.includes('openWorkspacePicker'), '工作目录缺少可点选的目录选择器');
  assert(script.includes("name: 'compact'") && script.includes("aliases: ['summarize']"), 'Agent 没有注册上下文压缩命令');
  assert(consoleSource.includes('body: modelSelection') && consoleSource.includes(': { auto: true }'), 'Agent 上下文压缩没有在未选择模型时使用默认模型');
  // ZCode 压缩：手动走运行时 /compact，自动按控制台阈值在每轮前触发
  assert(consoleSource.includes('instructions ? `/compact ${instructions}`') && consoleSource.includes('async function compactZcodeSession'), 'ZCode 手动压缩没有接入 /compact 或附加指令');
  assert(consoleSource.includes("action === 'summarize' && task.providerId === 'zcode'"), 'manageSession 没有为 ZCode 分流 summarize');
  assert(consoleSource.includes('await maybeAutoCompactZcodeSession(task)'), 'ZCode 自动压缩没有在任务轮次前触发');
  assert(consoleSource.includes('config.manualContextLimit || 0') && consoleSource.includes('workbenchRuntimeConfig.manualContextLimit'), 'ZCode 上下文上限没有使用手动容量兜底');
  // ZCode 会话控制：目标 / 检查点 / 分叉 / 中途切换模式与模型
  assert(consoleSource.includes('function setZcodeGoal') && consoleSource.includes('buildZcodeGoalCommand'), 'ZCode 会话目标后端缺失');
  assert(consoleSource.includes('function runZcodeCheckpointAction') && consoleSource.includes('buildZcodeCheckpointCommand'), 'ZCode 检查点回退/分叉后端缺失');
  assert(consoleSource.includes('function updateZcodeSessionConfig') && consoleSource.includes('countTurn'), 'ZCode 中途切换模式/模型后端缺失');
  assert(consoleSource.includes("event.type === 'checkpoint'") && consoleSource.includes("event.type === 'forked'"), 'ZCode 检查点/分叉事件没有接入控制台');
  assert(consoleSource.includes('createForkedZcodeTask') && consoleSource.includes("emitWorkbenchUpdate('task_forked'"), 'ZCode 分叉后没有创建控制台侧会话');
  assert(routesSource.includes('\\/goal$/') && routesSource.includes('\\/checkpoint$/') && routesSource.includes('\\/session\\/config$/'), 'ZCode 会话控制路由缺失');
  assert(script.includes("name: 'goal'") && script.includes("name: 'rewind'") && script.includes("name: 'fork'"), 'ZCode 会话控制斜杠命令不完整');
  assert(script.includes('function renderZcodeGoalBanner') && script.includes('function openZcodeSessionDialog') && script.includes('function submitZcodeCheckpoint'), 'ZCode 会话控制前端逻辑缺失');
  assert(html.includes('id="agent-zcode-session-mask"') && html.includes('id="agent-zcode-session-btn"'), 'ZCode 会话控制弹窗或入口缺失');
  // 思考强度必须是真实档位选择，不能只剩开关或假的自由文本
  assert(html.includes('id="agent-zcode-session-variant"') && html.includes('关闭思考') && html.includes('极高') && html.includes('最大'), 'ZCode 会话控制缺少真实思考强度档位');
  assert(script.includes('getZcodeSessionVariantValue') && script.includes('syncZcodeSessionVariantCustomField'), 'ZCode 思考强度档位选择逻辑缺失');
  assert(consoleSource.includes('resolveZcodeReasoningLevel') && runtimeSource.includes('syncZcodeSessionModelSelection') && runtimeSource.includes('buildZcodeReasoningMap'), 'ZCode 续接没有同步会话库选型或未使用真实档位');
  // 403/503 原始报错：运行时取响应体，控制台持久化并在错误卡折叠展示
  assert(runtimeSource.includes('extractResponseBodyFromStderr') && runtimeSource.includes('upstreamErrorDetail'), 'ZCode 没有提取/回传原始 API 响应体');
  assert(consoleSource.includes('describeOpenCodeErrorDetail') && consoleSource.includes('upstreamErrorDetail'), 'OpenCode 错误没有保留原始载荷或控制台没有落库');
  assert(script.includes('agent-error-detail') && script.includes('原始报错') && script.includes('message.upstreamErrorDetail'), '错误卡缺少“原始报错”折叠块');
  assert(css.includes('.agent-zcode-goal-banner') && css.includes('.agent-zcode-session-dialog'), 'ZCode 会话控制样式缺失');
  // ZCode MCP 结构化编辑 + 动态工作流
  assert(html.includes('id="agent-mcp-mask"') && html.includes('id="agent-zcode-mcp-manage"') && script.includes('function openMcpManager') && script.includes('function saveMcpManager'), 'MCP 服务器结构化编辑器缺失');
  assert(script.includes('parseMcpServerText') && script.includes('serializeMcpServers') && css.includes('.agent-mcp-dialog'), 'MCP 配置解析/序列化或弹窗样式缺失');
  assert(html.includes('id="agent-zcode-enable-workflow"') && html.includes('data-plus-action="workflow"') && script.includes('/workflow '), '动态工作流开关或入口缺失');
  assert(runtimeSource.includes('--enable-workflow') && runtimeSource.includes("workflow.run.progress"), 'ZCode 运行时没有传递工作流开关或事件');
  // 会话保留/分页、供应商连接测试、排队优先级与全部停止
  assert(consoleSource.includes('function selectRetainedAgentTasks') && consoleSource.includes('agent-workbench-archived.json'), '会话保留策略或归档独立存储缺失');
  assert(consoleSource.includes('function testProviderConnection') && routesSource.includes('/api/agent-workbench/provider-test'), '供应商连接测试后端缺失');
  assert(routesSource.includes('\\/priority$') && routesSource.includes('/api/agent-workbench/tasks/stop-all'), '排队优先级或全部停止路由缺失');
  assert(html.includes('id="agent-task-priority"') && html.includes('id="agent-stop-all-btn"'), '排队优先级或全部停止入口缺失');
  assert(html.includes('id="agent-session-more"') && html.includes('id="agent-max-stored-tasks"'), '会话分页或保留上限设置入口缺失');
  assert(html.includes('id="agent-provider-preset-search"'), '供应商预设搜索入口缺失');
  // 预算、置顶、消息全文搜索、项目规则与 ZCode 运行状态
  assert(consoleSource.includes('taskTokenBudget') && consoleSource.includes('costBudget') && consoleSource.includes('enforceTaskBudget'), '任务成本/预算或超限停止缺失');
  assert(consoleSource.includes('pinned: task.pinned === true') && routesSource.includes('\\/pin$/'), '会话置顶字段或路由缺失');
  assert(consoleSource.includes('message?.content') && consoleSource.includes('message?.reasoning'), '会话搜索未覆盖消息正文');
  assert(consoleSource.includes('projectInstructions') && consoleSource.includes('mergeAgentInstructions') && html.includes('id="agent-project-instructions"'), '项目级规则字段、编辑入口或 ZCode 注入缺失');
  assert(consoleSource.includes('function testZcodeMcpServer') && routesSource.includes('/api/agent-workbench/zcode/mcp-test'), 'ZCode MCP 检查后端缺失');
  assert(html.includes('id="agent-capability-tab-runtime"') && script.includes('agent-zcode-runtime-grid'), 'ZCode 能力中心运行状态页缺失');
  assert(html.includes('id="agent-task-token-budget"') && html.includes('id="agent-token-budget"'), '全局或单任务预算输入缺失');
  assert(modelManagerSource.includes('data-manager-test-model') && modelManagerSource.includes('data-manager-provider-duplicate') && modelManagerSource.includes('data-manager-bulk-apply'), '供应商测试模型/复制/批量模型入口缺失');
  assert(script.includes('data-pin-task') && script.includes('pinTaskById'), '会话置顶前端入口缺失');
  assert(modelManagerSource.includes('agent-manager-bulk-bar') && modelManagerSource.includes('data-manager-model-up'), '模型批量编辑/排序入口缺失');
  assert(consoleSource.includes('mergeZcodeWorkflowEvent') && consoleSource.includes('workflowRuns'), '控制台没有归并/持久化工作流运行');
  assert(script.includes('renderWorkflowCard') && css.includes('.agent-workflow-card'), '工作流运行卡片缺失');
  // ZCode 技能/自定义命令 + 会话库刷新 + 压缩附加指令
  assert(routesSource.includes('/zcode/capabilities') && consoleSource.includes('listZcodeCapabilities') && runtimeSource.includes('listBundledZcodeCapabilities'), 'ZCode 技能/命令能力接口缺失');
  assert(html.includes('id="agent-zcode-capabilities-mask"') && script.includes('function openZcodeCapabilities') && script.includes('data-capability-type'), 'ZCode 技能/命令面板缺失');
  assert(script.includes("['workflow', 'init', 'skill']") && script.includes('zcodeCommandNames'), 'ZCode 内置/自定义提示词命令没有放行');
  assert(routesSource.includes('\\/zcode-state') && consoleSource.includes('refreshZcodeSessionState') && consoleSource.includes('readZcodeSessionState'), 'ZCode 会话库刷新接口缺失');
  assert(script.includes('refreshZcodeSessionStateFromServer') && html.includes('id="agent-zcode-session-refresh"') && html.includes('id="agent-zcode-session-usage"'), '会话库刷新入口或累计用量展示缺失');
  assert(consoleSource.includes('function reportZcodeTurnUsage') && consoleSource.includes("scene: 'agent_task:zcode'"), 'ZCode Agent 用量没有写入 AI 用量日志');
  const zcodeRunner = consoleSource.slice(consoleSource.indexOf('async function runZcodeWorkbenchTask('), consoleSource.indexOf('async function runTask('));
  const zcodeVerify = zcodeRunner.slice(zcodeRunner.indexOf("task.stage = 'verify'"));
  const zcodeUsageFallback = zcodeVerify.indexOf('await loadMissingZcodeTurnUsage(');
  const zcodeTerminalStatus = zcodeVerify.search(/task\.status = '(?:canceled|error|success)'/);
  assert(zcodeRunner.includes("task.stage = 'verify'") && zcodeVerify.includes('readZcodeLastTurnUsage')
    && zcodeUsageFallback >= 0 && zcodeUsageFallback < zcodeTerminalStatus,
  'ZCode 失败/取消轮次应在发布终态前从会话库兜底读取用量');
  assert(consoleSource.includes('reportAgentTaskUsage(task, {') && consoleSource.includes('reportZcodeTurnUsage(task, {'), 'Agent 用量上报没有覆盖成功/失败收尾');
  assert(consoleSource.includes('result.usageReported') && consoleSource.includes('item.usageReported') && consoleSource.includes('_usageReported'), 'Agent 用量上报基线没有持久化');
  assert(routesSource.includes("req.method === 'POST'") && /const url = `[^`]+\/zcode-state`;\s*const result = await \(agentCanWrite\(\) \? agentPostJson\(url, \{\}\) : agentFetchJson\(url\)\)/.test(script), '会话库刷新没有改成 POST');
  assert(!consoleSource.includes('task.updatedAt = task.zcodeStateRefreshedAt'), '会话库刷新不应修改任务 updatedAt');
  assert(runtimeSource.includes('partial') && runtimeSource.includes('commands_list_failed') && script.includes('state.partial'), '能力探测没有返回/展示部分失败结果');
  assert(script.includes('buildZcodeCapabilityPrompt') && script.includes('输入框已有斜杠命令'), '能力面板插入没有保留已有输入');
  assert(runtimeSource.includes('sessionSelectionSyncWarning') && consoleSource.includes("event.type === 'warn'"), '会话选型同步失败没有降级为警告');
  assert(consoleSource.includes('/compact ${instructions}') && script.includes('payload.instructions'), 'ZCode 压缩附加指令没有接通');
  assert(!shouldAutoCompactZcodeContext({ enabled: true, usage: 79, limit: 100, threshold: 80 }), 'ZCode 自动压缩在阈值以下误触发');
  assert(shouldAutoCompactZcodeContext({ enabled: true, usage: 80, limit: 100, threshold: 80 }), 'ZCode 自动压缩在阈值处没有触发');
  assert(!shouldAutoCompactZcodeContext({ enabled: false, usage: 95, limit: 100, threshold: 80 }), 'ZCode 自动压缩开关关闭时仍触发');
  assert(!shouldAutoCompactZcodeContext({ enabled: true, usage: 95, limit: 100, threshold: 80, lastCompactedAt: new Date().toISOString() }), '刚压缩过仍连续自动压缩');
  assert(shouldAutoCompactZcodeContext({ enabled: true, usage: 60, limit: 100, threshold: 10 }), 'ZCode 自动压缩阈值没有下限保护');
  assert(script.includes("name: 'undo'") && script.includes("name: 'redo'") && script.includes("name: 'fork'"), 'Agent 会话管理斜杠命令不完整');
  assert(script.includes("name: 'archive'") && script.includes("name: 'delete'") && script.includes("name: 'export'") && script.includes("name: 'terminal'"), 'Agent 工作台功能没有完整接入斜杠命令');
  assert(html.includes('id="agent-delete-btn"') && script.includes('async function deleteAgentTask') && html.includes('id="agent-actions-toggle"'), 'Agent 会话删除入口或处理逻辑缺失');
  assert(html.includes('id="agent-settings-mask"') && html.includes('class="agent-settings-dialog"') && script.includes('function setSettingsModalOpen'), 'Agent 工作台设置没有使用独立弹窗');
  assert(css.includes('.agent-settings-mask') && css.includes('.agent-settings-grid') && css.includes('.agent-settings-footer'), 'Agent 工作台设置弹窗缺少响应式布局');
  // 自定义 API 已从设置界面下线：UI 不再渲染，保存草稿不带 customApi，后端按“未变更”保留
  assert(!html.includes('agent-custom-api-enabled') && !script.includes('agent-custom-api-enabled'), '自定义 API 设置 UI 没有下线');
  assert(consoleSource.includes('nextConfig.customApi = payload.customApi === undefined'), '保存设置没有保留既有 customApi');
  assert(script.includes("command.kind === 'native'") && script.includes('runNativeCommand(command.nativeCommand'), 'OpenCode 自定义 Command 没有接入输入框');
  assert(script.includes("['status', 'terminal', 'search', 'worktrees'].includes(command.action)"), 'OpenCode 能力中心没有接入斜杠命令');
  assert(consoleSource.includes('/prompt_async') && consoleSource.includes('waitForOpenCodeSessionIdle') && consoleSource.includes('/session/status'), 'Agent 没有使用 OpenCode 异步任务链路或兼容等待');
  const previousAssistantIds = new Set(['msg_old']);
  assert(!hasCompletedOpenCodeAssistantTurn([
    { info: { id: 'msg_old', role: 'assistant', time: { completed: Date.now() } }, parts: [{ type: 'text', text: '旧回复' }] },
  ], previousAssistantIds), 'Agent 多轮等待错误地把旧助手回复识别为本轮完成');
  assert(!hasCompletedOpenCodeAssistantTurn([
    { info: { id: 'msg_new', role: 'assistant', time: { created: Date.now() } }, parts: [{ type: 'text', text: '生成中' }] },
  ], previousAssistantIds), 'Agent 多轮等待错误地把生成中的助手回复识别为本轮完成');
  assert(hasCompletedOpenCodeAssistantTurn([
    { info: { id: 'msg_new', role: 'assistant', time: { created: Date.now(), completed: Date.now() } }, parts: [{ type: 'text', text: '本轮回复' }] },
  ], previousAssistantIds), 'Agent 多轮等待没有识别本轮已完成的助手回复');
  assert(consoleSource.includes('completionCheck: async () =>') && consoleSource.includes('hasCompletedOpenCodeAssistantTurn(messages, previousOpenCodeMessageIds)'), 'Agent 异步等待没有校验本轮新助手消息');
  assert(consoleSource.includes('/api/session/${encodeURIComponent(task.opencodeSessionId)}/prompt') && consoleSource.includes('delivery: normalizeAgentDelivery') && consoleSource.includes('scheduleTaskFollowUpFlush'), 'Agent 运行中跟进没有接入 OpenCode 原生队列与 Steering');
  // OpenCode 立即注入，ZCode 排队，消息标签区分两种投递方式。
  assert(script.includes("delivery: selectedTask.providerId === 'zcode' ? 'queue' : 'steer'") && script.includes('agent-followup-label'), 'Agent 工作台缺少运行中跟进投递与状态标签');
  assert(consoleSource.includes('async function getSessionHistory') && routesSource.includes('/history$/'), 'OpenCode 原生会话历史接口缺失');
  assert(html.includes('id="agent-history-load-btn"') && html.includes('id="agent-native-history-load"') && script.includes('nativeHistoryByTask'), 'OpenCode 完整历史缺少桌面或移动端入口');
  assert(routesSource.includes('delete-message') && script.includes("data-native-message-action=\"delete-message\""), 'OpenCode 原生消息删除没有接入');
  assert(html.includes('data-native-view="runtime"') && html.includes('id="agent-opencode-runtime-list"'), 'OpenCode 运行时监控页面缺失');
  assert(consoleSource.includes('async function listOpenCodeRuntimes') && consoleSource.includes('async function closeOpenCodeRuntime'), 'OpenCode 运行时监控或单实例关闭缺失');
  assert(css.includes('.agent-opencode-runtime-metrics') && css.includes('@media (max-width: 760px)'), 'OpenCode 运行时监控缺少移动端样式');
  assert(runTaskStart >= 0 && slashDispatch > runTaskStart && normalTaskRequest > slashDispatch, '斜杠命令会落入普通 Agent 任务创建流程');
  // 供应商模型列表：管理模型「获取模型」按钮 + 拉取端点 + 响应解析
  assert(modelManagerSource.includes('data-manager-model-fetch-btn') && modelManagerSource.includes("'/api/agent-workbench/provider-models'") && html.includes('id="agent-provider-models-mask"'), '管理模型缺少获取模型入口或弹窗');
  assert(routesSource.includes('/api/agent-workbench/provider-models') && consoleSource.includes('async function fetchProviderModels'), '获取模型列表后端端点缺失');
  assert(parseAgentProviderModelList({ data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o-mini' }, { id: 'claude-3-5-sonnet' }] }).join(',') === 'claude-3-5-sonnet,gpt-4o-mini', '供应商模型列表解析没有去重排序');
  assert(parseAgentProviderModelList({ models: [{ name: 'qwen-max' }, 'glm-4.6'] }).join(',') === 'glm-4.6,qwen-max', '供应商模型列表解析不兼容 models/字符串混合形态');
  assert(parseAgentProviderModelList(null).length === 0, '供应商模型列表解析空响应应返回空数组');
  // 上下文面板：进度条 8px、构成与缓存命中率区块
  assert(script.includes('agent-context-breakdown') && html.includes('id="agent-context-breakdown"'), '上下文面板缺少构成分类区块');
  assert(script.includes('renderContextCacheRate') && html.includes('id="agent-context-cache-row"'), '上下文面板缺少缓存命中率区块');
  assert(/\.agent-context-meter\s*\{[^}]*height:\s*8px/.test(css), '上下文进度条高度没有对齐 ZCode（8px）');
  // normalizeUsage 必须保留缓存分项，且对已归一化对象不得二次累加（否则 input 翻倍）
  const rawUsage = normalizeUsage({ input: 100, output: 10, cache: { read: 900, write: 0 } });
  assert(rawUsage.input === 1000 && rawUsage.cacheRead === 900, 'normalizeUsage 没有把缓存折入 input 或丢失分项');
  const twiceUsage = normalizeUsage(rawUsage);
  assert(twiceUsage.input === 1000 && twiceUsage.cacheRead === 900, 'normalizeUsage 对已归一化对象二次累加，input 会翻倍');
  // 上下文窗口以模型表为准：查得到时覆盖任务里的旧值，查不到时保留记录值。
  // 模型表来自运行时数据目录，测试环境可能没有，因此只断言「记录值能被正确保留」这条确定路径
  assert(resolveTaskContextLimit({ model: 'unknown-model-xyz', contextLimit: 200000 }) === 200000, '模型表查不到时应保留任务记录的窗口');
  assert(resolveTaskContextLimit({ model: '', contextLimit: 0 }) === 0, '无模型无记录时应返回 0');
  assert(resolveTaskContextLimit({ model: '', contextLimit: 12345 }) === 12345, '无模型时应回退到记录值');
  // 自定义供应商路由：前端传的是 custom-<slug>-<hash>，后端必须能按同一规则匹配到渠道。
  // 曾经用 name 比对导致恒不命中，表现为「切到新渠道但仍走主供应商」
  const routeProviders = [
    { name: '旧渠道', baseApi: 'https://old.example.com/v1', apiKey: 'k-old', apiProtocol: 'anthropic', models: [{ name: 'probe-old' }] },
    { name: '新渠道', baseApi: 'https://new.example.com/v1', apiKey: 'k-new', apiProtocol: 'openai', models: [{ name: 'probe-new' }] },
  ];
  const providerIdOf = name => {
    const slug = String(name).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    let hash = 5381;
    for (const ch of String(name)) hash = ((hash << 5) + hash + ch.codePointAt(0)) >>> 0;
    return `custom-${slug || 'p'}-${hash.toString(36)}`;
  };
  const newProviderId = providerIdOf('新渠道');
  const routeConfig = buildOpenCodeConfig(
    { baseApi: 'https://main.example.com/v1', apiKey: 'main-key', apiProtocol: 'openai', modelType: 'main-model' },
    'probe-new',
    { requestedProviderId: newProviderId, modelProviders: routeProviders, writeMode: false },
  );
  const routedEntry = routeConfig.provider?.[newProviderId];
  assert(Boolean(routedEntry), '前端 custom-* 形式的供应商 ID 无法在后端命中（选中新渠道仍走主供应商）');
  // 顶层默认模型必须指向被选中的渠道，否则 OpenCode 会按主供应商起会话
  assert(routeConfig.model === `${newProviderId}/probe-new`, `默认模型没有指向选中的渠道：${routeConfig.model}`);
  assert(routeConfig.small_model === routeConfig.model, 'small_model 与默认模型不一致，子任务会落到主供应商');
  assert(routedEntry.options?.baseURL === 'https://new.example.com/v1', '选中的渠道 baseURL 不对应，可能串用了其它渠道');
  assert(routedEntry.npm === '@ai-sdk/openai-compatible', '渠道协议没有生效（openai 协议应为 openai-compatible SDK）');
  assert(Boolean(routedEntry.models?.['probe-new']), '选中渠道的模型没有注册');
  // 旧渠道仍应独立声明（不得被新渠道覆盖）
  const oldEntry = routeConfig.provider?.[providerIdOf('旧渠道')];
  assert(oldEntry?.options?.baseURL === 'https://old.example.com/v1' && oldEntry.npm === '@ai-sdk/anthropic', '多个自定义渠道的声明互相覆盖或协议串味');
  // 思考强度必须一一对应真实参数：OpenAI 档位原样透传，Anthropic 每档预算必须不同
  const openaiVariants = routedEntry.models?.['probe-new']?.variants || {};
  assert(openaiVariants.disabled?.reasoningEffort === 'none', 'OpenCode 关闭思考没有映射成 reasoningEffort=none');
  for (const level of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert(openaiVariants[level]?.reasoningEffort === level, `OpenCode 档位 ${level} 没有原样映射成 reasoningEffort`);
  }
  const anthropicVariants = oldEntry.models?.['probe-old']?.variants || {};
  assert(anthropicVariants.disabled?.thinking?.type === 'disabled', 'OpenCode Anthropic 关闭思考没有映射成 thinking.disabled');
  assert(anthropicVariants.minimal?.thinking?.budgetTokens === 1024, 'OpenCode Anthropic minimal 没有映射成最小真实预算');
  assert(anthropicVariants.xhigh?.thinking?.budgetTokens === 16384, 'OpenCode Anthropic xhigh 预算不正确');
  assert(anthropicVariants.max?.thinking?.budgetTokens === 24576, 'OpenCode Anthropic max 预算不正确');
  assert(anthropicVariants.xhigh.thinking.budgetTokens !== anthropicVariants.max.thinking.budgetTokens, 'OpenCode Anthropic xhigh 与 max 仍是同一个预算');
  // Responses API：GPT-5.4+ 在 /chat/completions 下无法同时启用 function tools 与 reasoning_effort，
  // 自定义渠道声明 openai-responses 时必须走 @ai-sdk/openai（OpenCode 以 .responses() 提交）
  const responsesProviderName = 'Responses 渠道';
  const responsesProviderId = providerIdOf(responsesProviderName);
  const responsesConfig = buildOpenCodeConfig(
    { baseApi: 'https://main.example.com/v1', apiKey: 'main-key', apiProtocol: 'openai', modelType: 'main-model' },
    'gpt-5.4',
    {
      requestedProviderId: responsesProviderId,
      modelProviders: [{ name: responsesProviderName, baseApi: 'https://resp.example.com/v1', apiKey: 'k-resp', apiProtocol: 'openai-responses', models: [{ name: 'gpt-5.4' }] }],
      writeMode: false,
    },
  );
  const responsesEntry = responsesConfig.provider?.[responsesProviderId];
  assert(responsesEntry?.npm === '@ai-sdk/openai', `responses 渠道没有使用 @ai-sdk/openai SDK：${responsesEntry?.npm}`);
  assert(responsesConfig.model === `${responsesProviderId}/gpt-5.4`, 'responses 渠道的默认模型没有指向该渠道');
  // 主接口直接声明 openai-responses 时同样生效
  const mainResponsesConfig = buildOpenCodeConfig(
    { baseApi: 'https://main.example.com/v1', apiKey: 'main-key', apiProtocol: 'openai-responses', modelType: 'main-model' },
    '',
    { writeMode: false },
  );
  assert(mainResponsesConfig.provider?.['crystelf-chat']?.npm === '@ai-sdk/openai', '主接口 responses 协议没有切换 SDK');
  // 名称形式也应能命中，兼容历史任务里存的供应商名
  const byNameConfig = buildOpenCodeConfig(
    { baseApi: 'https://main.example.com/v1', apiKey: 'main-key', apiProtocol: 'openai', modelType: 'main-model' },
    'probe-old',
    { requestedProviderId: '旧渠道', modelProviders: routeProviders, writeMode: false },
  );
  assert(Boolean(byNameConfig.provider?.[providerIdOf('旧渠道')]), '按供应商名称选择时无法命中渠道（历史任务兼容）');
  // 会话请求体里的模型引用：commandModel 已经带了 `provider/model` 前缀，
  // 再单独传 providerId 曾拼成 `provider/provider/model`，OpenCode 直接报
  // ProviderModelNotFoundError: Model not found: custom-x/custom-x/deepseek-...
  const prefixedSelection = buildOpenCodeModelSelection(`${newProviderId}/probe-new`, newProviderId);
  assert(prefixedSelection.providerID === newProviderId && prefixedSelection.modelID === 'probe-new',
    `已带供应商前缀的模型被重复拼接：${JSON.stringify(prefixedSelection)}`);
  const bareSelection = buildOpenCodeModelSelection('probe-new', newProviderId);
  assert(bareSelection.providerID === newProviderId && bareSelection.modelID === 'probe-new',
    `裸模型名没有按所选渠道组装：${JSON.stringify(bareSelection)}`);
  const legacyRefSelection = buildOpenCodeModelSelection('crystelf-chat/probe-new');
  assert(legacyRefSelection.providerID === 'crystelf-chat' && legacyRefSelection.modelID === 'probe-new',
    `无 providerId 时没有从模型引用里拆出供应商：${JSON.stringify(legacyRefSelection)}`);
  // 多轮分段收尾：最终回复只保留最后一段，其余分段必须留在执行过程里（否则任务结束后过程丢失）
  const splitSegments = splitFinalOutputSegments('最终答复', ['第一段', '第二段', '最终答复']);
  assert(splitSegments.finalText === '最终答复', `最终回复被改写：${splitSegments.finalText}`);
  assert(splitSegments.processSegments.join('|') === '第一段|第二段',
    `执行过程分段丢失或重复：${JSON.stringify(splitSegments.processSegments)}`);
  const splitFallback = splitFinalOutputSegments('', ['第一段', '最后一段']);
  assert(splitFallback.finalText === '最后一段', `缺少 result.output 时未用最后一段兜底：${splitFallback.finalText}`);
  assert(splitFallback.processSegments.join('|') === '第一段', `兜底后执行过程分段异常：${JSON.stringify(splitFallback.processSegments)}`);
  const splitNoSegments = splitFinalOutputSegments('单段回复', []);
  assert(splitNoSegments.finalText === '单段回复' && splitNoSegments.processSegments.length === 0,
    `单段回复被误拆分：${JSON.stringify(splitNoSegments)}`);
  logPass('Agent 斜杠命令、会话动作与 OpenCode Command 分流正常');
}

function checkPersistentImageMonitorMd5Store() {
  let content = '';
  const fakeFs = {
    existsSync: () => Boolean(content),
    readFileSync: () => content,
    mkdirSync: () => {},
    appendFileSync: (filePath, value) => {
      content += String(value || '');
    },
  };
  const fakePath = { dirname: () => '/memory' };
  const firstStore = createPersistentMd5Store({
    filePath: '/memory/md5-index.jsonl',
    fs: fakeFs,
    path: fakePath,
    logger: { warn: () => {} },
  });
  const md5 = '098f6bcd4621d373cade4e832627b4f6';
  assert(firstStore.has(md5) === false, '空 MD5 索引错误命中');
  assert(firstStore.add(md5) === true, '首次 MD5 没有写入索引');
  assert(firstStore.add(md5) === false, '重复 MD5 被重复写入索引');
  assert(firstStore.size() === 1, 'MD5 索引数量错误');

  const reloadedStore = createPersistentMd5Store({
    filePath: '/memory/md5-index.jsonl',
    fs: fakeFs,
    path: fakePath,
    logger: { warn: () => {} },
  });
  assert(reloadedStore.has(md5) === true, 'Bot 重启后没有重新加载持久化 MD5');
  assert(reloadedStore.size() === 1, '重新加载后的 MD5 索引数量错误');
  logPass('图片监控持久化 MD5 去重正常');
}

async function checkImageMonitorStorageConfigSave() {
  let savedImageMonitor = null;
  const apiSettingsConsole = createApiSettingsConsole({
    getAllConfigs: () => ({
      ai: {},
      coreConfig: {},
      imageMonitor: {
        enabled: true,
        storageEnabled: true,
        saveReviewImages: true,
        saveMemeImages: true,
        apiBase: 'https://example.com',
        apiKey: 'saved-key',
        model: 'vision-model',
      },
    }),
    setConfig: async (name, value) => {
      if (name === 'imageMonitor') savedImageMonitor = value;
    },
  });
  await apiSettingsConsole.saveApiSettings({
    imageMonitor: {
      enabled: true,
      storageEnabled: false,
      saveReviewImages: true,
      saveMemeImages: true,
      apiBase: 'https://example.com',
      preserveApiKey: true,
      model: 'vision-model',
      analysisTimeoutMs: 30000,
    },
  });
  assert(savedImageMonitor?.storageEnabled === false, '控制台没有保存图片本地入库总开关');
  assert(savedImageMonitor?.saveReviewImages === true, '关闭总开关时错误清除了审核图细分开关');
  assert(savedImageMonitor?.saveMemeImages === true, '关闭总开关时错误清除了表情包细分开关');
  logPass('图片监控入库总开关保存正常');
}

function createSimulator(configPatch = {}, aiConfigPatch = {}, simulatorOptions = {}) {
  const configs = {
    config: {
      ai: true,
      privateAi: true,
      privateAiWhitelist: [],
      privateAiBlacklist: [],
      privateAiSafety: { enabled: true },
      ...configPatch,
    },
    ai: aiConfigPatch,
    profile: { nickName: '魔丸' },
  };
  return createQqSimulatorConsole({
    ConfigControl: { get: () => configs },
    runSandboxChat: async payload => ({
      success: true,
      reply: `模拟回复：${payload.prompt ? '收到' : '空输入'}`,
      elapsedMs: 1,
      sessionId: payload.sessionId || 'functional-smoke',
    }),
    ...simulatorOptions,
  });
}

function checkChatEngineUserMessageCompatibility() {
  const targetMessage = { content: '帮我查询今天的天气' };
  const cases = [
    buildChatCompletionMessages({ prompt: '系统提示', targetMessage }),
    buildChatCompletionMessages({
      prompt: '系统提示',
      targetMessage,
      imageUrls: ['https://example.com/source.png'],
    }),
    buildChatCompletionMessages({ prompt: '工具结果', targetMessage, phase: 'tool_followup' }),
    buildChatCompletionMessages({ prompt: '保底提示', targetMessage, phase: 'fallback' }),
    buildChatCompletionMessages({ prompt: '最终提示', targetMessage, phase: 'final' }),
  ];

  for (const messages of cases) {
    const userMessage = messages.find(message => message.role === 'user');
    assert(userMessage, '聊天引擎请求缺少 user 消息');
    if (Array.isArray(userMessage.content)) {
      assert(userMessage.content.some(item => item.type === 'text' && String(item.text || '').trim()), '聊天引擎多模态 user 消息缺少文本');
    } else {
      assert(String(userMessage.content || '').trim(), '聊天引擎 user 消息内容为空');
    }
  }

  assert(cases[0][1].content === targetMessage.content, '聊天引擎文本首轮没有保留真实用户消息');
  assert(cases[1][1].content.some(item => item.type === 'image_url'), '聊天引擎图片首轮没有保留图片消息段');

  const modelConfig = {
    modelType: 'text-model',
    multimodalModel: 'vision-model',
  };
  assert(
    resolveChatModel({ ...modelConfig, multimodalEnabled: false, smartMultimodal: true }, { hasImages: true }) === 'text-model',
    '仅开启智能多模态时不应绕过多模态总开关',
  );
  assert(
    resolveChatModel({ ...modelConfig, multimodalEnabled: true, smartMultimodal: false }, { hasImages: false }) === 'vision-model',
    '固定多模态模式下纯文本没有使用多模态模型',
  );
  assert(
    resolveChatModel({ ...modelConfig, multimodalEnabled: true, smartMultimodal: true }, { hasImages: false }) === 'text-model',
    '智能多模态模式下纯文本没有使用文本模型',
  );
  assert(
    resolveChatModel({ ...modelConfig, multimodalEnabled: true, smartMultimodal: true }, { hasImages: true }) === 'vision-model',
    '智能多模态模式下图片消息没有切换到多模态模型',
  );
  assert(shouldPreferLocalAgent('看下当前灵晶插件的版本'), '当前插件版本问题应识别为本地 Agent 场景');
  assert(!shouldForceSearch({ content: '看下当前灵晶插件的版本' }), '本地插件版本问题不应强制联网搜索');
  assert(shouldAutoDelegateLocalAgent('看下当前灵晶插件的版本'), '明确的本地插件问题应确定性转交 Agent');
  assert(shouldAutoDelegateLocalAgent('去本地目录里找'), '本地目录查找应确定性转交 Agent');
  assert(!shouldAutoDelegateLocalAgent('这个插件真好用'), '随口评价插件不应触发 Agent');
  assert(!shouldAutoDelegateLocalAgent('玛德，你踏马不会调用工具找么'), '没有本地指代的追问不应触发 Agent');
  assert(!shouldPreferLocalAgent('原神最新版本几点上线'), '通用版本问题不应误判为本地 Agent 场景');
  assert(shouldForceSearch({ content: '原神最新版本几点上线' }), '通用版本问题仍应强制联网搜索');
  logPass('聊天引擎 user 消息兼容保护正常');
}

async function checkChatEngineMultimodalRouting() {
  async function runCase(pendingImageUrls) {
    const requests = [];
    await runChat({
      complete: async options => {
        requests.push(options);
        return { content: '测试回复', toolCalls: [] };
      },
    }, {
      sessionId: 'group:functional-multimodal',
      groupId: 10001,
      userId: 20002,
      config: {
        modelType: 'text-model',
        multimodalModel: 'vision-model',
        multimodalEnabled: true,
        smartMultimodal: true,
        toolsEnabled: false,
        maxIterations: 1,
      },
      pendingImageUrls,
      disableTools: true,
    }, [], {
      userName: '测试用户',
      userId: 20002,
      content: '帮我看看这张图片',
    }, {
      config: {},
      botNickname: '测试机器人',
    }, {
      emojiAgent: {
        getAvailableCharacters: () => [],
        getAvailableEmotions: () => [],
        processMemeResponse: async content => ({ success: false, content }),
      },
    });
    return requests;
  }

  const textRequests = await runCase([]);
  assert(textRequests.length === 1, '纯文本聊天引擎没有产生唯一模型请求');
  assert(textRequests[0].model === 'text-model' && textRequests[0].multimodal === false, '纯文本聊天没有使用文本模型');

  const imageRequests = await runCase(['https://example.com/source.png']);
  assert(imageRequests.length === 1, '图片聊天引擎没有产生唯一模型请求');
  assert(imageRequests[0].model === 'vision-model' && imageRequests[0].multimodal === true, '图片聊天没有切换到多模态模型');
  const imageUserMessage = imageRequests[0].messages.find(message => message.role === 'user');
  assert(Array.isArray(imageUserMessage?.content) && imageUserMessage.content.some(item => item.type === 'image_url'), '多模态模型请求没有携带图片消息段');

  const fallbackPayloads = [];
  const fallbackCaller = {
    openai: {
      chat: {
        completions: {
          create: async payload => {
            fallbackPayloads.push(payload);
            return { choices: [{ message: { content: '备用回复' } }] };
          },
        },
      },
    },
  };
  await AiCaller.createToolCompletion(fallbackCaller, {
    workingModel: 'fallback-text-model',
    multimodalModel: 'fallback-vision-model',
    retryCount: 0,
  }, {
    messages: [{ role: 'user', content: '测试备用多模态' }],
    multimodal: true,
  }, true);
  assert(fallbackPayloads[0]?.model === 'fallback-vision-model', '备用 API 没有沿用多模态模型路由');
  logPass('聊天引擎文本/图片智能多模态路由正常');
}

async function checkAiImageMessageParsing() {
  const source = await fs.readFile(path.join(root, 'apps', 'ai.js'), 'utf8');
  assert(source.includes('const hasStructuredMessage = messageSegments.some'), 'AI 消息解析没有识别纯图片或 @ 消息段');
  assert(source.includes('hasTextMessage || hasStructuredMessage || e.source || e.reply_id'), 'AI 消息解析仍依赖非空文本字符串');
  assert(source.includes('normalizeAiImageMessages(originalMessages)'), 'AI 图片消息没有统一规范化处理');
  assert(source.includes('const hasImageMessages = hasAiImageMessages(messageData?.originalMessages)'), '聊天入口仍可能把纯图片消息当成空消息拦截');
  assert(source.includes('if (!returnMessage.trim() && hasAiImageMessages(originalMessages))'), '纯图片群消息没有补充文本上下文');
  assert(source.includes('QQ_IMAGE_HOST_REGEX'), 'AI 图片消息没有识别 QQ 临时图片域名');
  assert(source.includes("data:${mimeType};base64,${buffer.toString('base64')}"), 'QQ 图片没有转换为稳定的数据图片');
  logPass('纯图片消息解析与 QQ 图片 URL 兜底正常');
}

async function checkWebAgentDownloadToolSafety() {
  const groupTools = await getBuiltinTools({ groupId: 10001 });
  const privateTools = await getBuiltinTools({ groupId: null });
  assert(!groupTools.some(tool => tool.name === 'download_web_file'), '网页 Agent 下载工具默认不应暴露');
  assert(!privateTools.some(tool => tool.name === 'download_web_file'), '网页 Agent 下载工具不应暴露给私聊');
  const registrySource = await fs.readFile(path.join(root, 'lib', 'ai', 'toolRegistry.js'), 'utf8');
  assert(registrySource.includes('downloadSafeRemoteImage(targetUrl'), '网页 Agent 下载没有复用固定 DNS 的公网下载校验');
  assert(registrySource.includes('maxRedirects: 3'), '网页 Agent 下载没有限制重定向并逐跳校验');
  assert(registrySource.includes('maxDownloadBytes'), '网页 Agent 下载没有大小限制');
  logPass('群聊网页 Agent 下载默认关闭且具备安全边界');
}

async function checkMemoryDistillerBatching() {
  const makeMessages = count => Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    timestamp: Date.now() - (count - index) * 60000,
    userName: `用户${index % 5}`,
    content: `第${index + 1}条测试消息，约定明天一起测试`,
  }));
  let messages = makeMessages(100);
  const db = {
    getMessages: (sessionId, limit) => messages.slice(-limit),
    getMemoryCursor: () => 0,
    saveMemories: (sessionId, entries, cursor) => {
      savedEntries.push(...entries);
      savedCursor = cursor;
    },
  };
  const savedEntries = [];
  let savedCursor = 0;
  let generateCalls = 0;
  const ai = {
    // 与 apps/ai.js 的 humanizeAiAdapter 一致：generateText 返回纯文本
    generateText: async () => {
      generateCalls += 1;
      return '{"memories":["用户约定明天一起测试","群内正在做功能验收"]}';
    },
  };
  const distiller = new MemoryDistiller(ai, {
    memory: { enabled: true, extractBatchSize: 40 },
    chatHistory: 30,
    modelType: 'test-model',
  }, db);

  // 消息不足（distillable < batchSize/2）时不触发 LLM
  messages = makeMessages(45);
  distiller.onMessage('group:20001');
  assert(generateCalls === 0, `消息不足不应触发提炼请求，actual=${generateCalls}`);

  // 达到阈值：一次异步提炼，进行中（未 await 完成前）同会话不重复触发
  messages = makeMessages(100);
  distiller.onMessage('group:20002');
  assert(generateCalls === 1, `达到阈值应触发一次提炼，actual=${generateCalls}`);
  distiller.onMessage('group:20002');
  assert(generateCalls === 1, '提炼进行中同会话不应重复触发');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert(savedEntries.length === 2, `提炼条目应解析为 2 条，actual=${savedEntries.length}`);
  assert(savedCursor === 70, `游标应记账到第 70 条，actual=${savedCursor}`);
  assert(savedEntries.every(entry => entry.content && entry.createdAt > 0), '提炼条目缺少内容或时间戳');

  // 打分注入：命中关键词的记忆被选中；无命中时靠新近度兜底（近期记忆作为背景注入）
  db.getMemories = () => savedEntries;
  const hit = distiller.getMemoryContext('group:20002', '之前的约定是什么来着？', '测试用户');
  assert(hit.includes('用户约定明天一起测试'), '关键词命中的记忆应被注入');
  const miss = distiller.getMemoryContext('group:20002', 'zzqq xxjj', '测试用户');
  assert(miss.includes('Long-term Memory') && miss.includes('群内正在做功能验收'), '无命中时应按新近度注入近期记忆兜底');
  // 旧记忆无命中且新近度衰减为 0：不注入任何内容
  db.getMemories = () => savedEntries.map(entry => ({ ...entry, createdAt: Date.now() - 40 * 24 * 3600 * 1000 }));
  const old = distiller.getMemoryContext('group:20003', 'zzqq xxjj', '测试用户');
  assert(old === '', '过期且无命中的记忆不应注入');
  logPass('长期记忆蒸馏器攒批与打分注入正常');
}

async function checkIsolatedGroupSpamListener() {
  const spamConfig = {
    detectSpamMessages: true,
    burstLimit: 12,
    burstWindowSeconds: 60,
  };
  const baseTime = Date.now();
  const groupId = `70138${String(baseTime).slice(-4)}`;
  const userId = `14203${String(baseTime + 1).slice(-5)}`;
  for (let index = 0; index < 12; index += 1) {
    const result = evaluateSpamMessageWindow(groupId, userId, spamConfig, baseTime + index);
    assert(result.triggered === false, `刷屏检测在第 ${index + 1} 条消息提前触发`);
  }
  const threshold = evaluateSpamMessageWindow(groupId, userId, spamConfig, baseTime + 12);
  assert(threshold.triggered === true && threshold.count === 13, '刷屏检测没有在超过 12 条时触发');
  const duplicate = evaluateSpamMessageWindow(groupId, userId, spamConfig, baseTime + 13);
  assert(duplicate.triggered === false, '同一刷屏窗口重复触发处罚');
  const disabled = evaluateSpamMessageWindow('701380001', '142030001', {
    ...spamConfig,
    detectSpamMessages: false,
  }, baseTime);
  assert(disabled.triggered === false && disabled.count === 0, '刷屏检测关闭后仍记录或触发');

  const previousBot = globalThis.Bot;
  const previousPlugin = globalThis.plugin;
  const registrations = [];
  globalThis.Bot = {
    on: (event, handler) => registrations.push({ event, handler }),
  };
  globalThis.plugin = class {
    constructor(config = {}) {
      this.config = config;
      this.rule = config.rule || [];
    }
  };

  try {
    const module = await import(`../apps/group-management.js?spam-smoke=${Date.now()}`);
    assert(registrations.some(item => item.event === 'message.group'), '群管理没有注册隔离刷屏监听器');

    const tasks = [];
    const handled = [];
    let rawHandler = null;
    const bot = {
      on: (event, handler) => {
        if (event === 'message.group') rawHandler = handler;
      },
    };
    const dependencies = {
      getMainConfig: () => ({ groupManagement: true }),
      handleSpamModeration: async event => handled.push(event),
      logger: { warn: () => {} },
      schedule: task => tasks.push(task),
    };
    assert(module.registerGroupSpamMessageListener(bot, dependencies) === true, '隔离刷屏监听器注册失败');
    assert(module.registerGroupSpamMessageListener(bot, dependencies) === false, '同一 Bot 重复注册刷屏监听器');

    const originalMessage = Object.freeze([{ type: 'text', text: '高速消息' }]);
    const originalEvent = {
      group_id: 701380759,
      user_id: 1420354365,
      self_id: 2292379750,
      message_id: 987654321,
      raw_message: '高速消息',
      message: originalMessage,
      sender: Object.freeze({ role: 'member', nickname: '测试用户' }),
    };
    const originalKeys = Object.keys(originalEvent);
    rawHandler(originalEvent);
    assert(handled.length === 0, '刷屏风控没有延迟到原消息调度之后');
    assert(tasks.length === 1, '刷屏监听没有生成独立任务');
    assert(JSON.stringify(Object.keys(originalEvent)) === JSON.stringify(originalKeys), '刷屏监听修改了原事件字段');
    originalEvent.isMaster = true;
    await tasks[0]();
    assert(handled.length === 1, '独立刷屏任务没有执行');
    assert(handled[0] !== originalEvent, '刷屏风控直接使用并可能修改原事件');
    assert(handled[0].message !== originalMessage, '刷屏事件消息段没有隔离复制');
    assert(handled[0].isMaster === true, '刷屏快照没有等待 TRSS 完成事件标准化');

    const runtime = new module.groupManagementRuntime();
    assert(runtime.rule.some(item => item.fnc === 'contentModeration'), '原有群消息风控规则被移除');
  } finally {
    if (previousBot === undefined) delete globalThis.Bot;
    else globalThis.Bot = previousBot;
    if (previousPlugin === undefined) delete globalThis.plugin;
    else globalThis.plugin = previousPlugin;
  }

  logPass('隔离刷屏监听、高速计数与单窗口去重正常');
}

async function checkImageEditCommandSimulation() {
  const sdSimulator = createSimulator({}, {
    imageConfig: {
      enabled: true,
      imageMode: 'sd-webui',
    },
  });
  const edit = await sdSimulator.buildQqSimulatorSendPayload({
    eventType: 'message',
    groupId: '10001',
    userId: '20001',
    nickname: '测试用户',
    messageText: '#灵晶改图 把背景改成蓝色水晶宫殿',
    images: ['https://example.com/source.png'],
    includeAt: false,
    dispatchMode: 'replay',
  });
  assert(edit.success === true, '改图命令模拟失败');
  assert(edit.replies.some(item => item.includes('SD WebUI') && item.includes('固定返回 1 张图片')), '改图命令没有显示 SD WebUI 单图结果');
  assert(edit.actions.some(item => item.type === 'would_edit_image' && item.singleImageOutput === true), '改图命令没有生成图片编辑动作');
  assert(edit.timeline.some(item => item.stage === 'ai.imageEditCommand' && item.status === 'matched'), '改图命令没有写入链路时间线');

  const fusion = await sdSimulator.buildQqSimulatorSendPayload({
    eventType: 'message',
    groupId: '10001',
    userId: '20001',
    nickname: '测试用户',
    messageText: '#灵晶融合 合成自然合影',
    images: ['https://example.com/1.png', 'https://example.com/2.png'],
    includeAt: false,
    dispatchMode: 'safe',
  });
  const fusionAction = fusion.actions.find(item => item.type === 'would_fuse_images');
  assert(fusionAction?.sourceImageCount === 1, 'SD WebUI 融合模拟没有限制为第一张参考图');
  assert(fusionAction?.ignoredImageCount === 1, 'SD WebUI 融合模拟没有记录忽略图片数量');
  assert(fusion.replies.some(item => item.includes('只会使用第一张参考图')), 'SD WebUI 多图限制没有提示用户');

  const missingSource = await sdSimulator.buildQqSimulatorSendPayload({
    eventType: 'message',
    groupId: '10001',
    userId: '20001',
    messageText: '#灵晶改图 修改背景',
    images: [],
    includeAt: false,
  });
  assert(missingSource.actions.some(item => item.type === 'would_reject_image_edit_missing_source'), '改图命令缺少图片时没有被拦截');
  assert(missingSource.replies.some(item => item.includes('请在消息中附带图片')), '改图命令缺少图片时提示错误');

  const missingFusionSource = await sdSimulator.buildQqSimulatorSendPayload({
    eventType: 'message',
    groupId: '10001',
    userId: '20001',
    messageText: '#灵晶融合 合成自然合影',
    images: ['https://example.com/1.png'],
    includeAt: false,
  });
  assert(missingFusionSource.actions.some(item => item.type === 'would_reject_image_edit_missing_source'), '融合命令只有一张图片时没有被拦截');
  assert(missingFusionSource.replies.some(item => item.includes('至少两张图片')), '融合命令图片不足提示错误');

  const disabledSimulator = createSimulator({}, { imageConfig: { enabled: false, imageMode: 'sd-webui' } });
  const disabled = await disabledSimulator.buildQqSimulatorSendPayload({
    eventType: 'message',
    groupId: '10001',
    userId: '20001',
    messageText: '#灵晶改图 修改背景',
    images: ['https://example.com/source.png'],
    includeAt: false,
  });
  assert(disabled.actions.some(item => item.type === 'would_reject_image_edit_disabled'), '图像功能关闭时改图命令没有被拦截');
  logPass('模拟调试改图与融合命令规则正常');
}

async function checkLiveImageCommandSimulation() {
  const calls = [];
  const simulator = createSimulator({}, {
    imageConfig: {
      enabled: true,
      imageMode: 'sd-webui',
      timeout: 300000,
      sdWebUi: {
        baseApi: 'http://192.168.0.109:8888',
        samplerName: 'Euler a',
        steps: 8,
        cfgScale: 7,
        width: 512,
        height: 512,
        denoisingStrength: 0.7,
      },
    },
  }, {
    createImageProcessor: async () => ({
      mergeImageConfig: config => config.imageConfig,
      validateImageConfig: () => ({ isValid: true, errors: [] }),
      generateOrEditImage: async (prompt, images, config) => {
        calls.push({ prompt, images, config });
        return {
          success: true,
          imageUrl: 'data:image/png;base64,dGVzdA==',
          model: 'test-sd-model',
        };
      },
    }),
  });
  const result = await simulator.buildQqSimulatorSendPayload({
    eventType: 'message',
    groupId: '10001',
    userId: '20001',
    nickname: '测试用户',
    messageText: '#灵晶改图 把背景改成蓝色水晶宫殿',
    images: ['data:image/png;base64,dGVzdA=='],
    includeAt: false,
    dispatchMode: 'live-image',
    confirmLiveImage: true,
  });
  assert(result.success === true, `真实生图模拟执行失败：${result.errors.join('；')}`);
  assert(calls.length === 1, '真实生图模式没有调用图像处理器');
  assert(calls[0].images.length === 1, '真实生图模式参考图数量错误');
  assert(Array.isArray(result.replies[0]) && result.replies[0][0]?.type === 'image', '真实生图模式没有返回图片消息段');
  assert(result.replies[0][0]?.url === 'data:image/png;base64,dGVzdA==', '真实生图模式返回图片地址错误');
  assert(result.actions.some(item => item.type === 'executed_image_edit' && item.realImageExecution === true), '真实生图模式没有记录执行动作');
  assert(result.timeline.some(item => item.stage === 'ai.imageEditCommand.live' && item.status === 'success'), '真实生图模式没有记录成功时间线');
  assert(result.debug?.safeMode === false, '真实生图模式仍错误标记为完全安全模拟');

  const rejected = await simulator.buildQqSimulatorSendPayload({
    eventType: 'message',
    groupId: '10001',
    userId: '20001',
    messageText: '#灵晶改图 修改背景',
    images: ['data:image/png;base64,dGVzdA=='],
    includeAt: false,
    dispatchMode: 'live-image',
  });
  assert(rejected.success === false, '未确认的真实生图请求没有被拒绝');
  assert(rejected.actions.some(item => item.type === 'rejected_live_image_without_confirmation'), '未确认真实生图没有记录拒绝动作');
  assert(calls.length === 1, '未确认真实生图仍调用了图像处理器');
  logPass('模拟调试真实生图执行链路正常');
}

async function checkPrivateSimulatorPreview() {
  const simulator = createSimulator();
  const preview = simulator.buildQqSimulatorPreviewPayload({
    eventType: 'private_message',
    groupId: '10001',
    userId: '20001',
    nickname: '私聊用户',
    messageText: '你好',
    adapterFormat: 'onebot',
    conversationMode: true,
  });
  assert(preview.success === true, '私聊预览没有成功');
  assert(preview.event?.message_type === 'private', '私聊预览没有生成 private message_type');
  assert(!Object.prototype.hasOwnProperty.call(preview.event || {}, 'group_id'), '私聊预览不应该携带 group_id');
  logPass('模拟调试私聊预览正常');
}

async function checkPrivateAccessLists() {
  const deniedSimulator = createSimulator({ privateAiBlacklist: ['20001'] });
  const denied = await deniedSimulator.buildQqSimulatorSendPayload({
    eventType: 'private_message',
    userId: '20001',
    nickname: '黑名单用户',
    messageText: '你好',
    adapterFormat: 'onebot',
    conversationMode: true,
  });
  assert(denied.success === true, '黑名单模拟请求失败');
  assert(denied.actions.some(item => item.type === 'private_ai_access_denied'), '黑名单用户没有被私聊 AI 权限拦截');
  assert(denied.replies.includes('你暂时没有使用私聊 AI 的权限。'), '黑名单拦截回复不符合预期');

  const allowedSimulator = createSimulator({ privateAiWhitelist: ['20001'] });
  const allowed = await allowedSimulator.buildQqSimulatorSendPayload({
    eventType: 'private_message',
    userId: '20001',
    nickname: '白名单用户',
    messageText: '你好',
    adapterFormat: 'onebot',
    conversationMode: true,
  });
  assert(allowed.success === true, '白名单模拟请求失败');
  assert(!allowed.actions.some(item => item.type === 'private_ai_access_denied'), '白名单用户被错误拦截');
  assert(allowed.replies.length > 0, '白名单用户没有进入沙箱回复流程');
  logPass('私聊 AI 白名单/黑名单链路正常');
}

async function checkStatusImageRender() {
  const imagePath = await renderStatusImage({
    botName: '魔丸',
    avatarText: '魔',
    generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    rows: [
      { label: '插件版本', value: 'crystelf-plugin v2.2.0' },
      { label: 'Bot', value: '10000' },
      { label: '运行时长', value: '1分' },
      { label: 'Node', value: process.version },
      { label: '平台', value: `${process.platform} ${process.arch}` },
      { label: '控制台', value: '烟测' },
    ],
    features: [
      ['私聊AI', true],
      ['模拟调试', true],
    ],
    health: [
      { label: '配置', value: '正常', tone: 'success' },
      { label: '渲染', value: '正常', tone: 'success' },
    ],
    aiUsage: { requestCount: 1, successCount: 1, errorCount: 0 },
    imageUsage: { requestCount: 0, successCount: 0, errorCount: 0 },
    resources: {
      cpuPercent: 1,
      memoryPercent: 1,
      heapPercent: 1,
      usedMemoryBytes: 128 * 1024 * 1024,
      totalMemoryBytes: 1024 * 1024 * 1024,
      heapUsedBytes: 32 * 1024 * 1024,
      heapTotalBytes: 64 * 1024 * 1024,
      rssBytes: 96 * 1024 * 1024,
      loadAvg: '0.00 / 0.00 / 0.00',
    },
  });
  const stat = await fs.stat(imagePath);
  assert(stat.size > 1024, '状态图渲染结果过小，可能是空图');
  await fs.unlink(imagePath).catch(() => {});
  logPass('状态图渲染正常');
}

function checkWebConsolePublicUrlResolution() {
  const automatic = resolveWebConsoleLoginBaseUrl({
    config: {
      webConsoleHost: '0.0.0.0',
      webConsolePort: 27891,
      webConsolePublicUrl: '',
    },
    runtimeInfo: {
      host: '0.0.0.0',
      port: 27901,
      url: 'http://127.0.0.1:27901/',
    },
    networkInterfaces: {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [
        { address: '192.168.10.5', family: 'IPv4', internal: false },
        { address: '240e:39a:a78:4cc0:20c:29ff:fed2:c294', family: 'IPv6', internal: false },
      ],
    },
  });
  assert(automatic.source === 'auto-public', '没有优先选择自动检测到的公网地址');
  assert(
    automatic.url === 'http://[240e:39a:a78:4cc0:20c:29ff:fed2:c294]:27901',
    `公网 IPv6 登录基础地址格式错误：${automatic.url}`,
  );
  assert(!automatic.url.includes('0.0.0.0'), '登录地址不应包含监听通配地址 0.0.0.0');
  assert(!automatic.url.includes('127.0.0.1'), '存在公网地址时不应回退 127.0.0.1');

  const configured = resolveWebConsoleLoginBaseUrl({
    config: {
      webConsolePublicUrl: 'https://console.example.com/',
      webConsolePort: 27891,
    },
    runtimeInfo: { host: '0.0.0.0', port: 27901 },
    networkInterfaces: {},
  });
  assert(configured.source === 'configured', '手动公网地址没有获得最高优先级');
  assert(configured.url === 'https://console.example.com', '手动公网地址规范化错误');
  logPass('控制台一次性登录公网地址解析正常');
}

function checkArkAgentPlanImageRequest() {
  const endpoint = buildArkAgentPlanImageUrl('https://ark.cn-beijing.volces.com/api/plan/v3/');
  assert(
    endpoint === 'https://ark.cn-beijing.volces.com/api/plan/v3/images/generations',
    `Agent Plan 请求地址错误：${endpoint}`,
  );
  const body = buildArkAgentPlanImageRequest('测试图片', {
    model: 'doubao-seedream-5.0-lite',
    size: '2k',
    outputFormat: 'png',
    responseFormat: 'url',
    watermark: false,
    webSearch: true,
    quality: 'high',
    n: 1,
  }, ['https://example.com/reference.png']);
  assert(body.size === '2K', 'Agent Plan 2K 分辨率大小写没有保留');
  assert(body.output_format === 'png', 'Agent Plan output_format 未写入');
  assert(body.response_format === 'url', 'Agent Plan response_format 未写入');
  assert(body.watermark === false, 'Agent Plan watermark=false 未写入');
  assert(Array.isArray(body.tools) && body.tools.length === 1 && body.tools[0]?.type === 'web_search', 'Agent Plan 联网搜索工具未写入');
  assert(body.image === 'https://example.com/reference.png', 'Agent Plan 单张参考图未写入 image');
  assert(!Object.prototype.hasOwnProperty.call(body, 'quality'), 'Agent Plan 不应携带 quality');
  assert(!Object.prototype.hasOwnProperty.call(body, 'n'), 'Agent Plan 不应携带 n');
  assert(normalizeImageSizeValue('2048x2048') === '2048x2048', '标准宽高分辨率被错误修改');
  assert(normalizeImageSizeValue('3k') === '3K', 'Agent Plan 3K 分辨率大小写没有保留');
  assert(supportsImageOperation('ark-agent-plan', 'generate') === true, 'Agent Plan 应支持文生图');
  assert(supportsImageOperation('ark-agent-plan', 'edit') === true, 'Agent Plan 应支持单图和多图生图');
  const multiImageBody = buildArkAgentPlanImageRequest('多图测试', {}, [
    'https://example.com/reference-1.png',
    'data:image/png;base64,dGVzdA==',
  ]);
  assert(Array.isArray(multiImageBody.image) && multiImageBody.image.length === 2, 'Agent Plan 多张参考图未按数组写入 image');
  assert(!Object.prototype.hasOwnProperty.call(multiImageBody, 'tools'), 'Agent Plan 联网搜索关闭时不应发送 tools');
  logPass('火山 Agent Plan 图像请求构造正常');
}

function checkImageDimensionParser() {
  const png = Buffer.alloc(24);
  png[0] = 0x89;
  png[1] = 0x50;
  png[2] = 0x4e;
  png[3] = 0x47;
  png.writeUInt32BE(1920, 16);
  png.writeUInt32BE(1920, 20);
  const dimensions = getImageDimensions(png);
  assert(dimensions?.width === 1920 && dimensions?.height === 1920, 'PNG 图片尺寸解析错误');
  assert(getImagePixelCount(dimensions) === 3686400, '图片像素数计算错误');
  logPass('图生图图片尺寸预检解析正常');
}

function checkSdWebUiImageRequest() {
  const endpoint = buildSdWebUiApiUrl('http://192.168.0.109:8888/', '/sdapi/v1/txt2img');
  assert(endpoint === 'http://192.168.0.109:8888/sdapi/v1/txt2img', `SD WebUI 请求地址错误：${endpoint}`);
  const body = buildSdWebUiRequest('单图测试', {
    sdWebUi: {
      model: 'tamix_ninini.safetensors',
      samplerName: 'DPM++ 2M',
      scheduler: 'Karras',
      steps: 24,
      cfgScale: 6.5,
      width: 768,
      height: 1024,
      negativePrompt: 'low quality',
      seed: -1,
      denoisingStrength: 0.65,
      batchSize: 9,
      nIter: 9,
    },
  }, 'data:image/png;base64,dGVzdA==');
  assert(body.batch_size === 1, 'SD WebUI batch_size 没有锁定为 1');
  assert(body.n_iter === 1, 'SD WebUI n_iter 没有锁定为 1');
  assert(body.init_images?.length === 1 && body.init_images[0] === 'dGVzdA==', 'SD WebUI 图生图参考图构造错误');
  assert(body.denoising_strength === 0.65, 'SD WebUI 重绘强度未写入');
  assert(body.override_settings?.sd_model_checkpoint === 'tamix_ninini.safetensors', 'SD WebUI 单请求模型覆盖未写入');
  assert(body.override_settings_restore_afterwards === true, 'SD WebUI 模型覆盖后未设置自动恢复');
  const normalized = normalizeSdWebUiSettings({ sdWebUi: { width: 777, height: 1025, steps: 999 } });
  assert(normalized.width === 776 && normalized.height === 1024, 'SD WebUI 宽高没有按 8 的倍数规范化');
  assert(normalized.steps === 150, 'SD WebUI 采样步数没有限制上限');
  assert(supportsImageOperation('sd-webui', 'generate') === true, 'SD WebUI 应支持文生图');
  assert(supportsImageOperation('sd-webui', 'edit') === true, 'SD WebUI 应支持图生图');
  logPass('SD WebUI 单图请求构造正常');
}

async function checkSdWebUiImageRuntime() {
  const originalPost = axios.post;
  const captured = [];
  axios.post = async (url, body, options) => {
    captured.push({ url, body, options });
    return { data: { images: ['Zmlyc3Q=', 'c2Vjb25k'], info: '{}' } };
  };
  try {
    const processor = new ImageProcessor();
    const result = await processor.generateOrEditImageBySdWebUi('运行时单图测试', [], {
      imageMode: 'sd-webui',
      timeout: 60000,
      sdWebUi: {
        baseApi: 'http://192.168.0.109:8888',
        model: 'tamix_ninini.safetensors',
        samplerName: 'Euler a',
        scheduler: 'Karras',
        steps: 12,
        cfgScale: 7,
        width: 512,
        height: 512,
      },
    });
    const request = captured.at(-1);
    assert(result.success === true, 'SD WebUI 运行时没有解析成功响应');
    assert(result.imageUrl === 'data:image/png;base64,Zmlyc3Q=', 'SD WebUI 没有只读取第一张返回图');
    assert(request?.url === 'http://192.168.0.109:8888/sdapi/v1/txt2img', 'SD WebUI 文生图路径错误');
    assert(request?.body?.batch_size === 1 && request?.body?.n_iter === 1, 'SD WebUI 运行时未锁定单图参数');

    const fallback = buildImageFallbackConfig({
      imageMode: 'openai',
      fallbackApi: {
        enabled: true,
        imageMode: 'sd-webui',
        sdWebUi: {
          baseApi: 'http://192.168.0.109:8888',
          samplerName: 'DPM++ 2M',
          steps: 18,
          width: 768,
          height: 768,
        },
      },
    });
    assert(fallback?.imageMode === 'sd-webui', '备用 SD WebUI 模式未保留');
    assert(fallback?.sdWebUi?.baseApi === 'http://192.168.0.109:8888', '备用 SD WebUI 地址未生效');
    assert(fallback?.sdWebUi?.steps === 18, '备用 SD WebUI 独立参数未生效');
  } finally {
    axios.post = originalPost;
  }
  logPass('SD WebUI 单图运行时与备用接口正常');
}

function checkSdWebUiPrecheck() {
  const apiSettingsConsole = createApiSettingsConsole({
    getAllConfigs: () => ({ ai: {}, imageMonitor: {}, coreConfig: {} }),
  });
  const basePayload = {
    ai: {
      baseApi: 'https://example.com',
      apiKey: 'main-key',
      modelType: 'test-model',
      imageConfig: {
        enabled: true,
        imageMode: 'sd-webui',
        sdWebUi: {
          baseApi: 'http://192.168.0.109:8888',
          samplerName: 'DPM++ 2M',
          steps: 20,
          cfgScale: 7,
          width: 1024,
          height: 1024,
          seed: -1,
          denoisingStrength: 0.7,
        },
        fallbackApi: { enabled: false },
      },
      memeConfig: {},
    },
    imageMonitor: { enabled: false },
    coreConfig: { tools: { search: { enabled: false } } },
  };
  const valid = apiSettingsConsole.precheckApiSettings(basePayload);
  assert(!valid.errors.some(item => item.includes('SD WebUI')), `合法 SD WebUI 配置被拦截：${valid.errors.join('；')}`);
  assert(!valid.warnings.some(item => item.includes('图像生成未配置独立或主 API Key')), 'SD WebUI 被错误要求 OpenAI API Key');
  const invalid = apiSettingsConsole.precheckApiSettings({
    ...basePayload,
    ai: {
      ...basePayload.ai,
      imageConfig: {
        ...basePayload.ai.imageConfig,
        sdWebUi: { ...basePayload.ai.imageConfig.sdWebUi, width: 777 },
      },
    },
  });
  assert(invalid.errors.some(item => item.includes('宽度必须是 64-4096 之间的 8 的倍数')), 'SD WebUI 非法宽度未被预检拦截');
  logPass('SD WebUI 控制台预检正常');
}

async function checkDeepSeekSearchMode() {
  const registrySource = await fs.readFile(path.join(root, 'lib', 'ai', 'toolRegistry.js'), 'utf8');
  assert(registrySource.includes('searchWebDeepSeek') && registrySource.includes('fetchWebMarkdownDeepSeek'), 'DeepSeek 搜索/网页读取分支缺失');
  assert(registrySource.includes('/tools/search') && registrySource.includes('/tools/fetch') && registrySource.includes('need_content'), 'DeepSeek 工具端点或参数映射缺失');
  const apiSettingsHtml = await fs.readFile(path.join(root, 'lib/webConsole/public/api-settings.html'), 'utf8');
  assert(apiSettingsHtml.includes('id="search-apiMode"') && apiSettingsHtml.includes('id="search-deepseek-baseUrl"') && apiSettingsHtml.includes('id="search-deepseek-apiKey"') && apiSettingsHtml.includes('id="search-maxResults"') && apiSettingsHtml.includes('id="search-fetchFull"'), 'DeepSeek 搜索设置 UI 缺失');
  const apiSettingsForm = await fs.readFile(path.join(root, 'lib/webConsole/public/api-settings-form.js'), 'utf8');
  assert(apiSettingsForm.includes("'search.apiMode'") && apiSettingsForm.includes("'search.deepseek.baseUrl'") && apiSettingsForm.includes("'search.deepseek.apiKey'") && apiSettingsForm.includes("'search.maxResults'") && apiSettingsForm.includes("'search.fetchFull'"), 'DeepSeek 设置表单没有加载/保存');
  const apiSettingsPage = await fs.readFile(path.join(root, 'lib/webConsole/public/api-settings.js'), 'utf8');
  assert(apiSettingsPage.includes("'search-fetchFull': 'search.fetchFull'") && apiSettingsPage.includes("maxResults: d['search.maxResults']") && apiSettingsPage.includes("fetchFull: d['search.fetchFull']"), '搜索参数开关或保存载荷没有接入');
  const apiSettingsSource = await fs.readFile(path.join(root, 'lib/webConsole/apiSettingsConsole.js'), 'utf8');
  assert(apiSettingsSource.includes("searchConfig.apiMode === 'deepseek'") && apiSettingsSource.includes('DeepSeek /tools/search'), 'DeepSeek 设置预检或连接测试未接入');

  const configs = {
    ai: { baseApi: 'https://ai.example.com/v1', apiKey: 'main-key', modelType: 'test-model', imageConfig: {}, memeConfig: {} },
    imageMonitor: { enabled: false },
    coreConfig: {
      tools: {
        search: {
          enabled: true,
          apiMode: 'default',
          apiUrl: 'https://old.example.com/search',
          markdownApiUrl: 'https://old.example.com/markdown',
          markdownStatusUrl: 'https://old.example.com/markdown',
          deepseek: { baseUrl: '', apiKey: '' },
          fallbackApi: { enabled: false },
          openReach: { enabled: false },
        },
      },
    },
  };
  const fetchCalls = [];
  const apiSettingsConsole = createApiSettingsConsole({
    getAllConfigs: () => configs,
    setConfig: async (name, value) => { configs[name] = value; },
    fetch: async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [{ title: 'test', url: 'https://example.com' }] }),
      };
    },
  });
  const payload = {
    ai: configs.ai,
    imageMonitor: configs.imageMonitor,
    coreConfig: {
      tools: {
        search: {
          enabled: true,
          apiMode: 'deepseek',
          deepseek: { baseUrl: 'https://chat.example.com/freechatapi/v1', apiKey: 'deepseek-key' },
          apiUrl: 'https://old.example.com/search',
          markdownApiUrl: 'https://old.example.com/markdown',
          markdownStatusUrl: 'https://old.example.com/markdown',
          timeoutMs: 60000,
          maxResults: 3,
          fetchFull: true,
          fallbackApi: { enabled: false },
          openReach: { enabled: false },
        },
      },
    },
  };
  const precheck = apiSettingsConsole.precheckApiSettings(payload);
  assert(!precheck.warnings.some(item => item.includes('搜索 API 地址为空') || item.includes('Markdown API 地址为空')), 'DeepSeek 模式仍要求旧的搜索/Markdown 地址');
  assert(!precheck.warnings.some(item => item.includes('DeepSeek 工具模式已启用')), `合法 DeepSeek 配置被预检告警：${precheck.warnings.join('；')}`);
  const invalidMax = apiSettingsConsole.precheckApiSettings({
    ...payload,
    coreConfig: {
      ...payload.coreConfig,
      tools: {
        ...payload.coreConfig.tools,
        search: { ...payload.coreConfig.tools.search, maxResults: 0 },
      },
    },
  });
  assert(invalidMax.errors.some(item => item.includes('搜索结果条数必须在 1-50 之间')), '非法搜索条数没有被预检拦截');
  await apiSettingsConsole.saveApiSettings(payload);
  const savedSearch = configs.coreConfig.tools.search;
  assert(savedSearch.apiMode === 'deepseek', 'DeepSeek 模式没有保存');
  assert(savedSearch.deepseek.baseUrl === 'https://chat.example.com/freechatapi/v1', 'DeepSeek Base URL 没有保存');
  assert(savedSearch.deepseek.apiKey === 'deepseek-key', 'DeepSeek API Key 没有保存');
  assert(savedSearch.maxResults === 3, '搜索默认条数没有保存');
  assert(savedSearch.fetchFull === true, '搜索默认读取正文没有保存');
  assert(savedSearch.apiUrl === 'https://old.example.com/search', 'DeepSeek 模式改动了原有搜索渠道');

  const testConsole = createApiSettingsConsole({
    getAllConfigs: () => configs,
    fetch: async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      return { ok: true, status: 200, json: async () => ({ results: [{ title: 'test', url: 'https://example.com' }] }) };
    },
  });
  const testResult = await testConsole.testApiTargetConnection('search', 'primary');
  assert(testResult.success === true, `DeepSeek 连接测试失败：${testResult.error || ''}`);
  assert(String(fetchCalls.at(-1)?.url || '').endsWith('/tools/search'), 'DeepSeek 连接测试请求了错误端点');
  assert(fetchCalls.at(-1)?.options?.headers?.Authorization === 'Bearer deepseek-key', 'DeepSeek 连接测试没有携带 API Key');
  const testBody = JSON.parse(fetchCalls.at(-1)?.options?.body || '{}');
  assert(testBody.count === 1 && testBody.need_content === false, 'DeepSeek 连接测试参数不正确');
  logPass('DeepSeek 搜索/网页读取模式与设置接入正常');
}

async function checkSdWebUiConsoleSecretAndProbe() {
  const configs = {
    ai: {
      baseApi: 'https://example.com',
      apiKey: 'main-key',
      modelType: 'test-model',
      imageConfig: {
        enabled: true,
        imageMode: 'sd-webui',
        timeout: 60000,
        sdWebUi: {
          baseApi: 'http://192.168.0.109:8888',
          username: 'tester',
          password: 'saved-secret',
          samplerName: 'DPM++ 2M',
          steps: 20,
          cfgScale: 7,
          width: 1024,
          height: 1024,
          denoisingStrength: 0.7,
        },
        fallbackApi: { enabled: false },
      },
    },
    imageMonitor: {},
    coreConfig: {},
  };
  const fetchCalls = [];
  const apiSettingsConsole = createApiSettingsConsole({
    getAllConfigs: () => configs,
    setConfig: async (name, value) => {
      configs[name] = value;
    },
    fetch: async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      return { ok: true, status: 200 };
    },
  });
  const savedPayload = await apiSettingsConsole.saveApiSettings({
    ai: {
      ...configs.ai,
      imageConfig: {
        ...configs.ai.imageConfig,
        sdWebUi: {
          ...configs.ai.imageConfig.sdWebUi,
          password: '',
          preservePassword: true,
        },
      },
    },
  });
  assert(configs.ai.imageConfig.sdWebUi.password === 'saved-secret', 'SD WebUI 密码留空保存时没有保留旧值');
  assert(savedPayload.ai.imageConfig.sdWebUi.password === '', 'SD WebUI 密码被控制台接口明文返回');
  assert(savedPayload.ai.imageConfig.sdWebUi.passwordConfigured === true, 'SD WebUI 密码配置状态丢失');

  const probe = await apiSettingsConsole.testApiTargetConnection('ai-image', 'primary');
  assert(probe.success === true, `SD WebUI 连接探测失败：${probe.error || ''}`);
  assert(fetchCalls.at(-1)?.url === 'http://192.168.0.109:8888/sdapi/v1/sd-models', 'SD WebUI 连接探测请求了错误端点');
  const expectedAuth = `Basic ${Buffer.from('tester:saved-secret').toString('base64')}`;
  assert(fetchCalls.at(-1)?.options?.headers?.Authorization === expectedAuth, 'SD WebUI 连接探测 Basic Auth 错误');
  logPass('SD WebUI 控制台密码保护与连接探测正常');
}

async function checkImageCapabilityRouting() {
  const primaryProcessor = new ImageProcessor();
  const primaryCalls = [];
  primaryProcessor.editImage = async (prompt, sourceImages, config) => {
    primaryCalls.push(config.imageMode);
    return { success: true, imageUrl: 'https://example.com/edited.png', model: config.model };
  };
  const primaryResult = await primaryProcessor.generateOrEditImage('改图测试', ['data:image/png;base64,dGVzdA=='], {
    imageConfig: {
      enabled: true,
      imageMode: 'ark-agent-plan',
      model: 'doubao-seedream-5.0-lite',
      baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
      apiKey: 'primary-key',
      fallbackApi: {
        enabled: true,
        imageMode: 'openai',
        model: 'gpt-image-2',
        baseApi: 'https://example.com/v1',
        apiKey: 'fallback-key',
      },
    },
  });
  assert(primaryResult.success === true, 'Agent Plan 主接口未处理图生图请求');
  assert(primaryCalls.join(',') === 'ark-agent-plan', `Agent Plan 图生图被错误路由：${primaryCalls.join(',')}`);

  const fallbackProcessor = new ImageProcessor();
  const fallbackCalls = [];
  fallbackProcessor.editImage = async (prompt, sourceImages, config) => {
    fallbackCalls.push(config.imageMode);
    if (config.imageMode === 'ark-agent-plan') {
      return { success: true, imageUrl: 'https://example.com/agent-edited.png', model: config.model };
    }
    return { success: false, error: '主改图接口测试失败' };
  };
  const fallbackResult = await fallbackProcessor.generateOrEditImage('改图备用测试', ['data:image/png;base64,dGVzdA=='], {
    imageConfig: {
      enabled: true,
      imageMode: 'openai',
      model: 'gpt-image-2',
      baseApi: 'https://example.com/v1',
      apiKey: 'primary-key',
      fallbackApi: {
        enabled: true,
        imageMode: 'ark-agent-plan',
        model: 'doubao-seedream-5.0-lite',
        baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
        apiKey: 'fallback-key',
      },
    },
  });
  assert(fallbackResult.success === true, 'Agent Plan 备用接口未接管图生图请求');
  assert(fallbackCalls.join(',') === 'openai,ark-agent-plan', `图生图主备调用顺序错误：${fallbackCalls.join(',')}`);
  logPass('生图主备接口能力路由正常');
}

function checkArkAgentPlanFallbackPrecheck() {
  const apiSettingsConsole = createApiSettingsConsole({
    getAllConfigs: () => ({ ai: {}, imageMonitor: {}, coreConfig: {} }),
  });
  const result = apiSettingsConsole.precheckApiSettings({
    ai: {
      baseApi: 'https://example.com/v1',
      apiKey: 'main-key',
      modelType: 'test-model',
      workingModel: 'test-model',
      multimodalModel: 'test-model',
      imageConfig: {
        enabled: true,
        imageMode: 'openai',
        model: 'gpt-image-2',
        baseApi: 'https://example.com/v1',
        apiKey: 'image-key',
        size: '1024x1024',
        responseFormat: 'b64_json',
        outputFormat: 'png',
        fallbackApi: {
          enabled: true,
          imageMode: 'ark-agent-plan',
          model: 'doubao-seedream-5.0-lite',
          baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
          apiKey: 'fallback-key',
          size: '1K',
          responseFormat: 'xml',
          outputFormat: 'webp',
        },
      },
      memeConfig: {},
    },
    imageMonitor: { enabled: false },
    coreConfig: { tools: { search: { enabled: false } } },
  });
  const errorText = result.errors.join('\n');
  assert(errorText.includes('备用火山 Agent Plan 图像尺寸'), '备用 Agent Plan 非法尺寸未被预检拦截');
  assert(errorText.includes('备用火山 Agent Plan 输出格式'), '备用 Agent Plan 非法输出格式未被预检拦截');
  assert(errorText.includes('备用火山 Agent Plan 响应格式'), '备用 Agent Plan 非法响应格式未被预检拦截');
  logPass('火山 Agent Plan 备用配置预检正常');
}

async function checkArkAgentPlanImageRuntime() {
  const originalPost = axios.post;
  const captured = [];
  axios.post = async (url, body, options) => {
    captured.push({ url, body, options });
    return { data: { data: [{ url: 'https://example.com/generated.png' }] } };
  };
  try {
    const processor = new ImageProcessor();
    const result = await processor.generateImageByArkAgentPlan('运行时测试', {
      imageMode: 'ark-agent-plan',
      baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
      apiKey: 'test-agent-key',
      model: 'doubao-seedream-5.0-lite',
      size: '2K',
      outputFormat: 'png',
      responseFormat: 'url',
      watermark: false,
      webSearch: true,
      retryCount: 0,
    });
    assert(result.success === true, 'Agent Plan 运行时没有解析成功响应');
    assert(result.imageUrl === 'https://example.com/generated.png', 'Agent Plan 返回 URL 解析错误');
    const generationRequest = captured.at(-1);
    assert(generationRequest?.url === 'https://ark.cn-beijing.volces.com/api/plan/v3/images/generations', 'Agent Plan 运行时请求路径错误');
    assert(generationRequest?.body?.size === '2K', 'Agent Plan 运行时未发送 2K');
    assert(generationRequest?.body?.watermark === false, 'Agent Plan 运行时未发送 watermark=false');
    assert(generationRequest?.body?.tools?.[0]?.type === 'web_search', 'Agent Plan 运行时未发送联网搜索工具');
    assert(generationRequest?.options?.headers?.Authorization === 'Bearer test-agent-key', 'Agent Plan 运行时授权头错误');

    const editResult = await processor.editImage('多图融合测试', [
      'https://example.com/reference-1.png',
      'data:image/png;base64,dGVzdA==',
    ], {
      imageMode: 'ark-agent-plan',
      baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
      apiKey: 'test-agent-key',
      model: 'doubao-seedream-5.0-lite',
      size: '3K',
      outputFormat: 'jpeg',
      responseFormat: 'url',
      watermark: false,
    });
    const editRequest = captured.at(-1);
    assert(editResult.success === true, 'Agent Plan 图生图运行时没有解析成功响应');
    assert(Array.isArray(editRequest?.body?.image) && editRequest.body.image.length === 2, 'Agent Plan 多图运行时未发送 image 数组');
    assert(editRequest?.body?.size === '3K', 'Agent Plan 图生图运行时未发送 3K');

    const lowResolutionPng = Buffer.alloc(24);
    lowResolutionPng[0] = 0x89;
    lowResolutionPng[1] = 0x50;
    lowResolutionPng[2] = 0x4e;
    lowResolutionPng[3] = 0x47;
    lowResolutionPng.writeUInt32BE(640, 16);
    lowResolutionPng.writeUInt32BE(480, 20);
    const requestCountBeforePrecheck = captured.length;
    const lowResolutionResult = await processor.editImage('低分辨率预检', [
      `data:image/png;base64,${lowResolutionPng.toString('base64')}`,
    ], {
      imageMode: 'ark-agent-plan',
      baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
      apiKey: 'test-agent-key',
      model: 'doubao-seedream-5.0-lite',
      size: '2K',
      outputFormat: 'png',
      responseFormat: 'url',
      watermark: false,
    });
    assert(lowResolutionResult.success === false, '低分辨率参考图没有被预检拦截');
    assert(String(lowResolutionResult.error).includes('参考图像素不足'), '低分辨率预检提示不明确');
    assert(captured.length === requestCountBeforePrecheck, '低分辨率预检后仍然请求了上游接口');

    const fallback = buildImageFallbackConfig({
      imageMode: 'openai',
      size: '1024x1024',
      responseFormat: 'b64_json',
      outputFormat: 'png',
      watermark: true,
      fallbackApi: {
        enabled: true,
        imageMode: 'ark-agent-plan',
        model: 'doubao-seedream-5.0-lite',
        baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
        apiKey: 'fallback-key',
        size: '4K',
        responseFormat: 'url',
        outputFormat: 'jpeg',
        watermark: false,
        webSearch: true,
      },
    });
    assert(fallback?.imageMode === 'ark-agent-plan', '备用 Agent Plan 模式未保留');
    assert(fallback?.size === '4K' && fallback?.outputFormat === 'jpeg', '备用 Agent Plan 独立参数未生效');
    assert(fallback?.watermark === false, '备用 Agent Plan 水印开关未生效');
    assert(fallback?.webSearch === true, '备用 Agent Plan 联网搜索开关未生效');

    const openAiFallback = buildImageFallbackConfig({
      imageMode: 'openai',
      size: '1024x1024',
      responseFormat: 'b64_json',
      outputFormat: 'png',
      fallbackApi: {
        enabled: true,
        imageMode: 'openai',
        model: 'gpt-image-2',
        baseApi: 'https://example.com/v1',
        apiKey: 'test-key',
      },
    });
    assert(openAiFallback?.size === '1024x1024', 'OpenAI 备用尺寸被 Agent Plan 默认值污染');
    assert(openAiFallback?.responseFormat === 'b64_json', 'OpenAI 备用响应格式被 Agent Plan 默认值污染');

    const apiSettingsConsole = createApiSettingsConsole({
      getAllConfigs: () => ({
        ai: {
          userAgent: 'crystelf-functional-smoke',
          imageConfig: {
            enabled: true,
            imageMode: 'ark-agent-plan',
            model: 'doubao-seedream-5.0-lite',
            baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
            apiKey: 'primary-image-key',
            size: '2K',
            responseFormat: 'url',
            outputFormat: 'png',
            watermark: false,
            timeout: 60000,
            fallbackApi: {
              enabled: true,
              imageMode: 'ark-agent-plan',
              model: 'doubao-seedream-5.0-lite',
              baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
              apiKey: 'fallback-image-key',
              size: '3K',
              responseFormat: 'url',
              outputFormat: 'jpeg',
              watermark: false,
            },
          },
        },
      }),
    });
    const generationTest = await apiSettingsConsole.testImageGenerationRuntime({
      requestId: 'functional-smoke-generate',
      role: 'primary',
      operation: 'generate',
      prompt: '控制台文生图测试',
    });
    assert(generationTest.success === true, '控制台真实文生图测试未成功');
    assert(generationTest.previewUrl.startsWith('/api/image-proxy?url='), '控制台文生图结果未使用安全图片代理');
    const generationConsoleRequest = captured.at(-1);
    assert(generationConsoleRequest?.options?.headers?.Authorization === 'Bearer primary-image-key', '控制台文生图没有使用主接口密钥');

    const editTest = await apiSettingsConsole.testImageGenerationRuntime({
      requestId: 'functional-smoke-edit',
      role: 'fallback',
      operation: 'edit',
      prompt: '控制台图生图测试',
      imageDataUrl: 'data:image/png;base64,dGVzdA==',
    });
    assert(editTest.success === true, '控制台真实图生图测试未成功');
    const editConsoleRequest = captured.at(-1);
    assert(editConsoleRequest?.body?.image === 'data:image/png;base64,dGVzdA==', '控制台图生图没有发送参考图');
    assert(editConsoleRequest?.options?.headers?.Authorization === 'Bearer fallback-image-key', '控制台图生图没有使用备用接口密钥');

    const fallbackWithoutKeyConsole = createApiSettingsConsole({
      getAllConfigs: () => ({
        ai: {
          apiKey: 'main-chat-key-must-not-leak',
          baseApi: 'https://main-chat.example.com/v1',
          imageConfig: {
            imageMode: 'ark-agent-plan',
            model: 'doubao-seedream-5.0-lite',
            baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
            apiKey: 'primary-image-key',
            size: '2K',
            fallbackApi: {
              enabled: true,
              imageMode: 'ark-agent-plan',
              model: 'doubao-seedream-5.0-lite',
              baseApi: 'https://ark.cn-beijing.volces.com/api/plan/v3',
              apiKey: '',
              size: '2K',
            },
          },
        },
      }),
    });
    let missingFallbackKeyRejected = false;
    try {
      await fallbackWithoutKeyConsole.testImageGenerationRuntime({
        requestId: 'functional-smoke-missing-fallback-key',
        role: 'fallback',
        operation: 'generate',
        prompt: '备用密钥隔离测试',
      });
    } catch (error) {
      missingFallbackKeyRejected = /API密钥不能为空/.test(String(error?.message || ''));
    }
    assert(missingFallbackKeyRejected, '备用生图真实测试错误继承了主对话 API 密钥');
    logPass('火山 Agent Plan 图像运行时与备用配置正常');
  } finally {
    axios.post = originalPost;
  }
}

async function checkMultiAdapterGroupSend() {
  const apiCalls = [];
  const replies = [];
  const bot = {
    sendApi: async (action, params) => {
      apiCalls.push({ action, params });
      return { message_id: 1 };
    },
  };
  const e = {
    group_id: '862739921',
    bot,
    reply: async message => {
      replies.push(message);
      return { message_id: 2 };
    },
  };

  // Milky/Satori/未知适配器也暴露 sendApi，但不是 OneBot v11；必须回退 e.reply，
  // 否则多账号（不同号走不同适配器）时会出现“AI 有回复但发不出去且无报错”
  for (const adapter of ['', 'milky', 'satori']) {
    apiCalls.length = 0;
    replies.length = 0;
    await Message.sendGroupMessage(e, '862739921', '在呢在呢', -1, -1, adapter);
    assert(replies.length === 1 && replies[0] === '在呢在呢', `适配器 ${adapter || '(empty)'} 没有回退到 e.reply`);
    assert(apiCalls.length === 0, `适配器 ${adapter || '(empty)'} 错误地走了 OneBot sendApi`);
  }

  // OneBot v11 保持 send_msg 路径，保留引用/@ 能力
  apiCalls.length = 0;
  replies.length = 0;
  await Message.sendGroupMessage(e, '862739921', '在呢在呢', -1, -1, 'nc');
  assert(apiCalls.length === 1 && apiCalls[0].action === 'send_msg', 'nc 适配器没有走 send_msg');
  assert(replies.length === 0, 'nc 适配器不应再走 e.reply');

  // sendApi 返回空/抛错时必须回退，不能把消息吞掉
  for (const failingSendApi of [
    async () => null,
    async () => { throw new Error('socket closed'); },
  ]) {
    apiCalls.length = 0;
    replies.length = 0;
    await Message.sendGroupMessage({
      ...e,
      bot: { sendApi: failingSendApi },
    }, '862739921', '在呢在呢', -1, -1, 'nc');
    assert(replies.length === 1, 'sendApi 失败后没有回退到 e.reply');
  }

  // SnowLuma/OneBotv11 是 OneBot v11 实现，不能被当成未知适配器
  const oneBotNames = ['OneBotv11', 'SnowLuma', 'NapCat.Onebot'];
  for (const name of oneBotNames) {
    const resolved = await YunzaiUtils.getAdapter({ adapter_name: name, bot: {} });
    assert(resolved === 'nc', `适配器 ${name} 没有识别为 OneBot v11`);
  }
  const milkyResolved = await YunzaiUtils.getAdapter({ adapter_name: 'Milky', bot: {} });
  assert(milkyResolved === '', 'Milky 不应被识别为 OneBot v11');

  // 同一个用户/群在多个号上并发命中时，限流必须按 bot 隔离
  const limiter = new RateLimiter();
  limiter.record('3065737952', '862739921', '说话', 'bot-a');
  assert(!limiter.canProcess('3065737952', '862739921', '说话', 'bot-a'), '同一个号应被限流');
  assert(limiter.canProcess('3065737952', '862739921', '说话', 'bot-b'), '不同 bot 不应互相限流');

  logPass('多适配器群消息发送回退与多账号限流隔离正常');
}

async function checkMemoryLibrary() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crystelf-memory-library-'));
  const previousCwd = process.cwd();
  process.chdir(tempRoot);
  try {
    const { initDatabase } = await import('../lib/ai/chatDatabase.js');
    const {
      saveArtifact,
      listArtifacts,
      getArtifact,
      deleteArtifact,
      distillMemories,
      parseKnowledgeBaseText,
      searchKnowledge,
      addMemory: addLibraryMemory,
      importKnowledgeFromConfig,
    } = await import('../lib/ai/memoryLibrary.js');
    const first = await initDatabase();
    const second = await initDatabase();
    assert(first === second, 'chatDatabase 不是单例，控制台与聊天会互相覆盖');

    const item = first.addMemory({
      sessionId: 'group:test',
      content: '测试记忆：群主喜欢喝无糖可乐',
      tags: ['群主', '可乐'],
      kind: 'preference',
      importance: 4,
    });
    assert(item?.id, '添加记忆失败');
    assert(first.listMemories({ sessionId: 'group:test' }).length === 1, '记忆列表不包含新记忆');

    const updated = first.updateMemory(item.id, { content: '更新后的记忆', disabled: true });
    assert(updated?.content === '更新后的记忆' && updated.disabled === true, '更新/停用记忆失败');
    assert(first.getMemories('group:test').length === 0, '停用记忆不应进入默认检索');
    assert(first.getMemories('group:test', 10, { includeDisabled: true }).length === 1, '包含停用时应能读到记忆');

    assert(first.deleteMemory(item.id) === true, '删除记忆失败');
    assert(first.listMemories({ sessionId: 'group:test' }).length === 0, '删除后仍能查到记忆');

    const artifact = saveArtifact({
      type: 'persona',
      name: '测试人设',
      content: '# 测试人设\n说话温和，喜欢用短句。',
      meta: { sessionId: 'group:test' },
    });
    assert(listArtifacts('persona').some(entry => entry.id === artifact.id), '产物列表缺少新产物');
    assert(getArtifact(artifact.id).content.includes('说话温和'), '产物内容读取失败');
    assert(deleteArtifact(artifact.id).removed === true, '删除产物失败');

    // 控制台包装层：列表、增删改、产物存取（不触发 AI / 配置写入）
    const { createMemoryLibraryConsole } = await import('../lib/webConsole/memoryLibraryConsole.js');
    const consoleApi = createMemoryLibraryConsole({ logger: globalThis.logger });
    const payload = await consoleApi.buildPayload({ sessionId: 'group:test' });
    assert(payload.success === true && Array.isArray(payload.items), '控制台记忆载荷格式不正确');
    const added = await consoleApi.addMemoryPayload({ sessionId: 'group:test', content: '控制台添加的记忆' });
    assert(added.success === true && added.item?.id, '控制台添加记忆失败');
    const updatedByConsole = await consoleApi.updateMemoryPayload({ id: added.item.id, content: '控制台更新的记忆' });
    assert(updatedByConsole.item?.content === '控制台更新的记忆', '控制台更新记忆失败');
    assert((await consoleApi.deleteMemoryPayload({ id: added.item.id })).removed === true, '控制台删除记忆失败');
    const savedArtifact = await consoleApi.saveArtifactPayload({ type: 'skill', name: '测试技能', content: '# 技能：测试' });
    assert(savedArtifact.artifact?.id, '控制台保存产物失败');
    const readBack = await consoleApi.getArtifactPayload({ id: savedArtifact.artifact.id });
    assert(readBack.artifact?.content.includes('测试'), '控制台读取产物失败');
    assert((await consoleApi.deleteArtifactPayload({ id: savedArtifact.artifact.id })).removed === true, '控制台删除产物失败');

    // 提炼链路：mock AI 返回，验证 JSON 解析与入库（不产生真实请求）
    const originalCallAiDirect = AiCaller.callAiDirect;
    AiCaller.callAiDirect = async (prompt = '') => ({
      success: true,
      response: String(prompt).includes('"memories"')
        ? '{"memories":[{"content":"提炼出的测试记忆","kind":"fact","tags":["提炼"],"importance":4}]}'
        : '# 测试人设\n说话温和，喜欢用短句。',
      usage: {},
    });
    try {
      first.saveMessage({
        sessionId: 'group:test',
        role: 'user',
        content: '我们约定周末一起测试新功能',
        userId: '10001',
        userName: '测试用户',
        timestamp: Date.now(),
      });
      const distilled = await distillMemories({ sessionId: 'group:test', save: true });
      assert(distilled.entries.length === 1 && distilled.entries[0].content.includes('提炼'), '记忆提炼 JSON 解析失败');
      assert(first.listMemories({ sessionId: 'group:test' }).some(item => item.content.includes('提炼出的测试记忆')), '提炼记忆没有入库');
      const consoleDistilled = await consoleApi.distillMemoriesPayload({ sessionId: 'group:test', save: false });
      assert(consoleDistilled.success === true && consoleDistilled.entries.length === 1, '控制台提炼记忆包装层失败');
      const persona = await consoleApi.distillPersonaPayload({ sessionId: 'group:test' });
      assert(persona.success === true && persona.content.includes('测试人设'), '控制台提炼人设包装层失败');
      const skill = await consoleApi.distillSkillPayload({ sessionId: 'group:test' });
      assert(skill.success === true && skill.content.includes('测试人设'), '控制台提炼技能包装层失败');
    } finally {
      AiCaller.callAiDirect = originalCallAiDirect;
    }

    const { buildSystemPrompt } = await import('../lib/ai/promptBuilder.js');
    const prompt = buildSystemPrompt({
      config: { personaCard: '测试人设卡内容', personaCardName: '测试卡' },
      botNickname: 'Bot',
      isGroup: true,
      chatHistory: [],
      targetMessage: { userName: '测试用户', userId: 1, content: '你好', userRole: 'member', timestamp: Date.now() },
    });
    assert(prompt.includes('Active Persona Card') && prompt.includes('测试人设卡内容'), '应用的人设卡没有注入聊天 prompt');
    assert(prompt.includes('Persona card precedence') && prompt.includes('base persona wins'), '人设卡缺少与基础角色的优先级说明');

    // 知识统一（方案 C）：解析、全局知识条目检索、旧知识库导入、聊天侧合并
    const parsedKnowledge = parseKnowledgeBaseText('群规\n标签：测试,群规\n不要发广告');
    assert(parsedKnowledge.length === 1
      && parsedKnowledge[0].title === '群规'
      && parsedKnowledge[0].tags.includes('群规')
      && parsedKnowledge[0].content === '不要发广告', '旧知识库文本解析失败');
    await addLibraryMemory({ kind: 'knowledge', content: '群规：不要发广告\n第二行', tags: ['群规'] });
    const knowledgeHits = await searchKnowledge('群规 广告', 3);
    assert(knowledgeHits.some(item => item.content.includes('不要发广告')), '全局知识条目检索未命中');
    const importResult = await importKnowledgeFromConfig();
    assert(typeof importResult.imported === 'number' && typeof importResult.total === 'number', '旧知识库导入返回格式不正确');

    // 旧记忆迁移：旧 JSON 结构 → 新记忆库，幂等可重复执行
    const { migrateLegacyMemories } = await import('../lib/ai/memoryLibrary.js');
    const legacyRoot = path.join(tempRoot, 'data', 'crystelf', 'memories', '862739921');
    await fs.mkdir(legacyRoot, { recursive: true });
    await fs.writeFile(path.join(legacyRoot, '10001.json'), JSON.stringify({
      mem_a: { id: 'mem_a', data: '旧记忆：群主喜欢无糖可乐', keywords: ['可乐'], createdAt: Date.now() - 86400000 },
      mem_b: { id: 'mem_b', data: '   ', keywords: [], createdAt: Date.now() },
    }), 'utf8');
    const dryRun = await migrateLegacyMemories({ dryRun: true });
    assert(dryRun.found === 2 && dryRun.imported === 1 && dryRun.skippedEmpty === 1, '旧记忆 dry-run 统计不正确');
    const legacyResult = await migrateLegacyMemories();
    assert(legacyResult.imported === 1, '旧记忆迁移没有写入新库');
    const legacyItem = first.listMemories({ sessionId: 'group:862739921', userId: '10001' })
      .find(item => item.content.includes('无糖可乐') && item.source === 'legacy-import');
    assert(legacyItem, '迁移后的旧记忆检索不到');
    const rerun = await migrateLegacyMemories();
    assert(rerun.imported === 0 && rerun.skippedDuplicate === 1, '旧记忆迁移重复执行产生重复条目');

    const navSource = await fs.readFile(path.join(root, 'lib/webConsole/public/console-shell.js'), 'utf8');
    assert(navSource.includes("'/data-insight.html'") && navSource.includes('数据洞察'), '侧边栏缺少数据洞察分组');
    assert(navSource.includes("{ group: '数据洞察', href: '/memory-center.html'"), '记忆与人设应挂在数据洞察分组');
    const insightJs = await fs.readFile(path.join(root, 'lib/webConsole/public/data-insight.js'), 'utf8');
    assert(['/api/sessions', '/api/profiles', '/api/affinity', '/api/memory-library']
      .every(api => insightJs.includes(api)), '数据洞察页没有接全四个数据源');
    const memoryHtml = await fs.readFile(path.join(root, 'lib/webConsole/public/memory-center.html'), 'utf8');
    assert(memoryHtml.includes('value="knowledge"') && memoryHtml.includes('knowledge-import-btn'), '记忆页缺少知识类型与导入入口');
    const distillerSource = await fs.readFile(path.join(root, 'lib/humanize/memoryDistiller.js'), 'utf8');
    assert(distillerSource.includes("memory.kind !== 'knowledge'"), '长期记忆注入没有排除知识条目');
    const appsSource = await fs.readFile(path.join(root, 'apps/ai.js'), 'utf8');
    assert(appsSource.includes('collectKnowledgeMatches') && appsSource.includes("from '../lib/ai/memoryLibrary.js'"), '聊天侧没有合并记忆库知识检索');

    logPass('记忆库 CRUD、单例与控制台产物存取正常');
  } finally {
    process.chdir(previousCwd);
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function checkAgentBridgeFollowUpHint() {
  assert(taskHasFileChanges({ changedFiles: [{ path: 'a.js' }] }), '工作区内文件改动应判定为已修改');
  assert(taskHasFileChanges({ workspaceChanged: true }), 'workspaceChanged 应判定为已修改');
  assert(taskHasFileChanges({ events: [{ message: '写入文件：/root/Yunzai/plugins/qqmusic-plugin/config/qqmusic.yaml' }] }), '工作区外写入事件应判定为已修改');
  assert(!taskHasFileChanges({ startedAt: '2026-10-30T03:00:00.000Z', events: [{ time: '2026-10-30T02:59:59.000Z', message: '写入文件：old.yaml' }] }), '上一轮的写入事件不应影响本轮判定');
  assert(!taskHasFileChanges({ events: [{ message: '执行命令：ls' }, { message: '工作目录已有未提交修改，将继续执行' }] }), '只读命令不应判定为已修改');
  assert(!taskHasFileChanges({}), '空任务不应判定为已修改');

  const modifiedHint = buildFollowUpHint({ ok: true, modified: true });
  assert(modifiedHint === '💬 10 分钟内直接发消息可继续此任务。', '已修改任务不应再提示回复执行');
  assert(!modifiedHint.includes('回复「执行」'), '已修改任务的提示不应包含回复执行');
  const planHint = buildFollowUpHint({ ok: true, modified: false });
  assert(planHint.includes('回复「执行」'), '仅出方案的任务应保留回复执行提示');
  assert(buildFollowUpHint({ ok: true, modified: true }, '直接回复消息').startsWith('💬 10 分钟内直接回复消息'), '微信侧提示文案应支持自定义动作词');
  assert(buildFollowUpHint({ ok: false }) === '', '失败任务不应输出跟进提示');

  const weixinSource = await fs.readFile(path.join(root, 'apps', 'weixin-ilink.js'), 'utf8');
  assert(weixinSource.includes('buildFollowUpHint(result)') && weixinSource.includes("buildFollowUpHint(result, '直接回复消息')"), 'QQ/微信两侧没有使用统一的跟进提示');

  const planPayload = buildBridgeTaskPayload({ senderKey: 'auto:private:1', prompt: '看看日志', mode: 'plan' });
  assert(planPayload.mode === 'plan' && planPayload.writeConfirmed !== true, '自动 Agent 只读任务不应携带写入确认');
  assert(planPayload.allowNetwork === false && planPayload.allowAllDirectories === false && planPayload.allowTerminal === false, '自动 Agent 只读任务应显式关闭联网、目录外访问和终端');
  const fullPayload = buildBridgeTaskPayload({ senderKey: 'qq:1', prompt: '看看日志' });
  assert(fullPayload.mode === 'full' && fullPayload.writeConfirmed === true, '原有全权限桥任务必须保持 writeConfirmed=true');

  logPass('Agent 桥跟进提示与只读任务载荷正常');
}

async function checkPokeContextConfig() {
  const social = await import('../lib/ai/pokeContext.js');
  const cfg = social.resolvePokeContextConfig({ contextSource: 'hybrid', contextMessageLimit: 8, contextLines: 4 });
  assert(cfg.source === 'hybrid' && cfg.messageLimit === 8 && cfg.lineLimit === 4, '戳一戳上下文配置解析错误');
  assert(social.resolvePokeContextConfig({ contextSource: 'bogus' }).source === 'live', '非法上下文来源应回退 live');

  const merged = social.mergePokeContextHistory({
    sessionHistory: [{ userId: '1', nickname: 'A', text: '旧消息', time: 1 }],
    liveHistory: [{ userId: '2', nickname: 'B', text: '新消息', time: 2 }, { userId: '999', nickname: 'Bot', text: '自己的话', time: 3 }],
    selfId: '999',
    lineLimit: 5,
  });
  assert(merged.length === 2 && merged[1].text === '新消息', '戳一戳上下文应排除机器人自己并按时间排序');

  const pokeConfig = JSON.parse(await fs.readFile(path.join(root, 'config', 'poke.json'), 'utf8'));
  assert(Object.prototype.hasOwnProperty.call(pokeConfig, 'contextSource'), 'poke.json 缺少 contextSource 默认值');
  assert(Object.prototype.hasOwnProperty.call(pokeConfig, 'contextMessageLimit'), 'poke.json 缺少 contextMessageLimit 默认值');
  assert(Object.prototype.hasOwnProperty.call(pokeConfig, 'contextLines'), 'poke.json 缺少 contextLines 默认值');

  const pokeSource = await fs.readFile(path.join(root, 'apps', 'poke.js'), 'utf8');
  assert(pokeSource.includes('collectSessionPokeHistory'), '戳一戳会话上下文读取缺失');
  assert(pokeSource.includes('describePokeContextSource(context.contextSource)'), '提示词没有标注上下文来源');
  logPass('戳一戳上下文来源配置与合并逻辑正常');
}

async function checkDailyGroupSummaryRecordingOrder() {
  const source = await fs.readFile(path.join(root, 'apps', 'group-summary.js'), 'utf8');
  assert(/priority:\s*-999999/.test(source), '每日群总结记录器没有排在最前，正常群消息可能漏记');
  assert(source.includes('recordDailyGroupSummaryMessageAsync(e, aiConfig.dailyGroupSummary'), '群总结 accept 没有记录群消息');
  logPass('每日群总结记录顺序正常');
}

async function checkBotAdapterWatchdog() {
  const previousBot = globalThis.Bot;
  try {
    // TRSS：Bot 是 Proxy，bots 里混入实例属性；真实在线账号在 uin
    globalThis.Bot = { uin: ['123456', '789012'], bots: { url: 'x', logger: {}, _events: {}, _eventsCount: 2 } };
    assert(getOnlineBotIds().join(',') === '123456,789012', 'TRSS 应优先用 Bot.uin 统计在线账号');

    // uin 为空时，bots 里的 url/logger/_events 等属性键不得算作在线账号
    globalThis.Bot = { uin: [], bots: { url: 'x', logger: {}, _events: {}, _eventsCount: 2 } };
    assert(getOnlineBotIds().length === 0, 'Bot.uin 为空时不得把实例属性当成在线账号');

    // 没有 uin 的框架回退到 bots 注册表，只认数字账号键
    globalThis.Bot = { bots: { '123456': {}, url: 'x', logger: {} } };
    assert(getOnlineBotIds().join(',') === '123456', 'bots 注册表回退应只统计数字账号键');

    // Miao-Yunzai 等单 bot 框架：uin 为数字/字符串
    globalThis.Bot = { uin: 12345678 };
    assert(getOnlineBotIds().join(',') === '12345678', '单 bot 框架应识别数字 uin');

    delete globalThis.Bot;
    assert(getOnlineBotIds().length === 0, '没有 Bot 时在线账号应为 0');

    // 连续 5 次检查（确认窗口）为空后应触发掉线告警
    const alerts = [];
    const watchdog = createBotAdapterWatchdog({
      getEnabled: () => true,
      notifyMasters: (message, options) => alerts.push({ message, options }),
    });
    globalThis.Bot = { uin: [], bots: { url: 'x', logger: {}, _events: {} } };
    for (let i = 0; i < 5; i += 1) watchdog.check();
    assert(alerts.length === 1, '确认窗口结束后应发送一次掉线告警');
    assert(alerts[0].message.includes('掉线'), '掉线告警文案应包含掉线');
    const payload = watchdog.buildStatusPayload();
    assert(payload.offline === true && payload.onlineCount === 0, '状态应标记 offline 且在线数为 0');
    assert(Array.isArray(payload.onlineIds) && payload.onlineIds.length === 0, '状态应带 onlineIds');
    watchdog.stop();

    logPass('QQ 看门狗在线账号统计（Bot.uin 优先）与掉线告警触发正常');
  } finally {
    if (previousBot === undefined) delete globalThis.Bot;
    else globalThis.Bot = previousBot;
  }
}

async function main() {
  try {
    checkChatEngineUserMessageCompatibility();
    await checkChatEngineMultimodalRouting();
    await checkAiImageMessageParsing();
    await checkWebAgentDownloadToolSafety();
    await checkMemoryDistillerBatching();
    await checkIsolatedGroupSpamListener();
    await checkPrivateSimulatorPreview();
    await checkPrivateAccessLists();
    await checkImageEditCommandSimulation();
    await checkLiveImageCommandSimulation();
    checkPersistentImageMonitorMd5Store();
    await checkImageMonitorStorageConfigSave();
    await checkStatusImageRender();
    checkWebConsolePublicUrlResolution();
    checkArkAgentPlanImageRequest();
    checkImageDimensionParser();
    await checkArkAgentPlanImageRuntime();
    checkSdWebUiImageRequest();
    await checkSdWebUiImageRuntime();
    checkSdWebUiPrecheck();
    await checkDeepSeekSearchMode();
    await checkSdWebUiConsoleSecretAndProbe();
    await checkImageCapabilityRouting();
    checkArkAgentPlanFallbackPrecheck();
    await checkYunzaiCommandBridge();
    checkAgentWorkbenchSafety();
    await checkAgentWorkbenchAppServerWiring();
    await checkAgentWorkbenchSlashCommands();
    await checkAgentBridgeFollowUpHint();
    await checkZcodePromptAttachments();
    await checkMultiAdapterGroupSend();
    await checkMemoryLibrary();
    await checkBotAdapterWatchdog();
    await checkDailyGroupSummaryRecordingOrder();
    await checkPokeContextConfig();
    console.log('功能 smoke test 通过');
  } finally {
    await closeSharedPuppeteerBrowser().catch(() => {});
  }
}

main().catch(error => {
  console.error(error?.message || error);
  process.exit(1);
});
