import http from 'http';
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import Path from '../../constants/path.js';
import ConfigControl from '../config/configControl.js';
import { getUsageOverviewSync, normalizeUsageScene, getUsageTrendByDaysSync, setUsageTimezoneOffsetResolver } from '../ai/usageLogger.js';
import { createConfigFeatureConsoleSuite } from './configFeatureConsoleSuite.js';
import { createCoreWebConsoleSuite } from './coreWebConsoleSuite.js';
import { createDataLogConsoleSuite } from './dataLogConsoleSuite.js';
import { createTaskCenterConsole } from './taskCenterConsole.js';
import { createNotificationConsole } from './notificationConsole.js';
import { createCustomTaskScheduler } from './customTaskScheduler.js';
import { createGroupManagementInsightsConsole } from './groupManagementInsightsConsole.js';
import { createStorageCleanupConsole } from './storageCleanupConsole.js';
import { createScheduledBackupConsole, runBackupMaintenance } from './scheduledBackupConsole.js';
import { copyAgentBackupSnapshot, createAgentRestoreStorage, getAgentBackupPaths } from './agentBackupStorage.js';
import { createHealthReportConsole } from './healthReportConsole.js';
import { createBotAdapterWatchdog } from './botAdapterWatchdog.js';
import { createSmtpAlertMailer } from './smtpAlertMailer.js';
import { createWechatBridgeNotifier } from './wechatBridgeNotifier.js';
import { createResourceWatchdog } from './resourceWatchdog.js';
import { createMorningReport } from './morningReport.js';
import { setSummaryTimezoneOffsetResolver } from '../groupSummary/dailyGroupSummaryStore.js';
import { createGroupManagementConsoleSuite } from './groupManagementConsoleSuite.js';
import { GROUP_MANAGEMENT_LOG_FILE } from '../groupManagement/groupManagementLog.js';
import { createMediaApiConsoleSuite } from './mediaApiConsoleSuite.js';
import { createPluginSettingsConsoleSuite } from './pluginSettingsConsoleSuite.js';
import { createSandboxSimulatorConsoleSuite } from './sandboxSimulatorConsoleSuite.js';
import { createCommandCenterConsole } from './commandCenterConsole.js';
import { acquireWorkbenchOwnership, configureWorkbenchDefaults, getOrCreateWorkbenchConsole, getWorkbenchConsoleInstance, stopHttpWorkbenchConsole } from './workbenchSingleton.js';
import { createGlobalSearchConsole } from './globalSearchConsole.js';
import { createTraceConsole } from './traceConsole.js';
import { createPluginUpdateConsole } from './pluginUpdateConsole.js';
import { createDataManagementConsole } from './dataManagementConsole.js';
import { createPersonaPresetConsole } from './personaPresetConsole.js';
import { createGroupSummaryDiagnosticsConsole } from './groupSummaryDiagnosticsConsole.js';
import { createWebConsoleHandlerContext } from './webConsoleHandlerContext.js';
import { createWebConsoleRuntime } from './webConsoleRuntime.js';
import { createWebConsoleHandler } from './webConsoleRoutes.js';
import { createStartupSelfCheck } from './startupSelfCheck.js';
import {
  PACKAGE_JSON_FILE,
  PACKAGE_LOCK_FILE,
  PUBLIC_DIR,
} from './webConsoleConstants.js';
import {
  buildOpenAiCompatibleUrl,
  buildWebConsoleConfig,
  getPricingConfig,
} from './webConsoleConfig.js';
import {
  configureDefaultSessionRevocationStore,
  createSessionRevocationStore,
  createUnavailableSessionRevocationStore,
} from './sessionRevocationStore.js';

const logger = globalThis.logger || {
  info: (...args) => console.log(...args),
  error: (...args) => console.error(...args),
  warn: (...args) => console.warn(...args),
  mark: (...args) => console.log(...args),
};

let sessionRevocationStore = null;

