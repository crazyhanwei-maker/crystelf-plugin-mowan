async function fetchJson(url, init = undefined) {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    const error = new Error(data.error || `${url} -> ${response.status}`);
    error.code = data.code || '';
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function createFileBrowserDebouncedTask(fn, delay = 140) {
  if (typeof window.CrystelfUi?.debounce === 'function') {
    return window.CrystelfUi.debounce(fn, delay);
  }
  let timer = null;
  const task = () => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      fn();
    }, delay);
  };
  task.cancel = () => {
    if (timer) window.clearTimeout(timer);
    timer = null;
  };
  return task;
}

const scheduleFileTreeFilterRender = createFileBrowserDebouncedTask(() => {
  renderTree();
  updateActionButtons();
}, 140);

function bindEvents() {
  $('file-browser-modal-cancel-btn')?.addEventListener('click', () => closeModal(false));
  $('file-browser-modal-confirm-btn')?.addEventListener('click', () => closeModal(true));
  $('file-browser-modal-close-btn')?.addEventListener('click', () => closeModal(false));
  $('file-browser-modal-mask')?.addEventListener('click', event => {
    if (event.target === $('file-browser-modal-mask')) {
      closeModal(false);
    }
  });

  $('file-browser-refresh-dir-btn')?.addEventListener('click', () => {
    loadDirectory(fileBrowserState.currentDir);
  });

  $('file-browser-back-btn')?.addEventListener('click', () => {
    goBackDirectory();
  });

  $('file-browser-forward-btn')?.addEventListener('click', () => {
    goForwardDirectory();
  });

  // 上一级：路径栏的 ↑ 图标（内部含未保存确认）
  $('file-browser-up-btn')?.addEventListener('click', () => {
    goUpDirectory();
  });

  $('file-browser-show-hidden-btn')?.addEventListener('click', () => {
    fileBrowserState.showHidden = fileBrowserState.showHidden === false;
    fileBrowserState.directoryPage = 1;
    renderDirectoryTable();
    updateFileStats();
    updateActionButtons();
  });

  $('file-manager-subdir-toggle')?.addEventListener('change', event => {
    fileBrowserState.projectSearch.scopePath = event.target.checked === false
      ? normalizeRelativePath(fileBrowserState.currentDir || '')
      : '';
    updateActionButtons();
  });

  $('file-browser-new-dir-btn')?.addEventListener('click', () => {
    createNewDirectory();
  });

  $('file-browser-upload-btn')?.addEventListener('click', () => {
    if (fileBrowserState.auth?.readOnly) return;
    $('file-browser-upload-input')?.click();
  });

  $('file-browser-upload-input')?.addEventListener('change', event => {
    const input = event.target;
    const files = input?.files ? Array.from(input.files) : [];
    if (files.length) {
      uploadFilesToCurrentDirectory(files);
    }
    input.value = '';
  });

  // 拖拽上传：文件/文件夹拖入文件表区域直接上传（文件夹递归保留目录结构）
  const dropZone = $('file-browser-directory-table');
  const dropOverlay = $('file-browser-drop-overlay');
  let dragDepth = 0;
  dropZone?.addEventListener('dragover', event => {
    if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    event.preventDefault();
    dragDepth += 1;
    dropOverlay?.classList.remove('hidden');
  });
  dropZone?.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth <= 0) dropOverlay?.classList.add('hidden');
  });
  dropZone?.addEventListener('drop', async event => {
    event.preventDefault();
    dragDepth = 0;
    dropOverlay?.classList.add('hidden');
    if (fileBrowserState.auth?.readOnly || fileBrowserState.uploadingFiles) return;
    const entries = await collectDataTransferEntries(event.dataTransfer);
    if (entries.length) uploadFileEntries(entries);
  });

  $('file-browser-new-file-btn')?.addEventListener('click', () => {
    createNewFile();
  });

  $('file-browser-copy-file-btn')?.addEventListener('click', () => {
    copyCurrentFile();
  });

  $('file-browser-batch-compress-btn')?.addEventListener('click', () => {
    compressBrowserPaths([...fileBrowserState.selectedPaths]);
  });

  $('file-browser-batch-download-btn')?.addEventListener('click', async () => {
    await downloadBrowserFiles([...fileBrowserState.selectedPaths]);
  });

  $('file-browser-batch-clear-btn')?.addEventListener('click', () => {
    clearFileSelection();
  });

  $('file-browser-rename-btn')?.addEventListener('click', () => {
    renameCurrentTarget();
  });

  $('file-browser-delete-btn')?.addEventListener('click', () => {
    deleteCurrentTarget();
  });

  // ===== 属性面板：读取节点详情，支持 chmod 保存 =====
  const propertiesState = { path: '' };

  $('file-browser-properties-btn')?.addEventListener('click', async () => {
    // 选择来源兼容两条通道：单击选中（selectedFile/当前目录）与批量勾选（selectedPaths 取第一项）
    let target = getCurrentTarget();
    if (!target?.path && fileBrowserState.selectedPaths?.size) {
      const firstPath = [...fileBrowserState.selectedPaths][0];
      if (firstPath) {
        const row = document.querySelector(`[data-file-row-path="${CSS.escape(firstPath)}"]`);
        target = {
          path: firstPath,
          name: row?.querySelector('.file-browser-file-name-cell strong')?.textContent?.trim() || firstPath,
          type: row?.dataset.fileRowType || 'file',
        };
      }
    }
    if (!target?.path) {
      setBanner('请先选择要查看的文件或目录。', 'warning');
      return;
    }
    propertiesState.path = target.path;
    try {
      const data = await fetchJson(`/api/file-browser/node?path=${encodeURIComponent(target.path)}`);
      const node = data?.node || {};
      propertiesState.path = node.path || target.path;
      $('file-properties-title').textContent = `属性：${node.name || target.path}`;
      $('file-properties-path').textContent = node.path || '-';
      $('file-properties-type').textContent = node.type === 'directory' ? '目录' : node.type === 'file' ? '文件' : (node.type || '-');
      $('file-properties-size').textContent = node.type === 'directory' ? '目录' : formatBytes(Number(node.size || 0));
      $('file-properties-mtime').textContent = node.mtimeMs ? new Date(Number(node.mtimeMs)).toLocaleString('zh-CN') : '-';
      $('file-properties-owner').textContent = `${node.owner || '-'} / ${node.group || '-'}`;
      $('file-properties-mode-input').value = node.modeOctal || node.permission || '';
      $('file-properties-error').classList.add('hidden');
      $('file-properties-mask').classList.remove('hidden');
    } catch (error) {
      setBanner(error.message || '读取属性失败', 'error');
    }
  });

  $('file-properties-cancel-btn')?.addEventListener('click', () => {
    $('file-properties-mask').classList.add('hidden');
  });
  $('file-properties-close-btn')?.addEventListener('click', () => {
    $('file-properties-mask').classList.add('hidden');
  });
  $('file-properties-mask')?.addEventListener('click', event => {
    if (event.target.id === 'file-properties-mask') $('file-properties-mask').classList.add('hidden');
  });

  $('file-properties-save-btn')?.addEventListener('click', async () => {
    const mode = String($('file-properties-mode-input').value || '').trim();
    const errorBox = $('file-properties-error');
    errorBox.classList.add('hidden');
    try {
      await fetchJson('/api/file-browser/chmod', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: propertiesState.path, mode }),
      });
      $('file-properties-mask').classList.add('hidden');
      setBanner(`权限已更新为 ${mode}。`, 'success');
      loadDirectory().catch(() => {});
    } catch (error) {
      errorBox.textContent = error.message || '权限保存失败';
      errorBox.classList.remove('hidden');
    }
  });

  $('file-browser-open-btn')?.addEventListener('click', () => {
    openPath();
  });

  $('file-browser-open-input')?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      openPath();
    }
  });

  $('file-browser-project-search-input')?.addEventListener('input', event => {
    fileBrowserState.projectSearch.query = String(event.target.value || '').trim();
    updateActionButtons();
  });

  $('file-browser-project-search-input')?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      runProjectSearch(event.target.value || '');
    }
  });

  $('file-browser-project-search-btn')?.addEventListener('click', () => {
    runProjectSearch(fileBrowserState.searchKeyword || '');
  });

  $('file-browser-page-size-select')?.addEventListener('change', event => {
    const value = Number(event.target.value || 100);
    fileBrowserState.directoryPageSize = Number.isFinite(value) ? Math.max(1, value) : 100;
    fileBrowserState.directoryPage = 1;
    renderDirectoryTable();
    updateFileStats();
  });

  $('file-browser-prev-page-btn')?.addEventListener('click', () => {
    fileBrowserState.directoryPage = Math.max(1, Number(fileBrowserState.directoryPage || 1) - 1);
    renderDirectoryTable();
  });

  $('file-browser-next-page-btn')?.addEventListener('click', () => {
    fileBrowserState.directoryPage = Math.max(1, Number(fileBrowserState.directoryPage || 1) + 1);
    renderDirectoryTable();
  });

  $('file-browser-project-search-case-btn')?.addEventListener('click', () => {
    fileBrowserState.projectSearch.caseSensitive = !fileBrowserState.projectSearch.caseSensitive;
    updateActionButtons();
    renderProjectSearchPanel();
    if (String(fileBrowserState.projectSearch.query || '').trim() && fileBrowserState.projectSearch.searched) {
      runProjectSearch(fileBrowserState.projectSearch.query);
    }
  });

  $('file-browser-project-search-clear-btn')?.addEventListener('click', () => {
    clearProjectSearch();
  });

  $('file-browser-project-search-results')?.addEventListener('click', async event => {
    const button = event.target.closest('[data-project-search-result-index]');
    if (!button) {
      return;
    }
    const index = Number(button.dataset.projectSearchResultIndex || -1);
    const result = fileBrowserState.projectSearch.results[index];
    await openProjectSearchResult(result);
  });

  $('file-browser-root-btn')?.addEventListener('click', async () => {
    if (!await confirmDiscardIfNeeded()) return;
    await loadDirectory('');
  });

  // 系统根目录：跳到文件系统根（Linux 的 /、Windows 的当前盘根）
  $('file-browser-fsroot-btn')?.addEventListener('click', async () => {
    if (!await confirmDiscardIfNeeded()) return;
    await loadDirectory('/');
  });

  $('file-browser-reload-btn')?.addEventListener('click', async () => {
    if (!fileBrowserState.selectedFile?.path) return;
    if (!await confirmDiscardIfNeeded()) return;
    await loadFile(fileBrowserState.selectedFile.path);
  });

  $('file-browser-save-btn')?.addEventListener('click', () => {
    saveCurrentFile();
  });

  $('file-browser-inline-save-btn')?.addEventListener('click', () => {
    saveCurrentFile();
  });

  $('file-browser-inline-reload-btn')?.addEventListener('click', async () => {
    if (!fileBrowserState.selectedFile?.path) return;
    if (!await confirmDiscardIfNeeded()) return;
    await loadFile(fileBrowserState.selectedFile.path);
  });

  $('file-browser-editor-close-btn')?.addEventListener('click', () => {
    closeEditorOverlay();
  });

  $('file-browser-editor-maximize-btn')?.addEventListener('click', () => {
    fileBrowserState.editorWindowMaximized = !fileBrowserState.editorWindowMaximized;
    updateEditorShellVisibility();
  });

  $('file-browser-copy-path-btn')?.addEventListener('click', async () => {
    if (!fileBrowserState.selectedFile?.path) return;
    try {
      const copied = await copyText(fileBrowserState.selectedFile.path);
      setBanner(
        copied ? `已复制路径：${fileBrowserState.selectedFile.path}` : '复制路径失败',
        copied ? 'success' : 'error',
      );
    } catch (error) {
      setBanner(error.message || '复制路径失败', 'error');
    }
  });

  $('file-browser-find-btn')?.addEventListener('click', () => {
    openEditorSearchPanel({ replace: false });
  });

  $('file-browser-replace-btn')?.addEventListener('click', () => {
    openEditorSearchPanel({ replace: true });
  });

  $('file-browser-find-close-btn')?.addEventListener('click', () => {
    closeEditorSearchPanel();
  });

  $('file-browser-find-input')?.addEventListener('input', () => {
    refreshEditorSearchState();
    renderEditorSearchPanel();
  });

  $('file-browser-find-input')?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      navigateEditorSearch(event.shiftKey ? -1 : 1);
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeEditorSearchPanel();
    }
  });

  $('file-browser-replace-input')?.addEventListener('input', () => {
    updateEditorSearchStateFromInputs();
    renderEditorSearchPanel();
  });

  $('file-browser-replace-input')?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      replaceCurrentEditorSearchMatch();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeEditorSearchPanel();
    }
  });

  $('file-browser-find-prev-btn')?.addEventListener('click', () => {
    navigateEditorSearch(-1);
  });

  $('file-browser-find-next-btn')?.addEventListener('click', () => {
    navigateEditorSearch(1);
  });

  $('file-browser-find-case-btn')?.addEventListener('click', () => {
    fileBrowserState.editorSearch.caseSensitive = !fileBrowserState.editorSearch.caseSensitive;
    refreshEditorSearchState();
    renderEditorSearchPanel();
  });

  $('file-browser-replace-one-btn')?.addEventListener('click', () => {
    replaceCurrentEditorSearchMatch();
  });

  $('file-browser-replace-all-btn')?.addEventListener('click', () => {
    replaceAllEditorSearchMatches();
  });

  $('file-browser-tab-list')?.addEventListener('click', async event => {
    const closeButton = event.target.closest('[data-tab-close-path]');
    if (closeButton) {
      event.preventDefault();
      event.stopPropagation();
      await closeOpenTabByPath(closeButton.dataset.tabClosePath || '');
      return;
    }

    const openButton = event.target.closest('[data-tab-open-path]');
    if (!openButton) {
      return;
    }
    event.preventDefault();
    await switchOpenTab(openButton.dataset.tabOpenPath || '');
  });

  $('file-browser-copy-current-file-btn')?.addEventListener('click', () => {
    copyCurrentFile();
  });

  $('file-browser-editor-theme-btn')?.addEventListener('click', event => {
    event.stopPropagation();
    closeEditorMenu();
    toggleEditorTheme();
  });

  $('file-browser-editor-language-btn')?.addEventListener('click', event => {
    event.stopPropagation();
    if (fileBrowserState.editorMenuFor === 'language') {
      closeEditorMenu();
      fileBrowserState.editorMenuFor = '';
      return;
    }
    fileBrowserState.editorMenuFor = 'language';
    showEditorLanguageMenu(event.currentTarget);
  });

  $('file-browser-editor-eol-btn')?.addEventListener('click', () => {
    toggleEditorEol();
  });

  $('file-browser-editor-settings-btn')?.addEventListener('click', event => {
    event.stopPropagation();
    if (fileBrowserState.editorMenuFor === 'settings') {
      closeEditorMenu();
      fileBrowserState.editorMenuFor = '';
      return;
    }
    fileBrowserState.editorMenuFor = 'settings';
    showEditorSettingsMenu(event.currentTarget);
  });

  $('file-browser-editor-menu')?.addEventListener('click', event => {
    const item = event.target.closest('[data-editor-menu-index]');
    if (!item) return;
    const action = (fileBrowserState.editorMenuActions || [])[Number(item.dataset.editorMenuIndex || -1)];
    closeEditorMenu();
    fileBrowserState.editorMenuFor = '';
    if (typeof action === 'function') action();
  });

  $('file-browser-open-file-list')?.addEventListener('click', async event => {
    const openButton = event.target.closest('[data-tab-open-path]');
    if (!openButton) {
      return;
    }
    event.preventDefault();
    await switchOpenTab(openButton.dataset.tabOpenPath || '');
  });

  $('file-browser-sidebar-resizer')?.addEventListener('pointerdown', event => {
    event.preventDefault();
    beginSidebarResize(event.clientX);
  });

  $('file-browser-sidebar-resizer')?.addEventListener('dblclick', () => {
    setSidebarWidth(340);
  });

  $('file-browser-sidebar-resizer')?.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSidebarWidth(fileBrowserState.sidebarWidth - (event.shiftKey ? 36 : 18));
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSidebarWidth(fileBrowserState.sidebarWidth + (event.shiftKey ? 36 : 18));
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setSidebarWidth(getSidebarWidthLimits().min);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setSidebarWidth(getSidebarWidthLimits().max);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      setSidebarWidth(340);
    }
  });

  document.querySelectorAll('[data-view-mode]').forEach(button => {
    button.addEventListener('click', () => {
      setViewMode(button.dataset.viewMode || 'edit');
    });
  });

  $('file-browser-editor')?.addEventListener('input', () => {
    updateFileStats();
    renderTargetSummary();
    updateDirtyIndicator();
    renderEditorStatusbar();
    renderEditorLineGutter();
    updateActionButtons();
    schedulePreviewRefresh();
  });

  $('file-browser-editor')?.addEventListener('scroll', event => {
    const gutter = $('file-browser-editor-line-gutter');
    if (gutter) {
      gutter.scrollTop = event.target.scrollTop;
    }
  });

  $('file-browser-editor')?.addEventListener('select', () => {
    if (!fileBrowserState.editorSearch.visible) {
      return;
    }
    refreshEditorSearchState();
    renderEditorSearchPanel();
  });

  $('file-browser-search-input')?.addEventListener('input', event => {
    fileBrowserState.searchKeyword = String(event.target.value || '').trim();
    fileBrowserState.directoryPage = 1;
    renderDirectoryTable();
    scheduleFileTreeFilterRender();
  });

  $('file-browser-search-clear-btn')?.addEventListener('click', () => {
    fileBrowserState.searchKeyword = '';
    if ($('file-browser-search-input')) {
      $('file-browser-search-input').value = '';
    }
    fileBrowserState.directoryPage = 1;
    renderDirectoryTable();
    scheduleFileTreeFilterRender.cancel?.();
    renderTree();
    updateActionButtons();
  });

  document.querySelectorAll('[data-tree-filter]').forEach(button => {
    button.addEventListener('click', () => {
      fileBrowserState.treeFilter = button.dataset.treeFilter || 'all';
      scheduleFileTreeFilterRender.cancel?.();
      renderTree();
      updateActionButtons();
    });
  });

  $('file-browser-expand-path-btn')?.addEventListener('click', () => {
    expandCurrentTreePath();
  });

  $('file-browser-collapse-tree-btn')?.addEventListener('click', () => {
    collapseTreeToActivePath();
  });

  $('file-browser-breadcrumbs')?.addEventListener('click', async event => {
    const button = event.target.closest('[data-open-dir]');
    if (!button) return;
    closeContextMenu();
    if (!await confirmDiscardIfNeeded()) return;
    await loadDirectory(button.dataset.openDir || '', { clearSelection: true });
  });

  $('file-browser-entry-list')?.addEventListener('click', async event => {
    closeContextMenu();
    const toggleButton = event.target.closest('[data-tree-toggle-path]');
    if (toggleButton) {
      event.preventDefault();
      event.stopPropagation();
      const pathValue = normalizeRelativePath(toggleButton.dataset.treeTogglePath || '');
      const shouldExpand = !isTreeDirectoryExpanded(pathValue);
      setTreeDirectoryExpanded(pathValue, shouldExpand);
      if (shouldExpand) {
        try {
          await hydrateTreeDirectory(pathValue);
        } catch (error) {
          setBanner(error.message || '目录展开失败', 'error');
        }
      }
      renderTree();
      return;
    }

    const button = event.target.closest('[data-tree-open-path]');
    if (!button) return;
    const pathValue = normalizeRelativePath(button.dataset.treeOpenPath || '');
    const entryType = button.dataset.treeEntryType || 'file';
    if (!await confirmDiscardIfNeeded()) return;

    if (entryType === 'directory') {
      await loadDirectory(pathValue, { clearSelection: true });
      return;
    }
    await loadFile(pathValue);
  });

  $('file-browser-entry-list')?.addEventListener('contextmenu', event => {
    const button = event.target.closest('[data-tree-open-path]');
    if (!button) {
      closeContextMenu();
      return;
    }
    event.preventDefault();
    const target = createTreeTarget(
      button.dataset.treeOpenPath || '',
      button.dataset.treeEntryType || 'file',
    );
    openContextMenu(target, { x: event.clientX, y: event.clientY });
  });

  $('file-browser-directory-table')?.addEventListener('click', async event => {
    const check = event.target.closest('[data-file-check-path]');
    if (check) {
      event.preventDefault();
      event.stopPropagation();
      toggleFileSelection(check.dataset.fileCheckPath || '');
      // 原位更新样式（不整表重渲染，避免滚动位置跳动）
      const selected = fileBrowserState.selectedPaths.has(normalizeRelativePath(check.dataset.fileCheckPath || ''));
      check.classList.toggle('is-checked', selected);
      check.setAttribute('aria-checked', selected ? 'true' : 'false');
      const row = check.closest('.file-browser-file-row');
      if (row) row.classList.toggle('is-selected', selected);
      const headCheck = document.querySelector('[data-file-check-all]');
      if (headCheck) {
        const pageChecks = [...document.querySelectorAll('[data-file-check-path]')];
        const allChecked = pageChecks.length > 0 && pageChecks.every(item => item.classList.contains('is-checked'));
        headCheck.classList.toggle('is-checked', allChecked);
      }
      return;
    }
    const checkAll = event.target.closest('[data-file-check-all]');
    if (checkAll) {
      event.preventDefault();
      event.stopPropagation();
      togglePageSelection();
      return;
    }
    const action = event.target.closest('[data-file-row-action]');
    const button = event.target.closest('[data-file-row-path]');
    if (!button) return;
    const pathValue = normalizeRelativePath(button.dataset.fileRowPath || '');
    const entryType = button.dataset.fileRowType || 'file';
    if (action?.dataset.fileRowAction === 'copy') {
      event.preventDefault();
      event.stopPropagation();
      await copyCurrentFile(createTreeTarget(pathValue, entryType));
      return;
    }
    if (action?.dataset.fileRowAction === 'more') {
      event.preventDefault();
      event.stopPropagation();
      const rect = action.getBoundingClientRect();
      const target = createTreeTarget(pathValue, entryType);
      openContextMenu(target, { x: rect.left, y: rect.bottom + 6 });
      return;
    }
    if (!await confirmDiscardIfNeeded()) return;

    if (entryType === 'directory') {
      await loadDirectory(pathValue, { clearSelection: true });
      return;
    }
    await loadFile(pathValue);
  });

  $('file-browser-directory-table')?.addEventListener('contextmenu', event => {
    const button = event.target.closest('[data-file-row-path]');
    if (!button) return;
    event.preventDefault();
    const target = createTreeTarget(
      button.dataset.fileRowPath || '',
      button.dataset.fileRowType || 'file',
    );
    openContextMenu(target, { x: event.clientX, y: event.clientY });
  });

  $('file-browser-context-menu')?.addEventListener('click', async event => {
    const actionButton = event.target.closest('[data-context-action]');
    if (!actionButton || actionButton.disabled) return;
    const target = fileBrowserState.contextMenu.target;
    const action = actionButton.dataset.contextAction || '';
    const baseDir = actionButton.dataset.contextBaseDir || '';
    closeContextMenu();
    await handleContextMenuAction(action, target, baseDir);
  });

  document.addEventListener('click', event => {
    const menu = $('file-browser-context-menu');
    if (!menu || menu.classList.contains('hidden')) {
      // 编辑器下拉菜单：点击菜单外任意处关闭
      if (!event.target.closest('#file-browser-editor-menu') && !event.target.closest('#file-browser-editor-language-btn') && !event.target.closest('#file-browser-editor-settings-btn')) {
        closeEditorMenu();
        fileBrowserState.editorMenuFor = '';
      }
      return;
    }
    if (event.target.closest('#file-browser-context-menu')) {
      return;
    }
    closeContextMenu();
  });

  document.addEventListener('contextmenu', event => {
    if (
      !event.target.closest('#file-browser-entry-list')
      && !event.target.closest('#file-browser-directory-table')
      && !event.target.closest('#file-browser-context-menu')
    ) {
      closeContextMenu();
    }
  });

  window.addEventListener('scroll', () => {
    closeContextMenu();
  }, true);

  window.addEventListener('resize', () => {
    closeContextMenu();
    applySidebarWidth();
  });

  window.addEventListener('pointermove', event => {
    updateSidebarResize(event.clientX);
  });

  window.addEventListener('pointerup', () => {
    if (!fileBrowserState.sidebarResizeActive) {
      return;
    }
    persistSidebarWidth();
    stopSidebarResize();
  });

  window.addEventListener('pointercancel', () => {
    if (!fileBrowserState.sidebarResizeActive) {
      return;
    }
    persistSidebarWidth();
    stopSidebarResize();
  });

  window.addEventListener('beforeunload', event => {
    if (!isDirty()) return;
    event.preventDefault();
    event.returnValue = '';
  });

  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('file-browser-modal-mask')?.classList.contains('hidden')) {
      event.preventDefault();
      closeModal(false);
      return;
    }
    if (event.key === 'Escape' && !$('file-browser-find-panel')?.classList.contains('hidden')) {
      event.preventDefault();
      closeEditorSearchPanel();
      return;
    }
    if (event.key === 'Escape' && !$('file-browser-editor-menu')?.classList.contains('hidden')) {
      event.preventDefault();
      closeEditorMenu();
      fileBrowserState.editorMenuFor = '';
      return;
    }
    if (event.key === 'Escape' && !$('file-browser-context-menu')?.classList.contains('hidden')) {
      event.preventDefault();
      closeContextMenu();
      return;
    }
    if (event.key === 'Escape' && fileBrowserState.selectedFile?.path) {
      event.preventDefault();
      closeEditorOverlay();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      $('file-browser-search-input')?.focus();
      $('file-browser-search-input')?.select();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      openEditorSearchPanel({ replace: false });
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'h') {
      event.preventDefault();
      openEditorSearchPanel({ replace: true });
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!$('file-browser-inline-save-btn')?.disabled) {
        saveCurrentFile();
      }
    }
  });
}

