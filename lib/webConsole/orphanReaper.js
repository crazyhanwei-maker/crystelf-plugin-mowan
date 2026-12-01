// 孤儿 Agent 运行时进程回收。
// 背景：opencode serve / ZCode app-server / ZCode CLI 都是 Yunzai 的子进程，每次 pm2 restart
// 都可能把它们留成 PPID=1 的孤儿；插件内存态的运行时注册表重启后不认识这些孤儿，
// 于是一个个堆积（每个几百 MB RSS）。本模块在插件启动时扫描一次并回收。
//
// 识别条件（全部满足才杀，宁可漏杀不可误杀）：
//   1. 仅 Linux（Windows 开发机跳过）；
//   2. PPID === 1（父进程已死，即孤儿）；
//   3. 命令行命中本插件的 opencode-ai 运行时或 ZCode 运行时目录；
//   4. opencode 必须是 serve 常驻进程；ZCode 只回收 app-server 或 CLI（-p/stream-json）任务；
//   5. 存活超过 60 秒（避免与刚拉起的实例竞态）；
//   6. /proc/<pid>/environ 标记的插件 owner 已确认退出；
//   7. 复查 /proc/<pid>/stat 的 starttime，PID 被复用或命令已变化则不杀。
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import Path from '../../constants/path.js';
import {
  RUNTIME_OWNER_PID_ENV,
  RUNTIME_OWNER_STARTED_AT_ENV,
} from './runtimeOwnership.js';

const ORPHAN_MIN_AGE_SECONDS = 60;

function trimTrailingSlashes(value = '') {
  return String(value || '').replace(/\/+$/, '');
}

function buildRuntimeTargets(pluginRoot, options = {}) {
  const root = trimTrailingSlashes(pluginRoot);
  const opencode = root ? [`${root}/node_modules/opencode-ai`] : [];
  const zcode = [];
  const addZcode = value => {
    const token = trimTrailingSlashes(value);
    if (token && !zcode.includes(token)) zcode.push(token);
  };
  if (Array.isArray(options.zcodeRuntimeRoots)) {
    options.zcodeRuntimeRoots.forEach(addZcode);
  } else {
    // ZCode 运行时优先级：数据目录副本（可独立更新）→ 仓库内置副本（clone 即用）。
    // 两者都检查，进程可能来自任一目录。
    if (root) addZcode(path.join(root, 'resources', 'zcode-runtime'));
    addZcode(path.join(Path.data, 'agent-cli-runtime', 'zcode'));
  }
  return { opencode, zcode };
}

// 命令行 → 可回收的运行时类型。未知/不完整的命令行一律返回空串（宁可漏杀）。
function classifyRuntimeArgs(args = [], targets = {}) {
  const opencodeTargets = targets.opencode || [];
  if (args.includes('serve')
    && args.some(arg => opencodeTargets.some(target => arg.startsWith(`${target}/`)))) {
    return 'opencode';
  }
  const zcodeTargets = targets.zcode || [];
  const zcodeArg = args.find(arg => zcodeTargets.some(target => arg === target || arg.startsWith(`${target}/`)));
  if (!zcodeArg) return '';
  if (args.includes('app-server')) return 'zcode-app-server';
  // CLI 任务的稳定特征：-p + --output-format stream-json；缺少任一项都不动。
  const formatIndex = args.indexOf('--output-format');
  if (args.includes('-p') && formatIndex >= 0 && args[formatIndex + 1] === 'stream-json') return 'zcode-cli';
  return '';
}

// 校验 cmdline/ppid，并返回 /proc/<pid>/stat 里的 starttime（用于复查 PID 是否被复用）。
function readProcessInfo(pid, targets) {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const kind = classifyRuntimeArgs(args, targets);
    if (!kind) return null;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm may itself contain spaces or parentheses; the remaining fields start at state (3).
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
    if (fields[1] !== '1' || !/^\d+$/.test(fields[19] || '')) return null;
    return { pid, startedAt: fields[19], kind, commandLine: args.join('\0') };
  } catch {
    return null;
  }
}