function ensureSessionRevocationStore() {
  if (sessionRevocationStore && !sessionRevocationStore.unavailable) return sessionRevocationStore;
  const options = {
    file: path.join(Path.config, 'web-console-session-revocations.json'),
    maxEntries: 5000,
  };
  try {
    sessionRevocationStore = createSessionRevocationStore(options);
  } catch (error) {
    // 插件主体和 HTTP 服务仍可加载；认证把所有已签发会话视为已撤销，注销也会
    // 明确失败，避免损坏文件被静默覆盖后让旧 cookie 复活。
    sessionRevocationStore = createUnavailableSessionRevocationStore({ ...options, cause: error });
    logger.error?.(`[webConsole] 会话撤销存储不可用，控制台认证已 fail closed：${error.message}`);
  }
  configureDefaultSessionRevocationStore(sessionRevocationStore);
  return sessionRevocationStore;
}

// 统一时区偏移：晨报时刻、用量按天统计、群总结调度与日期分片均按此时区（默认北京时间）。
// ConfigControl 在 server.js 加载时已初始化，此处同步读取一次；运行中改动需重启生效。
setUsageTimezoneOffsetResolver(() => {
  const value = Number((ConfigControl.get('config') || {}).timezoneOffset);
  return Number.isFinite(value) ? value : 480;
});
setSummaryTimezoneOffsetResolver(() => {
  const value = Number((ConfigControl.get('config') || {}).timezoneOffset);
  return Number.isFinite(value) ? value : 480;
});

const coreWebConsoleSuite = createCoreWebConsoleSuite({
  ConfigControl,
  logger,
  getWebConsoleConfig,
  normalizeUsageScene,
});

const {
  httpUtils,
  fileBrowserConsole,
  helpDiyConsole,
  webConsoleAuth,
  auditConsole,
  staticConsole,
  getSecurityHeaders,
  sendJson,
  sendBinary,
  createHttpError,
  getHttpErrorStatus,
  safeReadJson,
  safeWriteJson,
  isPathInsideRoot,
  getRealPathSafe,
  ensurePathResolvedWithinRoot,
  buildBotIdentitySnapshot,
  resolveRuntimeMemeCharacter,
  replaceControlCharacters,
  parseJsonObjects,
  readTailText,
  safeReadUsageEntries,
  isLoopbackAddress,
  getClientIp,
  hasConfiguredSecret,
  maskSecretValue,
  masterNotifier,
} = coreWebConsoleSuite;

const mediaApiConsoleSuite = createMediaApiConsoleSuite({
  ConfigControl,
  createHttpError,
  safeReadJson,
  safeWriteJson,
  sendBinary,
  logger,
  isPathInsideRoot,
  ensurePathResolvedWithinRoot,
  buildBotIdentitySnapshot,
  resolveRuntimeMemeCharacter,
  normalizePositiveNumber: (...args) => normalizePositiveNumber(...args),
  replaceControlCharacters,
  buildOpenAiCompatibleUrl,
  hasConfiguredSecret,
  getHttpErrorStatus,
});

const {
  remoteImageProxy,
  consoleBackground,
  apiSettingsConsole,
  memeConsole,
  normalizeConsoleBackgroundSourceUrl,
  getConsoleBackgroundSourceUrl,
} = mediaApiConsoleSuite;

function getWebConsoleConfig() {
  return buildWebConsoleConfig(ConfigControl.get('config') || {}, {
    getBackgroundSourceUrl: getConsoleBackgroundSourceUrl,
  });
}

async function ensureWebConsoleAuthToken() {
  // 只在控制台实际启动、HTTP handler 创建前加载撤销存储；模块导入和禁用启动
  // 都不读取该文件。存储损坏时返回 fail-closed 替身而不阻断插件加载。
  ensureSessionRevocationStore();
  const config = ConfigControl.get('config') || {};
  let currentToken = String(config.webConsoleToken || '').trim();
  if (!currentToken) {
    // get('config') 的规范化可能丢掉 webConsoleToken：回退读原始配置文件，避免口令漂移重生成
    try {
      const rawConfig = JSON.parse(fs.readFileSync(path.join(Path.config, 'config.json'), 'utf8'));
      currentToken = String(rawConfig.webConsoleToken || '').trim();
    } catch {
      currentToken = '';
    }
  }
  if (currentToken) {
    return { token: currentToken, generated: false };
  }

  const token = `crystelf-${crypto.randomBytes(12).toString('base64url')}`;
  await ConfigControl.set('config', {
    ...config,
    webConsoleToken: token,
  });
  return { token, generated: true };
}

