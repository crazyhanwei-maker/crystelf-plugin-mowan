import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';

const execFileAsync = promisify(execFile);

// CPU 占用是速率，必须两次采样做差值：pid -> { cpuTimeMs, sampleAt }
const cpuSamples = new Map();

// tasklist 不输出 CPU，Windows 只能另取累计 CPU 时间（TotalProcessorTime），
// 再用相邻两次采样换算瞬时占用。整表一次取完，避免逐进程起 PowerShell。
const WINDOWS_CPU_SAMPLE_COMMAND = "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Id -gt 0 } | Select-Object Id,@{n='cpuTimeMs';e={[double]$_.TotalProcessorTime.TotalMilliseconds}} | ConvertTo-Json -Compress";

// 纯计算：相邻两次采样的 CPU 时间差 / 墙钟时间差 / 核心数 → 百分比（与工作台运行时同一口径）
export function calcProcessCpuPercent({ previous = null, cpuTimeMs = 0, sampleAt = 0, coreCount = 1 } = {}) {
  if (!previous) return null;
  const previousAt = Number(previous.sampleAt);
  const previousCpuTimeMs = Number(previous.cpuTimeMs);
  const currentCpuTimeMs = Number(cpuTimeMs);
  const currentAt = Number(sampleAt);
  // 任一采样值不是有限数就不算：Number(NaN || 0) 会把 NaN 静默变成 0，
  // 算出「上一秒从零涨到 X」的假占用，必须在这里拦掉
  if (![previousAt, previousCpuTimeMs, currentCpuTimeMs, currentAt].every(Number.isFinite)) return null;
  const elapsedMs = currentAt - previousAt;
  const deltaMs = currentCpuTimeMs - previousCpuTimeMs;
  // PID 被复用或时间倒流：delta 为负说明换了进程，本轮不给值
  if (!(elapsedMs > 0) || !(deltaMs >= 0)) return null;
  const percent = (deltaMs / elapsedMs / Math.max(1, coreCount)) * 100;
  if (!Number.isFinite(percent)) return null;
  return Math.min(1000, Math.max(0, Math.round(percent * 10) / 10));
}

async function sampleWindowsCpuTimes() {
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_CPU_SAMPLE_COMMAND], {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15000,
    });
    const parsed = JSON.parse(String(stdout || '').trim() || '[]');
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const samples = new Map();
    for (const item of list) {
      const pid = Number(item?.Id);
      const cpuTimeMs = Number(item?.cpuTimeMs);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(cpuTimeMs)) continue;
      samples.set(pid, Math.max(0, cpuTimeMs));
    }
    return samples;
  } catch {
    // PowerShell 不可用时整列 CPU 留空：列表本身仍要能用，不能因此整体报错
    return null;
  }
}

// 拒绝杀死的进程：bot 自身、系统关键进程
function isProtectedProcess(item = {}) {
  const pid = Number(item.pid || 0);
  if (!pid || pid <= 4) return true;
  if (pid === process.pid) return true;
  const name = String(item.name || '').toLowerCase();
  const protectedNames = [
    'system',
    'registry',
    'smss.exe',
    'csrss.exe',
    'wininit.exe',
    'winlogon.exe',
    'services.exe',
    'lsass.exe',
    'svchost.exe',
    'explorer.exe',
    'kernel_task',
    'launchd',
    'systemd',
    'init',
    'kthreadd',
    'sshd',
  ];
  return protectedNames.some(protectedName => name === protectedName || name === `${protectedName}.exe`);
}

