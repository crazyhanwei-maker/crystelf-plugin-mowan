// 定时配置备份保留本地 JSON 原文（含密钥），与脱敏的手动导出互补。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  copyAgentBackupSnapshot, getAgentBackupPaths, inspectAgentBackupSummary, lstatIfPresent,
  syncBackupDirectory, syncBackupTree, validateAgentBackup,
} from './agentBackupStorage.js';

const BACKUP_NAME_PATTERN = /^config-backup-[A-Za-z0-9-]+$/;
// 新备份名固定带本地时间戳前缀：config-backup-YYYY-MM-DD-HHMMSS-<uuid>。
// 轮转排序与「当天是否已备份」都以此为准，不依赖粗粒度目录 mtime。
const BACKUP_STAMP_PATTERN = /^config-backup-(\d{4})-(\d{2})-(\d{2})-(\d{6})-/;
// Only directories in a generated naming format are eligible for destructive rotation.
const MANAGED_BACKUP_NAME_PATTERN = /^config-backup-\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:-(?:scheduled|manual))?$/;
const STAGING_PATTERN = /^\.config-backup-staging-/;
const RETIRED_PATTERN = /^\.config-backup-retired-/;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
// 定时调度状态与备份放在同一目录：只记录「定时器成功备份的本地日期」，
// manual/qq-command 备份不影响当天是否还需要定时备份。
const SCHEDULER_STATE_FILE = '.scheduled-backup-state.json';
const SCHEDULED_TRIGGERS = new Set(['scheduled', 'startup']);

// 备份发布/轮转与恢复互斥：同一时刻只允许一个维护操作操作备份目录，
// 避免恢复源在 resolve 之后被轮转删除。
let maintenanceChain = Promise.resolve();

export function runBackupMaintenance(operation) {
  if (typeof operation !== 'function') {
    return Promise.reject(new TypeError('runBackupMaintenance 需要函数参数'));
  }
  const run = maintenanceChain.then(() => operation());
  maintenanceChain = run.then(() => undefined, () => undefined);
  return run;
}

function getBackupStampValue(name = '') {
  const match = BACKUP_STAMP_PATTERN.exec(String(name));
  return match ? Number(`${match[1]}${match[2]}${match[3]}${match[4]}`) : 0;
}

