import fs from 'node:fs';

export const RUNTIME_OWNER_PID_ENV = 'CRYSTELF_RUNTIME_OWNER_PID';
export const RUNTIME_OWNER_STARTED_AT_ENV = 'CRYSTELF_RUNTIME_OWNER_STARTED_AT';

function readProcStartTicks(pid = process.pid) {
  if (process.platform !== 'linux') return '';
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
    const value = fields[19] || '';
    return /^\d+$/.test(value) ? value : '';
  } catch {
    return '';
  }
}

export function buildRuntimeOwnerEnv() {
  const startedAt = readProcStartTicks(process.pid);
  return {
    [RUNTIME_OWNER_PID_ENV]: String(process.pid),
    [RUNTIME_OWNER_STARTED_AT_ENV]: startedAt,
  };
}