export async function killSystemProcess({ pid = 0 } = {}) {
  const targetPid = Number(pid);
  if (!Number.isInteger(targetPid) || targetPid <= 0) {
    throw new Error('无效的进程 PID');
  }

  const processes = await listSystemProcesses({ query: '', limit: 1000 });
  const target = (processes.items || []).find(item => Number(item.pid) === targetPid);
  if (!target) {
    throw new Error('进程不存在或已退出');
  }
  if (isProtectedProcess(target)) {
    throw new Error(`禁止结束受保护进程：${target.name}（PID ${target.pid}）`);
  }

  const platform = os.platform();
  const command = platform === 'win32'
    ? { file: 'taskkill', args: ['/PID', String(targetPid), '/F', '/T'] }
    : { file: 'kill', args: ['-9', String(targetPid)] };

  try {
    await execFileAsync(command.file, command.args, {
      windowsHide: true,
      timeout: 15000,
    });
  } catch (error) {
    const message = String(error.message || error);
    // Windows 下 taskkill 失败时 stderr 会带进程名，尽量给出可读原因
    throw new Error(`结束进程失败：${message.split('\n')[0].slice(0, 160)}`);
  }

  return {
    success: true,
    pid: targetPid,
    name: target.name,
  };
}

function parseCsvLine(line = '') {
  const cells = [];
  let current = '';
  let inQuotes = false;
  for (const char of String(line || '')) {
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (char === ',' && !inQuotes) {
      cells.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells;
}

export async function listSystemProcesses({ query = '', limit = 400 } = {}) {
  const platform = os.platform();
  const items = [];
  if (platform === 'win32') {
    // 名称/内存仍用 tasklist（进程名带 .exe，与杀进程保护名单一致），
    // CPU 时间另取 PowerShell 整表，避免逐进程起进程
    const [{ stdout }, currentCpuTimes] = await Promise.all([
      execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15000,
      }),
      sampleWindowsCpuTimes(),
    ]);
    const sampleAt = Date.now();
    const coreCount = Math.max(1, os.cpus().length);
    stdout.split(/\r?\n/).filter(Boolean).forEach(line => {
      const [name, pid, , , memoryText] = parseCsvLine(line);
      if (!name || name === '映像名称' || name === 'Image Name') return;
      const memoryKb = Number(String(memoryText || '').replace(/[^\d.]/g, '')) || 0;
      const pidNumber = Number(pid) || 0;
      let cpuPercent = null;
      if (currentCpuTimes && currentCpuTimes.has(pidNumber)) {
        const cpuTimeMs = currentCpuTimes.get(pidNumber);
        cpuPercent = calcProcessCpuPercent({
          previous: cpuSamples.get(pidNumber) || null,
          cpuTimeMs,
          sampleAt,
          coreCount,
        });
        cpuSamples.set(pidNumber, { cpuTimeMs, sampleAt });
      }
      items.push({
        pid: pidNumber,
        name: String(name || '').trim(),
        cpuPercent,
        memoryMB: Math.round((memoryKb / 1024) * 10) / 10,
      });
    });
    // 采样表只保留本次仍存活的进程，避免长时间运行后无限增长
    if (currentCpuTimes) {
      for (const pid of Array.from(cpuSamples.keys())) {
        if (!currentCpuTimes.has(pid)) cpuSamples.delete(pid);
      }
    }
  } else {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,pcpu=,pmem=,rss=,comm='], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15000,
    });
    stdout.split(/\r?\n/).filter(Boolean).forEach(line => {
      const match = line.trim().match(/^(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(.+)$/);
      if (!match) return;
      items.push({
        pid: Number(match[1]) || 0,
        name: match[5].trim(),
        cpuPercent: Math.round(Number(match[2]) * 10) / 10,
        memoryMB: Math.round((Number(match[4]) / 1024) * 10) / 10,
      });
    });
  }
  items.sort((left, right) => (right.memoryMB || 0) - (left.memoryMB || 0));
  const keyword = String(query || '').trim().toLowerCase();
  const filtered = keyword
    ? items.filter(item => item.name.toLowerCase().includes(keyword) || String(item.pid).includes(keyword))
    : items;
  const max = Math.max(1, Math.min(1000, Number(limit) || 400));
  return {
    success: true,
    readOnly: true,
    platform,
    total: filtered.length,
    items: filtered.slice(0, max),
    generatedAt: new Date().toISOString(),
  };
}
