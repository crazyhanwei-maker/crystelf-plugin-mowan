// 定时配置备份保留本地 JSON 原文（含密钥），与脱敏的手动导出互补。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { copyAgentBackupSnapshot, getAgentBackupPaths, inspectAgentBackupSummary, lstatIfPresent, validateAgentBackup } from './agentBackupStorage.js';

const BACKUP_NAME_PATTERN = /^config-backup-[A-Za-z0-9-]+$/;
const CRASH_ARTIFACT_PATTERN = /^\.config-backup-(?:staging|retired)-/;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

function syncDirectory(dir) {
  // Windows 不支持对目录句柄 fsync；文件同步仍执行。
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncTree(file) {
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(file)) syncTree(path.join(file, name));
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

function readConfigFiles(root) {
  const files = fs.readdirSync(root, { withFileTypes: true });
  let count = 0;
  let bytes = 0;
  for (const file of files) {
    if (!file.name.endsWith('.json') || file.isDirectory()) continue;
    if (!file.isFile()) throw new Error(`配置文件类型无效：${file.name}`);
    const data = fs.readFileSync(path.join(root, file.name));
    try {
      JSON.parse(data.toString('utf8'));
    } catch {
      throw new Error(`配置文件不是有效 JSON：${file.name}`);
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
  } = options;
  const snapshotAgentData = options.snapshotAgentData || (agentDataDir
    ? target => copyAgentBackupSnapshot(getAgentBackupPaths(agentDataDir), target)
    : null);
  const getRetention = () => Math.max(1, Math.floor(Number(getRetentionCount()) || 7));

  let interval = null;
  let warmup = null;
  let inFlight = null;
  let stopping = false;
  let lastRunAt = 0;
  let lastAttempt = null;

  // Enumerate only published directories. Invalid individual entries must not hide
  // neighboring backups or count toward retention.
  function readPublishedBackups() {
    if (!backupDir || !lstatIfPresent(backupDir)?.isDirectory()) return [];
    const backups = [];
    for (const name of fs.readdirSync(backupDir)) {
      if (!BACKUP_NAME_PATTERN.test(name)) continue;
      const target = path.join(backupDir, name);
      try {
        const stat = lstatIfPresent(target);
        if (!stat?.isDirectory()) continue;
        const config = readConfigFiles(target);
        if (!config.count) continue;
        const agentDir = path.join(target, 'agent-data');
        // 列表/任务中心只做摘要校验，避免每次刷新解析所有备份分片；
        // 真正恢复前 resolveAgentDataBackup 仍会执行严格校验。
        const agent = lstatIfPresent(agentDir) ? inspectAgentBackupSummary(agentDir) : null;
        backups.push({
          name,
          sizeBytes: config.bytes + (agent?.bytes || 0),
          time: stat.mtimeMs,
          hasAgentData: agent?.included === true,
          agentFileCount: agent?.fileCount || 0,
          agentBytes: agent?.bytes || 0,
        });
      } catch {
        // An incomplete or malformed legacy tree must not count toward retention.
      }
    }
    return backups.sort((a, b) => b.time - a.time || b.name.localeCompare(a.name));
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
  async function cleanupCrashArtifacts() {
    let entries;
    try {
      entries = await fsp.readdir(backupDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!CRASH_ARTIFACT_PATTERN.test(entry.name)) continue;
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

  async function performBackup(trigger) {
    let stage = '';
    let release;
    let agentData = null;
    const now = new Date();
    const stamp = `${getLocalDateKey(now)}-${now.toTimeString().slice(0, 8).replaceAll(':', '')}-${randomUUID()}`;
    try {
      if (!configDir || !backupDir) throw new Error('备份目录未配置');
      release = acquireOwnership();
      await fsp.mkdir(backupDir, { recursive: true });
      if (!lstatIfPresent(backupDir)?.isDirectory()) throw new Error('备份根目录无效');
      // 持有所有权后先清理上次崩溃留下的临时目录，再创建新的 staging。
      await cleanupCrashArtifacts();
      // Any staging tree left by a terminated process is outside the published namespace.
      stage = await fsp.mkdtemp(path.join(backupDir, '.config-backup-staging-'));
      let fileCount = 0;
      let totalBytes = 0;
      for (const name of await fsp.readdir(configDir)) {
        if (!name.endsWith('.json')) continue;
        const source = path.join(configDir, name);
        const stat = await fsp.lstat(source);
        if (stat.isDirectory()) continue;
        if (!stat.isFile()) throw new Error(`配置文件类型无效：${name}`);
        const target = path.join(stage, name);
        await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
        try {
          const contents = await fsp.readFile(target);
          JSON.parse(contents.toString('utf8'));
          totalBytes += contents.length;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new Error(`配置文件不是有效 JSON：${name}`);
        }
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

      const name = `config-backup-${stamp}`;
      const target = path.join(backupDir, name);
      const retention = getRetention();
      // 发布屏障：staging 内的文件先 fsync，rename 是原子提交点；随后同步父目录，
      // 再轮转旧备份。失败时 staging 仍在已发布命名空间之外，不会暴露半备份。
      syncTree(stage);
      await fsp.rename(stage, target);
      stage = '';
      try {
        syncDirectory(backupDir);
      } catch (error) {
        logger.warn?.(`[webConsole] 备份目录同步失败：${error.message}`);
      }
      lastRunAt = Date.now();
      let removed = 0;
      try {
        // Give the just-published backup a slot even on coarse timestamp filesystems.
        const existing = readPublishedBackups().filter(item => item.name !== name);
        for (const item of existing.slice(retention - 1)) {
          try {
            const retired = path.join(backupDir, `.config-backup-retired-${randomUUID()}`);
            await fsp.rename(path.join(backupDir, item.name), retired);
            try {
              syncDirectory(backupDir);
            } catch { /* 目录同步失败不影响删除旧备份。 */ }
            removed += 1;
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
      const message = error.message || '备份失败';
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
    return !lastRunAt || getLocalDateKey(new Date(lastRunAt)) !== getLocalDateKey();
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
    try {
      await inFlight;
    } catch (error) {
      logger.warn?.(`[webConsole] 停止备份调度器失败：${error.message}`);
    }
    // The chat entry point is also available with HTTP disabled or stopped.
    stopping = false;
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
        sentToday: backups.filter(item => getLocalDateKey(new Date(item.time)) === getLocalDateKey()).length,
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