const pluginSettingsConsoleSuite = createPluginSettingsConsoleSuite({
  ConfigControl,
  getUsageOverviewSync,
  getPricingConfig,
  createHttpError,
  hasConfiguredSecret,
});

const {
  pluginSettingsConsole,
  normalizePositiveNumber,
  cloneJsonValue,
  maskDisplayUrlSecrets,
} = pluginSettingsConsoleSuite;

const groupManagementInsightsConsole = createGroupManagementInsightsConsole({
  groupManagementLogFile: GROUP_MANAGEMENT_LOG_FILE,
});

const scheduledBackupConsole = createScheduledBackupConsole({
  configDir: Path.config,
  readConfigSnapshot: configDir => ConfigControl.readRuntimeConfigSnapshot(configDir),
  backupDir: path.join(Path.config, 'backups'),
  acquireOwnership: () => acquireWorkbenchOwnership({ logger }),
  snapshotAgentData: target => {
    const workbench = getWorkbenchConsoleInstance();
    if (workbench) return workbench.snapshotAgentData(target);
    // A chat-triggered backup can run before there is a workbench. Recover under
    // the same store lease without launching the workbench or its task queue.
    const paths = getAgentBackupPaths(Path.data);
    createAgentRestoreStorage(paths, logger).recover();
    return copyAgentBackupSnapshot(paths, target);
  },
  logger,
  getRetentionCount: () => {
    const config = ConfigControl.get('config') || {};
    const value = Number(config.scheduledBackupRetention);
    return Number.isFinite(value) && value > 0 ? Math.min(value, 30) : 7;
  },
  getEnabled: () => (ConfigControl.get('config') || {}).scheduledBackupEnabled !== false,
  getAgentDataEnabled: () => (ConfigControl.get('config') || {}).scheduledBackupAgentDataEnabled !== false,
});

// 自定义定时任务调度器在 Agent 工作台实例创建之后初始化；此处用 let 绑定供上方闭包延迟取值。
let customTaskScheduler = null;

const taskCenterConsole = createTaskCenterConsole({
  buildScheduledBackupTaskPayload: () => scheduledBackupConsole.buildScheduledBackupTaskPayload(),
  runScheduledBackup: scheduledBackupConsole.runBackup,
  getMainConfig: () => ConfigControl.get('config') || {},
  getAiConfig: () => ConfigControl.get('ai') || {},
  getRssFeeds: () => ConfigControl.get('feeds') || [],
  getCustomTaskCards: () => customTaskScheduler?.buildTaskCards?.() || [],
  runCustomTask: taskId => customTaskScheduler?.runTaskManually?.(taskId)
    || Promise.resolve({ success: false, error: '自定义任务模块不可用' }),
  // 晨报在下方创建；此处传闭包，调用时实例已就绪
  getMorningReportTask: () => morningReport?.describeTask?.() || null,
  runMorningReport: options => morningReport?.runReport?.(options || { trigger: 'manual' }),
});

// 邮件旁路与看门狗：QQ 掉线时邮件是唯一即时告警渠道；未配置 SMTP 时邮件旁路自动禁用。
const smtpAlertMailer = createSmtpAlertMailer({
  logger,
  getConfig: () => ConfigControl.get('config') || {},
});

// 微信桥通知通道：桥已登录且轮询运行时，把看门狗告警发给微信白名单用户（icqq 掉线时不经过 QQ 协议的旁路）。
const wechatBridgeNotifier = createWechatBridgeNotifier({ logger });

const botAdapterWatchdog = createBotAdapterWatchdog({
  logger,
  notifyMasters: masterNotifier.notifyMasters,
  notifyWechatBridge: wechatBridgeNotifier.notifyWechatBridge,
  getEnabled: () => (ConfigControl.get('config') || {}).botWatchdogEnabled !== false,
  sendAlertEmail: (...args) => smtpAlertMailer.send(...args),
});

