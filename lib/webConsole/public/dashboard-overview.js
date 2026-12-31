const MEME_DELIVERY_CARD_ID = 'meme-delivery-overview-card';

// 运维监控横幅：聚合看门狗（botAdapterWatchdogStatusCache 来自 dashboard-health.js）渲染在 dashboard-strip 前
function formatOpsWatchdogDuration(ms = 0) {
  const totalMinutes = Math.max(0, Math.round(Number(ms || 0) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

function renderOpsMonitorBanner() {
  const box = document.getElementById('ops-monitor-banner');
  if (!box) return;
  const wd = typeof botWatchdogStatusCache !== 'undefined' ? botWatchdogStatusCache : null;
  if (!wd) return;
  const enabled = wd.enabled !== false;
  const offline = wd.offline === true;
  const onlineCount = Number(wd.onlineCount || 0);
  const onlineIds = Array.isArray(wd.onlineIds) ? wd.onlineIds.map(id => String(id || '').trim()).filter(Boolean) : [];
  const events = Array.isArray(wd.events) ? wd.events : [];
  const recentEvents = events.slice(-3);
  const emailOn = wd.emailConfigured === true;
  const accounts = onlineIds.length > 0
    ? `${onlineIds.slice(0, 3).join('、')}${onlineIds.length > 3 ? ' 等' : ''}`
    : '';
  const items = [
    `<div class="ops-monitor-item ${offline || onlineCount === 0 ? 'tone-error' : 'tone-success'}">
      <span class="ops-monitor-label">QQ 适配器</span>
      <span class="ops-monitor-value">${offline ? `掉线中（已 ${formatOpsWatchdogDuration(wd.offlineDurationMs)}）` : onlineCount > 0 ? `在线 ${onlineCount} 个${accounts ? `：${accounts}` : ''}` : '未连接'}</span>
    </div>`,
    `<div class="ops-monitor-item ${enabled ? (offline ? 'tone-error' : 'tone-success') : 'tone-warn'}">
      <span class="ops-monitor-label">看门狗</span>
      <span class="ops-monitor-value">${enabled ? (offline ? '掉线告警中' : '运行中') : '未启用'}</span>
    </div>`,
    `<div class="ops-monitor-item tone-neutral">
      <span class="ops-monitor-label">邮件告警</span>
      <span class="ops-monitor-value">${emailOn ? '已配置' : '未配置'}</span>
    </div>`,
  ];
  if (enabled) {
    items.push(`<div class="ops-monitor-item ${recentEvents.length > 0 ? 'tone-warn' : 'tone-success'}">
      <span class="ops-monitor-label">近 24h 连接事件</span>
      <span class="ops-monitor-value">${recentEvents.length > 0
        ? recentEvents.map(ev => `${ev.type === 'offline' ? '掉线' : '恢复'}`).join(' → ') || '无'
        : '无'}</span>
    </div>`);
  }
  box.innerHTML = items.join('');
}

function getMemeDeliverySourceLabel(source) {
  const value = String(source || '').trim().toLowerCase();
  if (value.startsWith('remote')) return '远程图';
  if (value.startsWith('local')) return '本地图';
  return '未命中';
}

function buildMemeDeliveryOverviewCard(result = null) {
  if (!result) {
    return {
      id: MEME_DELIVERY_CARD_ID,
      label: '表情 API 图链路',
      valueText: '检测中',
      valueClass: 'overview-card-value-text',
      metaHtml: [
        '<div class="detail-tags"><span class="detail-tag tone-neutral">等待检测</span></div>',
        '<div class="overview-card-meta-note">首页会异步检查远程表情 API、本地兜底目录，以及最终实际会走的发送路径。</div>',
      ].join(''),
      tag: '表情',
      size: 12,
      tone: 'accent',
      action: '<a class="link-btn" href="/api-settings.html">打开接口设置中心</a>',
    };
  }

  if (result.__error) {
    return {
      id: MEME_DELIVERY_CARD_ID,
      label: '表情 API 图链路',
      valueText: '检测失败',
      valueClass: 'overview-card-value-text',
      metaHtml: [
        '<div class="detail-tags"><span class="detail-tag tone-error">接口异常</span></div>',
        `<div class="overview-card-meta-note">读取检测接口失败: ${escapeHtml(result.__error)}</div>`,
      ].join(''),
      tag: '异常',
      size: 12,
      tone: 'error',
      action: '<a class="link-btn" href="/api-settings.html">打开接口设置中心</a>',
    };
  }

  const remoteConfigured = result.remote?.configured === true;
  const remoteUsable = result.remoteUsable === true;
  const localEnabled = result.local?.enabled !== false;
  const localUsable = result.localUsable === true;
  const preferLocal = result.local?.preferLocal === true;
  const finalSourceLabel = getMemeDeliverySourceLabel(result.final?.source);

  let valueText = '不可用';
  let tag = '异常';
  let tone = 'error';
  const chips = [];

  if (remoteUsable && String(result.final?.source || '').startsWith('remote')) {
    valueText = '远程可用';
    tag = '远程';
    tone = 'success';
    chips.push(`<span class="detail-tag tone-success">远程 ${formatNumber(result.remote?.latencyMs || 0)} ms</span>`);
  } else if (remoteUsable && localUsable && preferLocal) {
    valueText = '本地优先';
    tag = '配置';
    tone = 'accent';
    chips.push('<span class="detail-tag tone-neutral">远程可用</span>');
    chips.push('<span class="detail-tag">当前优先本地</span>');
  } else if (!remoteUsable && localUsable) {
    valueText = remoteConfigured ? '本地兜底' : '仅本地';
    tag = '本地';
    tone = 'accent';
    chips.push(`<span class="detail-tag tone-neutral">${remoteConfigured ? '远程不可用' : '未配置远程'}</span>`);
    chips.push('<span class="detail-tag tone-success">本地可用</span>');
  } else if (remoteUsable) {
    valueText = '远程可用';
    tag = '远程';
    tone = 'success';
    chips.push(`<span class="detail-tag tone-success">远程 ${formatNumber(result.remote?.latencyMs || 0)} ms</span>`);
  } else {
    chips.push(`<span class="detail-tag ${remoteConfigured ? 'tone-error' : 'tone-neutral'}">${remoteConfigured ? '远程不可用' : '未配置远程'}</span>`);
    chips.push(`<span class="detail-tag ${localEnabled ? 'tone-error' : ''}">${localEnabled ? '本地未命中' : '本地已关闭'}</span>`);
  }

  chips.push(`<span class="detail-tag">最终 ${escapeHtml(finalSourceLabel)}</span>`);

  const remoteSummary = !remoteConfigured
    ? '远程: 未配置'
    : remoteUsable
      ? `远程: HTTP ${result.remote?.httpStatus || 200} / ${result.remote?.contentType || 'image/*'} / ${formatNumber(result.remote?.latencyMs || 0)} ms`
      : `远程: ${result.remote?.error || '未通过可用性检测'}`;
  const localSummary = !localEnabled
    ? '本地: 已关闭'
    : localUsable
      ? `本地: 已命中 ${result.local?.candidateEmotion || result.final?.emotion || result.requestedEmotion || 'default'}`
      : '本地: 未找到匹配图片';
  const identitySummary = `角色: ${result.character || '暂无'} / 情绪: ${result.requestedEmotion || 'default'} / 最终: ${finalSourceLabel}`;
  const detailSummary = `结论: ${result.detail || result.error || '暂无检测详情'}`;

  return {
    id: MEME_DELIVERY_CARD_ID,
    label: '表情 API 图链路',
    valueText,
    valueClass: 'overview-card-value-text',
    metaHtml: [
      `<div class="detail-tags">${chips.join('')}</div>`,
      `<div class="overview-card-meta">${escapeHtml(identitySummary)}</div>`,
      `<div class="overview-card-meta-note">${escapeHtml(remoteSummary)}<br>${escapeHtml(localSummary)}<br>${escapeHtml(detailSummary)}</div>`,
    ].join(''),
    tag,
    size: 12,
    tone,
    action: '<a class="link-btn" href="/api-settings.html">打开接口设置中心</a>',
  };
}

function renderOverviewCard(item) {
  const valueContent = item.valueText === undefined ? formatNumber(item.value) : escapeHtml(item.valueText);
  const metaContent = item.metaHtml || escapeHtml(item.meta || '');
  const idAttr = item.id ? ` id="${escapeHtml(item.id)}"` : '';
  const richClass = item.metaHtml ? ' overview-card-rich' : '';
  // meta 描述进悬停提示：卡片上省一行高度，信息不丢
  const titleAttr = item.meta ? ` title="${escapeHtml(`${item.label}：${item.meta}`)}"` : '';
  return `
    <div${idAttr}${titleAttr} class="card overview-card${richClass} overview-card-span-${item.size} ${item.tone ? `overview-card-${item.tone}` : ''}">
      <div class="overview-card-head">
        <h3>${escapeHtml(item.label)}</h3>
        <span class="overview-card-tag">${escapeHtml(item.tag)}</span>
      </div>
      <div class="value ${item.valueClass || ''}">${valueContent}</div>
      <div class="overview-card-meta-wrap">${metaContent}</div>
      ${item.action ? `<div class="overview-card-action">${item.action}</div>` : ''}
    </div>
  `;
}

function renderMemeDeliveryOverviewCard(result = null) {
  const container = document.getElementById('overview-cards');
  if (!container) return;
  const html = renderOverviewCard(buildMemeDeliveryOverviewCard(result));
  const existingCard = document.getElementById(MEME_DELIVERY_CARD_ID);
  if (existingCard) {
    existingCard.outerHTML = html;
    return;
  }
  container.insertAdjacentHTML('beforeend', html);
}

function buildConfigMigrationOverviewCard(report = null) {
  const changedFileCount = Number(report?.changedFileCount || 0);
  const changedCount = Number(report?.changedCount || 0);
  const migratedAt = report?.migratedAt ? formatTime(report.migratedAt) : '';
  const files = Array.isArray(report?.files) ? report.files : [];
  const hasRecord = Boolean(report?.migratedAt);
  const reasons = Array.from(new Set(files.flatMap(item => Array.isArray(item?.reasons) ? item.reasons : []))).filter(Boolean);
  const fileNames = files.map(item => item?.file).filter(Boolean).slice(0, 4);
  const metaLines = [
    hasRecord ? `最近迁移：${migratedAt}` : '暂无自动迁移记录',
    changedFileCount > 0 ? `涉及配置：${fileNames.join('、') || `${changedFileCount} 个文件`}` : '',
    reasons.length > 0 ? `原因：${reasons.join('、')}` : '',
  ].filter(Boolean);

  return {
    label: '配置迁移',
    valueText: hasRecord ? `${changedFileCount} 个文件` : '未发生',
    valueClass: 'overview-card-value-text',
    metaHtml: [
      `<div class="detail-tags"><span class="detail-tag ${changedCount > 0 ? 'tone-success' : 'tone-neutral'}">${changedCount > 0 ? `补齐 ${formatNumber(changedCount)} 项` : '配置稳定'}</span></div>`,
      `<div class="overview-card-meta-note">${escapeHtml(metaLines.join('\n') || '启动时没有发现需要迁移的配置。').replace(/\n/g, '<br>')}</div>`,
    ].join(''),
    tag: '配置',
    size: 4,
    tone: changedCount > 0 ? 'success' : 'accent',
    action: '<a class="link-btn" href="/plugin-settings.html">打开设置</a>',
  };
}

function getVersionCheckText(result = null) {
  if (!result) return '版本检查中';
  if (result.status === 'update_available' || result.updateAvailable === true) {
    return `发现新版本 ${escapeHtml(result.remoteCommitShort || '')}`;
  }
  if (result.status === 'local_ahead') {
    return '本地领先远端';
  }
  if (result.status === 'diverged') {
    return '本地与远端已分叉';
  }
  if (result.status === 'up_to_date') {
    return '已是最新';
  }
  if (result.status === 'check_failed' || result.success === false) {
    return '版本检查失败';
  }
  return '版本状态未知';
}

function getVersionCheckClass(result = null) {
  if (!result) return 'tone-neutral';
  if (result.status === 'update_available' || result.updateAvailable === true) return 'tone-warning';
  if (result.status === 'local_ahead') return 'tone-success';
  if (result.status === 'diverged') return 'tone-error';
  if (result.status === 'up_to_date') return 'tone-success';
  if (result.status === 'check_failed' || result.success === false) return 'tone-error';
  return 'tone-neutral';
}

function buildVersionCheckTitle(result = null) {
  if (!result) return '正在检查远端 origin 分支是否有新提交';
  const lines = [
    `检查时间：${formatTime(result.checkedAt || Date.now())}`,
    result.branch ? `分支：${result.branch}` : '',
    result.localCommitShort ? `本地：${result.localCommitShort}` : '',
    result.remoteCommitShort ? `远端：${result.remoteCommitShort}` : '',
    result.remoteUrl ? `来源：${result.remoteUrl}` : '',
    result.dirty ? '本地工作区有未提交改动' : '',
    result.error ? `错误：${result.error}` : '',
  ].filter(Boolean);
  return lines.join('\n') || '版本状态暂无详情';
}

function renderVersionCheck(result = null) {
  const target = document.getElementById('version-check-status');
  if (!target) return;
  const clickable = Boolean(result && (result.updateAvailable === true || result.status === 'update_available'));
  target.className = `version-check-status ${getVersionCheckClass(result)}${clickable ? ' is-clickable' : ''}`;
  target.textContent = getVersionCheckText(result);
  target.title = clickable
    ? `${buildVersionCheckTitle(result)}\n\n点击查看更新日志`
    : buildVersionCheckTitle(result);
  if (clickable) {
    target.onclick = () => {
      if (typeof maybeShowVersionUpdateModal === 'function') {
        maybeShowVersionUpdateModal(result, { force: true });
      }
    };
  } else {
    target.onclick = null;
  }
}

function renderAidataUsageSummary(usage = {}) {
  const requestCount = Number(usage.requestCount || 0);
  const successCount = Number(usage.successCount || 0);
  const errorCount = Number(usage.errorCount || 0);
  const totalTokens = Number(usage.totalTokens || 0);
  const successRate = requestCount > 0 ? (successCount / requestCount) * 100 : 0;
  const rateClass = successRate >= 95 ? 'is-success' : successRate >= 80 ? 'is-warn' : 'is-danger';
  const currencySymbol = usage.currencySymbol || '¥';
  const totalCost = Number(usage.totalCost || 0);
  const scenes = Object.entries(usage.byScene || {})
    .map(([scene, item]) => ({
      scene,
      label: formatSceneLabel(scene),
      requests: Number(item?.requests || 0),
      tokens: Number(item?.total_tokens || item?.totalTokens || 0),
    }))
    .sort((a, b) => b.requests - a.requests || b.tokens - a.tokens);
  const maxRequests = Math.max(1, ...scenes.map(item => item.requests));
  const sceneRows = scenes.map(item => `
    <div class="aidata-scene-row">
      <div class="aidata-scene-head">
        <span class="aidata-scene-name">${escapeHtml(item.label)}</span>
        <span class="aidata-scene-val">${formatNumber(item.requests)} 次 · ${formatNumber(item.tokens)} Tokens</span>
      </div>
      <div class="aidata-scene-bar"><span style="width:${Math.max(2, Math.round((item.requests / maxRequests) * 100))}%"></span></div>
    </div>`).join('');

  return `
    <div class="aidata-kpi-grid">
      <div class="aidata-kpi">
        <div class="aidata-kpi-label">今日请求</div>
        <div class="aidata-kpi-value">${formatNumber(requestCount)}</div>
        <div class="aidata-kpi-meta">成功 ${formatNumber(successCount)} · 失败 ${formatNumber(errorCount)}</div>
      </div>
      <div class="aidata-kpi">
        <div class="aidata-kpi-label">成功率</div>
        <div class="aidata-kpi-value ${rateClass}">${requestCount > 0 ? `${successRate.toFixed(1)}%` : '—'}</div>
        <div class="aidata-kpi-meta">${requestCount > 0 ? `失败 ${formatNumber(errorCount)} 次` : '今日暂无请求'}</div>
      </div>
      <div class="aidata-kpi">
        <div class="aidata-kpi-label">总 Tokens</div>
        <div class="aidata-kpi-value">${formatNumber(totalTokens)}</div>
        <div class="aidata-kpi-meta">${requestCount > 0 ? `均值 ${formatNumber(Math.round(totalTokens / requestCount))} / 次` : '暂无用量'}</div>
      </div>
      <div class="aidata-kpi">
        <div class="aidata-kpi-label">估算费用</div>
        <div class="aidata-kpi-value">${escapeHtml(currencySymbol)}${totalCost.toFixed(6)}</div>
        <div class="aidata-kpi-meta">按当前定价估算</div>
      </div>
    </div>
    <div class="aidata-section-title">按场景分布</div>
    ${sceneRows ? `<div class="aidata-scene-list">${sceneRows}</div>` : '<div class="aidata-empty">今日暂无场景用量数据</div>'}
  `;
}

function renderAidataImageSummary(usage = {}) {
  const buildCard = (title, stats = {}, tone = 'blue') => {
    const requestCount = Number(stats.requestCount || 0);
    const successCount = Number(stats.successCount || 0);
    const errorCount = Number(stats.errorCount || 0);
    const totalTokens = Number(stats.totalTokens || 0);
    const averageTokens = Number(stats.averageTokens || 0);
    const ratio = Math.max(0, Math.min(1, Number(stats.tokenRatio || 0)));
    const ratioPct = (ratio * 100).toFixed(2);
    return `
      <div class="aidata-img-card tone-${tone}">
        <div class="aidata-img-card-head">
          <span class="aidata-img-card-title">${escapeHtml(title)}</span>
          <span class="aidata-img-card-ratio">占 AI 总用量 ${ratioPct}%</span>
        </div>
        <div class="aidata-img-card-stats">
          <div class="aidata-img-stat"><span>请求数</span><strong>${formatNumber(requestCount)}</strong></div>
          <div class="aidata-img-stat"><span>成功 / 失败</span><strong>${formatNumber(successCount)} / ${formatNumber(errorCount)}</strong></div>
          <div class="aidata-img-stat"><span>总 Tokens</span><strong>${formatNumber(totalTokens)}</strong></div>
          <div class="aidata-img-stat"><span>平均 Tokens</span><strong>${formatNumber(averageTokens)}</strong></div>
        </div>
        <div class="aidata-img-ratio-bar"><span style="width:${Math.max(ratio > 0 ? 2 : 0, Math.min(100, ratio * 100)).toFixed(2)}%"></span></div>
      </div>`;
  };
  return `
    <div class="aidata-img-summary-grid">
      ${buildCard('图片监控', usage.imageMonitor, 'blue')}
      ${buildCard('戳一戳图片摘要', usage.pokeImageSummary, 'teal')}
    </div>
    <div class="aidata-summary-tip">详细数据可在对应详情页继续查看。</div>
  `;
}

function renderOverview(data) {
  if (data.__error) {
    document.getElementById('overview-cards').innerHTML = '<div class="card">概览数据暂不可用</div>';
    document.getElementById('usage-box').innerHTML = '<div class="aidata-empty">用量概览暂不可用</div>';
    document.getElementById('image-monitor-usage-box').innerHTML = '<div class="aidata-empty">图片监控概览暂不可用</div>';
    return;
  }

  renderOpsMonitorBanner();

  const strips = [
    {
      label: '今日请求',
      value: formatNumber(data.usage?.requestCount || 0),
      meta: `成功 ${formatNumber(data.usage?.successCount || 0)} / 失败 ${formatNumber(data.usage?.errorCount || 0)}`,
      tone: Number(data.usage?.errorCount || 0) > 0 ? 'danger' : 'info',
    },
  ];

  const stripBox = document.getElementById('dashboard-strip') || document.getElementById('overview-strip');
  if (stripBox) {
    stripBox.innerHTML = strips
      .map(item => `
        <div class="dashboard-strip-item tone-${item.tone}">
          <div class="dashboard-strip-label">${item.label}</div>
          <div class="dashboard-strip-value">${item.value}</div>
          <div class="dashboard-strip-meta">${item.meta}</div>
        </div>
      `)
      .join('');
  }

  const cards = [
    {
      label: '会话数',
      value: data.counts.sessions,
      meta: '当前已记录的会话数量',
      tag: '会话',
      size: 3,
      action: '<a class="link-btn" href="/session-center.html">查看会话</a>',
    },
    {
      label: '消息数',
      value: data.counts.messages,
      meta: '当前已保存的消息数量',
      tag: '消息',
      size: 3,
    },
    {
      label: '画像数',
      value: data.counts.profiles,
      meta: '已生成的用户画像数量',
      tag: '画像',
      size: 3,
    },
    {
      label: '好感用户',
      value: data.counts.affinityUsers,
      meta: '存在好感记录的用户数',
      tag: '好感',
      size: 3,
    },
    {
      label: 'AI 请求数',
      value: data.usage.requestCount,
      meta: `成功 ${formatNumber(data.usage.successCount)} / 失败 ${formatNumber(data.usage.errorCount)}`,
      tag: '请求',
      size: 4,
      tone: 'primary',
    },
    {
      label: '图片监控请求',
      value: data.usage.imageMonitor?.requestCount || 0,
      meta: `成功 ${formatNumber(data.usage.imageMonitor?.successCount || 0)} / 失败 ${formatNumber(data.usage.imageMonitor?.errorCount || 0)}`,
      tag: '监控',
      size: 4,
    },
    {
      label: '戳一戳图片摘要',
      value: data.usage.pokeImageSummary?.requestCount || 0,
      meta: `成功 ${formatNumber(data.usage.pokeImageSummary?.successCount || 0)} / 失败 ${formatNumber(data.usage.pokeImageSummary?.errorCount || 0)}`,
      tag: '戳图',
      size: 4,
    },
    {
      label: '图片监控用量',
      value: data.usage.imageMonitor?.totalTokens || 0,
      meta: `均值 ${formatNumber(data.usage.imageMonitor?.averageTokens || 0)} / 占比 ${((Number(data.usage.imageMonitor?.tokenRatio || 0)) * 100).toFixed(2)}%`,
      tag: '用量',
      size: 4,
    },
    {
      label: '戳一戳图片摘要用量',
      value: data.usage.pokeImageSummary?.totalTokens || 0,
      meta: `均值 ${formatNumber(data.usage.pokeImageSummary?.averageTokens || 0)} / 占比 ${((Number(data.usage.pokeImageSummary?.tokenRatio || 0)) * 100).toFixed(2)}%`,
      tag: '用量',
      size: 4,
    },
    {
      label: '总用量',
      value: data.usage.totalTokens,
      meta: `费用 ${data.usage.currencySymbol}${Number(data.usage.totalCost || 0).toFixed(6)}`,
      tag: '总计',
      size: 4,
      tone: 'accent',
    },
    // 富卡放在最后两张并排，避免插在普通 KPI 卡中间把网格拆出空行
    buildConfigMigrationOverviewCard(data.configMigration),
    buildMemeDeliveryOverviewCard(),
  ];

  document.getElementById('overview-cards').innerHTML = cards
    .map(item => renderOverviewCard(item))
    .join('');

  document.getElementById('usage-box').innerHTML = renderAidataUsageSummary(data.usage || {});
  document.getElementById('image-monitor-usage-box').innerHTML = renderAidataImageSummary(data.usage || {});
}