function getBackupDayKey(name = '') {
  const match = BACKUP_STAMP_PATTERN.exec(String(name));
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

async function readConfigDirectorySnapshot(dir) {
  const files = [];
  for (const name of await fsp.readdir(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const stat = await fsp.lstat(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile()) throw new Error(`配置文件类型无效：${name}`);
    files.push({ name, contents: await fsp.readFile(file) });
  }
  return files;
}

function readConfigFiles(root) {
  const files = fs.readdirSync(root, { withFileTypes: true });
  let count = 0;
  let bytes = 0;
  for (const file of files) {
    if (!file.name.endsWith('.json') || file.isDirectory()) continue;
    if (!file.isFile()) throw backupError(400, `配置文件类型无效：${file.name}`, 'CONFIG_BACKUP_DATA_INVALID');
    const data = fs.readFileSync(path.join(root, file.name));
    try {
      JSON.parse(data.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw backupError(400, `配置文件不是有效 JSON：${file.name}`, 'CONFIG_BACKUP_DATA_INVALID');
    }
    bytes += data.length;
    count += 1;
  }
  return { count, bytes };
}

function getLocalDateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function backupError(statusCode, message, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

export function createScheduledBackupConsole(options = {}) {
  const {
    configDir = '', backupDir = '', agentDataDir = '',
    logger = { warn: () => {}, mark: () => {} },
    getRetentionCount = () => 7,
    getEnabled = () => true,
    getAgentDataEnabled = () => true,
    acquireOwnership = () => () => {},
    readConfigSnapshot = readConfigDirectorySnapshot,
    syncDirectory = syncBackupDirectory,
  } = options;
  const snapshotAgentData = options.snapshotAgentData || (agentDataDir
    ? target => copyAgentBackupSnapshot(getAgentBackupPaths(agentDataDir), target)
    : null);
  const getRetention = () => Math.max(1, Math.floor(Number(getRetentionCount()) || 7));
  const stopWaitMs = Math.max(100, Number(options.stopWaitMs) || 10_000);

  let interval = null;
  let warmup = null;
  let inFlight = null;
  let stopping = false;
  let lastScheduledRunAt = 0;
  let lastAttempt = null;

  function readSchedulerState() {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(backupDir, SCHEDULER_STATE_FILE), 'utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  function writeSchedulerState(day) {
    if (!backupDir) return;
    const target = path.join(backupDir, SCHEDULER_STATE_FILE);
    const temp = `${target}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify({ lastBackupDay: day, updatedAt: new Date().toISOString() })}\n`, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, target);
      syncDirectory(backupDir);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
      logger.warn?.(`[webConsole] 写入定时备份调度状态失败：${error.message}`);
    }
  }

  function isScheduledBackupDoneForToday() {
    const today = getLocalDateKey();
    if (lastScheduledRunAt && getLocalDateKey(new Date(lastScheduledRunAt)) === today) return true;
    const state = readSchedulerState();
    if (state?.lastBackupDay === today) return true;
    // 状态文件缺失/损坏/写入失败时回退查看已发布备份：新备份名以 -scheduled / -manual 结尾，
    // 只认 scheduled 的备份，manual 不会阻止当天定时备份。
    // 旧版无触发标记的备份无法区分来源，这里保守不计入：代价是升级/状态丢失后可能多备份一次，
    // 但不会把 manual 误判成 scheduled 而跳过当天备份。
    try {
      const found = readPublishedBackups().some(item => (
        getBackupDayKey(item.name) === today && item.name.endsWith('-scheduled')
      ));
      // A rename can be visible even when the publisher could not sync it.
      if (found) syncDirectory(backupDir);
      return found;
    } catch {
      return false;
    }
  }

  // Interactive listing stays lightweight. Rotation validates every managed candidate
  // completely before it can consume a retention slot or be removed as corrupt.
  function readPublishedBackups({ exclude = '', corrupt = null } = {}) {
    if (!backupDir || !lstatIfPresent(backupDir)?.isDirectory()) return [];
    const backups = [];
    for (const name of fs.readdirSync(backupDir)) {
      if (name === exclude || !(corrupt ? MANAGED_BACKUP_NAME_PATTERN : BACKUP_NAME_PATTERN).test(name)) continue;
      const target = path.join(backupDir, name);
      try {
        const stat = lstatIfPresent(target);
        if (!stat?.isDirectory()) continue;
        const config = readConfigFiles(target);
        if (!config.count) {
          corrupt?.push(name);
          continue;
        }
        const agentDir = path.join(target, 'agent-data');
        let agent = null;
        let agentDataDamaged = false;
        try {
          if (lstatIfPresent(agentDir)) {
            agent = corrupt ? validateAgentBackup(agentDir) : inspectAgentBackupSummary(agentDir);
          }
        } catch (error) {
          // Keep independently valid config and any salvageable Agent files.
          // Rotation skips this backup without charging a healthy retention slot.
          if (corrupt) {
            logger.warn?.(`[webConsole] 保留配置有效但 Agent 数据无法校验的备份（${name}）：${error.message}`);
            continue;
          }
          agentDataDamaged = true;
        }
        backups.push({
          name,
          sizeBytes: config.bytes + (agent?.bytes || 0),
          time: stat.mtimeMs,
          hasAgentData: agent?.included === true,
          agentFileCount: agent?.fileCount || 0,
          agentBytes: agent?.bytes || 0,
          agentDataDamaged,
        });
      } catch (error) {
        if (!corrupt) continue;
        if (error.statusCode === 400) corrupt.push(name);
        else logger.warn?.(`[webConsole] 无法校验备份（${name}），保留原目录：${error.message}`);
      }
    }
    return backups.sort((a, b) => {
      // 备份名里的固定时间戳优先；同秒名的 uuid 再做字符串倒序，粗粒度 mtime 不影响轮转顺序。
      const stampDiff = getBackupStampValue(b.name) - getBackupStampValue(a.name);
      if (stampDiff) return stampDiff;
      if (b.time !== a.time) return b.time - a.time;
      return b.name.localeCompare(a.name);
    });
  }

  function listBackups() {
    try {
      return readPublishedBackups();
    } catch (error) {
      logger.warn?.(`[webConsole] 无法读取备份目录：${error.message}`);
      return [];
    }
  }

  // 清理被终止进程留下的 staging/retired 目录；published 命名空间之外不会被列表或恢复看到。
  async function cleanupCrashArtifacts(pattern) {
    let entries;
    try {
      entries = await fsp.readdir(backupDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!pattern.test(entry.name)) continue;
      try {
        await fsp.rm(path.join(backupDir, entry.name), { recursive: true, force: true });
      } catch (error) {
        logger.warn?.(`[webConsole] 清理备份崩溃残留失败（${entry.name}）：${error.message}`);
      }
    }
  }

  function resolveAgentDataBackup(name = '') {
    const normalized = String(name || '').trim();
    if (!BACKUP_NAME_PATTERN.test(normalized)) {
      throw backupError(400, '备份名称非法', 'AGENT_BACKUP_NAME_INVALID');
    }
    if (!backupDir || !lstatIfPresent(backupDir)?.isDirectory()) {
      throw backupError(404, '该备份不包含 Agent 会话数据', 'AGENT_BACKUP_DATA_MISSING');
    }
    const target = path.join(path.resolve(backupDir), normalized);
    const agentDir = path.join(target, 'agent-data');
    if (!lstatIfPresent(target)?.isDirectory() || !lstatIfPresent(agentDir)) {
      throw backupError(404, '该备份不包含 Agent 会话数据（可能是旧版本备份）', 'AGENT_BACKUP_DATA_MISSING');
    }
    validateAgentBackup(agentDir);
    let config;
    try {
      config = readConfigFiles(target);
    } catch (error) {
      throw backupError(400, error.message, 'AGENT_BACKUP_DATA_INVALID');
    }
    if (!config.count) throw backupError(404, '该备份缺少配置数据', 'AGENT_BACKUP_DATA_MISSING');
    return { backupDir: target, agentDataDir: agentDir, name: normalized };
  }

  // 整个发布/轮转过程在备份维护队列内执行：恢复操作持有同一队列时，
  // 备份不会把恢复源目录轮转走。
  function performBackup(trigger) {
    return runBackupMaintenance(() => performBackupInner(trigger));
  }

  async function performBackupInner(trigger) {
    let stage = '';
    let unconfirmedPublication = '';
    let release;
    let agentData = null;
    const scheduledRun = SCHEDULED_TRIGGERS.has(trigger);
    const now = new Date();
    const stamp = `${getLocalDateKey(now)}-${now.toTimeString().slice(0, 8).replaceAll(':', '')}-${randomUUID()}`;
    try {
      if (!configDir || !backupDir) throw new Error('备份目录未配置');
      release = acquireOwnership();
      // Persist newly created directory entries, bottom-up. Windows may return
      // a namespaced path from mkdir, so derive the ancestors before creating them.
      const createdParents = [];
      for (let dir = path.resolve(backupDir); !lstatIfPresent(dir); dir = path.dirname(dir)) {
        const parent = path.dirname(dir);
        if (parent === dir) throw new Error('备份根目录无效');
        createdParents.push(parent);
      }
      await fsp.mkdir(backupDir, { recursive: true });
      if (!lstatIfPresent(backupDir)?.isDirectory()) throw new Error('备份根目录无效');
      for (const parent of createdParents) syncDirectory(parent);
      // Staging is never live; retired backups are cleaned only after a durable publication.
      await cleanupCrashArtifacts(STAGING_PATTERN);
      try { await fsp.rm(path.join(backupDir, `${SCHEDULER_STATE_FILE}.tmp`), { force: true }); } catch { /* best effort */ }
      const entries = await readConfigSnapshot(configDir);
      stage = await fsp.mkdtemp(path.join(backupDir, '.config-backup-staging-'));
      let fileCount = 0;
      let totalBytes = 0;
      for (const { name, contents } of entries) {
        if (!name.endsWith('.json') || name.includes('/') || name.includes('\\') || !Buffer.isBuffer(contents)) {
          throw new Error('配置快照包含无效文件');
        }
        try {
          JSON.parse(contents.toString('utf8'));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new Error(`配置文件不是有效 JSON：${name}`);
        }
        await fsp.writeFile(path.join(stage, name), contents, { flag: 'wx', mode: 0o600 });
        totalBytes += contents.length;
        fileCount += 1;
      }
      if (!fileCount) throw new Error('配置目录内没有可备份的 JSON 文件');

      if (snapshotAgentData && getAgentDataEnabled() !== false) {
        try {
          const target = path.join(stage, 'agent-data');
          agentData = await snapshotAgentData(target);
          if (lstatIfPresent(target)) {
            const { included, fileCount, bytes, items } = validateAgentBackup(target);
            agentData = { included, fileCount, bytes, items };
          } else if (agentData?.included) {
            throw new Error('Agent 快照目录缺失');
          }
        } catch (error) {
          agentData = { included: false, fileCount: 0, bytes: 0, items: [], error: error.message };
          throw error;
        }
      }

      // 名称末尾标记来源：状态文件损坏时仍能区分 scheduled 与 manual，避免 manual 阻止定时备份。
      const name = `config-backup-${stamp}-${scheduledRun ? 'scheduled' : 'manual'}`;
      const target = path.join(backupDir, name);
      const retention = getRetention();
      // Commit only once both the staged bytes and the published directory entry are durable.
      syncBackupTree(stage, syncDirectory);
      await fsp.rename(stage, target);
      stage = '';
      unconfirmedPublication = name;
      syncDirectory(backupDir);
      unconfirmedPublication = '';
      // 只有定时/启动补做成功才写调度状态；manual/qq-command 不参与每日去重。
      // 日期取备份开始的 now（与备份名里的日期一致），跨午夜完成时不会把新一天误标为已备份。
      if (scheduledRun) {
        lastScheduledRunAt = now.getTime();
        writeSchedulerState(getLocalDateKey(now));
      }
      // The successful publication barrier also made any previous retirement renames durable.
      await cleanupCrashArtifacts(RETIRED_PATTERN);
      let removed = 0;
      try {
        // Give the just-published backup a slot even on coarse timestamp filesystems.
        const corrupt = [];
        const existing = readPublishedBackups({ exclude: name, corrupt });
        for (const oldName of [...corrupt, ...existing.slice(retention - 1).map(item => item.name)]) {
          const source = path.join(backupDir, oldName);
          const retired = path.join(backupDir, `.config-backup-retired-${randomUUID()}`);
          try {
            if (!lstatIfPresent(source)?.isDirectory()) continue;
            await fsp.rename(source, retired);
          } catch (error) {
            logger.warn?.(`[webConsole] 退役旧备份失败：${error.message}`);
            continue;
          }
          try {
            syncDirectory(backupDir);
          } catch (error) {
            logger.warn?.(`[webConsole] 旧备份 ${oldName} 退役同步失败，保留于 ${retired}：${error.message}`);
            break;
          }
          removed += 1;
          try {
            await fsp.rm(retired, { recursive: true, force: true });
          } catch (error) {
            logger.warn?.(`[webConsole] 删除旧备份失败：${error.message}`);
          }
        }
      } catch (error) {
        logger.warn?.(`[webConsole] 定时备份轮转失败：${error.message}`);
      }
      logger.mark?.(`[webConsole] 已完成定时配置备份：${fileCount} 个配置文件${agentData?.included ? `，Agent 数据 ${agentData.fileCount} 个文件` : ''}${removed ? `，清理 ${removed} 份旧备份` : ''}`);
      return { success: true, trigger, name, stamp, fileCount, totalBytes, agentData, removed, retention };
    } catch (error) {
      const message = unconfirmedPublication
        ? `备份 ${unconfirmedPublication} 已写入但目录同步失败：${error.message}`
        : error.message || '备份失败';
      logger.warn?.(`[webConsole] 定时配置备份失败：${message}`);
      return { success: false, trigger, stamp, error: message, ...(agentData?.error ? { partial: true, agentData } : {}) };
    } finally {
      try {
        if (stage) await fsp.rm(stage, { recursive: true, force: true });
      } catch (error) {
        logger.warn?.(`[webConsole] 清理备份临时目录失败：${error.message}`);
      } finally {
        release?.();
      }
    }
  }

  function runBackup({ trigger = 'scheduled' } = {}) {
    if (stopping) return Promise.resolve({ success: false, error: '备份调度器正在停止' });
    const prior = inFlight;
    const run = (async () => {
      if (prior) await prior.catch(() => {});
      const result = await performBackup(trigger);
      lastAttempt = { result, at: Date.now() };
      return result;
    })();
    inFlight = run;
    const clear = () => { if (inFlight === run) inFlight = null; };
    run.then(clear, clear);
    return run;
  }

  function shouldRunNow() {
    if (getEnabled() === false || inFlight) return false;
    // 只看持久化的「定时器成功备份日期」：内存 lastScheduledRunAt 加速同进程判断，
    // manual 备份不会写状态，因此不会阻止当天的定时备份。
    return !isScheduledBackupDoneForToday();
  }

  function start() {
    if (interval) return;
    stopping = false;
    interval = setInterval(() => {
      if (shouldRunNow()) runBackup({ trigger: 'scheduled' }).catch(() => {});
    }, CHECK_INTERVAL_MS);
    warmup = setTimeout(() => {
      warmup = null;
      if (shouldRunNow()) runBackup({ trigger: 'startup' }).catch(() => {});
    }, 30_000);
  }

  async function stop() {
    stopping = true;
    clearInterval(interval);
    clearTimeout(warmup);
    interval = null;
    warmup = null;
    const pending = inFlight;
    if (!pending) {
      // The chat entry point is also available with HTTP disabled or stopped.
      stopping = false;
      return false;
    }
    // 不能无界等待备份：慢磁盘/大任务会让 HTTP 关闭流程卡死。
    // 超时后保持 stopping，等备份真正结束再自动复位，避免永久禁止聊天入口的手动备份。
    const settled = Promise.resolve(pending).then(
      () => 'done',
      error => {
        logger.warn?.(`[webConsole] 停止备份调度器失败：${error.message}`);
        return 'failed';
      },
    );
    let timer;
    let timedOut = false;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve('timeout');
      }, stopWaitMs);
      timer.unref?.();
    });
    try {
      await Promise.race([settled, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (timedOut) {
      logger.warn?.(`[webConsole] 停止备份调度器等待超时（${stopWaitMs}ms），备份仍在后台执行`);
      void settled.then(() => { stopping = false; });
      return true;
    }
    stopping = false;
    return false;
  }

  function buildScheduledBackupTaskPayload() {
    const backups = listBackups();
    const enabled = getEnabled() !== false;
    const latest = backups[0] || null;
    return {
      id: 'scheduled-config-backup',
      name: '配置定时备份',
      description: `每天自动把运行配置与 Agent 会话数据快照到 ${backupDir ? 'backups 目录' : '（未配置）'}，保留 ${getRetention()} 份，用于误改回滚与会话恢复。`,
      schedule: '每日一次（跨天首查触发，错过整天会在启动后补做）',
      nextRunAt: enabled ? new Date(Date.now() + CHECK_INTERVAL_MS).toISOString() : '',
      status: enabled ? 'enabled' : 'disabled',
      statusLabel: enabled ? (latest ? `已有 ${backups.length} 份备份` : '已启用（尚未产生备份）') : '已停用',
      detail: {
        enabledGroups: enabled ? `备份 ${backups.length} 份` : '已停用',
        sentToday: backups.filter(item => (
          getBackupDayKey(item.name) || getLocalDateKey(new Date(item.time))
        ) === getLocalDateKey()).length,
        retentionDays: getRetention(),
      },
      recentRuns: lastAttempt ? [{
        time: new Date(lastAttempt.at).toISOString(),
        groupId: '',
        groupName: lastAttempt.result.stamp,
        status: lastAttempt.result.success ? 'sent' : 'failed',
      }] : [],
      manual: {
        supported: true,
        action: 'run-scheduled-backup',
        label: '立即备份一次',
      },
    };
  }

  return { start, stop, runBackup, listBackups, resolveAgentDataBackup, buildScheduledBackupTaskPayload };
}