// 资源水位看门狗：磁盘/系统内存/Redis 超阈值时 QQ+微信桥+邮件告警，阈值可配置
const resourceWatchdog = createResourceWatchdog({
  logger,
  notifyMasters: masterNotifier.notifyMasters,
  notifyWechatBridge: wechatBridgeNotifier.notifyWechatBridge,
  sendAlertEmail: (...args) => smtpAlertMailer.send(...args),
  getEnabled: () => (ConfigControl.get('config') || {}).resourceWatchdogEnabled !== false,
  getThresholds: () => {
    const config = ConfigControl.get('config') || {};
    return {
      diskPercent: config.resourceDiskPercent,
      memoryPercent: config.resourceMemoryPercent,
      redisPercent: config.resourceRedisPercent,
    };
  },
});

// 每日运维晨报：聚合看门狗/用量/备份/水位，每天定时推送主人
const morningReport = createMorningReport({
  logger,
  notifyMasters: masterNotifier.notifyMasters,
  getEnabled: () => (ConfigControl.get('config') || {}).morningReportEnabled !== false,
  getHour: () => (ConfigControl.get('config') || {}).morningReportHour,
  getTimezoneOffset: () => (ConfigControl.get('config') || {}).timezoneOffset,
  getWatchdogEvents: () => botAdapterWatchdog.getRecentEvents(),
  getSavedDay: () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(Path.config, 'morning-report-state.json'), 'utf8')).lastSentDay || '';
    } catch {
      return '';
    }
  },
  saveSentDay: (day) => {
    try {
      fs.writeFileSync(path.join(Path.config, 'morning-report-state.json'), `${JSON.stringify({ lastSentDay: day }, null, 2)}\n`, 'utf8');
    } catch (error) {
      logger.warn(`[morning-report] 持久化已发日期失败: ${error.message}`);
    }
  },
  getYesterdayUsage: () => {
    // 取趋势序列的最后一个完整天（今天之前的最后一天）
    const trend = getUsageTrendByDaysSync(2);
    return trend.length >= 2 ? trend[trend.length - 2] : null;
  },
  getWeeklyTrend: () => getUsageTrendByDaysSync(14),
  getBackupStatus: () => {
    const backups = scheduledBackupConsole.listBackups();
    return { count: backups.length, latest: backups[0] || null };
  },
  getResourceStatus: () => resourceWatchdog.buildStatusPayload().lastEvaluation || null,
});

const dataLogConsoleOptions = {
  ConfigControl,
  logger,
  getWebConsoleConfig,
  safeReadJson,
  safeReadUsageEntries,
  safeWriteJson,
  getUsageOverviewSync,
  getUsageTrendByDaysSync,
  getPricingConfig,
  normalizeUsageScene,
  normalizeFeatureToggleBackup: (...args) => normalizeFeatureToggleBackup(...args),
  getWebConsoleInfo,
  createHttpError,
  sendJson,
  readTailText,
  parseJsonObjects,
  buildImageMonitorLogPayload: (...args) => buildImageMonitorLogPayload(...args),
  buildWebConsoleAuditLogEntries: (...args) => auditConsole.buildWebConsoleAuditLogEntries(...args),
  recordWebConsoleOperation: (...args) => auditConsole.recordWebConsoleOperation(...args),
};
const initialDataLogConsoleSuite = createDataLogConsoleSuite(dataLogConsoleOptions);

const {
  botPluginConsole,
  dependencyConsole,
  usageTrendConsole,
  freeChatUsageConsole,
  userDataConsole,
  memoryLibraryConsole,
  logConsole,
  logDiagnosisConsole,
  botLogsConsole,
  performanceConsole,
  getChatSnapshot,
  getAffinitySnapshot,
  paginateItems,
  attachGroupManagementLogDisplayFields,
  findGroupManagementLogEntry,
} = initialDataLogConsoleSuite;
let overviewConsole = initialDataLogConsoleSuite.overviewConsole;
let pluginCatalogConsole = initialDataLogConsoleSuite.pluginCatalogConsole;
let remoteConsoleStateActive = false;

