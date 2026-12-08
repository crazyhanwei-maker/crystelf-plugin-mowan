// 日志与存储清理（第一版）：插件调试日志 + 临时文件。
//
// 安全边界（任何一条被破坏都不要合并）：
//   1. 只处理白名单目录：data/crystelf/debug 下的 *.log、插件 temp/。其他路径一律拒绝。
//   2. 只处理“超过保留期”的文件；最近 ACTIVE_WINDOW_MINUTES 内修改过的视为活跃，直接跳过。
//   3. 拒绝符号链接；每个候选都 realpath 校验，必须落在分类根目录内（防越界/目录穿越）。
//   4. 调试日志用“截断”而不是删除：写入方可能仍持有文件句柄——Linux 上删除后 inode 不释放、
//      空间不回收，Windows 上根本删不掉。临时文件没有写入方，直接删除。
//   5. previewCleanup 只读；applyCleanup 必须显式传 confirm: true。
//   6. 审计日志、配置历史、会话/记忆数据不在本版范围内，永远不会被这里处理。
import fspDefault from 'node:fs/promises';
import path from 'node:path';

export const STORAGE_CLEANUP_ACTIVE_WINDOW_MINUTES = 10;
export const STORAGE_CLEANUP_RETENTION_LIMITS = Object.freeze({ min: 1, max: 3650 });
const MAX_SCAN_ENTRIES = 20000;
const MAX_DEPTH = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