async function initFileBrowser() {
  bindEvents();
  restoreEditorPreferences();
  fileBrowserState.sidebarWidth = readPersistedSidebarWidth();
  applySidebarWidth();
  try {
    fileBrowserState.auth = window.CrystelfAuth?.status || await window.CrystelfAuth?.fetchAuthStatus?.();
  } catch (error) {
    setAuthBanner(error.message || '登录状态获取失败', 'error');
  }
  applyAuthState();
  renderViewMode();
  renderPreview();
  resetTreeState('');
  const initialOpenPath = getInitialOpenPathFromUrl();
  if (initialOpenPath) {
    if ($('file-browser-open-input')) {
      $('file-browser-open-input').value = initialOpenPath;
    }
    await openPath(initialOpenPath, { skipConfirm: true });
    // URL 里的路径可能已失效（例如文件被删/改名）：openPath 失败会留下常驻错误横幅。
    // 判断依据用「横幅是否有文本」而不是 class：class 由 setBanner 异步写入，
    // 而 openPath 的成功分支都会 setBanner('') / setBanner('文件已打开。')，只有失败才留错误文案。
    const banner = $('file-browser-editor-status');
    const bannerText = (banner?.textContent || '').trim();
    if (bannerText && bannerText !== '文件已打开。') {
      setBanner('');
      await loadDirectory('');
      // 清 URL 参数放到最后：初始化期间 replaceState 会打断进行中的导航
      clearInitialOpenPathFromUrl();
    }
  } else {
    await loadDirectory('');
  }
  renderSelectedFile();
}

document.addEventListener('DOMContentLoaded', () => {
  initFileBrowser();
});