function resetRemoteConsoleState(remoteTransports) {
  // overviewConsole/pluginCatalogConsole keep their transport and cache in
  // closures. Recreate just those public instances through the existing suite
  // factory so a test injection and its version/catalog cache cannot survive a
  // stop or a later start without explicit remoteTransports.
  const refreshed = createDataLogConsoleSuite(dataLogConsoleOptions);
  overviewConsole = refreshed.overviewConsole;
  pluginCatalogConsole = refreshed.pluginCatalogConsole;
  if (remoteTransports && typeof remoteTransports === 'object') {
    overviewConsole.setRemoteTransport(remoteTransports);
    pluginCatalogConsole.setRemoteTransport(remoteTransports);
  }
}

// Route factories capture these functions once. Delegate through the current
// instance so an active startWebConsole() reset also takes effect immediately.
const overviewConsoleRoutes = {
  buildHealthPayload: (...args) => overviewConsole.buildHealthPayload(...args),
  buildOverviewPayload: (...args) => overviewConsole.buildOverviewPayload(...args),
  buildVersionCheckPayload: (...args) => overviewConsole.buildVersionCheckPayload(...args),
};
const pluginCatalogConsoleRoutes = {
  buildPayload: (...args) => pluginCatalogConsole.buildPayload(...args),
  cancelInstallTask: (...args) => pluginCatalogConsole.cancelInstallTask(...args),
  createInstallTask: (...args) => pluginCatalogConsole.createInstallTask(...args),
  getTask: (...args) => pluginCatalogConsole.getTask(...args),
  listTasks: (...args) => pluginCatalogConsole.listTasks(...args),
  precheckInstallTask: (...args) => pluginCatalogConsole.precheckInstallTask(...args),
  refreshRemoteCatalog: (...args) => pluginCatalogConsole.refreshRemoteCatalog(...args),
  serializeTask: (...args) => pluginCatalogConsole.serializeTask(...args),
};

const startupSelfCheck = createStartupSelfCheck({
  fs,
  path,
  rootDir: Path.root,
  configDir: Path.config,
  defaultConfigDir: Path.defaultConfigPath,
  publicDir: PUBLIC_DIR,
  packageJsonFile: PACKAGE_JSON_FILE,
  packageLockFile: PACKAGE_LOCK_FILE,
  buildDependencyReport: (...args) => dependencyConsole.buildDependencyReport(...args),
});

const groupManagementSuite = createGroupManagementConsoleSuite({
  ConfigControl,
  createHttpError,
  readTailText,
  attachGroupManagementLogDisplayFields,
  getWebConsoleConfig,
  getSecurityHeaders,
  cloneJsonValue,
  getChatSnapshot,
  getAffinitySnapshot,
  getClientIp,
  sendBinary,
  isPathInsideRoot,
  getRealPathSafe,
  ensurePathResolvedWithinRoot,
  paginateItems,
  hasConfiguredSecret,
});

const {
  listGroupConfigBackups,
  groupManagementCommon,
  groupManagementEventFeed,
  groupWelcomeConsole,
  groupManagementPayload,
  groupManagementRuleDebugger,
  groupManagementMembers,
  groupManagementJoinRequests,
  groupManagementMemberWarnings,
  groupManagementTitleApplications,
  groupManagementConfigSave,
  groupManagementBulkActions,
  groupManagementSettings,
  groupManagementHealthFix,
  isPlainObject,
  normalizeGroupIdValue,
  normalizeGroupIdList,
  readBoolean,
  getGroupManagementConfigState,
  saveGroupManagementConfig,
  getGroupModerationState,
  normalizeGroupContentModerationConfig,
  getJoinRequestAutoApproveConfig,
  evaluateJoinRequestAutoApprove,
  getGroupMemberModeration,
  getGroupManagementDefaultAuthConfig,
  normalizeAuthGroupConfig,
} = groupManagementSuite;

const configFeatureConsoleSuite = createConfigFeatureConsoleSuite({
  ConfigControl,
  createHttpError,
  maskSecretValue,
  getWebConsoleConfig,
  safeReadJson,
  getWebConsoleInfo,
  normalizeConsoleBackgroundSourceUrl,
  getRealPathSafe,
  paginateItems,
  sendJson,
  sendBinary,
});

