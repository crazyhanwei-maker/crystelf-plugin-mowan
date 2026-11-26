// 孤儿 opencode 进程回收。
// 背景：opencode serve 是 Yunzai 的子进程，每次 pm2 restart 都会把它们留成 PPID=1 的孤儿；
// 插件内存态的运行时注册表重启后不认识这些孤儿，空闲回收（runtimeIdleTimeoutMs）够不着，
// 于是一个个堆积（每个约 500MB RSS）。本模块在插件启动时扫描一次并回收。
//
// 识别条件（全部满足才杀，宁可漏杀不可误杀）：
//   1. 仅 Linux（Windows 开发机跳过）；
//   2. PPID === 1（父进程已死，即孤儿）；
//   3. 命令行包含本插件 node_modules 下的 opencode-ai 运行时；
//   4. 是 serve 常驻进程；
//   5. 存活超过 60 秒（避免与刚拉起的实例竞态）。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function readProcessStart(pid, runtimePath) {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (!args.includes('serve') || !args.some(arg => arg.startsWith(`${runtimePath}/`))) return null;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm may itself contain spaces or parentheses; the remaining fields start at state (3).
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
    return fields[1] === '1' && /^\d+$/.test(fields[19] || '') ? fields[19] : null;
  } catch {
    return null;
  }
}

export function reapOrphanOpenCodeServers({ pluginRoot = '', logger = console } = {}) {
  const empty = { scanned: false, killed: [] };
  if (process.platform !== 'linux') return empty;
  const rootToken = String(pluginRoot || '').replace(/\/+$/, '');
  if (!rootToken) return empty;

  let lines = '';
  try {
    lines = execFileSync('ps', ['-eo', 'pid,ppid,etimes,args', '--no-headers'], { timeout: 5000, encoding: 'utf8' });
  } catch (error) {
    logger.warn?.(`[orphan-reaper] 进程扫描失败（跳过回收）：${error.message}`);
    return empty;
  }

  const runtimePath = `${rootToken}/node_modules/opencode-ai`;
  const signaled = new Map();
  for (const line of lines.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid <= 1 || match[2] !== '1' || Number(match[3]) < 60 || !match[4].includes(`${runtimePath}/`)) continue;
    const startedAt = readProcessStart(pid, runtimePath);
    if (startedAt === null) continue;
    try {
      process.kill(pid, 'SIGTERM');
      signaled.set(pid, startedAt);
    } catch (error) {
      logger.warn?.(`[orphan-reaper] SIGTERM ${pid} 失败：${error.message}`);
    }
  }

  const killed = Array.from(signaled.keys());
  if (killed.length) {
    logger.warn?.(`[orphan-reaper] 已向 ${killed.length} 个孤儿 opencode 进程发送 SIGTERM（PID：${killed.join(', ')}），5 秒后复查`);
    const recheck = setTimeout(() => {
      for (const [pid, startedAt] of signaled) {
        if (readProcessStart(pid, runtimePath) !== startedAt) continue;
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
