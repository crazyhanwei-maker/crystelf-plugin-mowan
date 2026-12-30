import {
  clearPrivateAiSafetyRecords,
  clearPrivateAiSafetyReviewCache,
  getPrivateAiSafetyManagementPayload,
  unblockPrivateAiSafetyUser,
} from '../ai/privateAiSafety.js';

function assertHandlerContext(context = {}) {
  const missing = [];
  for (const [key, value] of Object.entries(context)) {
    if (key === 'ConfigControl') {
      if (!value || typeof value.get !== 'function') missing.push(`${key}.get`);
      continue;
    }
    if (key === 'logger') {
      if (!value || typeof value.error !== 'function') missing.push(`${key}.error`);
      continue;
    }
    // 自定义任务调度器与通知聚合是对象实例，未启用时允许为 null
    if (key === 'customTaskScheduler' || key === 'notificationConsole') {
      continue;
    }
    if (typeof value !== 'function') {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Web console handler context is missing: ${missing.join(', ')}`);
  }
}

export function createWebConsoleHandlerContext(options = {}) {
  const {
    ConfigControl,
    logger,
    getWebConsoleConfig,
    listGroupConfigBackups,
    httpUtils = {},
    webConsoleAuth = {},
    auditConsole = {},
    fileBrowserConsole = {},
    botPluginConsole = {},
    pluginCatalogConsole = {},
    dependencyConsole = {},
    userDataConsole = {},
    memoryLibraryConsole = {},
    logConsole = {},
    taskCenterConsole = {
      buildTaskCenterPayload: () => ({ success: false, error: '任务中心模块不可用', tasks: [] }),
      runTaskManually: async () => ({ success: false, error: '任务中心模块不可用' }),
    },
    customTaskScheduler = null,
    notificationConsole = {
      buildNotificationPayload: async () => ({ success: false, error: '通知模块不可用', items: [] }),
    },
    healthReportConsole = {
      buildHealthReportPayload: async () => ({ success: false, error: '体检报告模块不可用' }),
      buildHealthReportTextPayload: async () => ({ success: false, error: '体检报告模块不可用' }),
    },
    groupManagementInsightsConsole = {
      buildGroupManagementInsightsPayload: () => ({ success: false, error: '风控面板模块不可用' }),
    },
    getBotAdapterWatchdogStatus = () => ({ success: false, error: '看门狗模块不可用', enabled: false }),
    scheduledBackupConsole = {
      buildScheduledBackupTaskPayload: () => ({ id: 'scheduled-config-backup', name: '配置定时备份', status: 'disabled', statusLabel: '模块不可用', tasks: [] }),
      runBackup: async () => ({ success: false, error: '定时备份模块不可用' }),
      listBackups: () => [],
    },
    listAgentWorkbenchBackups = () => [],
    restoreAgentWorkbenchBackup = async () => {
      throw Object.assign(new Error('Agent 会话备份恢复模块不可用'), { statusCode: 503, code: 'AGENT_BACKUP_UNAVAILABLE' });
    },
    logDiagnosisConsole = {
      buildSupportBundlePayload: async () => ({ success: false, error: '排障包模块不可用' }),
      diagnosePayload: async () => ({ success: false, error: '日志排查模块不可用' }),
    },
    botLogsConsole = {
      buildFileList: () => ({ success: false, error: '日志查看模块不可用' }),
      readLogWindow: () => ({ success: false, error: '日志查看模块不可用' }),
    },
    storageCleanupConsole = {
      buildOverview: async () => {
        throw Object.assign(new Error('存储清理模块不可用'), { statusCode: 503, code: 'STORAGE_CLEANUP_UNAVAILABLE' });
      },
      previewCleanup: async () => {
        throw Object.assign(new Error('存储清理模块不可用'), { statusCode: 503, code: 'STORAGE_CLEANUP_UNAVAILABLE' });
      },
      applyCleanup: async () => {
        throw Object.assign(new Error('存储清理模块不可用'), { statusCode: 503, code: 'STORAGE_CLEANUP_UNAVAILABLE' });
      },
    },
    performanceConsole = {},
    configBackupConsole = {},
    configPayloadConsole = {},
    configDiagnosticsConsole = {
      buildPayload: () => ({ success: false, error: '配置来源诊断模块不可用' }),
    },
    apiSettingsConsole = {},
    memeConsole = {},
    featureConfigConsole = {},
    imageMonitorConsole = {},
    sandboxConsole = {},
    qqSimulatorConsole = {},
    commandCenterConsole = {},
    agentWorkbenchConsole = {},
    globalSearchConsole = {
      buildPayload: async () => ({ success: false, error: '全局搜索模块不可用' }),
    },
    groupSummaryDiagnosticsConsole = {
      buildPayload: async () => ({ success: false, error: '群总结诊断模块不可用' }),
    },
    staticConsole = {},
    usageTrendConsole = {},
    freeChatUsageConsole = {},
    overviewConsole = {},
    pluginSettingsConsole = {},
    remoteImageProxy = {},
    consoleBackground = {},
    groupManagementCommon = {},
    groupManagementEventFeed = {},
    groupWelcomeConsole = {},
    groupManagementPayload = {},
    groupManagementRuleDebugger = {},
    groupManagementMembers = {},
    groupManagementJoinRequests = {},
    groupManagementMemberWarnings = {},
    groupManagementTitleApplications = {},
    groupManagementConfigSave = {},
    groupManagementBulkActions = {},
    groupManagementSettings = {},
    groupManagementHealthFix = {},
  } = options;

  const traceConsole = options.traceConsole && typeof options.traceConsole.buildTraceListPayload === 'function'
    ? options.traceConsole
    : {};
  const traceApi = {
    buildTraceListPayload: typeof traceConsole.buildTraceListPayload === 'function'
      ? traceConsole.buildTraceListPayload
      : () => ({ success: false, error: 'Trace 模块不可用', items: [], total: 0 }),
    buildTraceDetailPayload: typeof traceConsole.buildTraceDetailPayload === 'function'
      ? traceConsole.buildTraceDetailPayload
      : () => {
          const error = new Error('Trace 模块不可用');
          error.statusCode = 503;
          error.code = 'TRACE_MODULE_UNAVAILABLE';
          throw error;
        },
    clearTracesPayload: typeof traceConsole.clearTracesPayload === 'function'
      ? traceConsole.clearTracesPayload
      : () => ({ success: false, error: 'Trace 模块不可用' }),
  };

  const pluginUpdateConsole = options.pluginUpdateConsole && typeof options.pluginUpdateConsole.buildOverviewPayload === 'function'
    ? options.pluginUpdateConsole
    : {};
  const pluginUpdateUnavailable = (code = 'PLUGIN_UPDATE_MODULE_UNAVAILABLE') => {
    const error = new Error('版本检查与安全更新模块不可用');
    error.statusCode = 503;
    error.code = code;
    throw error;
  };
  const pluginUpdateApi = {
    buildOverviewPayload: typeof pluginUpdateConsole.buildOverviewPayload === 'function'
      ? pluginUpdateConsole.buildOverviewPayload
      : async () => ({ success: false, error: '版本检查与安全更新模块不可用', isGitRepo: false, remotes: [], task: null }),
    previewUpdatePayload: typeof pluginUpdateConsole.previewUpdatePayload === 'function'
      ? pluginUpdateConsole.previewUpdatePayload
      : async () => pluginUpdateUnavailable(),
    applyUpdatePayload: typeof pluginUpdateConsole.applyPluginUpdatePayload === 'function'
      ? pluginUpdateConsole.applyPluginUpdatePayload
      : async () => pluginUpdateUnavailable(),
    getTaskPayload: typeof pluginUpdateConsole.getPluginUpdateTaskPayload === 'function'
      ? pluginUpdateConsole.getPluginUpdateTaskPayload
      : () => ({ success: false, error: '版本检查与安全更新模块不可用', busy: false, job: null }),
    restartPayload: typeof pluginUpdateConsole.restartWebConsolePayload === 'function'
      ? pluginUpdateConsole.restartWebConsolePayload
      : () => pluginUpdateUnavailable('PLUGIN_UPDATE_MODULE_UNAVAILABLE'),
    buildBackupCenterPayload: typeof pluginUpdateConsole.buildBackupCenterPayload === 'function'
      ? pluginUpdateConsole.buildBackupCenterPayload
      : () => pluginUpdateUnavailable('PLUGIN_UPDATE_BACKUP_UNAVAILABLE'),
    previewBackupRestorePayload: typeof pluginUpdateConsole.previewBackupRestorePayload === 'function'
      ? pluginUpdateConsole.previewBackupRestorePayload
      : async () => pluginUpdateUnavailable('PLUGIN_UPDATE_BACKUP_UNAVAILABLE'),
    restoreBackupPayload: typeof pluginUpdateConsole.restoreBackupPayload === 'function'
      ? pluginUpdateConsole.restoreBackupPayload
      : async () => pluginUpdateUnavailable('PLUGIN_UPDATE_BACKUP_UNAVAILABLE'),
    cleanupBackupsPayload: typeof pluginUpdateConsole.cleanupBackupsPayload === 'function'
      ? pluginUpdateConsole.cleanupBackupsPayload
      : async () => pluginUpdateUnavailable('PLUGIN_UPDATE_BACKUP_UNAVAILABLE'),
    updateBackupSettingsPayload: typeof pluginUpdateConsole.updateBackupSettingsPayload === 'function'
      ? pluginUpdateConsole.updateBackupSettingsPayload
      : () => pluginUpdateUnavailable('PLUGIN_UPDATE_BACKUP_UNAVAILABLE'),
    listTasks: typeof pluginUpdateConsole.listPluginUpdateTasks === 'function'
      ? pluginUpdateConsole.listPluginUpdateTasks
      : () => [],
  };

  const dataManagementConsole = options.dataManagementConsole && typeof options.dataManagementConsole.buildOverviewPayload === 'function'
    ? options.dataManagementConsole
    : {};
  const dataManagementUnavailable = () => {
    const error = new Error('数据导出与清理模块不可用');
    error.statusCode = 503;
    error.code = 'DATA_MANAGEMENT_MODULE_UNAVAILABLE';
    throw error;
  };
  const dataManagementApi = {
    buildOverviewPayload: typeof dataManagementConsole.buildOverviewPayload === 'function'
      ? dataManagementConsole.buildOverviewPayload
      : async () => ({ success: false, error: '数据导出与清理模块不可用', totals: {}, sessions: [], backupsRecent: [] }),
    previewCleanupPayload: typeof dataManagementConsole.previewCleanupPayload === 'function'
      ? dataManagementConsole.previewCleanupPayload
      : async () => dataManagementUnavailable(),
    exportPayload: typeof dataManagementConsole.exportDataPayload === 'function'
      ? dataManagementConsole.exportDataPayload
      : async () => dataManagementUnavailable(),
    applyCleanupPayload: typeof dataManagementConsole.applyCleanupPayload === 'function'
      ? dataManagementConsole.applyCleanupPayload
      : async () => dataManagementUnavailable(),
    importPayload: typeof dataManagementConsole.importDataPayload === 'function'
      ? dataManagementConsole.importDataPayload
      : async () => dataManagementUnavailable(),
    listBackupsPayload: typeof dataManagementConsole.listBackupsPayload === 'function'
      ? dataManagementConsole.listBackupsPayload
      : () => ({ success: false, error: '数据导出与清理模块不可用', items: [], total: 0 }),
    getBackupPayload: typeof dataManagementConsole.getBackupPayload === 'function'
      ? dataManagementConsole.getBackupPayload
      : () => dataManagementUnavailable(),
  };

  const context = {
    ConfigControl,
    logger,
    getWebConsoleConfig,
    listGroupConfigBackups,
    addGroupManagementWarningPayload: groupManagementMemberWarnings.addWarningPayload,
    applyGroupManagementHealthFixPayload: groupManagementHealthFix.applyPayload,
    attachWebConsoleAudit: auditConsole.attachWebConsoleAudit,
    approveGroupManagementJoinRequestPayload: groupManagementJoinRequests.approvePayload,
    approveGroupManagementTitleApplicationPayload: groupManagementTitleApplications.approvePayload,
    buildAffinityHistoryPayload: userDataConsole.buildAffinityHistoryPayload,
    buildAffinityListPayload: userDataConsole.buildAffinityListPayload,
    buildAffinityLogEntries: logConsole.buildAffinityLogEntries,
    buildMemoryLibraryPayload: memoryLibraryConsole.buildPayload,
    addMemoryPayload: memoryLibraryConsole.addMemoryPayload,
    updateMemoryPayload: memoryLibraryConsole.updateMemoryPayload,
    deleteMemoryPayload: memoryLibraryConsole.deleteMemoryPayload,
    importKnowledgePayload: memoryLibraryConsole.importKnowledgePayload,
    distillMemoriesPayload: memoryLibraryConsole.distillMemoriesPayload,
    distillPersonaPayload: memoryLibraryConsole.distillPersonaPayload,
    distillSkillPayload: memoryLibraryConsole.distillSkillPayload,
    saveArtifactPayload: memoryLibraryConsole.saveArtifactPayload,
    getArtifactPayload: memoryLibraryConsole.getArtifactPayload,
    deleteArtifactPayload: memoryLibraryConsole.deleteArtifactPayload,
    applyArtifactPayload: memoryLibraryConsole.applyArtifactPayload,
    buildApiSettingsPayload: apiSettingsConsole.buildApiSettingsPayload,
    buildAuthStatusPayload: webConsoleAuth.buildAuthStatusPayload,
    buildWebConsoleAuditLogEntries: auditConsole.buildWebConsoleAuditLogEntries,
    buildBotLogFileList: botLogsConsole.buildFileList,
    readBotLogWindow: botLogsConsole.readLogWindow,
    buildBotPluginManagementPayload: botPluginConsole.buildPayload,
    buildCommandCenterPayload: commandCenterConsole.buildPayload,
    buildAgentWorkbenchPayload: agentWorkbenchConsole.buildPayload,
    buildAgentWorkbenchVariantIntelligence: agentWorkbenchConsole.buildAgentVariantIntelligence,
    buildAgentWorkbenchModelBadges: agentWorkbenchConsole.buildAgentModelBadges,
    testAgentWorkbenchZcodeMcp: agentWorkbenchConsole.testZcodeMcpServer,
    inspectAgentWorkbenchZcode: agentWorkbenchConsole.inspectZcodeRuntime,
    manageAgentWorkbenchOpenCodeMcp: agentWorkbenchConsole.manageOpenCodeMcp,
    listAgentWorkbenchProviderPresets: agentWorkbenchConsole.listProviderPresets,
    fetchAgentWorkbenchProviderModels: agentWorkbenchConsole.fetchProviderModels,
    testAgentWorkbenchProvider: agentWorkbenchConsole.testProviderConnection,
    setAgentWorkbenchTaskPinned: agentWorkbenchConsole.setTaskPinned,
    setAgentWorkbenchTaskPriority: agentWorkbenchConsole.setTaskPriority,
    stopAllAgentWorkbenchTasks: agentWorkbenchConsole.stopAllTasks,
    buildAgentWorkbenchNativePayload: agentWorkbenchConsole.buildNativePayload,
    buildAgentWorkbenchUsageStats: agentWorkbenchConsole.buildUsageStats,
    buildGlobalSearchPayload: globalSearchConsole.buildPayload,
    buildPluginCatalogPayload: pluginCatalogConsole.buildPayload,
    buildStorageOverview: storageCleanupConsole.buildOverview,
    previewStorageCleanup: storageCleanupConsole.previewCleanup,
    applyStorageCleanup: storageCleanupConsole.applyCleanup,
    buildConfigBackupPayload: configBackupConsole.buildBackupPayload,
    buildConfigDiagnosticsPayload: configDiagnosticsConsole.buildPayload,
    buildConfigHistoryPayload: configBackupConsole.buildHistoryPayload,
    buildConfigPayload: configPayloadConsole.buildConfigPayload,
    buildConfigRestorePreviewPayload: configBackupConsole.buildRestorePreviewPayload,
    buildDependencyReport: dependencyConsole.buildDependencyReport,
    buildEditableConfigPayload: featureConfigConsole.buildEditableConfigPayload,
    buildFeatureToggleHelpPreviewPayload: featureConfigConsole.buildFeatureToggleHelpPreviewPayload,
    buildFreeChatUsagePayload: freeChatUsageConsole.buildPayload,
    buildFileBrowserHighlightPayload: fileBrowserConsole.buildHighlightPayload,
    buildFileBrowserNodePayload: fileBrowserConsole.buildNodePayload,
    buildFileBrowserTreePayload: fileBrowserConsole.buildTreePayload,
    buildGroupManagementAuditContext: groupManagementConfigSave.buildGroupManagementAuditContext,
    buildGroupManagementEventFeedPayload: groupManagementEventFeed.buildPayload,
    buildGroupManagementJoinRequestsPayload: groupManagementJoinRequests.buildPayload,
    buildGroupManagementLogEntries: logConsole.buildGroupManagementLogEntries,
    buildGroupManagementMembersPayload: groupManagementMembers.buildPayload,
    buildGroupManagementPayload: groupManagementPayload.buildPayload,
    buildGroupManagementRuleDebugPayload: groupManagementRuleDebugger.buildPayload,
    buildGroupSummaryDiagnosticsPayload: groupSummaryDiagnosticsConsole.buildPayload,
    buildGroupManagementTitleApplicationsPayload: groupManagementTitleApplications.buildPayload,
    buildHealthPayload: overviewConsole.buildHealthPayload,
    buildHelpDiyHistoryPayload: options.helpDiyConsole?.buildHistoryPayload,
    buildHelpDiyImportPreviewPayload: options.helpDiyConsole?.buildImportPreviewPayload,
    buildHelpDiyPayload: options.helpDiyConsole?.buildPayload,
    buildImageMonitorLogPayload: imageMonitorConsole.buildLogPayload,
    buildImageMonitorUsageTrendPayload: usageTrendConsole.buildImageMonitorUsageTrendPayload,
    buildLocalMemeScanPayload: memeConsole.buildLocalScanPayload,
    buildLogsPayload: logConsole.buildLogsPayload,
    diagnoseBotLogsPayload: logDiagnosisConsole.diagnosePayload,
    buildOverviewPayload: overviewConsole.buildOverviewPayload,
    buildPerformancePayload: performanceConsole.buildPayload,
    buildPluginSettingsPayload: pluginSettingsConsole.buildPluginSettingsPayload,
    buildPrivateAiSafetyPayload: async () => {
      const allConfigs = ConfigControl.get() || {};
      return { success: true, data: getPrivateAiSafetyManagementPayload(allConfigs?.config?.privateAiSafety || {}) };
    },
    buildPokeImageSummaryTrendPayload: usageTrendConsole.buildPokeImageSummaryTrendPayload,
    buildProfileDetailPayload: userDataConsole.buildProfileDetailPayload,
    buildProfilesPayload: userDataConsole.buildProfilesPayload,
    buildQqSimulatorPreviewPayload: qqSimulatorConsole.buildQqSimulatorPreviewPayload,
    buildQqSimulatorScenarioBackupListPayload: qqSimulatorConsole.buildQqSimulatorScenarioBackupListPayload,
    buildQqSimulatorSendPayload: qqSimulatorConsole.buildQqSimulatorSendPayload,
    buildSandboxConfigStatusPayload: sandboxConsole.buildSandboxConfigStatusPayload,
    buildSandboxPromptPreviewPayload: sandboxConsole.buildSandboxPromptPreviewPayload,
    buildSandboxWebReadPayload: sandboxConsole.buildSandboxWebReadPayload,
    buildSessionDebugPayload: userDataConsole.buildSessionDebugPayload,
    buildSessionListPayload: userDataConsole.buildSessionListPayload,
    buildSkillConfigEditorPayload: pluginSettingsConsole.buildSkillConfigEditorPayload,
    buildSupportBundlePayload: logDiagnosisConsole.buildSupportBundlePayload,
    buildUsageLogEntries: logConsole.buildUsageLogEntries,
    buildUsageTrendPayload: usageTrendConsole.buildUsageTrendPayload,
    buildUsageTrendByDaysPayload: usageTrendConsole.buildUsageTrendByDaysPayload,
    buildTaskCenterPayload: taskCenterConsole.buildTaskCenterPayload,
    runTaskCenterAction: taskCenterConsole.runTaskManually,
    customTaskScheduler,
    notificationConsole,
    buildHealthReportPayload: healthReportConsole.buildHealthReportPayload,
    buildHealthReportTextPayload: healthReportConsole.buildHealthReportTextPayload,
    buildBotAdapterWatchdogStatus: getBotAdapterWatchdogStatus,
    buildGroupManagementInsightsPayload: groupManagementInsightsConsole.buildGroupManagementInsightsPayload,
    buildScheduledBackupTaskPayload: scheduledBackupConsole.buildScheduledBackupTaskPayload,
    runScheduledBackup: scheduledBackupConsole.runBackup,
    listScheduledBackups: scheduledBackupConsole.listBackups,
    listAgentWorkbenchBackups,
    restoreAgentWorkbenchBackup,
    buildVersionCheckPayload: overviewConsole.buildVersionCheckPayload,
    buildAiTraceListPayload: traceApi.buildTraceListPayload,
    buildAiTraceDetailPayload: traceApi.buildTraceDetailPayload,
    clearAiTracesPayload: traceApi.clearTracesPayload,
    buildPluginUpdateOverviewPayload: pluginUpdateApi.buildOverviewPayload,
    previewPluginUpdatePayload: pluginUpdateApi.previewUpdatePayload,
    applyPluginUpdatePayload: pluginUpdateApi.applyUpdatePayload,
    getPluginUpdateTaskPayload: pluginUpdateApi.getTaskPayload,
    restartWebConsolePayload: pluginUpdateApi.restartPayload,
    getPluginUpdateBackupsPayload: pluginUpdateApi.buildBackupCenterPayload,
    previewPluginUpdateBackupRestorePayload: pluginUpdateApi.previewBackupRestorePayload,
    restorePluginUpdateBackupPayload: pluginUpdateApi.restoreBackupPayload,
    cleanupPluginUpdateBackupsPayload: pluginUpdateApi.cleanupBackupsPayload,
    updatePluginUpdateBackupSettingsPayload: pluginUpdateApi.updateBackupSettingsPayload,
    listPluginUpdateTasks: pluginUpdateApi.listTasks,
    buildDataManagementOverviewPayload: dataManagementApi.buildOverviewPayload,
    previewDataManagementCleanupPayload: dataManagementApi.previewCleanupPayload,
    exportDataManagementPayload: dataManagementApi.exportPayload,
    applyDataManagementCleanupPayload: dataManagementApi.applyCleanupPayload,
    importDataManagementPayload: dataManagementApi.importPayload,
    listDataManagementBackupsPayload: dataManagementApi.listBackupsPayload,
    getDataManagementBackupPayload: dataManagementApi.getBackupPayload,
    buildWebConsoleAuthCookieClearHeader: webConsoleAuth.buildWebConsoleAuthCookieClearHeader,
    bulkEnableGroupManagementConfig: groupManagementBulkActions.bulkEnableConfig,
    cleanupImageMonitorNonMemePayload: imageMonitorConsole.cleanupNonMemePayload,
    cleanupImageMonitorUnmatchedMemePayload: imageMonitorConsole.cleanupUnmatchedMemePayload,
    clearDependencyInstallHistory: dependencyConsole.clearDependencyInstallHistory,
    clearGroupManagementWarningPayload: groupManagementMemberWarnings.clearWarningPayload,
    clearHelpDiyHistory: options.helpDiyConsole?.clearHistory,
    clearPrivateAiSafetyRecordsPayload: async (payload = {}) => {
      clearPrivateAiSafetyRecords({ clearBlacklist: payload?.clearBlacklist === true });
      const allConfigs = ConfigControl.get() || {};
      return { success: true, data: getPrivateAiSafetyManagementPayload(allConfigs?.config?.privateAiSafety || {}) };
    },
    clearPrivateAiSafetyReviewCachePayload: async () => {
      const removed = clearPrivateAiSafetyReviewCache();
      const allConfigs = ConfigControl.get() || {};
      return { success: true, removed, data: getPrivateAiSafetyManagementPayload(allConfigs?.config?.privateAiSafety || {}) };
    },
    clearQqSimulatorScenariosPayload: qqSimulatorConsole.clearQqSimulatorScenariosPayload,
    cancelPluginCatalogInstallTask: pluginCatalogConsole.cancelInstallTask,
    cancelAgentWorkbenchTask: agentWorkbenchConsole.cancelTask,
    batchManageAgentWorkbenchTasks: agentWorkbenchConsole.batchManageTasks,
    readAgentWorkspaceImage: agentWorkbenchConsole.readAgentWorkspaceImage,
    archiveAgentWorkbenchTask: agentWorkbenchConsole.archiveTask,
    closeAgentWorkbenchTerminal: agentWorkbenchConsole.closeTerminal,
    closeAgentWorkbenchOpenCode: agentWorkbenchConsole.closeOpenCodeRuntimes,
    closeAgentWorkbenchOpenCodeRuntime: agentWorkbenchConsole.closeOpenCodeRuntime,
    clearAgentWorkbenchZcodeState: agentWorkbenchConsole.clearZcodeState,
    convertGroupManagementLogToScenarioPayload: qqSimulatorConsole.convertGroupManagementLogToScenarioPayload,
    createDependencyInstallTask: dependencyConsole.createDependencyInstallTask,
    createAgentWorkbenchTask: agentWorkbenchConsole.createTask,
    createAgentWorkbenchTerminal: agentWorkbenchConsole.createTerminal,
    createMissingDependencyInstallTasks: dependencyConsole.createMissingDependencyInstallTasks,
    createPluginCatalogInstallTask: pluginCatalogConsole.createInstallTask,
    createFileBrowserDirectory: fileBrowserConsole.createDirectory,
    createFileBrowserFile: fileBrowserConsole.createFile,
    uploadFileBrowserFile: fileBrowserConsole.uploadFile,
    setFileBrowserNodeMode: fileBrowserConsole.setNodeMode,
    deleteBotPlugin: botPluginConsole.deletePlugin,
    deleteFileBrowserNode: fileBrowserConsole.deleteNode,
    deleteHelpDiyHistoryItem: options.helpDiyConsole?.deleteHistoryItem,
    deleteHelpDiyImage: options.helpDiyConsole?.deleteImage,
    deleteQqSimulatorScenarioPayload: qqSimulatorConsole.deleteQqSimulatorScenarioPayload,
    deleteUserProfile: userDataConsole.deleteUserProfile,
    enqueueQqSimulatorScenarioTask: qqSimulatorConsole.enqueueQqSimulatorScenarioTask,
    exportDataAsText: logConsole.exportDataAsText,
    findAffinityLogEntry: logConsole.findAffinityLogEntry,
    findImageMonitorLogEntry: imageMonitorConsole.findLogEntry,
    findUsageLogEntry: logConsole.findUsageLogEntry,
    generateKnowledgeBaseFromWebPayload: sandboxConsole.generateKnowledgeBaseFromWebPayload,
    getDependencyInstallTask: dependencyConsole.getDependencyInstallTask,
    getAgentWorkbenchTask: agentWorkbenchConsole.getTask,
    getAgentWorkbenchTaskMessages: agentWorkbenchConsole.getTaskMessages,
    exportAgentWorkbenchTask: agentWorkbenchConsole.exportTask,
    importAgentWorkbenchTask: agentWorkbenchConsole.importTask,
    getAgentWorkbenchSessionDiff: agentWorkbenchConsole.getSessionDiff,
    getAgentWorkbenchSessionHistory: agentWorkbenchConsole.getSessionHistory,
    listAgentWorkbenchOpenCodeRuntimes: agentWorkbenchConsole.listOpenCodeRuntimes,
    getAgentWorkbenchTaskGitState: agentWorkbenchConsole.getTaskGitState,
    getAgentWorkbenchWorkspaceGitState: agentWorkbenchConsole.getWorkspaceGitState,
    getPluginCatalogInstallTask: pluginCatalogConsole.getTask,
    getHelpDiyTemplates: options.helpDiyConsole?.getTemplates,
    generateHelpDiyImage: options.helpDiyConsole?.generateImage,
    generateHelpDiyHtmlImage: options.helpDiyConsole?.generateHtmlImage,
    generateHelpDiyMiaoImage: options.helpDiyConsole?.generateMiaoImage,
    previewHelpDiyMiaoImage: options.helpDiyConsole?.previewMiaoImage,
    getHttpErrorStatus: httpUtils.getHttpErrorStatus,
    getSkillSecretSourceConfigs: pluginSettingsConsole.getSkillSecretSourceConfigs,
    importQqSimulatorScenariosPayload: qqSimulatorConsole.importQqSimulatorScenariosPayload,
    isBootstrapApiPath: webConsoleAuth.isBootstrapApiPath,
    isBootstrapSetupRequest: webConsoleAuth.isBootstrapSetupRequest,
    isLogExportType: logConsole.isLogExportType,
    listDependencyInstallTasks: dependencyConsole.listDependencyInstallTasks,
    listAgentWorkbenchTasks: agentWorkbenchConsole.listTasks,
    listAgentWorkbenchTerminals: agentWorkbenchConsole.listTerminals,
    listPluginCatalogInstallTasks: pluginCatalogConsole.listTasks,
    listQqSimulatorScenariosPayload: qqSimulatorConsole.listQqSimulatorScenariosPayload,
    listPersonaPresets: options.personaPresetConsole?.listPersonaPresets,
    getPersonaPreset: options.personaPresetConsole?.getPersonaPreset,
    savePersonaPreset: options.personaPresetConsole?.savePersonaPreset,
    deletePersonaPreset: options.personaPresetConsole?.deletePersonaPreset,
    loginWebConsole: webConsoleAuth.loginWebConsole,
    loginWebConsoleWithTicket: webConsoleAuth.loginWebConsoleWithTicket,
    manageFeatureToggle: featureConfigConsole.manageFeatureToggle,
    manageAgentWorkbenchSession: agentWorkbenchConsole.manageSession,
    manageAgentWorkbenchFollowUps: agentWorkbenchConsole.manageTaskFollowUps,
    manageAgentWorkbenchTaskGit: agentWorkbenchConsole.manageTaskGit,
    manageAgentWorkbenchWorkspaceGit: agentWorkbenchConsole.manageWorkspaceGit,
    manageAgentWorkbenchWorktree: agentWorkbenchConsole.manageWorktree,
    executeAgentWorkbenchSessionCommand: agentWorkbenchConsole.executeSessionCommand,
    backgroundAgentWorkbenchSession: agentWorkbenchConsole.backgroundSession,
    setAgentWorkbenchZcodeGoal: agentWorkbenchConsole.setZcodeGoal,
    runAgentWorkbenchZcodeCheckpoint: agentWorkbenchConsole.runZcodeCheckpointAction,
    updateAgentWorkbenchZcodeSessionConfig: agentWorkbenchConsole.updateZcodeSessionConfig,
    refreshAgentWorkbenchZcodeSessionState: agentWorkbenchConsole.refreshZcodeSessionState,
    listAgentWorkbenchZcodeCapabilities: agentWorkbenchConsole.listZcodeCapabilities,
    normalizeGroupManagementId: groupManagementCommon.normalizeGroupManagementId,
    normalizeImageContentTypeSafe: remoteImageProxy.normalizeImageContentType,
    parseRequestBody: httpUtils.parseRequestBody,
    readRawBody: httpUtils.readRawBody,
    precheckApiSettings: apiSettingsConsole.precheckApiSettings,
    precheckDependencyInstallRequest: dependencyConsole.precheckDependencyInstallRequest,
    precheckMissingDependencyInstallTasks: dependencyConsole.precheckMissingDependencyInstallTasks,
    precheckPluginCatalogInstallTask: pluginCatalogConsole.precheckInstallTask,
    precheckPluginSettings: pluginSettingsConsole.precheckPluginSettings,
    proxyRemoteImageSafe: remoteImageProxy.proxyImage,
    pullRemoteMemeToLocal: memeConsole.pullRemoteToLocal,
    readFileBrowserFile: fileBrowserConsole.readFile,
    refreshConsoleBackgroundCache: consoleBackground.refreshCache,
    rejectGroupManagementJoinRequestPayload: groupManagementJoinRequests.rejectPayload,
    rejectGroupManagementTitleApplicationPayload: groupManagementTitleApplications.rejectPayload,
    renameFileBrowserNode: fileBrowserConsole.renameNode,
    recordWebConsoleOperation: auditConsole.recordWebConsoleOperation,
    requireAuth: webConsoleAuth.requireAuth,
    requireCsrf: webConsoleAuth.requireCsrf,
    requireLogsExposed: logConsole.requireLogsExposed,
    requireSameOrigin: webConsoleAuth.requireSameOrigin,
    refreshPluginCatalogRemoteSource: pluginCatalogConsole.refreshRemoteCatalog,
    resetAffinityRecord: userDataConsole.resetAffinityRecord,
    resetPerformanceApiCircuitBreaker: performanceConsole.resetCircuitBreaker,
    resizeAgentWorkbenchTerminal: agentWorkbenchConsole.resizeTerminal,
    resetSessionMessagesOnly: userDataConsole.resetSessionMessagesOnly,
    resetSessionRecord: userDataConsole.resetSessionRecord,
    restoreConfigBackupPayload: configBackupConsole.restoreBackupPayload,
    rollbackConfigHistoryPayload: configBackupConsole.rollbackHistoryPayload,
    restoreMaskedSkillConfigSecrets: pluginSettingsConsole.restoreMaskedSkillConfigSecrets,
    restoreQqSimulatorScenarioBackupPayload: qqSimulatorConsole.restoreQqSimulatorScenarioBackupPayload,
    rollbackGroupManagementConfigPayload: groupManagementConfigSave.rollbackGroupManagementConfigPayload,
    runSandboxChat: sandboxConsole.runSandboxChat,
    saveApiSettings: apiSettingsConsole.saveApiSettings,
    saveAgentWorkbenchConfig: agentWorkbenchConsole.saveConfig,
    addAgentWorkbenchCustomWorkspace: agentWorkbenchConsole.addCustomWorkspace,
    saveAgentWorkbenchProject: agentWorkbenchConsole.saveCustomWorkspaceProject,
    deleteAgentWorkbenchProject: agentWorkbenchConsole.deleteCustomWorkspaceProject,
    browseAgentWorkbenchWorkspaces: agentWorkbenchConsole.listWorkspaceDirectories,
    resumeAgentWorkbenchTask: agentWorkbenchConsole.resumeTask,
    retryAgentWorkbenchTask: agentWorkbenchConsole.retryTask,
    replyAgentWorkbenchPermission: agentWorkbenchConsole.replyPermission,
    replyAgentWorkbenchQuestion: agentWorkbenchConsole.replyQuestion,
    rejectAgentWorkbenchQuestion: agentWorkbenchConsole.rejectQuestion,
    subscribeAgentWorkbenchEvents: agentWorkbenchConsole.subscribeEvents,
    saveCommandBridgeConfig: commandCenterConsole.saveBridgeConfig,
    saveBase64Image: options.helpDiyConsole?.saveImage,
    saveEditableConfig: featureConfigConsole.saveEditableConfig,
    saveGroupManagementConfig: groupManagementConfigSave.saveGroupManagementConfig,
    saveGroupManagementDefaultsConfig: groupManagementSettings.saveDefaultsConfig,
    saveGroupManagementSafetyPayload: groupManagementSettings.saveSafetyPayload,
    saveHelpDiyPayload: options.helpDiyConsole?.savePayload,
    savePluginSettings: pluginSettingsConsole.savePluginSettings,
    saveQqSimulatorScenarioPayload: qqSimulatorConsole.saveQqSimulatorScenarioPayload,
    searchFileBrowserContent: fileBrowserConsole.searchContent,
    resolveFileBrowserDownload: fileBrowserConsole.resolveDownload,
    compressFileBrowserPaths: fileBrowserConsole.compressPaths,
    decompressFileBrowserArchive: fileBrowserConsole.decompressArchive,
    buildFileBrowserBatchDownload: fileBrowserConsole.buildBatchDownloadArchive,
    searchAgentWorkbenchWorkspace: agentWorkbenchConsole.searchWorkspace,
    restoreAgentWorkbenchDiffFile: agentWorkbenchConsole.restoreSessionDiffFile,
    sendAgentWorkbenchTerminalInput: agentWorkbenchConsole.sendTerminalInput,
    sendBinary: httpUtils.sendBinary,
    sendJson: httpUtils.sendJson,
    sendText: httpUtils.sendText,
    serializeDependencyInstallTask: dependencyConsole.serializeDependencyInstallTask,
    serializePluginCatalogInstallTask: pluginCatalogConsole.serializeTask,
    serveConsoleBackgroundImage: consoleBackground.serveImage,
    serveGroupManagementEventStream: groupManagementEventFeed.serveStream,
    serveGroupWelcomeImage: groupWelcomeConsole.serveImage,
    serveImageMonitorLocalImage: imageMonitorConsole.serveLocalImage,
    serveStatic: staticConsole.serveStatic,
    testApiTargetConnection: apiSettingsConsole.testApiTargetConnection,
    testApiConnection: apiSettingsConsole.testApiConnection,
    testImageApiConnection: apiSettingsConsole.testImageApiConnection,
    testImageGenerationRuntime: apiSettingsConsole.testImageGenerationRuntime,
    testImageMonitorApiConnection: apiSettingsConsole.testImageMonitorApiConnection,
    testMemeApiConnection: memeConsole.testMemeApiConnection,
    testSearchApiConnection: apiSettingsConsole.testSearchApiConnection,
    toggleFeatureState: featureConfigConsole.toggleFeatureState,
    unblockPrivateAiSafetyPayload: async (payload = {}) => {
      const userId = String(payload?.userId || '').trim();
      if (!/^[1-9]\d{4,12}$/.test(userId)) {
        const error = new Error('请输入正确的 QQ 号');
        error.statusCode = 400;
        throw error;
      }
      const existed = unblockPrivateAiSafetyUser(userId);
      const allConfigs = ConfigControl.get() || {};
      return { success: true, existed, data: getPrivateAiSafetyManagementPayload(allConfigs?.config?.privateAiSafety || {}) };
    },
    validateSkillConfigPayload: pluginSettingsConsole.validateSkillConfigPayload,
    writeFileBrowserFile: fileBrowserConsole.writeFile,
  };

  assertHandlerContext(context);
  return context;
}
