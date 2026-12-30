// 版本检查与安全更新：
// - 只读检查当前插件 Git 仓库状态与已配置远端（origin / origin2 等）的 dev 分支；
// - 预览远端更新：git fetch 后计算 ahead/behind、提交列表、变更文件、本地冲突文件；
// - 安全更新：仅允许 fast-forward；本地脏改动若与远端变更冲突，先备份到插件仓库之外再还原冲突文件，
//   未冲突的本地改动原样保留，绝不执行 reset --hard / clean -f 这类会丢数据的操作；
// - 后台任务状态持久化到数据目录，重启后若发现上次任务仍是 running 会标记为中断；
// - 重启接口：仅 pm2 托管环境执行延迟 exit 让 pm2 自动拉起，否则明确提示手动重启。

import child_process from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Path from '../../constants/path.js';
import {
  PUBLIC_REPOSITORY_URL,
  PUBLIC_REPOSITORY_URL_FALLBACK,
} from '../system/publicRepository.js';
import { createPluginUpdateBackupManager } from './pluginUpdateBackups.js';

const OVERVIEW_CHECK_TIMEOUT_MS = 12000;
const FETCH_TIMEOUT_MS = 90 * 1000;
const MERGE_TIMEOUT_MS = 120 * 1000;
const GIT_SHORT_TIMEOUT_MS = 30000;
const REMOTE_CHECK_CACHE_TTL_MS = 20 * 1000;
const RESTART_EXIT_DELAY_MS = 2500;
const MAX_LIST_ITEMS = 200;
const MAX_OUTPUT_CHARS = 120000;
const JOB_EVENT_LIMIT = 100;
const JOB_HISTORY_LIMIT = 12;
const STAGE_LABELS = Object.freeze({
  prepare: '准备',
  fetch: '拉取',
  backup: '备份',
  merge: '合并',
  done: '完成',
  failed: '失败',
  interrupted: '中断',
});
const STAGE_PROGRESS = Object.freeze({
  prepare: 12,
  fetch: 32,
  backup: 55,
  merge: 82,
  done: 100,
});

export function pluginUpdateStageLabel(stage = '') {
  return STAGE_LABELS[String(stage || '')] || String(stage || '');
}

export function pluginUpdateStageProgress(job = {}) {
  if (job?.status === 'success') return 100;
  if (job?.status === 'failed') return 100;
  const direct = STAGE_PROGRESS[String(job?.stage || '')];
  if (direct) return direct;
  const events = Array.isArray(job?.events) ? job.events : [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const value = STAGE_PROGRESS[String(events[i]?.stage || '')];
    if (value) return value;
  }
  return 12;
}

export function formatPluginUpdateNotification(job = {}) {
  if (!job || typeof job !== 'object') return '';
  const result = job.result && typeof job.result === 'object' ? job.result : null;
  if (job.status === 'running') return '';
  if (job.status === 'success' && (result?.alreadyUpToDate || result?.updated === false)) return '';
  const remoteName = job.remote?.name || result?.remote?.name || '-';
  const branch = job.branch || result?.branch || '-';
  const fromShort = String(job.fromHash || result?.fromHash || '').slice(0, 8) || '-';
  const toShort = String(job.toHash || result?.toHash || '').slice(0, 8) || '-';
  const lines = [];
  if (job.status === 'success') {
    const needsRestart = result?.requiresRestart === true;
    lines.push(needsRestart ? '【魔丸插件更新完成 · 需重启】✅' : '【魔丸插件更新完成】✅');
    lines.push(`仓库：${remoteName} / ${branch}`);
    lines.push(`提交：${fromShort} → ${toShort}${result ? `（${Number(result.commitCount || 0)} 个提交，${Number(result.filesChanged || 0)} 个文件）` : ''}`);
    if (result?.requiresDependencyInstall) {
      lines.push('依赖：package.json / lockfile 有变化，请先安装依赖再重启。');
    }
    lines.push(needsRestart
      ? '生效：包含后端/业务代码改动，请重启 Yunzai 进程后生效。'
      : '生效：仅前端静态/文档变更，刷新页面即可生效。');
    if (result?.backupDir) {
      lines.push('备份：冲突的本地改动已备份，可在控制台「更新备份」中预览并恢复。');
    }
  } else {
    lines.push(job.stage === 'interrupted'
      ? '【魔丸插件更新中断】⚠️'
      : '【魔丸插件更新失败】❌');
    lines.push(`仓库：${remoteName} / ${branch}`);
    if (job.code) lines.push(`错误代码：${job.code}`);
    if (job.error) lines.push(`原因：${String(job.error).slice(0, 600)}`);
    if (result?.backupDir || job.backupDir) {
      lines.push(`备份目录：${result?.backupDir || job.backupDir}`);
    }
  }
  if (job.id) lines.push(`任务：${job.id}`);
  return lines.join('\n');
}

const MANIFEST_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

const STATIC_ONLY_PREFIXES = Object.freeze([
  'lib/webConsole/public/',
  'docs/',
  '.github/',
]);

const STATIC_ONLY_FILES = Object.freeze([
  'README.md',
  'GIT.md',
  'LICENSE',
  'LICENSE.md',
]);

function fallbackHttpError(statusCode = 500, message = 'Internal Server Error', code = '') {
  const error = new Error(String(message || 'Internal Server Error'));
  error.statusCode = Math.min(599, Math.max(400, Number(statusCode || 500)));
  if (code) error.code = String(code);
  return error;
}

