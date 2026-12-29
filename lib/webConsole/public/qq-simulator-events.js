(function () {
  function createEventHandlers(deps = {}) {
    const {
      state,
      $,
      presets,
      encodeCqValue,
      normalizeScenarioPayload,
      findScenario,
      loadScenario,
      updateStatus,
      setPayload,
      updateSummary,
      syncChatInputFromMessage,
      sendEvent,
      addImageFiles,
      captureScreenshot,
      renderAttachmentPreview,
      addVoiceFile,
      cancelActiveRequest,
      clearAll,
      copyBatchReport,
      exportBatchReportMarkdown,
      clearBatchReport,
      normalizeBatchReportFilter,
      renderBatchReport,
      saveCurrentScenario,
      renderScenarios,
      exportScenarios,
      importScenariosFromFile,
      replayScenarios,
      isScenarioMatched,
      openScenarioBackupsModal,
      clearScenarios,
      handleScenarioAction,
      handleBatchReportAction,
      closeQqSimulatorModal,
    } = deps;

    const safeClearBatchReport = typeof clearBatchReport === 'function'
      ? clearBatchReport
      : () => {
          state.batchReport = null;
          if (typeof renderBatchReport === 'function') {
            renderBatchReport();
          }
          updateStatus('已清空批量回放报告。');
        };
  function getSegmentBuilderValue(id, fallback = '') {
    const value = String($(id)?.value || '').trim();
    return value || fallback;
  }

  function insertTextAtCursor(text = '') {
    const snippet = String(text || '');
    if (!snippet) return;
    const messageInput = $('qq-simulator-message-text');
    const chatInput = $('qq-simulator-chat-input');
    const target = document.activeElement === chatInput ? chatInput : messageInput;
    const current = String(target.value || '');
    const start = Number.isFinite(target.selectionStart) ? target.selectionStart : current.length;
    const end = Number.isFinite(target.selectionEnd) ? target.selectionEnd : current.length;
    const prefix = start > 0 && !/[\s\n]$/.test(current.slice(0, start)) ? ' ' : '';
    const suffix = end < current.length && !/^[\s\n]/.test(current.slice(end)) ? ' ' : '';
    const next = `${current.slice(0, start)}${prefix}${snippet}${suffix}${current.slice(end)}`;
    const cursor = start + prefix.length + snippet.length + suffix.length;
    target.value = next;
    target.focus();
    target.setSelectionRange(cursor, cursor);
    messageInput.value = next;
    chatInput.value = next;
    messageInput.dispatchEvent(new Event('input', { bubbles: true }));
    chatInput.dispatchEvent(new Event('input', { bubbles: true }));
    updateSummary();
  }

  function buildSegmentSnippet(type = '') {
    const userId = getSegmentBuilderValue('qq-simulator-segment-user-id', $('qq-simulator-user-id')?.value || '20001');
    const mediaUrl = getSegmentBuilderValue('qq-simulator-segment-media-url', 'https://example.com/image.jpg');
    const faceId = getSegmentBuilderValue('qq-simulator-segment-face-id', '14');
    const replyId = getSegmentBuilderValue('qq-simulator-segment-reply-id', '900001');
    const memeCharacter = getSegmentBuilderValue('qq-simulator-segment-meme-character', '芙宁娜');
    const memeEmotion = getSegmentBuilderValue('qq-simulator-segment-meme-emotion', 'default');
    const customCq = getSegmentBuilderValue('qq-simulator-segment-cq-code', '[CQ:poke,qq=10000]');
    if (type === 'at') return `[CQ:at,qq=${encodeCqValue(userId)}]`;
    if (type === 'image') return `[CQ:image,file=${encodeCqValue(mediaUrl)}]`;
    if (type === 'record') return `[CQ:record,file=${encodeCqValue(mediaUrl)}]`;
    if (type === 'face') return `[CQ:face,id=${encodeCqValue(faceId)}]`;
    if (type === 'reply') return `[CQ:reply,id=${encodeCqValue(replyId)}]`;
    if (type === 'meme') return `[meme:${encodeCqValue(memeCharacter)}:${encodeCqValue(memeEmotion)}]`;
    if (type === 'cq') return customCq;
    return '';
  }

  function insertMessageSegment(type = '') {
    const snippet = buildSegmentSnippet(type);
    if (!snippet) {
      updateStatus('没有可插入的消息段。', 'error');
      return;
    }
    insertTextAtCursor(snippet);
    updateStatus('已插入消息段。', 'success');
  }

  function getCurrentMessageEventType() {
    return $('qq-simulator-event-type')?.value === 'private_message' ? 'private_message' : 'message';
  }

  function parseUrlBoolean(params, key = '', fallback = false) {
    if (!params.has(key)) return fallback;
    const value = String(params.get(key) || '').trim().toLowerCase();
    if (['1', 'true', 'yes', 'on', '是', '开启'].includes(value)) return true;
    if (['0', 'false', 'no', 'off', '否', '关闭'].includes(value)) return false;
    return fallback;
  }

  function getStartupPayloadFromUrl() {
    const params = new URLSearchParams(window.location.search || '');
    const supportedKeys = [
      'eventType',
      'groupId',
      'userId',
      'nickname',
      'role',
      'botRole',
      'adapterFormat',
      'messageText',
      'includeAt',
      'isMaster',
      'dispatchMode',
      'conversationMode',
      'comment',
    ];
    if (!supportedKeys.some(key => params.has(key))) return null;
    const payload = { ...presets.message };
    ['eventType', 'groupId', 'userId', 'nickname', 'role', 'botRole', 'adapterFormat', 'messageText', 'dispatchMode', 'comment'].forEach(key => {
      if (params.has(key)) payload[key] = String(params.get(key) || '').trim();
    });
    payload.includeAt = parseUrlBoolean(params, 'includeAt', payload.includeAt !== false);
    payload.isMaster = parseUrlBoolean(params, 'isMaster', payload.isMaster === true);
    payload.conversationMode = parseUrlBoolean(params, 'conversationMode', payload.conversationMode !== false);
    return normalizeScenarioPayload(payload);
  }

  function getStartupScenarioIdFromUrl() {
    const params = new URLSearchParams(window.location.search || '');
    return String(params.get('scenarioId') || '').trim();
  }

  function loadStartupScenarioFromUrl() {
    const scenarioId = getStartupScenarioIdFromUrl();
    if (!scenarioId) return false;
    const scenario = findScenario(scenarioId);
    if (!scenario) {
      updateStatus('链接指定的服务端场景不存在或尚未加载。', 'error');
      return false;
    }
    loadScenario(scenarioId);
    updateStatus(`已载入日志转换场景：${scenario.name}`, 'success');
    return true;
  }

  const SIMULATOR_DRAWER_TABS = ['identity', 'message', 'segments', 'scenarios', 'diagnostics'];
  let activeSimulatorDrawerTab = 'identity';
  try {
    const savedTab = sessionStorage.getItem('crystelf.qqSimulator.drawerTab');
    if (SIMULATOR_DRAWER_TABS.includes(savedTab)) activeSimulatorDrawerTab = savedTab;
  } catch {}

  function activateSimulatorDrawerTab(tabKey = '') {
    const requested = typeof tabKey === 'string' ? tabKey : '';
    const next = SIMULATOR_DRAWER_TABS.includes(requested) ? requested : activeSimulatorDrawerTab;
    activeSimulatorDrawerTab = next;
    try { sessionStorage.setItem('crystelf.qqSimulator.drawerTab', next); } catch {}
    document.querySelectorAll('.qq-sim-drawer-tab[data-qq-drawer-tab]').forEach(btn => {
      const active = btn.dataset.qqDrawerTab === next;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.qq-sim-drawer-pane[data-drawer-pane]').forEach(pane => {
      const active = pane.dataset.drawerPane === next;
      pane.classList.toggle('is-active', active);
      pane.classList.toggle('hidden', !active);
    });
  }

  function syncSimulatorDrawerState() {
    const drawer = document.querySelector('.qq-simulator-config-drawer');
    if (!drawer) return;
    document.body.classList.toggle('qq-sim-drawer-open', Boolean(drawer.open));
    if (drawer.open) activateSimulatorDrawerTab(activeSimulatorDrawerTab);
  }

  function setSimulatorDrawerOpen(open, tabKey = '') {
    const drawer = document.querySelector('.qq-simulator-config-drawer');
    if (!drawer) return;
    if (typeof tabKey === 'string' && tabKey) activateSimulatorDrawerTab(tabKey);
    drawer.open = Boolean(open);
    syncSimulatorDrawerState();
  }

  function openSimulatorParamsDrawer(tabKey = '') {
    setSimulatorDrawerOpen(true, typeof tabKey === 'string' ? tabKey : '');
  }

  function setSimulatorProfileOpen(open) {
    const pane = document.querySelector('.qq-simulator-profile-pane');
    if (!pane) return;
    pane.classList.toggle('is-mobile-open', Boolean(open));
    $('qq-simulator-open-profile-btn')?.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function syncQuickIdentityControls() {
    const role = String($('qq-simulator-role')?.value || 'member');
    document.querySelectorAll('.qq-simulator-quick-role[data-quick-role]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.quickRole === role);
    });
    const atBox = $('qq-sim-quick-at');
    if (atBox) atBox.checked = String($('qq-simulator-include-at')?.value || 'true') === 'true';
    const masterBox = $('qq-sim-quick-master');
    if (masterBox) masterBox.checked = String($('qq-simulator-is-master')?.value || 'false') === 'true';
  }

  function dispatchSelectChange(id, value) {
    const select = $(id);
    if (!select) return;
    select.value = String(value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function bindWorkspaceChrome() {
    const drawer = document.querySelector('.qq-simulator-config-drawer');
    activateSimulatorDrawerTab(activeSimulatorDrawerTab);
    syncQuickIdentityControls();

    if (drawer) {
      drawer.addEventListener('toggle', syncSimulatorDrawerState);
      drawer.addEventListener('click', event => {
        if (event.target === drawer) setSimulatorDrawerOpen(false);
      });
      drawer.addEventListener('click', event => {
        if (!(event.target instanceof Element)) return;
        // 绑定在子列表按钮自身的处理器之后冒泡到这里，动作已经执行
        const scenarioAction = event.target.closest('[data-scenario-action]')?.dataset.scenarioAction || '';
        if (scenarioAction === 'load') {
          setSimulatorDrawerOpen(false);
        } else if (scenarioAction === 'run') {
          activateSimulatorDrawerTab('diagnostics');
        }
        if (event.target.closest('.qq-sim-drawer-body [data-preset]')) {
          setSimulatorDrawerOpen(false);
        }
      });
    }

    document.querySelector('.qq-sim-drawer-tabs')?.addEventListener('click', event => {
      const btn = event.target.closest?.('[data-qq-drawer-tab]');
      if (btn) activateSimulatorDrawerTab(btn.dataset.qqDrawerTab || '');
    });
    $('qq-simulator-drawer-close-btn')?.addEventListener('click', () => setSimulatorDrawerOpen(false));

    // 底部固定操作栏：发送类动作触发后收起模态，让用户直接看聊天流与最近结果；批量回放切到报告页实时看结果
    document.querySelector('.qq-sim-drawer-actions')?.addEventListener('click', event => {
      const btn = event.target.closest?.('button');
      // 不能在这里看 btn.disabled：发送开始后会同步把按钮置 disabled 再冒泡到这里；浏览器原生 click 本来就只从可用按钮发出
      if (!btn || btn.id === 'qq-simulator-cancel-btn') return;
      setSimulatorDrawerOpen(false);
    });
    $('qq-simulator-run-all-scenarios-btn')?.addEventListener('click', () => {
      activateSimulatorDrawerTab('diagnostics');
    });

    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      const qqModalNode = $('qq-simulator-modal-mask');
      const webDialogNode = document.getElementById('web-console-dialog-mask');
      const innerModalOpen = Boolean(qqModalNode && !qqModalNode.classList.contains('hidden'))
        || Boolean(webDialogNode && !webDialogNode.classList.contains('hidden'));
      if (innerModalOpen) return;
      const drawerOpen = Boolean(document.querySelector('.qq-simulator-config-drawer')?.open);
      const profileOpen = Boolean(document.querySelector('.qq-simulator-profile-pane.is-mobile-open'));
      if (!drawerOpen && !profileOpen) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (drawerOpen) setSimulatorDrawerOpen(false);
      if (profileOpen) setSimulatorProfileOpen(false);
    });

    // 左下快捷身份与主 select 单一数据源双向同步
    document.querySelector('.qq-simulator-quick-seg')?.addEventListener('click', event => {
      const btn = event.target.closest?.('[data-quick-role]');
      if (!btn) return;
      dispatchSelectChange('qq-simulator-role', btn.dataset.quickRole || 'member');
      syncQuickIdentityControls();
    });
    $('qq-sim-quick-at')?.addEventListener('change', event => {
      dispatchSelectChange('qq-simulator-include-at', event.target.checked ? 'true' : 'false');
      syncQuickIdentityControls();
    });
    $('qq-sim-quick-master')?.addEventListener('change', event => {
      dispatchSelectChange('qq-simulator-is-master', event.target.checked ? 'true' : 'false');
      syncQuickIdentityControls();
    });
    ['qq-simulator-role', 'qq-simulator-include-at', 'qq-simulator-is-master'].forEach(id => {
      $(id)?.addEventListener('change', syncQuickIdentityControls);
      $(id)?.addEventListener('input', syncQuickIdentityControls);
    });
    const metaNode = $('qq-simulator-chat-meta');
    if (metaNode && typeof MutationObserver === 'function') {
      new MutationObserver(() => syncQuickIdentityControls()).observe(metaNode, { childList: true, characterData: true, subtree: true });
    }

    $('qq-simulator-open-profile-btn')?.addEventListener('click', () => {
      setSimulatorProfileOpen(!document.querySelector('.qq-simulator-profile-pane')?.classList.contains('is-mobile-open'));
    });
    $('qq-simulator-close-profile-btn')?.addEventListener('click', () => setSimulatorProfileOpen(false));
    window.addEventListener('resize', () => {
      if (window.innerWidth >= 1200) setSimulatorProfileOpen(false);
    });
  }

  function bindEvents() {
    document.querySelectorAll('[data-preset]').forEach(button => {
      button.addEventListener('click', () => {
        const preset = presets[button.dataset.preset];
        if (preset) {
          setPayload(preset);
          updateStatus('已填入预设。');
        }
      });
    });

    [
      'qq-simulator-event-type',
      'qq-simulator-role',
      'qq-simulator-bot-role',
      'qq-simulator-adapter-format',
      'qq-simulator-group-id',
      'qq-simulator-user-id',
      'qq-simulator-nickname',
      'qq-simulator-is-master',
      'qq-simulator-include-at',
      'qq-simulator-dispatch-mode',
      'qq-simulator-conversation-mode',
      'qq-simulator-qq-level',
      'qq-simulator-age',
      'qq-simulator-sex',
      'qq-simulator-warning-count',
      'qq-simulator-list-status',
      'qq-simulator-message-text',
      'qq-simulator-images',
      'qq-simulator-group-history',
      'qq-simulator-voice-transcript',
      'qq-simulator-comment',
    ].forEach(id => {
      $(id).addEventListener('input', () => updateSummary());
      $(id).addEventListener('change', () => updateSummary());
    });

    $('qq-simulator-message-text').addEventListener('input', syncChatInputFromMessage);
    $('qq-simulator-chat-input').addEventListener('input', () => {
      $('qq-simulator-message-text').value = $('qq-simulator-chat-input').value;
      updateSummary();
    });
    $('qq-simulator-chat-input').addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendEvent(getCurrentMessageEventType());
      }
    });
    $('qq-simulator-open-params-btn')?.addEventListener('click', openSimulatorParamsDrawer);
    $('qq-simulator-flow')?.addEventListener('click', event => {
      if (!(event.target instanceof Element)) return;
      const actionButton = event.target.closest('[data-empty-action]');
      if (!actionButton) return;
      const action = actionButton.dataset.emptyAction || '';
      if (action === 'fill-sample') {
        setPayload(presets.message);
        updateStatus('已填入示例消息，可直接发送或继续编辑。', 'success');
        $('qq-simulator-chat-input')?.focus();
      } else if (action === 'poke') {
        sendEvent('poke');
      } else if (action === 'open-params') {
        openSimulatorParamsDrawer();
      }
    });
    document.querySelectorAll('[data-segment-insert]').forEach(button => {
      button.addEventListener('click', () => {
        insertMessageSegment(button.dataset.segmentInsert || '');
      });
    });

    $('qq-simulator-image-files').addEventListener('change', event => {
      void addImageFiles(event.target.files).finally(() => {
        event.target.value = '';
      });
    });
    $('qq-simulator-composer-image-btn').addEventListener('click', () => {
      $('qq-simulator-image-files').click();
    });
    $('qq-simulator-capture-btn').addEventListener('click', () => {
      void captureScreenshot();
    });
    $('qq-simulator-composer-capture-btn').addEventListener('click', () => {
      void captureScreenshot();
    });
    $('qq-simulator-clear-images-btn').addEventListener('click', () => {
      state.screenshots = [];
      renderAttachmentPreview();
      updateStatus('已清除本地图片。');
    });
    $('qq-simulator-voice-file').addEventListener('change', event => {
      const file = event.target.files?.[0] || null;
      void addVoiceFile(file).finally(() => {
        event.target.value = '';
      });
    });
    $('qq-simulator-composer-voice-btn').addEventListener('click', () => {
      $('qq-simulator-voice-file').click();
    });
    $('qq-simulator-clear-voice-btn').addEventListener('click', () => {
      state.voice = null;
      $('qq-simulator-voice-transcript').value = '';
      renderAttachmentPreview();
      updateStatus('已清除语音。');
    });

    document.addEventListener('paste', event => {
      const files = Array.from(event.clipboardData?.items || [])
        .filter(item => item.kind === 'file' && /^image\//i.test(item.type || ''))
        .map(item => item.getAsFile())
        .filter(Boolean);
      if (files.length > 0) {
        event.preventDefault();
        void addImageFiles(files);
      }
    });

    $('qq-simulator-history-sample-btn').addEventListener('click', () => {
      $('qq-simulator-group-history').value = [
        '花花|20001|text|刚才有人问今天群里聊了什么',
        'Lee|20002|text|我想测试 #群总结 能不能拿到上下文',
        '测试用户|20003|image|https://example.com/group-screenshot.jpg',
        '花花|20001|reply|900002',
      ].join('\n');
      updateSummary();
      updateStatus('已填入群历史上下文示例。');
    });
    $('qq-simulator-history-clear-btn').addEventListener('click', () => {
      $('qq-simulator-group-history').value = '';
      updateSummary();
      updateStatus('已清空群历史上下文。');
    });

    $('qq-simulator-send-message-btn').addEventListener('click', () => sendEvent(getCurrentMessageEventType()));
    $('qq-simulator-chat-send-btn').addEventListener('click', () => sendEvent(getCurrentMessageEventType()));
    $('qq-simulator-chat-poke-btn').addEventListener('click', () => sendEvent('poke'));
    $('qq-simulator-join-request-btn').addEventListener('click', () => sendEvent('join_request'));
    $('qq-simulator-group-increase-btn').addEventListener('click', () => sendEvent('group_increase'));
    $('qq-simulator-poke-btn').addEventListener('click', () => sendEvent('poke'));
    $('qq-simulator-cancel-btn').addEventListener('click', () => cancelActiveRequest());
    $('qq-simulator-chat-cancel-btn').addEventListener('click', () => cancelActiveRequest());
    $('qq-simulator-clear-btn').addEventListener('click', clearAll);
    $('qq-simulator-clear-top-btn').addEventListener('click', clearAll);
    $('qq-simulator-copy-report-btn').addEventListener('click', () => {
      void copyBatchReport();
    });
    $('qq-simulator-export-report-md-btn').addEventListener('click', exportBatchReportMarkdown);
    $('qq-simulator-report-filter').addEventListener('change', event => {
      state.batchReportFilter = normalizeBatchReportFilter(event.target.value);
      renderBatchReport();
    });
    $('qq-simulator-clear-report-btn').addEventListener('click', safeClearBatchReport);
    $('qq-simulator-save-scenario-btn').addEventListener('click', () => {
      void saveCurrentScenario();
    });
    $('qq-simulator-scenario-search').addEventListener('input', event => {
      state.scenarioSearch = String(event.target.value || '').trim();
      renderScenarios();
    });
    $('qq-simulator-scenario-filter').addEventListener('change', event => {
      state.scenarioFilter = String(event.target.value || 'all');
      renderScenarios();
    });
    $('qq-simulator-export-scenarios-btn').addEventListener('click', exportScenarios);
    $('qq-simulator-import-scenarios-btn').addEventListener('click', () => {
      $('qq-simulator-import-scenarios-file').click();
    });
    $('qq-simulator-import-scenarios-file').addEventListener('change', event => {
      const file = event.target.files?.[0] || null;
      void importScenariosFromFile(file).finally(() => {
        event.target.value = '';
      });
    });
    $('qq-simulator-run-all-scenarios-btn').addEventListener('click', () => {
      void replayScenarios(state.scenarios.filter(isScenarioMatched));
    });
    $('qq-simulator-scenario-backups-btn').addEventListener('click', () => {
      void openScenarioBackupsModal();
    });
    $('qq-simulator-clear-scenarios-btn').addEventListener('click', () => {
      void clearScenarios();
    });
    $('qq-simulator-scenario-list').addEventListener('click', handleScenarioAction);
    $('qq-simulator-batch-report').addEventListener('click', handleBatchReportAction);
    document.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.id === 'qq-simulator-modal-mask') {
        closeQqSimulatorModal({ confirmed: false });
        return;
      }
      const modalAction = event.target.closest('[data-qq-modal-action]')?.dataset.qqModalAction || '';
      if (modalAction === 'cancel') {
        closeQqSimulatorModal({ confirmed: false });
        return;
      }
      if (modalAction === 'confirm') {
        closeQqSimulatorModal({ confirmed: true });
        return;
      }
      const backupItem = event.target.closest('.qq-simulator-backup-item');
      if (backupItem) {
        backupItem.parentElement?.querySelectorAll('.qq-simulator-backup-item.is-selected')
          .forEach(item => item.classList.remove('is-selected'));
        backupItem.classList.add('is-selected');
      }
    });
    document.addEventListener('keydown', (event) => {
      const modalVisible = !$('qq-simulator-modal-mask')?.classList.contains('hidden');
      if (!modalVisible) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeQqSimulatorModal({ confirmed: false });
      }
      if (event.key === 'Enter') {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('#qq-simulator-modal-extra')) return;
        if (target && target.matches('button') && target.dataset.qqModalAction !== 'confirm') return;
        event.preventDefault();
        closeQqSimulatorModal({ confirmed: true });
      }
    });
    bindWorkspaceChrome();
  }
    return {
      bindEvents,
      getStartupPayloadFromUrl,
      getStartupScenarioIdFromUrl,
      loadStartupScenarioFromUrl,
    };
  }

  window.CrystelfQqSimulatorEvents = {
    createEventHandlers,
  };
})();