const {
  configBackupConsole,
  configPayloadConsole,
  featureConfigConsole,
  imageMonitorConsole,
  normalizeFeatureToggleBackup,
  buildConfigDiagnosticsPayload,
  buildImageMonitorLogPayload,
} = configFeatureConsoleSuite;

const sandboxSimulatorConsoleSuite = createSandboxSimulatorConsoleSuite({
  ConfigControl,
  createHttpError,
  isPlainObject,
  normalizeGroupIdValue,
  normalizeGroupIdList,
  readBoolean,
  findGroupManagementLogEntry,
  getGroupManagementConfigState,
  saveGroupManagementConfig,
  getGroupModerationState,
  normalizeGroupContentModerationConfig,
  getJoinRequestAutoApproveConfig,
  evaluateJoinRequestAutoApprove,
  getGroupMemberModeration,
  getGroupManagementDefaultAuthConfig,
  normalizeAuthGroupConfig,
  logger,
  maskDisplayUrlSecrets,
  buildOpenAiCompatibleUrl,
});

const {
  sandboxConsole,
  qqSimulatorConsole,
} = sandboxSimulatorConsoleSuite;

const commandCenterConsole = createCommandCenterConsole({
  ConfigControl,
  logger,
});

let agentWorkbenchConsole = null;
const workbenchOptions = {
  ConfigControl,
  logger,
  pluginRoot: Path.root,
  yunzaiRoot: Path.yunzai,
  recordWebConsoleOperation: (...args) => auditConsole.recordWebConsoleOperation(...args),
  notifyAgentWorkbenchEvent: event => notifyAgentWorkbenchEvent(event),
};
configureWorkbenchDefaults(workbenchOptions);

// Agent 工作台外部通知：复用主人通知通道（QQ/微信桥），未就绪时由通道自身重试。
function notifyAgentWorkbenchEvent(event = {}) {
  const text = String(event?.text || '').trim();
  if (!text) return Promise.resolve(false);
  const label = event.type === 'approval'
    ? 'Agent 审批提醒'
    : event.type === 'question'
      ? 'Agent 问答提醒'
      : 'Agent 任务通知';
  const recipientId = String(event?.recipientId || '').trim();
  return masterNotifier.notifyMasters(text, recipientId ? { label, recipientId } : { label });
}

function listAgentWorkbenchBackups() {
  return scheduledBackupConsole.listBackups()
    .filter(item => item.hasAgentData)
    .map(item => ({
      name: item.name,
      time: new Date(item.time).toISOString(),
      sizeBytes: item.agentBytes,
      fileCount: item.agentFileCount,
    }));
}

async function restoreAgentWorkbenchBackup(name = '') {
  const release = acquireWorkbenchOwnership({ logger });
  try {
    // 与定时备份共用维护队列：resolve 到 restore 全程持锁，
    // 避免恢复源备份在恢复过程中被轮转删除。
    return await runBackupMaintenance(async () => {
      const resolved = scheduledBackupConsole.resolveAgentDataBackup(name);
      return agentWorkbenchConsole.restoreFromAgentBackup({ sourceDir: resolved.agentDataDir });
    });
  } finally {
    release();
  }
}

// 自定义定时任务：分钟级轮询调度，动作支持发消息/内置命令/命令行/Agent 任务。
customTaskScheduler = createCustomTaskScheduler({
  logger,
  notifyMasters: masterNotifier.notifyMasters,
  getAgentWorkbench: () => agentWorkbenchConsole,
  shellCwd: Path.yunzai || process.cwd(),
});

const groupSummaryDiagnosticsConsole = createGroupSummaryDiagnosticsConsole({
  ConfigControl,
  logger,
});


const globalSearchConsole = createGlobalSearchConsole({
  logger,
  buildCommandCenterPayload: (...args) => commandCenterConsole.buildPayload(...args),
  buildPluginSettingsPayload: (...args) => pluginSettingsConsole.buildPluginSettingsPayload(...args),
  buildBotPluginManagementPayload: (...args) => botPluginConsole.buildPayload(...args),
  buildPluginCatalogPayload: (...args) => pluginCatalogConsole.buildPayload(...args),
});

