import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const AGENT_BACKUP_ITEMS = Object.freeze({
  sessions: 'agent-workbench-sessions.json',
  archive: 'agent-workbench-archived.json',
  messages: 'agent-workbench-messages',
  attachments: 'agent-workbench-attachments',
  echo: 'agent-workbench-echo-models.json',
});

const directoryItems = new Set(['messages', 'attachments']);
const taskIdPattern = /^[A-Za-z0-9_-]{1,120}$/;
const shardPattern = /^[A-Za-z0-9_-]{1,120}\.json$/;
const itemKeys = Object.keys(AGENT_BACKUP_ITEMS);
const SAFETY_COPY_PREFIX = 'agent-workbench-pre-restore-';
// 安全副本目录保留最近 N 份；恢复前副本主要用于误操作回滚，不需要无限堆积。
const SAFETY_COPY_RETENTION = 5;
// staging 目录刚创建时可能正被并发保存使用；只有超过该年龄才视为崩溃残留。
const SAFETY_STAGE_STALE_MS = 10 * 60 * 1000;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// 常见的系统杂项文件不属于备份内容；一个杂项不应让整份备份失效。
const ignoredShardNames = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', 'Desktop.ini', '.localized']);

function isIgnoredShardName(name) {
  if (ignoredShardNames.has(name)) return true;
  const lower = name.toLowerCase();
  // macOS AppleDouble 元数据
  if (lower.startsWith('._')) return true;
  // 恢复临时产物（*.json.tmp / *.json.corrupt-*）和明确非 JSON 的杂项都忽略；
  // 未知 .json 仍按损坏处理。
  return !lower.endsWith('.json');
}

function invalidBackup(message, code = 'AGENT_BACKUP_DATA_INVALID') {
  return Object.assign(new Error(message), { statusCode: 400, code });
}

export function lstatIfPresent(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function checkType(file, stat, directory) {
  if (!stat || !(directory ? stat.isDirectory() : stat.isFile())) {
    throw invalidBackup(`备份中的文件或目录类型无效：${path.basename(file)}`);
  }
}

function readJson(file, predicate, code) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (predicate(data)) return data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw invalidBackup(`备份中的 JSON 无效：${path.basename(file)}`, code);
}

function inspectShards(dir, key) {
  const files = new Set();
  let bytes = 0;
  for (const name of fs.readdirSync(dir)) {
    if (isIgnoredShardName(name)) continue;
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    checkType(file, stat, false);
    if (!shardPattern.test(name)) throw invalidBackup(`备份中的分片名称无效：${name}`);
    if (key === 'messages') {
      readJson(file, value => Array.isArray(value) && value.every(isRecord));
    } else {
      readJson(file, value => isRecord(value) && ['promptAttachments', 'currentAttachments'].every(field => (
        value[field] === undefined || (Array.isArray(value[field]) && value[field].every(isRecord))
      )));
    }
    files.add(name);
    bytes += stat.size;
  }
  return { files, bytes };
}

export function getAgentBackupPaths(root) {
  return Object.fromEntries(itemKeys.map(key => [key, path.join(root, AGENT_BACKUP_ITEMS[key])]));
}

function inspectAgentPaths(paths, { allowEmpty = false } = {}) {
  const copied = [];
  const indexes = [];
  const shards = {};
  let fileCount = 0;
  let bytes = 0;
  for (const key of itemKeys) {
    const file = paths[key];
    const stat = lstatIfPresent(file);
    if (!stat) continue;
    checkType(file, stat, directoryItems.has(key));
    copied.push(key);
    if (directoryItems.has(key)) {
      shards[key] = inspectShards(file, key);
      fileCount += shards[key].files.size;
      bytes += shards[key].bytes;
      continue;
    }
    fileCount += 1;
    bytes += stat.size;
    if (key === 'echo') {
      readJson(file, value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim()));
      continue;
    }
    const tasks = readJson(file, value => Array.isArray(value) && value.every(item => (
      isRecord(item) && typeof item.id === 'string' && taskIdPattern.test(item.id)
    )), key === 'sessions' ? 'AGENT_BACKUP_SESSION_INVALID' : undefined);
    indexes.push(...tasks);
  }
  if (!copied.includes('sessions') && !(allowEmpty && fileCount === 0)) {
    throw invalidBackup('备份中缺少 Agent 任务库（agent-workbench-sessions.json）', 'AGENT_BACKUP_SESSION_MISSING');
  }
  for (const task of indexes) {
    const filename = `${task.id}.json`;
    if ((task.messagesStored === true && !Array.isArray(task.messages) && !shards.messages?.files.has(filename))
      || (task.attachmentsStored === true && !Array.isArray(task.promptAttachments) && !shards.attachments?.files.has(filename))) {
      throw invalidBackup(`备份缺少任务 ${task.id} 引用的分片`);
    }
  }
  return { included: fileCount > 0, fileCount, bytes, items: copied.map(key => AGENT_BACKUP_ITEMS[key]), copied, shards };
}