function readRuntimeOwnerEnviron(pid) {
  let raw;
  try {
    raw = readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    // EPERM and any other unreadable/missing marker are ambiguous: never kill.
    return null;
  }
  const values = new Map();
  for (const entry of String(raw || '').split('\0')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    values.set(entry.slice(0, separator), entry.slice(separator + 1));
  }
  const ownerPid = values.get(RUNTIME_OWNER_PID_ENV);
  const ownerStartedAt = values.get(RUNTIME_OWNER_STARTED_AT_ENV);
  if (!/^\d+$/.test(ownerPid || '') || !/^\d+$/.test(ownerStartedAt || '')) return null;
  const numericPid = Number(ownerPid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 1 || numericPid === pid) return null;
  return { pid: numericPid, startedAt: ownerStartedAt };
}

// Only a confirmed exited owner permits reaping. Matching live/Z/X owner ticks,
// an unreadable marker, or EPERM fail closed; mismatched ticks prove PID reuse
// and therefore that the original owner has already exited.
function hasExitedRuntimeOwner(pid) {
  const owner = readRuntimeOwnerEnviron(pid);
  if (!owner) return false;
  let stat;
  try {
    stat = readFileSync(`/proc/${owner.pid}/stat`, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ESRCH';
  }
  const fields = String(stat).slice(String(stat).lastIndexOf(') ') + 2).trim().split(/\s+/);
  if (!/^\d+$/.test(fields[19] || '')) return false;
  // A matching zombie/dead entry has exited but has not yet been reaped. A
  // different start time means this PID now belongs to an unrelated process.
  return fields[19] !== owner.startedAt || fields[0] === 'Z' || fields[0] === 'X';
}

function readUserHz() {
  try {
    const raw = String(execFileSync('getconf', ['CLK_TCK'], { timeout: 5000, encoding: 'utf8' }) || '').trim();
    if (!/^\d+$/.test(raw)) return 0;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function readProcUptimeSeconds() {
  try {
    const value = Number.parseFloat(readFileSync('/proc/uptime', 'utf8'));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

// BusyBox / 精简容器里的 ps 往往不支持 -eo：直接扫描 /proc，按 btime/uptime 估算存活秒数。
function scanProcfs(targets, userHz) {
  if (!userHz) return [];
  let names;
  try {
    names = readdirSync('/proc');
  } catch {
    return [];
  }
  const uptimeSeconds = readProcUptimeSeconds();
  if (uptimeSeconds === null) return [];
  const candidates = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1) continue;
    const info = readProcessInfo(pid, targets);
    if (!info) continue;
    const ageSeconds = uptimeSeconds - Number(info.startedAt) / userHz;
    if (!Number.isFinite(ageSeconds) || ageSeconds < ORPHAN_MIN_AGE_SECONDS) continue;
    candidates.push(info);
  }
  return candidates;
}

function scanPs(targets) {
  let lines;
  try {
    // -ww prevents the default terminal-width truncation that can hide the
    // runtime root. A maxBuffer failure is treated like any other ps failure
    // and falls back to /proc instead of trusting a partial process list.
    lines = execFileSync('ps', ['-ww', '-eo', 'pid,ppid,etimes,args', '--no-headers'], {
      timeout: 5000,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    return { candidates: [], error };
  }
  const allRoots = [...(targets.opencode || []), ...(targets.zcode || [])];
  const candidates = [];
  let parsedLines = 0;
  let untrusted = false;
  for (const line of String(lines).split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    parsedLines += 1;
    const pid = Number(match[1]);
    if (pid <= 1 || match[2] !== '1' || Number(match[3]) < ORPHAN_MIN_AGE_SECONDS) continue;
    const rootMentioned = allRoots.some(root => match[4].includes(root));
    // Even when the root was truncated out of ps output, inspect eligible
    // orphan rows through /proc. This detects an untrusted ps result without
    // reading cmdline for every ordinary process on the host.
    const info = readProcessInfo(pid, targets);
    if (!info) continue;
    const psCommand = match[4].trim();
    const procCommand = info.commandLine.replace(/\0/g, ' ').trim();
    if (!rootMentioned
      || /(?:\.\.\.|…)$/.test(psCommand)
      || (procCommand.startsWith(psCommand) && psCommand.length < procCommand.length)) {
      untrusted = true;
    }
    if (rootMentioned) candidates.push(info);
  }
  // BusyBox/ps implementations may ignore -ww, return empty output, or use a
  // different column format. Never rely on a process list that looks truncated.
  if (!parsedLines || untrusted) {
    return { candidates: [], error: new Error(untrusted ? 'ps 命令行输出疑似截断' : 'ps 输出为空或格式不兼容') };
  }
  return { candidates, error: null };
}

export function reapOrphanOpenCodeServers({ pluginRoot = '', logger = console, zcodeRuntimeRoots } = {}) {
  const empty = { scanned: false, killed: [] };
  if (process.platform !== 'linux') return empty;
  if (process.pid === 1) {
    // 容器里插件自身是 PID 1，正常子进程的 PPID 也是 1；继续按 PPID=1 判定会误杀活进程。
    logger.warn?.('[orphan-reaper] 宿主以 PID 1 运行（容器），无法用 PPID=1 判定孤儿，跳过回收');
    return empty;
  }
  const rootToken = String(pluginRoot || '').replace(/\/+$/, '');
  const targets = buildRuntimeTargets(rootToken, { zcodeRuntimeRoots });
  if (!targets.opencode.length && !targets.zcode.length) return empty;

  const psScan = scanPs(targets);
  let candidates = psScan.candidates;
  if (psScan.error) {
    // ps 不可用（BusyBox 参数不兼容/被裁剪）时改用 /proc。USER_HZ 必须由
    // getconf 确认；读取失败时无法可靠换算 starttime，直接跳过回退。
    const userHz = readUserHz();
    candidates = userHz ? scanProcfs(targets, userHz) : [];
    if (!userHz) {
      logger.warn?.('[orphan-reaper] 无法通过 getconf CLK_TCK 获取 USER_HZ，跳过 /proc 回退');
    } else {
      logger.warn?.(
        `[orphan-reaper] ps 扫描失败，${candidates.length ? `已改用 /proc 扫描` : '且 /proc 扫描不可用，跳过回收'}：${psScan.error.message}`,
      );
    }
  }
  if (!candidates.length) return { scanned: true, killed: [] };

  const stillMatches = candidate => {
    const current = readProcessInfo(candidate.pid, targets);
    if (current?.startedAt !== candidate.startedAt
      || current.kind !== candidate.kind
      || current.commandLine !== candidate.commandLine) return false;
    if (!hasExitedRuntimeOwner(candidate.pid)) return false;
    // Owner/environ checks can take enough time for PID reuse. Re-read the
    // target identity as the final operation before kill; readProcessInfo reads
    // cmdline first and stat last, minimizing the remaining check/signal window.
    const final = readProcessInfo(candidate.pid, targets);
    return final?.startedAt === candidate.startedAt
      && final.kind === candidate.kind
      && final.commandLine === candidate.commandLine;
  };
  const signaled = new Map();
  if (candidates.length) {
    logger.warn?.(
      '[orphan-reaper] 当前 Node.js 路径不具备 pidfd 定点信号能力；已在信号前复查身份，'
      + '但最后一次 /proc 读取与 kill 之间仍存在无法完全消除的 PID 复用竞态。',
    );
  }
  for (const candidate of candidates) {
    const { pid, kind } = candidate;
    if (!stillMatches(candidate)) continue;
    try {
      process.kill(pid, 'SIGTERM');
      signaled.set(pid, candidate);
    } catch (error) {
      logger.warn?.(`[orphan-reaper] SIGTERM ${pid}（${kind}）失败：${error.message}`);
    }
  }

  const killed = Array.from(signaled.keys());
  if (killed.length) {
    const summary = candidates
      .filter(item => signaled.has(item.pid))
      .map(item => `${item.pid}(${item.kind})`)
      .join(', ');
    logger.warn?.(`[orphan-reaper] 已向 ${killed.length} 个孤儿 Agent 进程发送 SIGTERM（${summary}），5 秒后复查`);
    const recheck = setTimeout(() => {
      for (const [pid, candidate] of signaled) {
        if (!stillMatches(candidate)) continue;
        try {
          process.kill(pid, 'SIGKILL');
          logger.warn?.(`[orphan-reaper] ${pid} 未响应 SIGTERM，已发送 SIGKILL`);
        } catch { /* The process may have exited during the check. */ }
      }
    }, 5000);
    recheck.unref?.();
  }

  return { scanned: true, killed };
}