const personaPresetConsole = createPersonaPresetConsole({ logger });

// 群聊命令与 HTTP 路由共用一份体检报告实例；快照/健康/依赖都只存函数引用，启动后再调用。
const healthReportConsole = createHealthReportConsole({
  getStartupSelfCheckSnapshot,
  buildStartupSelfCheckPayload: (...args) => startupSelfCheck.buildStartupSelfCheckPayload(...args),
  buildHealthPayload: () => overviewConsole?.buildHealthPayload ? overviewConsole.buildHealthPayload() : null,
  buildDependencyReport: (...args) => dependencyConsole.buildDependencyReport(...args),
  getWebConsoleInfo,
});

// 顶栏通知聚合：健康巡检 + 版本更新 + QQ 看门狗，60 秒缓存。
const notificationConsole = createNotificationConsole({
  buildHealthPayload: () => overviewConsole.buildHealthPayload(),
  getVersionCheckPayload: () => overviewConsole.buildVersionCheckPayload(),
  getWatchdogStatus: getBotAdapterWatchdogStatus,
});

const storageCleanupConsole = createStorageCleanupConsole({ pluginRoot: Path.root, logger });
const traceConsole = createTraceConsole({ logger });
const pluginUpdateConsole = createPluginUpdateConsole({
  logger,
  notifyMasters: masterNotifier.notifyMasters,
  notifyWechatBridge: wechatBridgeNotifier.notifyWechatBridge,
  listScheduledBackups: () => scheduledBackupConsole.listBackups(),
});
const dataManagementConsole = createDataManagementConsole({ logger });

function createHandler() {
  agentWorkbenchConsole = getOrCreateWorkbenchConsole({ ...workbenchOptions, httpOnly: true });
  const context = createWebConsoleHandlerContext({
    healthReportConsole,
    groupManagementInsightsConsole,
    getBotAdapterWatchdogStatus,
    scheduledBackupConsole,
    listAgentWorkbenchBackups,
    restoreAgentWorkbenchBackup,
    ConfigControl,
    logger,
    getWebConsoleConfig,
    listGroupConfigBackups,
    httpUtils,
    webConsoleAuth,
    auditConsole,
    fileBrowserConsole,
    botPluginConsole,
    pluginCatalogConsole: pluginCatalogConsoleRoutes,
    dependencyConsole,
    userDataConsole,
    memoryLibraryConsole,
    logConsole,
    taskCenterConsole,
    customTaskScheduler,
    notificationConsole,
    logDiagnosisConsole,
    botLogsConsole,
    traceConsole,
    pluginUpdateConsole,
    dataManagementConsole,
    storageCleanupConsole,
    performanceConsole,
    configBackupConsole,
    configPayloadConsole,
    configDiagnosticsConsole: { buildPayload: buildConfigDiagnosticsPayload },
    apiSettingsConsole,
    memeConsole,
    featureConfigConsole,
    imageMonitorConsole,
    sandboxConsole,
    qqSimulatorConsole,
    commandCenterConsole,
    agentWorkbenchConsole,
    globalSearchConsole,
    groupSummaryDiagnosticsConsole,
    staticConsole,
    usageTrendConsole,
    freeChatUsageConsole,
    overviewConsole: overviewConsoleRoutes,
    pluginSettingsConsole,
    remoteImageProxy,
    consoleBackground,
    groupManagementCommon,
    groupManagementEventFeed,
    groupWelcomeConsole,
    groupManagementPayload,
    groupManagementRuleDebugger,
    groupManagementMembers,
    groupManagementJoinRequests,
    groupManagementMemberWarnings,
    groupManagementTitleApplications,
    groupManagementConfigSave,
    groupManagementBulkActions,
    groupManagementSettings,
    groupManagementHealthFix,
    helpDiyConsole,
    personaPresetConsole,
  });
  return createWebConsoleHandler({ ...context, webConsoleAuth });
}

