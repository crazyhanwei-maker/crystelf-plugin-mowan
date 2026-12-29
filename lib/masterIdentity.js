// 统一插件内的「主人」判定口径，与 TRSS-Yunzai 框架 e.isMaster 保持一致。
// 框架事实（lib/plugins/loader.js）：e.isMaster 只按 cfg.master[e.self_id]（other.yaml 的
// 「Bot账号:主人QQ」映射 master 列表）赋值；全局 masterQQ 不参与 e.isMaster 判定。
// 插件若直接用全局 masterQQ 发主人通知或放行主人权限，就会出现「在该 Bot 下已下主人
// （e.isMaster=false），仍收到主人通知 / 仍被当成主人」的问题。

export function normalizeMasterIds(list) {
  const arr = Array.isArray(list)
    ? list
    : (list !== undefined && list !== null && list !== '' ? [list] : []);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const id = String(item ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function getPerBotMasterMap(cfg = {}) {
  const raw = cfg && typeof cfg === 'object' ? cfg.master : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

// 指定 botUin 的主人列表（每次实时从 cfg 读取，不做模块级缓存）：
// - 配了 master 映射：只认该 bot 映射下的主人（与 e.isMaster 完全一致）；该 bot 无条目时返回空数组，
//   避免把别的 Bot 的主人或全局 masterQQ 残留误当成它的主人。
// - 完全没配 master 映射的老配置：回退全局 masterQQ 以兼容旧行为。
export function getLiveMasterIdsForBot(cfg = {}, botUin = '') {
  const perBot = getPerBotMasterMap(cfg);
  const keys = Object.keys(perBot);
  const botKey = String(botUin ?? '').trim();
  if (keys.length === 0) {
    return normalizeMasterIds(cfg?.masterQQ);
  }
  if (!botKey) {
    return getAllLiveMasterIds(cfg);
  }
  return normalizeMasterIds(Object.prototype.hasOwnProperty.call(perBot, botKey) ? perBot[botKey] : []);
}

// 未指定具体 bot 时的主人并集：优先合并各 bot 的 master 映射（并去重），空映射回退 masterQQ。
export function getAllLiveMasterIds(cfg = {}) {
  const perBot = getPerBotMasterMap(cfg);
  const keys = Object.keys(perBot);
  if (keys.length === 0) return normalizeMasterIds(cfg?.masterQQ);
  const merged = [];
  for (const key of keys) merged.push(...normalizeMasterIds(perBot[key]));
  return normalizeMasterIds(merged);
}

export function isEmailableMasterQq(id = '') {
  return /^[1-9]\d{4,11}$/.test(String(id ?? '').trim());
}

// 事件上的主人身份判定：
// - 框架显式给出 true / false 时完全以框架为准（false 绝不被 masterQQ 翻案）；
// - 仅在框架未填 isMaster（如部分内部合成事件）时，按 event.self_id 对应的主人列表实时兜底。
export function resolveEventIsMaster(event = {}, cfg = null) {
  if (event?.isMaster === true) return true;
  if (event?.isMaster === false) return false;
  const userId = String(event?.user_id ?? event?.sender?.user_id ?? event?.userId ?? '').trim();
  if (!userId || !cfg) return false;
  const botUin = String(event?.self_id ?? event?.bot_id ?? '').trim();
  return getLiveMasterIdsForBot(cfg, botUin).includes(userId);
}
