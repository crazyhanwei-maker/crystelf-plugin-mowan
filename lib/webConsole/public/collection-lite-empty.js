// 好感度 / 用户画像中心空态文案友好化（不改共享 collection-center.js；复用页面自带 #clear-filters-btn）
(() => {
  const mode = document.body?.dataset?.collectionPage || '';
  if (mode !== 'affinity' && mode !== 'profiles') return;

  const noDataDetail = mode === 'affinity'
    ? '还没有好感记录。群成员与机器人互动后会自动累计，并显示在这里。'
    : '还没有用户画像。成员与机器人多聊几句、触发画像生成后会自动汇总在这里。';

  function getInputs() {
    return ['collection-search', 'collection-filter-a', 'collection-filter-b']
      .map(id => document.getElementById(id))
      .filter(Boolean);
  }

  function hasActiveFilter() {
    return getInputs().some(input => String(input.value || '').trim() !== '');
  }

  let applying = false;
  function syncEmptyState() {
    if (applying) return;
    const list = document.getElementById('collection-list');
    if (!list) return;
    const realItems = list.querySelectorAll('.affinity-list-item, .profile-list-item');
    if (realItems.length > 0) return;

    const emptyBox = list.querySelector('.web-console-state') || list.querySelector('.list-item');
    if (!emptyBox) return;
    if (String(emptyBox.textContent || '').includes('加载中')) return;

    applying = true;
    try {
      const filtered = hasActiveFilter();
      if (!filtered) {
        const detailEl = emptyBox.querySelector('.web-console-state-detail, .setting-help');
        if (detailEl && detailEl.textContent !== noDataDetail) {
          detailEl.textContent = noDataDetail;
        }
        emptyBox.querySelectorAll('.collection-lite-clear-btn').forEach(btn => btn.remove());
      } else {
        if (!emptyBox.querySelector('.collection-lite-clear-btn')) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'mini-btn collection-lite-clear-btn';
          btn.textContent = '清空筛选条件';
          btn.addEventListener('click', event => {
            event.preventDefault();
            document.getElementById('clear-filters-btn')?.click();
          });
          const host = emptyBox.querySelector('.web-console-state-content') || emptyBox;
          host.appendChild(btn);
        }
      }
    } finally {
      applying = false;
    }
  }

  function boot() {
    const list = document.getElementById('collection-list');
    if (!list) return;
    const observer = new MutationObserver(() => syncEmptyState());
    observer.observe(list, { childList: true, subtree: true, characterData: true });
    getInputs().forEach(input => input.addEventListener('input', () => setTimeout(syncEmptyState, 300)));
    syncEmptyState();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