export function validateAgentBackup(root) {
  const stat = lstatIfPresent(root);
  if (!stat) throw invalidBackup('备份中的 Agent 数据目录不存在', 'AGENT_BACKUP_SOURCE_MISSING');
  checkType(root, stat, true);
  return inspectAgentPaths(getAgentBackupPaths(root));
}

// 轻量摘要：只 stat 目录/索引文件，检查任务库引用和分片命名/类型，不逐分片 JSON.parse。
// 用于备份列表/任务中心等热路径；真正恢复前仍必须走 validateAgentBackup 严格校验。
export function inspectAgentBackupSummary(root) {
  const stat = lstatIfPresent(root);
  if (!stat) throw invalidBackup('备份中的 Agent 数据目录不存在', 'AGENT_BACKUP_SOURCE_MISSING');
  checkType(root, stat, true);
  const paths = getAgentBackupPaths(root);
  const copied = [];
  const shards = {};
  const indexes = [];
  let fileCount = 0;
  let bytes = 0;
  for (const key of itemKeys) {
    const file = paths[key];
    const entryStat = lstatIfPresent(file);
    if (!entryStat) continue;
    checkType(file, entryStat, directoryItems.has(key));
    copied.push(key);
    if (directoryItems.has(key)) {
      shards[key] = { files: new Set(), bytes: 0 };
      for (const name of fs.readdirSync(file)) {
        if (isIgnoredShardName(name)) continue;
        const shardFile = path.join(file, name);
        const shardStat = fs.lstatSync(shardFile);
        checkType(shardFile, shardStat, false);
        if (!shardPattern.test(name)) throw invalidBackup(`备份中的分片名称无效：${name}`);
        // 空分片必然是半备份/损坏，不需要 JSON.parse 就能判定。
        if (shardStat.size === 0) throw invalidBackup(`备份中的分片为空：${name}`);
        shards[key].files.add(name);
        shards[key].bytes += shardStat.size;
      }
      fileCount += shards[key].files.size;
      bytes += shards[key].bytes;
      continue;
    }
    fileCount += 1;
    bytes += entryStat.size;
    if (entryStat.size === 0) {
      throw invalidBackup(`备份中的 JSON 为空：${path.basename(file)}`, key === 'sessions' ? 'AGENT_BACKUP_SESSION_INVALID' : undefined);
    }
    // 任务索引本身很小：解析它才能发现引用了缺失分片的半备份，同时避免解析全部分片。
    if (key === 'echo') continue;
    const tasks = readJson(file, value => Array.isArray(value) && value.every(item => (
      isRecord(item) && typeof item.id === 'string' && taskIdPattern.test(item.id)
    )), key === 'sessions' ? 'AGENT_BACKUP_SESSION_INVALID' : undefined);
    indexes.push(...tasks);
  }
  if (!copied.includes('sessions')) {
    throw invalidBackup('备份中缺少 Agent 任务库（agent-workbench-sessions.json）', 'AGENT_BACKUP_SESSION_MISSING');
  }
  for (const task of indexes) {
    const filename = `${task.id}.json`;
    if ((task.messagesStored === true && !Array.isArray(task.messages) && !shards.messages?.files.has(filename))
      || (task.attachmentsStored === true && !Array.isArray(task.promptAttachments) && !shards.attachments?.files.has(filename))) {
      throw invalidBackup(`备份缺少任务 ${task.id} 引用的分片`);
    }
  }
  return {
    included: fileCount > 0,
    fileCount,
    bytes,
    items: copied.map(key => AGENT_BACKUP_ITEMS[key]),
    copied,
    shards,
    summary: true,
  };
}

function copyValidatedSnapshot(paths, target, inspected) {
  fs.mkdirSync(target);
  for (const key of inspected.copied) {
    const destination = path.join(target, AGENT_BACKUP_ITEMS[key]);
    if (!directoryItems.has(key)) {
      fs.copyFileSync(paths[key], destination, fs.constants.COPYFILE_EXCL);
      continue;
    }
    fs.mkdirSync(destination);
    for (const name of inspected.shards[key].files) {
      fs.copyFileSync(path.join(paths[key], name), path.join(destination, name), fs.constants.COPYFILE_EXCL);
    }
  }
}