function createHttpError(statusCode, message, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function toIso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

export function createStorageCleanupConsole(options = {}) {
  const {
    pluginRoot = process.cwd(),
    // 与各写入方保持一致：affinityManager / toolRegistry / ttsRegistry / groupManagementLog
    // 都用 process.cwd()/data/crystelf/debug，而不是 Path.dataRoot。
    debugDir = path.join(process.cwd(), 'data', 'crystelf', 'debug'),
    tempDir = path.join(pluginRoot, 'temp'),
    fsp = fspDefault,
    logger = console,
    now = () => Date.now(),
  } = options;

  const CATEGORIES = Object.freeze({
    'debug-logs': Object.freeze({
      id: 'debug-logs',
      label: '插件调试日志',
      description: 'data/crystelf/debug 下的 *.log（好感度、网页搜索、群管理、语音）。超过保留期的会被清空（截断为 0 字节），文件保留，写入方不受影响。',
      root: debugDir,
      action: 'truncate',
      retentionDays: 7,
      recursive: false,
      match: name => /\.log$/i.test(name),
    }),
    'temp-files': Object.freeze({
      id: 'temp-files',
      label: '临时文件',
      description: '只清理插件生成的两类：temp/html/**（报告渲染图/HTML）和 temp 顶层的 *.log 日志。其他内容（开发脚本、截图、暂存目录等）不在范围内。',
      root: tempDir,
      action: 'delete',
      retentionDays: 3,
      recursive: true,
      // 白名单：temp/html/** 与顶层 *.log（含 *.err.log）。temp 可能是开发工作目录，不能“超期全删”。
      match: (name, relativePath) => {
        const rel = String(relativePath || '').replace(/\\/g, '/');
        if (rel.startsWith('html/')) return true;
        return !rel.includes('/') && /\.log$/i.test(name);
      },
    }),
  });

  function getCategory(id) {
    const category = CATEGORIES[String(id || '').trim()];
    if (!category) {
      throw createHttpError(400, '不支持的清理类别', 'STORAGE_CLEANUP_UNKNOWN_CATEGORY');
    }
    return category;
  }

  function normalizeRetentionDays(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const days = Number(value);
    const { min, max } = STORAGE_CLEANUP_RETENTION_LIMITS;
    if (!Number.isInteger(days) || days < min || days > max) {
      throw createHttpError(400, `保留期必须是 ${min}-${max} 天的整数`, 'STORAGE_CLEANUP_BAD_RETENTION');
    }
    return days;
  }

  async function scanCategory(category, retentionDays) {
    const scan = {
      category: category.id,
      label: category.label,
      action: category.action,
      retentionDays,
      root: category.root,
      exists: false,
      scanned: 0,
      matched: { count: 0, bytes: 0, oldestMtimeMs: Number.POSITIVE_INFINITY, newestMtimeMs: 0 },
      candidates: [],
      totalBytes: 0,
      kept: { tooNew: 0, keptBytes: 0 },
      skipped: { active: 0, symlink: 0, outsideRoot: 0, other: 0 },
      truncated: false,
    };

    let rootReal;
    try {
      rootReal = await fsp.realpath(category.root);
    } catch {
      return scan;
    }
    scan.exists = true;

    const nowMs = now();
    const cutoff = nowMs - retentionDays * DAY_MS;
    const activeCutoff = nowMs - STORAGE_CLEANUP_ACTIVE_WINDOW_MINUTES * 60 * 1000;
    const stack = [{ dir: rootReal, depth: 0 }];

    while (stack.length > 0) {
      const { dir, depth } = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        scan.skipped.other += 1;
        continue;
      }
      for (const entry of entries) {
        if (scan.scanned >= MAX_SCAN_ENTRIES) {
          scan.truncated = true;
          return scan;
        }
        scan.scanned += 1;
        const fullPath = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          scan.skipped.symlink += 1;
          continue;
        }
        if (entry.isDirectory()) {
          if (category.recursive && depth < MAX_DEPTH) stack.push({ dir: fullPath, depth: depth + 1 });
          continue;
        }
        if (!entry.isFile()) {
          scan.skipped.other += 1;
          continue;
        }
        if (!category.match(entry.name, path.relative(rootReal, fullPath) || entry.name)) continue;

        let stat;
        try {
          stat = await fsp.lstat(fullPath);
        } catch {
          scan.skipped.other += 1;
          continue;
        }
        scan.matched.count += 1;
        scan.matched.bytes += stat.size;
        if (stat.mtimeMs < scan.matched.oldestMtimeMs) scan.matched.oldestMtimeMs = stat.mtimeMs;
        if (stat.mtimeMs > scan.matched.newestMtimeMs) scan.matched.newestMtimeMs = stat.mtimeMs;

        if (stat.mtimeMs > activeCutoff) {
          scan.skipped.active += 1;
          continue;
        }
        if (stat.mtimeMs > cutoff) {
          scan.kept.tooNew += 1;
          scan.kept.keptBytes += stat.size;
          continue;
        }
        // 越界校验：readdir 之后文件可能被换成符号链接，realpath 必须仍在根目录内
        let real;
        try {
          real = await fsp.realpath(fullPath);
        } catch {
          scan.skipped.other += 1;
          continue;
        }
        if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
          scan.skipped.outsideRoot += 1;
          continue;
        }
        scan.candidates.push({
          path: fullPath,
          relativePath: path.relative(rootReal, fullPath) || entry.name,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
        scan.totalBytes += stat.size;
      }
    }

    scan.candidates.sort((left, right) => left.mtimeMs - right.mtimeMs);
    return scan;
  }

  function toPublicScan(scan, maxFiles = 200) {
    return {
      category: scan.category,
      label: scan.label,
      action: scan.action,
      retentionDays: scan.retentionDays,
      root: scan.root,
      exists: scan.exists,
      scanned: scan.scanned,
      candidateCount: scan.candidates.length,
      totalBytes: scan.totalBytes,
      kept: scan.kept,
      skipped: scan.skipped,
      truncated: scan.truncated,
      files: scan.candidates.slice(0, maxFiles).map(({ relativePath, size, mtimeMs }) => ({
        relativePath,
        size,
        mtime: toIso(mtimeMs),
      })),
      filesTruncated: scan.candidates.length > maxFiles,
    };
  }

  async function buildOverview() {
    const categories = [];
    for (const category of Object.values(CATEGORIES)) {
      const scan = await scanCategory(category, category.retentionDays);
      categories.push({
        id: category.id,
        label: category.label,
        description: category.description,
        action: category.action,
        root: category.root,
        exists: scan.exists,
        retentionDays: category.retentionDays,
        fileCount: scan.matched.count,
        totalBytes: scan.matched.bytes,
        oldestMtime: toIso(scan.matched.oldestMtimeMs),
        newestMtime: toIso(scan.matched.newestMtimeMs),
        eligibleCount: scan.candidates.length,
        eligibleBytes: scan.totalBytes,
      });
    }
    return {
      generatedAt: toIso(now()),
      activeWindowMinutes: STORAGE_CLEANUP_ACTIVE_WINDOW_MINUTES,
      retentionLimits: STORAGE_CLEANUP_RETENTION_LIMITS,
      categories,
    };
  }

  async function previewCleanup(payload = {}) {
    const category = getCategory(payload?.category);
    const retentionDays = normalizeRetentionDays(payload?.retentionDays, category.retentionDays);
    return toPublicScan(await scanCategory(category, retentionDays));
  }

  async function applyCleanup(payload = {}) {
    if (payload?.confirm !== true) {
      throw createHttpError(400, '清理前必须确认（confirm: true）', 'STORAGE_CLEANUP_NOT_CONFIRMED');
    }
    const category = getCategory(payload?.category);
    const retentionDays = normalizeRetentionDays(payload?.retentionDays, category.retentionDays);
    const scan = await scanCategory(category, retentionDays);
    const summary = {
      category: category.id,
      label: category.label,
      action: category.action,
      retentionDays,
      root: category.root,
      exists: scan.exists,
      scanned: scan.scanned,
      processed: 0,
      freedBytes: 0,
      failures: [],
      kept: scan.kept,
      skipped: scan.skipped,
      truncated: scan.truncated,
    };

    for (const candidate of scan.candidates) {
      try {
        if (category.action === 'truncate') await fsp.truncate(candidate.path, 0);
        else await fsp.unlink(candidate.path);
        summary.processed += 1;
        summary.freedBytes += candidate.size;
      } catch (error) {
        summary.failures.push({
          relativePath: candidate.relativePath,
          reason: String(error?.code || error?.message || 'unknown'),
        });
      }
    }

    logger?.info?.(
      `[storage-cleanup] ${category.id} 清理完成：处理 ${summary.processed} 个文件，释放 ${summary.freedBytes} 字节，失败 ${summary.failures.length} 个`,
    );
    return summary;
  }

  return {
    buildOverview,
    previewCleanup,
    applyCleanup,
  };
}