function handleWebConsoleLockLost(reason) {
  logger.error?.(`[webConsole] 数据目录实例锁已丢失，立即停止 HTTP 与工作台：${reason}`);
  // runtime.stop flips the request gate, drains sockets/handlers, closes Agent
  // streams and shuts down the workbench. The singleton also blocks new writes
  // synchronously before this promise runs.
  void webConsoleRuntime.stop().catch(error => {
    logger.error?.(`[webConsole] 失锁后的只读关闭失败：${error.message}`);
  });
}

const webConsoleRuntime = createWebConsoleRuntime({
  http,
  fs,
  publicDir: PUBLIC_DIR,
  logger,
  acquireOwnership: () => acquireWorkbenchOwnership({ logger, onLockLost: handleWebConsoleLockLost }),
  async onStart() {
    customTaskScheduler.start();
    scheduledBackupConsole.start();
    botAdapterWatchdog.start();
    resourceWatchdog.start();
    morningReport.start();
  },
  async onStopping(handler) {
    agentWorkbenchConsole?.closeEventStreams();
    await handler?.closeTerminalSessions?.();
    botAdapterWatchdog.stop();
    resourceWatchdog.stop();
    morningReport.stop();
    const results = await Promise.allSettled([customTaskScheduler.stop(), scheduledBackupConsole.stop()]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  },
  async onStop() {
    await stopHttpWorkbenchConsole();
    agentWorkbenchConsole = null;
    if (remoteConsoleStateActive) {
      resetRemoteConsoleState();
      remoteConsoleStateActive = false;
    }
  },
  notifyMaster: masterNotifier.notifyMasters,
  getWebConsoleConfig,
  ensureWebConsoleAuthToken,
  createHandler,
  buildStartupSelfCheckPayload: startupSelfCheck.buildStartupSelfCheckPayload,
  formatStartupSelfCheckLines: startupSelfCheck.formatStartupSelfCheckLines,
});

export function startWebConsole(options = {}) {
  resetRemoteConsoleState(options.remoteTransports);
  remoteConsoleStateActive = true;
  return Promise.resolve(webConsoleRuntime.start()).then(info => {
    if (!info && remoteConsoleStateActive) {
      resetRemoteConsoleState();
      remoteConsoleStateActive = false;
    }
    return info;
  }, error => {
    if (remoteConsoleStateActive) {
      resetRemoteConsoleState();
      remoteConsoleStateActive = false;
    }
    throw error;
  });
}

export function getMorningReportTaskForChat() {
  return morningReport.describeTask();
}

export async function runMorningReportForChat() {
  return morningReport.runReport({ trigger: 'qq-command' });
}

export function buildMorningReportTextForChat() {
  return morningReport.buildReportText();
}

export function getBotAdapterWatchdogStatus() {
  return botAdapterWatchdog.buildStatusPayload();
}

export function getResourceWatchdogStatus() {
  return resourceWatchdog.buildStatusPayload();
}

export async function inspectResourceWatchdog() {
  return resourceWatchdog.inspectNow();
}

export function isSmtpAlertConfigured() {
  return smtpAlertMailer.isConfigured();
}

export function getStartupSelfCheckSnapshot() {
  return webConsoleRuntime.getStartupSelfCheckSnapshot();
}

export function stopWebConsole() {
  return Promise.resolve(webConsoleRuntime.stop()).finally(() => {
    if (remoteConsoleStateActive) {
      resetRemoteConsoleState();
      remoteConsoleStateActive = false;
    }
  });
}

export function getWebConsoleInfo() {
  return webConsoleRuntime.getInfo();
}

export function getDependencyConsole() {
  return dependencyConsole;
}

// ── 群聊运维命令（apps/ops-commands.js）复用入口：不依赖 HTTP 服务运行，模块加载即可用 ──

export async function buildHealthReportForChat() {
  return healthReportConsole.buildHealthReportTextPayload();
}

export function listScheduledBackupsForChat() {
  return scheduledBackupConsole.listBackups();
}

export async function runScheduledBackupForChat() {
  return scheduledBackupConsole.runBackup({ trigger: 'qq-command' });
}

export function buildGroupManagementInsightsForChat(days = 7) {
  return groupManagementInsightsConsole.buildGroupManagementInsightsPayload(days);
}

export function buildTaskCenterForChat() {
  return taskCenterConsole.buildTaskCenterPayload();
}