function normalizePathForCompare(value = '') {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function normalizeRelPath(value = '') {
  return String(value || '').replace(/\\/g, '/').replace(/^\.?\//, '');
}

function isSafeRelativePath(value = '') {
  const normalized = normalizeRelPath(value);
  if (!normalized) return false;
  if (path.isAbsolute(value)) return false;
  const parts = normalized.split('/');
  return !parts.some(part => part === '..' || part === '');
}

function sanitizeUrlForDisplay(value = '') {
  const text = String(value || '').trim();
  if (!text) return '';
  let sanitized = text.replace(/\/\/[^/@\s]+@/g, '//***@');
  sanitized = sanitized.replace(/([?&](?:token|access_token|private_token|auth|password|passwd|secret)=)[^&\s]+/gi, '$1***');
  return sanitized;
}

function sanitizeErrorText(value = '') {
  return String(value || '')
    .replace(/\/\/[^/@\s]+@/g, '//***@')
    .replace(/([?&](?:token|access_token|private_token|auth|password|passwd|secret)=)[^&\s]+/gi, '$1***')
    .slice(0, 4000);
}

function trimOutputTail(value = '', max = MAX_OUTPUT_CHARS) {
  const text = String(value || '');
  return text.length > max ? text.slice(text.length - max) : text;
}

function readPackageVersion(pluginRoot = '') {
  try {
    const file = path.join(pluginRoot, 'package.json');
    if (!fs.existsSync(file)) return '';
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return String(parsed?.version || '').trim();
  } catch {
    return '';
  }
}

function formatStamp(ms = Date.now()) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function makeJobId() {
  return `vu-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function pathsOverlap(a = '', b = '') {
  const left = normalizeRelPath(a);
  const right = normalizeRelPath(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function isRestartRequiredPath(filePath = '') {
  const normalized = normalizeRelPath(filePath);
  if (!normalized) return false;
  if (STATIC_ONLY_FILES.includes(normalized)) return false;
  if (STATIC_ONLY_PREFIXES.some(prefix => normalized.startsWith(prefix))) return false;
  return true;
}

export function isDependencyManifestPath(filePath = '') {
  const normalized = normalizeRelPath(filePath);
  if (!normalized) return false;
  const base = normalized.split('/').pop();
  return MANIFEST_FILES.includes(base);
}

function parsePorcelainStatus(output = '') {
  const dirtyTracked = [];
  const untracked = [];
  const lines = String(output || '').split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine) continue;
    const line = rawLine.replace(/\r$/, '');
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    let filePart = line.slice(3);
    if (filePart.includes(' -> ')) {
      filePart = filePart.split(' -> ').pop();
    }
    const cleaned = filePart.replace(/^"(.*)"$/, '$1');
    if (!cleaned) continue;
    if (code === '??') {
      untracked.push(normalizeRelPath(cleaned));
      continue;
    }
    if (code === '!!') continue;
    dirtyTracked.push({
      status: code.trim() || code,
      x: code[0],
      y: code[1],
      path: normalizeRelPath(cleaned),
    });
  }
  return { dirtyTracked, untracked };
}

function parseNameStatus(output = '') {
  const files = [];
  const lines = String(output || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = String(parts[0] || '').trim();
    if (!status) continue;
    if (parts.length >= 3) {
      files.push({
        status,
        path: normalizeRelPath(parts[2]),
        from: normalizeRelPath(parts[1]),
      });
      continue;
    }
    if (parts.length >= 2) {
      files.push({
        status,
        path: normalizeRelPath(parts[1]),
        from: '',
      });
    }
  }
  return files;
}

function parseLogOutput(output = '') {
  const commits = [];
  const lines = String(output || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    const parts = line.split('\x1f');
    if (parts.length < 5) continue;
    commits.push({
      hash: parts[0].trim(),
      shortHash: parts[1].trim(),
      author: parts[2].trim(),
      date: parts[3].trim(),
      subject: parts[4].trim(),
    });
  }
  return commits;
}

function parseShortStat(value = '') {
  const text = String(value || '').trim();
  const filesMatch = text.match(/(\d+)\s+files?\s+changed/);
  const insertMatch = text.match(/(\d+)\s+insertions?\(\+\)/);
  const deleteMatch = text.match(/(\d+)\s+deletions?\(-\)/);
  return {
    text,
    files: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: insertMatch ? Number(insertMatch[1]) : 0,
    deletions: deleteMatch ? Number(deleteMatch[1]) : 0,
  };
}

export function createPluginUpdateConsole(options = {}) {
  const logger = options.logger || { info: () => {}, warn: () => {}, error: () => {} };
  const createHttpError = typeof options.createHttpError === 'function'
    ? options.createHttpError
    : fallbackHttpError;
  const pluginRoot = path.resolve(options.pluginRoot || Path.root || process.cwd());
  const backupRoot = path.resolve(options.backupRoot || path.join(Path.config || pluginRoot, 'backups', 'plugin-update'));
  const stateFile = path.resolve(options.stateFile || path.join(Path.data || path.join(Path.config || pluginRoot, 'data'), 'plugin-update-state.json'));
  const remoteCheckTtlMs = Math.max(0, Number(options.remoteCheckCacheTtlMs ?? REMOTE_CHECK_CACHE_TTL_MS) || 0);
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const isPm2Managed = typeof options.isPm2Managed === 'function'
    ? options.isPm2Managed
    : (() => {
      if (typeof options.isPm2Managed === 'boolean') return options.isPm2Managed;
      return Boolean(
        process.env.pm_id
        || process.env.PM2_HOME
        || process.env.pm_exec_path
        || process.env.pm2_id,
      );
    });
  const scheduleExit = typeof options.scheduleExit === 'function'
    ? options.scheduleExit
    : ((fn, delayMs) => {
      const timer = setTimeout(fn, delayMs);
      if (typeof timer?.unref === 'function') timer.unref();
      return timer;
    });
  const runGitCommand = typeof options.runGit === 'function' ? options.runGit : null;

  const remoteCheckCache = new Map();
  const notifyMasters = typeof options.notifyMasters === 'function' ? options.notifyMasters : null;
  const notifyWechatBridge = typeof options.notifyWechatBridge === 'function' ? options.notifyWechatBridge : null;
  let activeJob = null;
  let lastJob = null;
  let jobHistory = [];
  let activeCompletionPromise = null;
  let pendingNotificationChain = Promise.resolve();

  const backupManager = createPluginUpdateBackupManager({
    pluginRoot,
    backupRoot,
    settingsFile: options.backupSettingsFile || path.join(path.dirname(stateFile), 'plugin-update-backup-settings.json'),
    logger,
    createHttpError,
    now: nowFn,
    runGit: (args, opts) => runGit(args, opts),
    getActiveJob: () => activeJob || lastJob,
    listScheduledBackups: options.listScheduledBackups,
  });

  function clonePlain(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
  }

  function gitEnv() {
    const ceilingDir = path.dirname(pluginRoot);
    return {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=8' }),
      ...(ceilingDir ? { GIT_CEILING_DIRECTORIES: ceilingDir } : {}),
    };
  }

  async function runGit(args = [], opts = {}) {
    if (runGitCommand) {
      return runGitCommand(args, opts);
    }
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs || GIT_SHORT_TIMEOUT_MS) || GIT_SHORT_TIMEOUT_MS);
    const trimResult = opts.trim !== false;
    return new Promise(resolve => {
      let child;
      try {
        child = child_process.spawn('git', args, {
          cwd: opts.cwd || pluginRoot,
          env: gitEnv(),
          shell: false,
          windowsHide: true,
        });
      } catch (error) {
        resolve({ status: 127, stdout: '', stderr: String(error?.message || error), error });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result.error && result.error.code === 'ENOENT') {
          resolve({ ...result, stderr: result.stderr || '未找到 git 命令' });
          return;
        }
        resolve(result);
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        finish({
          status: 124,
          stdout: trimResult ? stdout.trim() : stdout,
          stderr: `git ${args[0] || ''} 执行超时`,
          error: Object.assign(new Error('GIT_TIMEOUT'), { code: 'GIT_TIMEOUT' }),
        });
      }, timeoutMs);
      child.stdout?.on('data', chunk => {
        stdout = trimOutputTail(stdout + String(chunk || ''));
      });
      child.stderr?.on('data', chunk => {
        stderr = trimOutputTail(stderr + String(chunk || ''));
      });
      child.on('error', error => {
        finish({ status: 127, stdout: '', stderr: error?.message || String(error), error });
      });
      child.on('close', code => {
        finish({
          status: Number(code || 0),
          stdout: trimResult ? stdout.trim() : stdout,
          stderr: trimResult ? stderr.trim() : stderr,
        });
      });
    });
  }

  async function runGitOk(args = [], opts = {}) {
    const result = await runGit(args, opts);
    if (result.status !== 0) {
      const detail = sanitizeErrorText(result.stderr || result.stdout || `git ${args[0] || ''} 执行失败`);
      const error = createHttpError(opts.errorStatus || 500, detail, opts.errorCode || 'GIT_COMMAND_FAILED');
      error.gitResult = result;
      throw error;
    }
    return String(result.stdout || '').trim();
  }

  async function isGitRepoTopLevel() {
    if (!fs.existsSync(path.join(pluginRoot, '.git'))) return false;
    try {
      const top = await runGitOk(['rev-parse', '--show-toplevel'], { timeoutMs: GIT_SHORT_TIMEOUT_MS });
      let resolvedTop = top;
      try { resolvedTop = fs.realpathSync.native(top); } catch { /* keep raw */ }
      let resolvedRoot = pluginRoot;
      try { resolvedRoot = fs.realpathSync.native(pluginRoot); } catch { /* keep raw */ }
      return normalizePathForCompare(resolvedTop) === normalizePathForCompare(resolvedRoot);
    } catch {
      return false;
    }
  }

  async function readBranch() {
    const res = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: GIT_SHORT_TIMEOUT_MS });
    if (res.status !== 0) return '';
    const branch = String(res.stdout || '').trim();
    return branch && branch !== 'HEAD' ? branch : '';
  }

  async function readHead() {
    const res = await runGit(['rev-parse', 'HEAD'], { timeoutMs: GIT_SHORT_TIMEOUT_MS });
    return res.status === 0 ? String(res.stdout || '').trim() : '';
  }

  async function readDirtyState() {
    const res = await runGit(['status', '--porcelain=v1', '--untracked-files=all'], {
      timeoutMs: GIT_SHORT_TIMEOUT_MS,
      trim: false,
    });
    if (res.status !== 0) {
      throw createHttpError(409, sanitizeErrorText(res.stderr || '读取工作区状态失败'), 'GIT_STATUS_FAILED');
    }
    const parsed = parsePorcelainStatus(res.stdout);
    return {
      isClean: parsed.dirtyTracked.length === 0 && parsed.untracked.length === 0,
      trackedCount: parsed.dirtyTracked.length,
      untrackedCount: parsed.untracked.length,
      dirtyTracked: parsed.dirtyTracked.slice(0, MAX_LIST_ITEMS),
      untracked: parsed.untracked.slice(0, MAX_LIST_ITEMS),
      truncated: parsed.dirtyTracked.length > MAX_LIST_ITEMS || parsed.untracked.length > MAX_LIST_ITEMS,
    };
  }

  async function readRemotes() {
    const res = await runGit(['remote', '-v'], { timeoutMs: GIT_SHORT_TIMEOUT_MS });
    const byName = new Map();
    if (res.status === 0) {
      for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const match = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/);
        if (!match) continue;
        const name = match[1];
        if (match[3] !== 'fetch') continue;
        if (!byName.has(name)) {
          byName.set(name, { name, url: match[2] });
        }
      }
    }
    const remotes = Array.from(byName.values());
    const rank = name => (name === 'origin' ? 0 : (name === 'origin2' ? 1 : 2));
    remotes.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
    if (remotes.length === 0) {
      // 没有配置远端时回退公开仓库地址，仍只做只读检查与显式预览。
      remotes.push(
        { name: 'public-gitee', url: PUBLIC_REPOSITORY_URL },
        { name: 'public-github', url: PUBLIC_REPOSITORY_URL_FALLBACK },
      );
    }
    return remotes.slice(0, 8).map(item => ({
      ...item,
      urlDisplay: sanitizeUrlForDisplay(item.url),
    }));
  }

  function relationFromHashes(localHash = '', remoteHash = '') {
    if (!localHash || !remoteHash) return 'unknown';
    if (localHash === remoteHash) return 'up_to_date';
    return 'remote_newer';
  }

  async function objectExistsLocally(hash = '') {
    if (!/^[0-9a-f]{7,64}$/i.test(String(hash || ''))) return false;
    const res = await runGit(['cat-file', '-e', `${hash}^{commit}`], { timeoutMs: GIT_SHORT_TIMEOUT_MS });
    return res.status === 0;
  }

  async function isAncestor(ancestor = '', descendant = '') {
    const res = await runGit(['merge-base', '--is-ancestor', ancestor, descendant], { timeoutMs: GIT_SHORT_TIMEOUT_MS });
    if (res.status === 0) return true;
    if (res.status === 1) return false;
    throw createHttpError(500, sanitizeErrorText(res.stderr || '比较 Git 提交关系失败'), 'GIT_RELATION_FAILED');
  }

  async function computeRelation(localHash = '', remoteHash = '') {
    if (!localHash || !remoteHash) return 'unknown';
    if (localHash === remoteHash) return 'up_to_date';
    if (!(await objectExistsLocally(remoteHash))) return 'remote_newer';
    if (await isAncestor(remoteHash, localHash)) return 'local_ahead';
    if (await isAncestor(localHash, remoteHash)) return 'behind';
    return 'diverged';
  }

  async function lsRemoteHead(target = '', branch = '') {
    const res = await runGit(
      ['ls-remote', '--heads', target, `refs/heads/${branch}`],
      { timeoutMs: OVERVIEW_CHECK_TIMEOUT_MS },
    );
    if (res.status !== 0) {
      throw createHttpError(502, sanitizeErrorText(res.stderr || res.stdout || '无法连接远端'), 'REMOTE_CHECK_FAILED');
    }
    const line = String(res.stdout || '').split(/\r?\n/).find(Boolean) || '';
    const hash = line.split(/\s+/)[0] || '';
    if (!/^[0-9a-f]{7,64}$/i.test(hash)) {
      throw createHttpError(502, `远端分支 ${branch} 不存在或无法读取`, 'REMOTE_BRANCH_NOT_FOUND');
    }
    return hash;
  }

  async function checkRemote(remote = {}, branch = '', optionsForCheck = {}) {
    const cacheKey = `${remote.name}|${remote.url}|${branch}`;
    const cacheEnabled = optionsForCheck.force !== true && remoteCheckTtlMs > 0;
    if (cacheEnabled) {
      const cached = remoteCheckCache.get(cacheKey);
      if (cached && nowFn() - cached.at < remoteCheckTtlMs) {
        return { ...cached.value };
      }
    }
    const base = {
      id: remote.name,
      name: remote.name,
      url: remote.urlDisplay || sanitizeUrlForDisplay(remote.url),
      branch,
      reachable: false,
      remoteCommit: '',
      remoteCommitShort: '',
      relation: 'unknown',
      statusText: '',
      error: '',
      checkedAt: new Date(nowFn()).toISOString(),
    };
    let value;
    try {
      const remoteCommit = await lsRemoteHead(remote.name, branch);
      const localHash = optionsForCheck.localHash || await readHead();
      const relation = await computeRelation(localHash, remoteCommit);
      value = {
        ...base,
        reachable: true,
        remoteCommit,
        remoteCommitShort: remoteCommit.slice(0, 8),
        relation,
        statusText: relationLabel(relation),
      };
    } catch (error) {
      value = {
        ...base,
        reachable: false,
        relation: 'error',
        statusText: '检查失败',
        error: sanitizeErrorText(error?.message || String(error)),
      };
    }
    if (remoteCheckTtlMs > 0) {
      remoteCheckCache.set(cacheKey, { at: nowFn(), value });
    }
    return value;
  }

  function relationLabel(relation = '') {
    switch (relation) {
      case 'up_to_date': return '已是最新';
      case 'behind': return '可更新';
      case 'remote_newer': return '远端有新提交';
      case 'local_ahead': return '本地领先';
      case 'diverged': return '已分叉';
      default: return '未知';
    }
  }

  async function buildOverviewPayload(query = {}) {
    const force = query?.refresh === true || query?.refresh === '1';
    const checkedAtMs = nowFn();
    if (!(await isGitRepoTopLevel())) {
      return {
        success: true,
        isGitRepo: false,
        error: '当前插件目录不是独立的 Git 仓库，无法检查或安全更新。请使用 git clone 方式部署。',
        generatedAt: new Date(checkedAtMs).toISOString(),
        local: {
          version: readPackageVersion(pluginRoot),
          branch: '',
          head: '',
          headShort: '',
          dirty: { isClean: true, trackedCount: 0, untrackedCount: 0, dirtyTracked: [], untracked: [], truncated: false },
        },
        remotes: [],
        restart: { available: isPm2Managed(), mode: isPm2Managed() ? 'pm2' : 'manual' },
      };
    }

    const [branch, head, dirty, remotes] = await Promise.all([
      readBranch(),
      readHead(),
      readDirtyState(),
      readRemotes(),
    ]);
    const remoteResults = await Promise.all(remotes.map(remote => (
      branch
        ? checkRemote(remote, branch, { force, localHash: head })
        : Promise.resolve({
          id: remote.name,
          name: remote.name,
          url: remote.urlDisplay,
          branch: '',
          reachable: false,
          remoteCommit: '',
          remoteCommitShort: '',
          relation: 'unknown',
          statusText: '无法检查',
          error: '当前仓库处于 detached HEAD，无法确定要检查的分支',
          checkedAt: new Date(nowFn()).toISOString(),
        })
    )));
    const pm2 = isPm2Managed();
    return {
      success: true,
      isGitRepo: true,
      generatedAt: new Date(checkedAtMs).toISOString(),
      local: {
        version: readPackageVersion(pluginRoot),
        branch,
        head,
        headShort: head.slice(0, 8),
        dirty,
        detached: !branch,
      },
      remotes: remoteResults,
      restart: {
        available: pm2,
        mode: pm2 ? 'pm2' : 'manual',
        message: pm2
          ? '当前进程由 pm2 托管，更新后可由控制台安全重启。'
          : '当前进程不是 pm2 托管，更新后需要你手动重启 Yunzai 进程。',
      },
      task: getPluginUpdateTaskPayload().job,
    };
  }

  function resolveRemoteByName(remoteName = '') {
    const requested = String(remoteName || '').trim();
    return readRemotes().then(remotes => {
      const found = remotes.find(item => item.name === requested)
        || remotes.find(item => item.urlDisplay === requested)
        || remotes.find(item => item.url === requested);
      if (!found) {
        throw createHttpError(400, `未找到远端 ${requested || '(空)'}，请刷新仓库状态后重试`, 'REMOTE_NOT_FOUND');
      }
      return found;
    });
  }

  function ensureBranchMatches(repoBranch = '', requestedBranch = '') {
    if (!repoBranch) {
      throw createHttpError(409, '当前仓库处于 detached HEAD，无法安全更新当前分支', 'DETACHED_HEAD');
    }
    const wanted = String(requestedBranch || '').trim();
    if (wanted && wanted !== repoBranch) {
      throw createHttpError(400, `只能更新当前所在分支 ${repoBranch}（请求为 ${wanted}）`, 'BRANCH_MISMATCH');
    }
  }

  async function fetchRemoteBranch(target = {}, branch = '') {
    const res = await runGit(
      ['fetch', '--no-tags', target.name, `refs/heads/${branch}`],
      { timeoutMs: FETCH_TIMEOUT_MS },
    );
    if (res.status !== 0) {
      throw createHttpError(502, sanitizeErrorText(res.stderr || res.stdout || '拉取远端信息失败'), 'REMOTE_FETCH_FAILED');
    }
    const remoteHashRes = await runGit(['rev-parse', 'FETCH_HEAD'], { timeoutMs: GIT_SHORT_TIMEOUT_MS });
    const remoteHash = res.status === 0 ? String(remoteHashRes.stdout || '').trim() : '';
    if (remoteHashRes.status !== 0 || !/^[0-9a-f]{7,64}$/i.test(remoteHash)) {
      throw createHttpError(502, '无法解析远端分支提交', 'REMOTE_FETCH_FAILED');
    }
    return remoteHash;
  }

  async function readCommitList(localHash = '', remoteHash = '') {
    const res = await runGit(
      ['log', '-n', '60', '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s', `${localHash}..${remoteHash}`],
      { timeoutMs: GIT_SHORT_TIMEOUT_MS },
    );
    return res.status === 0 ? parseLogOutput(res.stdout) : [];
  }

  async function readDiffFiles(localHash = '', remoteHash = '') {
    const res = await runGit(
      ['diff', '--name-status', '-M', localHash, remoteHash],
      { timeoutMs: GIT_SHORT_TIMEOUT_MS },
    );
    return res.status === 0 ? parseNameStatus(res.stdout) : [];
  }

  async function buildCollisionPlan(dirty = {}, files = []) {
    const changedPaths = [];
    for (const file of files) {
      if (file.path) changedPaths.push(file.path);
      if (file.from) changedPaths.push(file.from);
    }
    const trackedCollisions = (dirty.dirtyTracked || []).filter(item => (
      changedPaths.some(changed => pathsOverlap(item.path, changed))
    ));
    const untrackedCollisions = (dirty.untracked || []).filter(item => (
      changedPaths.some(changed => pathsOverlap(item, changed))
    ));
    return {
      tracked: trackedCollisions,
      untracked: untrackedCollisions,
      all: [
        ...trackedCollisions.map(item => ({ type: 'tracked', status: item.status, path: item.path })),
        ...untrackedCollisions.map(item => ({ type: 'untracked', status: '??', path: item })),
      ],
    };
  }

  async function buildPreviewForCommits({ remote, branch, localHash, remoteHash, dirty, files, commits, shortStat }) {
    const relation = await computeRelation(localHash, remoteHash);
    const updateAvailable = relation === 'behind' || relation === 'remote_newer';
    const collisionPlan = await buildCollisionPlan(dirty, files);
    const requiresRestart = files.some(file => isRestartRequiredPath(file.path) || (file.from && isRestartRequiredPath(file.from)));
    const requiresDependencyInstall = files.some(file => isDependencyManifestPath(file.path) || (file.from && isDependencyManifestPath(file.from)));
    const warnings = [];
    if (relation === 'remote_newer') {
      warnings.push('远端提交尚未在本地找到祖先关系，请先拉取预览后再决定更新。');
    }
    if (relation === 'local_ahead') warnings.push('本地分支领先远端，无需更新。');
    if (relation === 'diverged') warnings.push('本地与远端已分叉，无法通过 ff-only 安全更新，请手动处理。');
    if (relation === 'up_to_date') warnings.push('当前分支已与远端一致。');
    if (collisionPlan.all.length > 0) {
      warnings.push(`有 ${collisionPlan.all.length} 个本地改动与远端变更冲突，更新前会自动备份到插件目录之外再还原冲突文件。`);
    }
    const nonCollidingDirty = (dirty.dirtyTracked?.length || 0) - collisionPlan.tracked.length
      + (dirty.untracked?.length || 0) - collisionPlan.untracked.length;
    if (nonCollidingDirty > 0) {
      warnings.push(`另有多达 ${nonCollidingDirty} 个未冲突的本地改动会原样保留。`);
    }
    if (requiresDependencyInstall) {
      warnings.push('依赖清单（package.json / lockfile）有变化，更新后可能需要先安装依赖再重启。');
    }
    return {
      success: true,
      checkedAt: new Date(nowFn()).toISOString(),
      remote: {
        name: remote.name,
        url: remote.urlDisplay || sanitizeUrlForDisplay(remote.url),
        branch,
      },
      branch,
      localHash,
      localShort: localHash.slice(0, 8),
      remoteHash,
      remoteShort: remoteHash.slice(0, 8),
      relation,
      state: relation,
      statusText: relationLabel(relation),
      updateAvailable,
      canApply: relation === 'behind',
      localAhead: relation === 'local_ahead',
      diverged: relation === 'diverged',
      commits: commits.slice(0, 60),
      commitCount: commits.length,
      files: files.slice(0, MAX_LIST_ITEMS),
      fileCount: files.length,
      shortStat: shortStat || { text: '', files: files.length, insertions: 0, deletions: 0 },
      dirty,
      collisions: collisionPlan,
      requiresBackup: collisionPlan.all.length > 0,
      requiresRestart,
      requiresDependencyInstall,
      manifestChanged: requiresDependencyInstall,
      warnings,
    };
  }

  async function previewUpdatePayload(body = {}) {
    const remoteName = String(body?.remote || body?.remoteName || '').trim();
    if (!(await isGitRepoTopLevel())) {
      throw createHttpError(409, '当前插件目录不是独立的 Git 仓库，无法预览更新', 'NOT_GIT_REPO');
    }
    const [branch, localHash, dirty] = await Promise.all([readBranch(), readHead(), readDirtyState()]);
    ensureBranchMatches(branch, body?.branch);
    const remotes = await readRemotes();
    const remote = remotes.find(item => item.name === remoteName)
      || (remoteName ? null : remotes[0]);
    if (!remote) {
      throw createHttpError(400, `未找到远端 ${remoteName || '(空)'}`, 'REMOTE_NOT_FOUND');
    }
    const remoteHash = await fetchRemoteBranch(remote, branch);
    const [commits, files, shortStatRes] = await Promise.all([
      branch && localHash && remoteHash
        ? readCommitList(localHash, remoteHash)
        : Promise.resolve([]),
      branch && localHash && remoteHash
        ? readDiffFiles(localHash, remoteHash)
        : Promise.resolve([]),
      branch && localHash && remoteHash
        ? runGit(['diff', '--shortstat', localHash, remoteHash], { timeoutMs: GIT_SHORT_TIMEOUT_MS })
        : Promise.resolve({ status: 0, stdout: '' }),
    ]);
    return buildPreviewForCommits({
      remote,
      branch,
      localHash,
      remoteHash,
      dirty,
      files,
      commits,
      shortStat: parseShortStat(shortStatRes.stdout),
    });
  }

  function serializeJob(job = null) {
    if (!job) return null;
    return clonePlain(job) || { ...job };
  }

  function upsertJobHistory(job = null) {
    const serialized = serializeJob(job);
    if (!serialized) return;
    const id = String(serialized.id || '');
    if (id) {
      jobHistory = [serialized, ...jobHistory.filter(item => item?.id !== id)].slice(0, JOB_HISTORY_LIMIT);
    } else {
      jobHistory = [serialized, ...jobHistory].slice(0, JOB_HISTORY_LIMIT);
    }
  }

  function saveJob(job = null) {
    if (!job) return;
    try {
      upsertJobHistory(job);
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({
        updatedAt: new Date(nowFn()).toISOString(),
        job: serializeJob(job),
        jobs: jobHistory,
      }, null, 2));
    } catch (error) {
      logger.warn?.(`[plugin-update] 持久化更新任务状态失败: ${error?.message || error}`);
    }
  }

  function markInterruptedJob(job = {}) {
    if (!job || job.status !== 'running') return false;
    job.status = 'failed';
    job.stage = 'interrupted';
    job.code = 'PROCESS_RESTARTED';
    job.error = '上次更新任务因进程重启而中断，当前仓库状态未知，请重新检查后再操作。';
    job.finishedAtMs = nowFn();
    pushJobEvent(job, 'error', 'interrupted', job.error);
    return true;
  }

  function loadPersistedJob() {
    try {
      if (!fs.existsSync(stateFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const primary = parsed?.job && typeof parsed.job === 'object' ? parsed.job : null;
      const listed = Array.isArray(parsed?.jobs) ? parsed.jobs.filter(item => item && typeof item === 'object') : [];
      const combined = [];
      const seen = new Set();
      for (const candidate of [primary, ...listed]) {
        if (!candidate) continue;
        const key = String(candidate.id || '');
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        combined.push(candidate);
      }
      if (!combined.length) return null;
      const interrupted = [];
      const normalized = combined.slice(0, JOB_HISTORY_LIMIT).map(item => {
        if (markInterruptedJob(item)) interrupted.push(item);
        return item;
      });
      jobHistory = normalized;
      lastJob = normalized.find(item => primary && item.id === primary.id) || normalized[0];
      if (interrupted.length) {
        saveJob(lastJob);
        for (const job of interrupted) {
          queueJobNotification(job, { persist: true });
        }
      }
      return lastJob;
    } catch {
      return null;
    }
  }

  function pushJobEvent(job = {}, level = 'info', stage = '', message = '') {
    if (!job) return;
    const events = Array.isArray(job.events) ? job.events : [];
    const text = sanitizeErrorText(message);
    events.push({
      time: new Date(nowFn()).toISOString(),
      level: level === 'error' ? 'error' : (level === 'warn' ? 'warn' : 'info'),
      stage: String(stage || job.stage || ''),
      message: text,
    });
    job.events = events.slice(-JOB_EVENT_LIMIT);
  }

  function updateJobStage(job = {}, stage = '', message = '', level = 'info') {
    if (!job) return;
    job.stage = String(stage || job.stage || '');
    pushJobEvent(job, level, job.stage, message);
    saveJob(job);
  }

  async function finalizeJobNotification(job = {}, { persist = false } = {}) {
    if (!job || job.status === 'running') return null;
    if (job.notification && job.notification.status && job.notification.status !== 'pending') {
      return job.notification;
    }
    const text = formatPluginUpdateNotification(job);
    if (!text) {
      job.notification = {
        status: 'skipped',
        reason: job.result?.alreadyUpToDate || job.result?.updated === false ? 'already_up_to_date' : 'no_message',
        at: new Date(nowFn()).toISOString(),
      };
      saveJob(job);
      return job.notification;
    }
    const channels = {};
    let attempted = false;
    let qqStatus = '';
    let wechatOk = false;
    if (notifyMasters) {
      attempted = true;
      try {
        const result = await notifyMasters(text, { label: '插件版本更新', persist: persist || job.stage === 'interrupted' });
        if (typeof result === 'string') {
          qqStatus = result;
          channels.qq = result;
        } else if (result && typeof result === 'object') {
          if (Number(result.sent || 0) > 0) qqStatus = 'sent';
          else if (result.queued || result.noMasters) qqStatus = 'queued';
          else qqStatus = 'failed';
          channels.qq = result;
        } else {
          qqStatus = result ? 'sent' : 'failed';
          channels.qq = result;
        }
      } catch (error) {
        qqStatus = 'failed';
        channels.qq = { error: sanitizeErrorText(error?.message || String(error)) };
      }
    }
    if (notifyWechatBridge) {
      attempted = true;
      try {
        const result = await notifyWechatBridge(text, { label: '插件版本更新' });
        channels.wechat = result && typeof result === 'object' ? result : { ok: Boolean(result) };
        wechatOk = result?.ok === true || result === true;
      } catch (error) {
        channels.wechat = { ok: false, error: sanitizeErrorText(error?.message || String(error)) };
      }
    }
    let status = 'disabled';
    if (attempted) {
      if (qqStatus === 'sent' || wechatOk) status = 'sent';
      else if (qqStatus === 'queued') status = 'queued';
      else status = 'failed';
    }
    job.notification = {
      status,
      label: '插件版本更新',
      at: new Date(nowFn()).toISOString(),
      channels,
    };
    saveJob(job);
    return job.notification;
  }

  function queueJobNotification(job = {}, opts = {}) {
    if (!job) return Promise.resolve(null);
    if (job.notification && job.notification.status && job.notification.status !== 'pending') {
      return Promise.resolve(job.notification);
    }
    job.notification = { status: 'pending', at: new Date(nowFn()).toISOString() };
    pendingNotificationChain = pendingNotificationChain
      .catch(() => {})
      .then(() => finalizeJobNotification(job, opts));
    return pendingNotificationChain;
  }

  function listPluginUpdateTasks(optionsForList = {}) {
    const rawLimit = Number(optionsForList?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : JOB_HISTORY_LIMIT;
    const source = jobHistory.length ? jobHistory : [serializeJob(activeJob || lastJob)].filter(Boolean);
    return source.slice(0, limit).map(serializeJob).filter(Boolean);
  }

  async function waitForPluginUpdateIdle() {
    try {
      if (activeCompletionPromise) await activeCompletionPromise;
      await pendingNotificationChain;
    } catch { /* ignore */ }
    return getPluginUpdateTaskPayload();
  }

  function safeBackupRelPath(relPath = '') {
    const normalized = normalizeRelPath(relPath);
    if (!isSafeRelativePath(normalized)) {
      throw createHttpError(400, `不安全的文件路径：${relPath}`, 'UNSAFE_PATH');
    }
    return normalized;
  }

  function createBackupDir(jobId = '') {
    const dir = path.join(backupRoot, `${formatStamp(nowFn())}-${String(jobId).slice(-6)}`);
    fs.mkdirSync(path.join(dir, 'tracked'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'untracked'), { recursive: true });
    return dir;
  }

  async function backupAndClearCollisions({ job, dirty, collisions, fromHash, toHash, remote, branch }) {
    const tracked = [];
    const untracked = [];
    if (!collisions.all.length) {
      return { backupDir: '', tracked, untracked, patchSaved: false };
    }
    const backupDir = createBackupDir(job.id);
    const backup = { backupDir, tracked, untracked, patchSaved: false };
    const trackedRels = [];
    try {
      for (const item of collisions.tracked) {
        const rel = safeBackupRelPath(item.path);
        trackedRels.push(rel);
        const src = path.join(pluginRoot, rel);
        const dest = path.join(backupDir, 'tracked', rel);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(src, dest);
          tracked.push({ path: rel, existed: true, backupPath: dest, status: item.status || '' });
        } else {
          tracked.push({ path: rel, existed: false, backupPath: '', status: item.status || '' });
        }
      }
      for (const rawPath of collisions.untracked) {
        const rel = safeBackupRelPath(rawPath);
        const src = path.join(pluginRoot, rel);
        const dest = path.join(backupDir, 'untracked', rel);
        if (fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          try {
            fs.renameSync(src, dest);
          } catch (error) {
            if (error?.code === 'EXDEV') {
              fs.copyFileSync(src, dest);
              fs.unlinkSync(src);
            } else {
              throw error;
            }
          }
          untracked.push({ path: rel, existed: true, backupPath: dest });
        } else {
          untracked.push({ path: rel, existed: false, backupPath: '' });
        }
      }
      let patchSaved = false;
      if (trackedRels.length > 0) {
        const patchRes = await runGit(
          ['diff', 'HEAD', '--binary', '--', ...trackedRels],
          { timeoutMs: GIT_SHORT_TIMEOUT_MS },
        );
        if (patchRes.status === 0 && String(patchRes.stdout || '').trim()) {
          fs.writeFileSync(path.join(backupDir, 'tracked-changes.patch'), patchRes.stdout, 'utf8');
          patchSaved = true;
        }
      }
      backup.patchSaved = patchSaved;
      if (trackedRels.length > 0) {
        const checkoutRes = await runGit(
          ['checkout', 'HEAD', '--', ...trackedRels],
          { timeoutMs: GIT_SHORT_TIMEOUT_MS },
        );
        if (checkoutRes.status !== 0) {
          throw createHttpError(
            500,
            `还原冲突的本地改动失败：${sanitizeErrorText(checkoutRes.stderr || checkoutRes.stdout)}`,
            'RESTORE_FAILED',
          );
        }
      }
      const manifest = {
        jobId: job.id,
        createdAt: new Date(nowFn()).toISOString(),
        fromHash,
        toHash,
        remote: { name: remote.name, url: remote.urlDisplay || sanitizeUrlForDisplay(remote.url) },
        branch,
        tracked,
        untracked,
        patchSaved,
        note: 'tracked 文件已保存原始工作区内容；untracked 文件已从工作区移出。需要恢复时把对应文件复制/移动回插件目录原路径。',
      };
      fs.writeFileSync(path.join(backupDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      return backup;
    } catch (error) {
      try {
        restoreCollisionBackups(backup);
      } catch (rollbackError) {
        logger.warn?.(`[plugin-update] 备份冲突文件失败后的回滚异常: ${rollbackError?.message || rollbackError}`);
      }
      if (!error.backupDir) error.backupDir = backupDir;
      throw error;
    }
  }

  function restoreCollisionBackups(backup = {}) {
    const restored = [];
    for (const item of backup.tracked || []) {
      const dest = path.join(pluginRoot, item.path);
      if (!item.existed) {
        try {
          if (fs.existsSync(dest) && fs.statSync(dest).isFile()) {
            fs.unlinkSync(dest);
            restored.push(item.path);
          }
        } catch { /* ignore */ }
        continue;
      }
      if (!item.backupPath || !fs.existsSync(item.backupPath)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(item.backupPath, dest);
      restored.push(item.path);
    }
    for (const item of backup.untracked || []) {
      if (!item.existed || !item.backupPath || !fs.existsSync(item.backupPath)) continue;
      const dest = path.join(pluginRoot, item.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        fs.renameSync(item.backupPath, dest);
      } catch {
        fs.copyFileSync(item.backupPath, dest);
        try { fs.unlinkSync(item.backupPath); } catch { /* ignore */ }
      }
      restored.push(item.path);
    }
    return restored;
  }

  async function runUpdateJob(job, remote) {
    try {
      updateJobStage(job, 'prepare', `开始安全更新：${remote.name} → 分支 ${job.branch}`);
      if (!(await isGitRepoTopLevel())) {
        throw createHttpError(409, '当前插件目录不是独立的 Git 仓库', 'NOT_GIT_REPO');
      }
      const branch = await readBranch();
      ensureBranchMatches(branch, job.branch);
      job.branch = branch;
      const localHash = await readHead();
      job.fromHash = localHash;
      updateJobStage(job, 'fetch', `正在拉取 ${remote.name} 的 ${branch} 分支...`);
      const remoteHash = await fetchRemoteBranch(remote, branch);
      job.toHash = remoteHash;
      const dirty = await readDirtyState();
      const relation = await computeRelation(localHash, remoteHash);
      if (relation === 'up_to_date') {
        job.status = 'success';
        job.stage = 'done';
        job.finishedAtMs = nowFn();
        job.result = {
          updated: false,
          alreadyUpToDate: true,
          fromHash: localHash,
          toHash: remoteHash,
          remote: { name: remote.name, url: remote.urlDisplay || sanitizeUrlForDisplay(remote.url) },
          branch,
          filesChanged: 0,
          requiresRestart: false,
          requiresDependencyInstall: false,
          backupDir: '',
          trackedBackups: [],
          untrackedBackups: [],
        };
        updateJobStage(job, 'done', '当前已是最新版本，无需更新');
        return;
      }
      if (relation === 'local_ahead') {
        throw createHttpError(409, '本地分支领先远端，无需更新', 'LOCAL_AHEAD');
      }
      if (relation === 'diverged') {
        throw createHttpError(409, '本地分支与远端已分叉，无法安全 ff-only 更新，请手动处理', 'DIVERGED');
      }
      if (relation !== 'behind') {
        throw createHttpError(409, `当前状态 ${relationLabel(relation)}，无法安全更新`, 'NOT_FAST_FORWARD');
      }
      const [commits, files, shortStatRes] = await Promise.all([
        readCommitList(localHash, remoteHash),
        readDiffFiles(localHash, remoteHash),
        runGit(['diff', '--shortstat', localHash, remoteHash], { timeoutMs: GIT_SHORT_TIMEOUT_MS }),
      ]);
      const preview = await buildPreviewForCommits({
        remote,
        branch,
        localHash,
        remoteHash,
        dirty,
        files,
        commits,
        shortStat: parseShortStat(shortStatRes.stdout),
      });
      job.previewSummary = {
        fileCount: preview.fileCount,
        commitCount: preview.commitCount,
        requiresRestart: preview.requiresRestart,
        requiresDependencyInstall: preview.requiresDependencyInstall,
        collisions: preview.collisions.all.length,
      };
      saveJob(job);
      updateJobStage(
        job,
        'backup',
        preview.collisions.all.length > 0
          ? `发现 ${preview.collisions.all.length} 个冲突本地改动，正在备份并还原冲突文件...`
          : '未发现冲突的本地改动，跳过备份',
      );
      let backup = { backupDir: '', tracked: [], untracked: [], patchSaved: false };
      if (preview.collisions.all.length > 0) {
        backup = await backupAndClearCollisions({
          job,
          dirty,
          collisions: preview.collisions,
          fromHash: localHash,
          toHash: remoteHash,
          remote,
          branch,
        });
        job.backupDir = backup.backupDir;
        saveJob(job);
        updateJobStage(
          job,
          'backup',
          `已备份 ${backup.tracked.length + backup.untracked.length} 个冲突文件到 ${backup.backupDir}`,
        );
      }
      updateJobStage(job, 'merge', `正在执行 git merge --ff-only ${remoteHash.slice(0, 8)}...`);
      const mergeRes = await runGit(
        ['merge', '--ff-only', remoteHash],
        { timeoutMs: MERGE_TIMEOUT_MS },
      );
      if (mergeRes.status !== 0) {
        let rollbackRestored = [];
        try {
          rollbackRestored = restoreCollisionBackups(backup);
        } catch (rollbackError) {
          logger.warn?.(`[plugin-update] 回滚本地冲突文件失败: ${rollbackError?.message || rollbackError}`);
        }
        const error = createHttpError(
          409,
          `git merge --ff-only 失败：${sanitizeErrorText(mergeRes.stderr || mergeRes.stdout || '未知错误')}`,
          'MERGE_FAILED',
        );
        error.rollbackRestored = rollbackRestored;
        throw error;
      }
      const newHash = await readHead();
      if (newHash !== remoteHash) {
        throw createHttpError(500, `更新后 HEAD 与目标提交不一致（${newHash.slice(0, 8)} != ${remoteHash.slice(0, 8)}）`, 'HEAD_MISMATCH');
      }
      const dirtyAfter = await readDirtyState();
      job.status = 'success';
      job.stage = 'done';
      job.finishedAtMs = nowFn();
      job.result = {
        updated: true,
        alreadyUpToDate: false,
        fromHash: localHash,
        toHash: remoteHash,
        remote: { name: remote.name, url: remote.urlDisplay || sanitizeUrlForDisplay(remote.url) },
        branch,
        commitCount: preview.commitCount,
        filesChanged: preview.fileCount,
        files: preview.files.slice(0, 60),
        requiresRestart: preview.requiresRestart,
        requiresDependencyInstall: preview.requiresDependencyInstall,
        manifestChanged: preview.requiresDependencyInstall,
        backupDir: backup.backupDir || '',
        trackedBackups: backup.tracked,
        untrackedBackups: backup.untracked,
        patchSaved: backup.patchSaved === true,
        dirtyAfter: {
          trackedCount: dirtyAfter.trackedCount,
          untrackedCount: dirtyAfter.untrackedCount,
          isClean: dirtyAfter.isClean,
        },
      };
      updateJobStage(
        job,
        'done',
        preview.requiresRestart
          ? '更新完成，包含后端/代码改动，重启进程后生效。'
          : '更新完成，仅前端静态资源变更，刷新页面即可生效。',
      );
    } catch (error) {
      job.status = 'failed';
      job.stage = 'failed';
      job.code = error?.code || 'UPDATE_FAILED';
      job.error = sanitizeErrorText(error?.message || String(error));
      job.finishedAtMs = nowFn();
      if (error?.rollbackRestored?.length) {
        job.result = { ...(job.result || {}), rollbackRestored: error.rollbackRestored };
      }
      const failedBackupDir = job.backupDir || error?.backupDir || '';
      if (failedBackupDir) {
        job.backupDir = failedBackupDir;
        job.result = { ...(job.result || {}), backupDir: failedBackupDir };
      }
      pushJobEvent(job, 'error', 'failed', job.error);
      saveJob(job);
    } finally {
      const notificationPromise = queueJobNotification(job);
      if (activeJob === job) activeJob = null;
      lastJob = job;
      saveJob(job);
      try {
        await notificationPromise;
      } catch (error) {
        logger.warn?.(`[plugin-update] 发送更新任务通知失败: ${error?.message || error}`);
      }
    }
  }

  async function applyPluginUpdatePayload(body = {}) {
    if (body?.confirmed !== true) {
      throw createHttpError(428, '执行安全更新需要确认（confirmed: true）', 'UPDATE_CONFIRMATION_REQUIRED');
    }
    if (activeJob && activeJob.status === 'running') {
      throw createHttpError(409, '已有更新任务正在执行，请等待当前任务结束', 'UPDATE_IN_PROGRESS');
    }
    if (!(await isGitRepoTopLevel())) {
      throw createHttpError(409, '当前插件目录不是独立的 Git 仓库，无法自动更新', 'NOT_GIT_REPO');
    }
    const [branch, localHash] = await Promise.all([readBranch(), readHead()]);
    ensureBranchMatches(branch, body?.branch);
    const remoteName = String(body?.remote || body?.remoteName || '').trim();
    const remote = remoteName ? await resolveRemoteByName(remoteName) : (await readRemotes())[0];
    if (!remote) {
      throw createHttpError(400, '没有可用远端，无法执行更新', 'REMOTE_NOT_FOUND');
    }
    const job = {
      id: makeJobId(),
      kind: 'plugin-update',
      status: 'running',
      stage: 'prepare',
      code: '',
      error: '',
      createdAt: new Date(nowFn()).toISOString(),
      createdAtMs: nowFn(),
      startedAtMs: nowFn(),
      finishedAtMs: null,
      branch,
      fromHash: localHash,
      toHash: '',
      remote: { name: remote.name, url: remote.urlDisplay || sanitizeUrlForDisplay(remote.url) },
      events: [],
      result: null,
      backupDir: '',
    };
    pushJobEvent(job, 'info', 'prepare', `已创建安全更新任务：${remote.name} → ${branch}`);
    job.notification = null;
    activeJob = job;
    lastJob = job;
    saveJob(job);
    const runPromise = runUpdateJob(job, remote).catch(error => {
      logger.error?.(`[plugin-update] 更新任务异常: ${error?.message || error}`);
    });
    const trackedPromise = runPromise.finally(() => {
      if (activeCompletionPromise === trackedPromise) activeCompletionPromise = null;
    });
    activeCompletionPromise = trackedPromise;
    return {
      success: true,
      accepted: true,
      job: serializeJob(job),
    };
  }

  function getPluginUpdateTaskPayload() {
    const current = activeJob || lastJob || loadPersistedJob();
    return {
      success: true,
      busy: Boolean(activeJob && activeJob.status === 'running'),
      job: serializeJob(current),
    };
  }

  function restartWebConsolePayload(body = {}) {
    if (body?.confirmed !== true) {
      throw createHttpError(428, '重启进程需要确认（confirmed: true）', 'RESTART_CONFIRMATION_REQUIRED');
    }
    const pm2 = isPm2Managed();
    if (!pm2) {
      throw createHttpError(
        409,
        '当前进程不是由 pm2 托管，无法自动拉起。请手动重启 Yunzai 进程（例如重新运行启动命令或执行你的服务管理命令），然后刷新控制台。',
        'MANUAL_RESTART_REQUIRED',
      );
    }
    if (activeJob && activeJob.status === 'running') {
      throw createHttpError(409, '更新任务正在执行，请等待完成后再重启', 'UPDATE_IN_PROGRESS');
    }
    scheduleExit(() => process.exit(0), RESTART_EXIT_DELAY_MS);
    logger.mark?.(`[plugin-update] 控制台请求重启进程，${RESTART_EXIT_DELAY_MS}ms 后退出由 pm2 拉起`);
    return {
      success: true,
      scheduled: true,
      restartMode: 'pm2',
      exitDelayMs: RESTART_EXIT_DELAY_MS,
      pid: process.pid,
      message: `已安排重启：约 ${Math.round(RESTART_EXIT_DELAY_MS / 1000)} 秒后进程退出并由 pm2 自动拉起，请稍候刷新页面。`,
    };
  }

  // 初始化：把上次进程残留的 running 任务标记为中断
  loadPersistedJob();

  return {
    buildOverviewPayload,
    previewUpdatePayload,
    applyPluginUpdatePayload,
    getPluginUpdateTaskPayload,
    restartWebConsolePayload,
    buildBackupCenterPayload: () => backupManager.buildCenterPayload(),
    previewBackupRestorePayload: body => backupManager.previewRestorePayload(body),
    restoreBackupPayload: body => backupManager.restorePayload(body),
    cleanupBackupsPayload: body => backupManager.cleanupPayload(body),
    updateBackupSettingsPayload: body => backupManager.updateSettingsPayload(body),
    listPluginUpdateTasks,
    waitForPluginUpdateIdle,
    // 供单测/调试使用
    __internals: {
      pluginRoot,
      backupRoot,
      stateFile,
      parsePorcelainStatus,
      parseNameStatus,
      parseLogOutput,
      pathsOverlap,
      isRestartRequiredPath,
      isDependencyManifestPath,
      backupManager,
    },
  };
}