export function copyAgentBackupSnapshot(paths, target) {
  const inspected = inspectAgentPaths(paths, { allowEmpty: true });
  if (inspected.included) copyValidatedSnapshot(paths, target, inspected);
  const { included, fileCount, bytes, items } = inspected;
  return { included, fileCount, bytes, items };
}

export function syncBackupDirectory(dir) {
  // Windows does not support fsync on a directory handle through Node.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function syncBackupTree(file, syncDirectory = syncBackupDirectory) {
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(file)) syncBackupTree(path.join(file, name), syncDirectory);
    syncDirectory(file);
  } else if (stat.isFile()) {
    const fd = fs.openSync(file, process.platform === 'win32' ? 'r+' : 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

function removeTree(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// A restore transaction is on the live filesystem. The journal records which
// stores existed before any rename; the undo directory holds original entries.
// Recovery can repeat each rename after another interrupted recovery.
export function createAgentRestoreStorage(paths, logger, { syncDirectory = syncBackupDirectory } = {}) {
  const parent = path.dirname(paths.sessions);
  const syncTree = file => syncBackupTree(file, syncDirectory);
  const active = path.join(parent, '.agent-workbench-restore');
  const journalName = 'journal.json';
  const rollbackCompleteName = 'rollback-complete';
  const undoName = 'undo';
  const incomingName = 'incoming';
  const safetyStagePattern = /^\.agent-workbench-safety-[A-Za-z0-9]{6}$/;
  let unconfirmedRetirement = '';

  function reactivateJournal() {
    if (!unconfirmedRetirement) return;
    fs.renameSync(unconfirmedRetirement, active);
    unconfirmedRetirement = '';
  }

  function retire(dir) {
    const retired = path.join(parent, `.agent-workbench-restore-cleanup-${randomUUID()}`);
    fs.renameSync(dir, retired);
    unconfirmedRetirement = retired;
    try {
      syncDirectory(parent);
    } catch (error) {
      // Keep the undo data intact and restore the active name before rollback.
      try {
        reactivateJournal();
      } catch (renameError) {
        throw new AggregateError([error, renameError], `恢复日志退役未落盘，恢复日志保留在 ${retired}：${error.message}；${renameError.message}`);
      }
      throw error;
    }
    unconfirmedRetirement = '';
    try {
      removeTree(retired);
    } catch (error) {
      logger?.warn?.(`[agent-workbench] 清理恢复临时目录失败：${error.message}`);
    }
  }

  function rollbackAlreadyComplete() {
    const marker = path.join(active, rollbackCompleteName);
    const stat = lstatIfPresent(marker);
    if (!stat) return false;
    checkType(marker, stat, false);
    return true;
  }

  function retireCompletedRollback() {
    try {
      retire(active);
    } catch (error) {
      logger?.warn?.(`[agent-workbench] Agent 数据已回滚，但无法退役恢复日志 ${active}：${error.message}`);
    }
  }

  function rollback() {
    reactivateJournal();
    const stat = lstatIfPresent(active);
    if (!stat) return false;
    checkType(active, stat, true);
    if (rollbackAlreadyComplete()) {
      // A prior attempt may have written the marker but failed to sync it.
      syncTree(path.join(active, rollbackCompleteName));
      syncDirectory(active);
      retireCompletedRollback();
      return false;
    }
    const journal = path.join(active, journalName);
    checkType(journal, lstatIfPresent(journal), false);
    const undo = path.join(active, undoName);
    checkType(undo, lstatIfPresent(undo), true);
    const { present } = readJson(journal, value => isRecord(value) && value.version === 1
      && value.sessionFile === path.basename(paths.sessions) && Array.isArray(value.present)
      && value.present.every(key => itemKeys.includes(key)));
    // Reversing an unconfirmed retirement makes the active name visible, not durable.
    // Persist that name before consuming any undo entries.
    syncDirectory(parent);
    // 单个存储回滚失败不能中断其余存储；全部尝试完再聚合报告，
    // 保留恢复日志目录供人工按日志处理。
    const errors = [];
    const manualItems = [];
    for (const key of itemKeys) {
      try {
        const saved = path.join(undo, AGENT_BACKUP_ITEMS[key]);
        if (lstatIfPresent(saved)) {
          removeTree(paths[key]);
          fs.renameSync(saved, paths[key]);
          syncDirectory(parent);
          syncDirectory(undo);
        } else if (!present.includes(key)) {
          removeTree(paths[key]);
          syncDirectory(parent);
        } else if (!lstatIfPresent(paths[key])) {
          // present 但 undo 与 live 都不存在：没有可恢复的数据源，重复回滚也无法自愈。
          const error = new Error(`无法定位恢复前的存储：${AGENT_BACKUP_ITEMS[key]}`);
          error.code = 'AGENT_RESTORE_ROLLBACK_UNRECOVERABLE';
          throw error;
        }
      } catch (error) {
        const wrapped = new Error(`回滚 ${AGENT_BACKUP_ITEMS[key]} 失败：${error.message}`, { cause: error });
        if (error?.code === 'AGENT_RESTORE_ROLLBACK_UNRECOVERABLE') {
          wrapped.manualRecovery = true;
          manualItems.push(AGENT_BACKUP_ITEMS[key]);
        }
        errors.push(wrapped);
      }
    }
    if (errors.length) {
      const guidance = manualItems.length
        ? `${manualItems.join('、')} 的恢复前副本与当前存储都已缺失，无法自动修复，`
          + `需人工按恢复日志处理（恢复日志：${active}）。`
        : '可按恢复日志处理后再次执行回滚。';
      throw new AggregateError(
        errors,
        `Agent 数据回滚未完成（${errors.length} 个存储失败），恢复日志保留在 ${active}；`
        + `${guidance}失败详情：${errors.map(item => item.message).join('；')}`,
      );
    }
    // A retry may see a prior rollback's renames already applied after a sync failure.
    // Re-sync both directories before recording completion, even if no files moved this time.
    syncDirectory(parent);
    syncDirectory(undo);
    // Persist completion before best-effort retirement so reboot cannot replay rollback
    // against subsequent writes, including stores that were originally absent.
    fs.writeFileSync(path.join(active, rollbackCompleteName), '', { flag: 'wx', flush: true });
    syncDirectory(active);
    retireCompletedRollback();
    return true;
  }

  function recover() {
    const recovered = rollback();
    if (recovered) logger?.warn?.('[agent-workbench] 已回滚上次未完成的 Agent 数据恢复');
    if (lstatIfPresent(parent)) {
      for (const name of fs.readdirSync(parent)) {
        // 恢复 staging/cleanup 是崩溃残留；安全副本 staging 需要年龄门槛，
        // 避免删掉并发恢复正在写入的临时目录；最终安全副本
        // （agent-workbench-pre-restore-*）是用户数据，不能删除。
        const restoreStage = /^\.agent-workbench-restore-staging-[A-Za-z0-9]{6}$/.test(name);
        const retired = /^\.agent-workbench-restore-cleanup-[a-f0-9-]{36}$/.test(name);
        const safetyStage = safetyStagePattern.test(name);
        if (!restoreStage && !retired && !safetyStage) continue;
        const target = path.join(parent, name);
        if (safetyStage) {
          try {
            if (Date.now() - fs.statSync(target).mtimeMs < SAFETY_STAGE_STALE_MS) continue;
          } catch {
            continue;
          }
        }
        try {
          // A prior process may have exited before the retirement rename was durable.
          if (retired) syncDirectory(parent);
          removeTree(target);
        } catch (error) {
          logger?.warn?.(`[agent-workbench] 清理恢复临时目录失败：${error.message}`);
        }
      }
    }
    return recovered;
  }

  function begin(source, inspected) {
    fs.mkdirSync(parent, { recursive: true });
    reactivateJournal();
    const activeStat = lstatIfPresent(active);
    if (activeStat) {
      checkType(active, activeStat, true);
      if (!rollbackAlreadyComplete()) throw new Error('已有未完成的 Agent 数据恢复，必须先回滚');
      syncTree(path.join(active, rollbackCompleteName));
      syncDirectory(active);
      retire(active);
    }
    const stage = fs.mkdtempSync(path.join(parent, '.agent-workbench-restore-staging-'));
    try {
      const present = itemKeys.filter(key => lstatIfPresent(paths[key]));
      fs.mkdirSync(path.join(stage, undoName));
      copyValidatedSnapshot(getAgentBackupPaths(source), path.join(stage, incomingName), inspected);
      // Recheck copied bytes before installing them, including all referenced shards.
      validateAgentBackup(path.join(stage, incomingName));
      syncTree(path.join(stage, incomingName));
      syncDirectory(path.join(stage, undoName));
      fs.writeFileSync(path.join(stage, journalName), JSON.stringify({
        version: 1,
        sessionFile: path.basename(paths.sessions),
        present,
      }), { flag: 'wx', flush: true });
      syncDirectory(stage);
      fs.renameSync(stage, active);
      syncDirectory(parent);
      for (const key of itemKeys) {
        if (present.includes(key)) {
          const undo = path.join(active, undoName);
          fs.renameSync(paths[key], path.join(undo, AGENT_BACKUP_ITEMS[key]));
          syncDirectory(undo);
          syncDirectory(parent);
        }
        if (inspected.copied.includes(key)) {
          const incoming = path.join(active, incomingName);
          fs.renameSync(path.join(incoming, AGENT_BACKUP_ITEMS[key]), paths[key]);
          syncDirectory(parent);
          syncDirectory(incoming);
        }
      }
    } catch (error) {
      try { removeTree(stage); } catch { /* keep original error */ }
      throw error;
    }
  }

  // 安全副本轮转：只处理默认命名的 agent-workbench-pre-restore-* 目录，
  // 保留最近 N 份，删除更旧副本（自定义 safetyDir 不受影响）。
  function pruneSafetyCopies(dir) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    const copies = [];
    for (const name of names) {
      if (!name.startsWith(SAFETY_COPY_PREFIX)) continue;
      const target = path.join(dir, name);
      try {
        const stat = fs.lstatSync(target);
        if (!stat.isDirectory()) continue;
        copies.push({ target, time: stat.mtimeMs });
      } catch {
        // 并发删除/不可读条目跳过
      }
    }
    copies.sort((a, b) => b.time - a.time || b.target.localeCompare(a.target));
    for (const item of copies.slice(SAFETY_COPY_RETENTION)) {
      try {
        removeTree(item.target);
      } catch (error) {
        logger?.warn?.(`[agent-workbench] 清理旧安全副本失败：${error.message}`);
      }
    }
  }

  function saveSafetyCopy(requested = '') {
    fs.mkdirSync(parent, { recursive: true });
    const target = requested ? path.resolve(requested) : path.join(parent, `${SAFETY_COPY_PREFIX}${randomUUID()}`);
    const targetParent = path.dirname(target);
    fs.mkdirSync(targetParent, { recursive: true });
    // 清理崩溃残留的 staging；只接受很少的年龄窗口，避免误删并发保存的临时目录。
    // 最终安全副本 agent-workbench-pre-restore-* 不匹配该模式，始终保留。
    try {
      for (const name of fs.readdirSync(targetParent)) {
        if (!safetyStagePattern.test(name)) continue;
        const stale = path.join(targetParent, name);
        try {
          if (Date.now() - fs.statSync(stale).mtimeMs < SAFETY_STAGE_STALE_MS) continue;
          removeTree(stale);
        } catch (error) {
          logger?.warn?.(`[agent-workbench] 清理安全副本临时目录失败：${error.message}`);
        }
      }
    } catch { /* best effort */ }
    const stage = fs.mkdtempSync(path.join(targetParent, '.agent-workbench-safety-'));
    try {
      for (const key of itemKeys) {
        if (!lstatIfPresent(paths[key])) continue;
        fs.cpSync(paths[key], path.join(stage, AGENT_BACKUP_ITEMS[key]), {
          recursive: directoryItems.has(key), errorOnExist: true, force: false, verbatimSymlinks: true,
        });
      }
      syncTree(stage);
      if (lstatIfPresent(target)) throw new Error('恢复前安全副本目录已存在');
      fs.renameSync(stage, target);
      syncDirectory(targetParent);
      // 只轮转默认目录（parent 下 agent-workbench-pre-restore-*）；
      // 调用方显式指定的 safetyDir 属于外部/用户目录，不能擅自删除其他副本。
      if (!requested) pruneSafetyCopies(targetParent);
      return target;
    } catch (error) {
      try { removeTree(stage); } catch { /* keep original error */ }
      throw error;
    }
  }

  function commit() {
    // Persist any normalization writes and shard directories before retiring the undo log.
    for (const file of Object.values(paths)) {
      if (lstatIfPresent(file)) syncTree(file);
    }
    syncDirectory(parent);
    retire(active);
  }

  return { begin, recover, rollback, saveSafetyCopy, commit };
}
