// 设置页信息密度的配套脚本：给被裁剪的说明补 title（完整文案），悬停即可看到。
// 与 settings-density.css 的 line-clamp 配套；不改动任何文案内容。
(function () {
  const SELECTORS = [
    '.console-settings-item .setting-help',
    '.plugin-settings-page .plugin-settings-field-card .setting-help',
  ];

  function apply(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    scope.querySelectorAll(SELECTORS.join(',')).forEach((el) => {
      if (el.dataset.helpTitle === '1') return;
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) el.title = text;
      el.dataset.helpTitle = '1';
    });
    // 单行文案文本框按内容自适应高度：内容一行就 38px，多行自动长高，不出现内部滚动条
    scope.querySelectorAll('.console-settings-item-control textarea').forEach((textarea) => {
      if (textarea.dataset.autoHeight === '1') return;
      textarea.dataset.autoHeight = '1';
      const resize = () => {
        // 必须先压到 0 再量：'auto' 不会让 textarea 收缩，scrollHeight 仍是旧内容高度，
        // 清空内容后高度就缩不回去
        textarea.style.height = '0px';
        // 空内容时 scrollHeight 仍会返回一行的值（placeholder 占位），直接回落到最小高度
        const contentHeight = textarea.value ? textarea.scrollHeight + 2 : 38;
        // border-box 下 scrollHeight 已含内边距；+2 留出边框，避免内容被裁
        textarea.style.height = `${Math.max(38, contentHeight)}px`;
      };
      textarea.addEventListener('input', resize);
      resize();
    });
  }

  apply(document);

  // 设置页会重绘字段列表：防抖后补一次，避免每次 DOM 变动都全量查询
  let timer = 0;
  new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => apply(document), 300);
  }).observe(document.body, { childList: true, subtree: true });
})();
