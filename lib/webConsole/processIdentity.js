import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

function emptyIdentity() {
  return {
    state: '',
    startTicks: '',
    creationTime: '',
    errorCode: '',
    available: false,
  };
}

function validPid(pid) {
  const value = Number(pid);
  return Number.isSafeInteger(value) && value > 0;
}

function readLinuxIdentity(pid) {
  if (process.platform !== 'linux') return emptyIdentity();
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const separator = String(stat).lastIndexOf(') ');
    if (separator < 0) return { ...emptyIdentity(), errorCode: 'EIO' };
    const fields = String(stat).slice(separator + 2).trim().split(/\s+/);
    const state = fields[0] || '';
    const startTicks = fields[19] || '';
    if (!state || !/^\d+$/.test(startTicks)) return { ...emptyIdentity(), errorCode: 'EIO' };
    return { ...emptyIdentity(), state, startTicks, available: true };
  } catch (error) {
    return { ...emptyIdentity(), errorCode: String(error?.code || '') };
  }
}

function readWindowsCreationTime(pid) {
  if (process.platform !== 'win32') return emptyIdentity();
  const script = `$ErrorActionPreference = 'Stop'; $p = Get-Process -Id ${pid}; $p.StartTime.ToFileTimeUtc().ToString()`;
  try {
    const raw = String(execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }) || '').trim();
    if (!/^\d+$/.test(raw)) return { ...emptyIdentity(), errorCode: 'EIO' };
    return { ...emptyIdentity(), creationTime: raw, available: true };
  } catch (error) {
    // A missing PowerShell executable means identity is unavailable, not that
    // the target process exited. Legacy-lock aging can still handle this case.
    if (error?.code === 'ENOENT') return emptyIdentity();
    return { ...emptyIdentity(), errorCode: String(error?.code || '') };
  }
}

export function readProcessIdentity(pid = process.pid) {
  if (!validPid(pid)) return emptyIdentity();
  return process.platform === 'linux'
    ? readLinuxIdentity(pid)
    : readWindowsCreationTime(pid);
}
