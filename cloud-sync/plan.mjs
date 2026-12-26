/**
 * plan.mjs — 把后端派发的 targets JSON 拆成 GitHub Actions matrix 分桶计划。
 *
 * 分桶规则（与执行指导书 7.3 一致）：
 *  - workspaceId 为空的项只进「主盟专用 matrix 元素」；输入为空/空数组时只输出 1 个主盟元素。
 *  - 非主盟项校验 workspaceId 格式；非法项丢弃，警告仅打印 [redacted] 与下标，不回显原始串。
 *  - 同一 accountGroup 的全部盟进入同一个 matrix 元素（由 run-batch 在 job 内串行执行）。
 *  - 无 accountGroup 的空间各自独立分组（宁可多并行也不少串）。
 *  - MAX_MATRIX_JOBS=90，超出按优先级保留前 90 组并打印截断组数。
 *
 * buildMatrix(targetsJson, defaults, reason) 为纯函数，不依赖 fs/env，便于单测。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_MATRIX_JOBS = 90;
const REASON_SET = new Set(['manual', 'scheduled', 'test']);
const WORKSPACE_RE = /^ws_[A-Za-z0-9_-]{4,60}$/;

function normalizeReason(reason) {
  const r = String(reason || '').trim();
  return REASON_SET.has(r) ? r : 'manual';
}

function cleanId(v) {
  return String(v || '').replace(/[\r\n]+/g, '').trim().slice(0, 64);
}

function normalizeTarget(raw, index, batchReason) {
  const t = raw && typeof raw === 'object' ? raw : {};
  const workspaceId = String(t.workspaceId || '').trim();
  // 7.3 第1条：workspaceId 为空的项属于主盟专用元素，不视为非法
  if (workspaceId === '') {
    return { type: 'main', index };
  }
  if (!WORKSPACE_RE.test(workspaceId)) {
    return { type: 'invalid', index };
  }
  let priority = Number(t.priority);
  if (!Number.isFinite(priority)) priority = 100;
  return {
    type: 'target',
    workspaceId,
    guildId: cleanId(t.guildId),
    circleId: cleanId(t.circleId),
    name: String(t.name || '').trim(),
    reason: String(t.reason || '').trim() ? normalizeReason(t.reason) : batchReason,
    accountGroup: String(t.accountGroup || '').trim(),
    priority,
  };
}

/**
 * 纯函数：构造 matrix 计划。
 * @param {string|Array} targetsJson  targets JSON 字符串或数组（可为空/非法）
 * @param {{guildId?:string, circleId?:string, name?:string}} defaults 主盟默认值
 * @param {string} reason 整批 reason
 * @returns {{jobs: Array, targetCount: number, invalidSkipped: number[], truncatedGroups: number}}
 */
export function buildMatrix(targetsJson, defaults, reason) {
  const d = defaults || {};
  const batchReason = normalizeReason(reason);

  let parsed = [];
  if (Array.isArray(targetsJson)) {
    parsed = targetsJson;
  } else if (typeof targetsJson === 'string' && targetsJson.trim()) {
    try {
      const v = JSON.parse(targetsJson);
      if (Array.isArray(v)) parsed = v;
    } catch (e) {
      parsed = [];
    }
  }

  const mainFallback = {
    workspaceId: '',
    guildId: d.guildId || '',
    circleId: d.circleId || '',
    name: d.name || '',
    reason: batchReason,
  };

  const items = [];
  const invalidSkipped = [];
  let mainSeen = false;
  for (let i = 0; i < parsed.length; i++) {
    const n = normalizeTarget(parsed[i], i, batchReason);
    if (n.type === 'main') {
      mainSeen = true;
      continue;
    }
    if (n.type === 'invalid') {
      invalidSkipped.push(i);
      continue;
    }
    items.push(n);
  }

  const hasMain = mainSeen || items.length === 0;
  const mainJob = {
    label: 'main',
    reason: batchReason,
    payload: JSON.stringify([{ ...mainFallback }]),
  };

  if (items.length === 0) {
    return {
      jobs: [mainJob],
      targetCount: hasMain ? 1 : 0,
      invalidSkipped,
      truncatedGroups: 0,
    };
  }

  // priority 升序，再按 workspaceId 字典序稳定排序
  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.workspaceId < b.workspaceId ? -1 : a.workspaceId > b.workspaceId ? 1 : 0;
  });

  const groups = new Map();
  for (const it of items) {
    const key = it.accountGroup ? 'group:' + it.accountGroup : 'solo:' + it.workspaceId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }

  let groupEntries = Array.from(groups.entries());
  let truncatedGroups = 0;
  if (groupEntries.length > MAX_MATRIX_JOBS) {
    // 每组以组内首项（最小 priority）代表组优先级，保留前 MAX_MATRIX_JOBS 组
    groupEntries.sort((a, b) => a[1][0].priority - b[1][0].priority);
    truncatedGroups = groupEntries.length - MAX_MATRIX_JOBS;
    groupEntries = groupEntries.slice(0, MAX_MATRIX_JOBS);
  }

  const groupJobs = groupEntries.map(([key, members], idx) => {
    const payload = members.map((m) => ({
      workspaceId: m.workspaceId,
      guildId: m.guildId,
      circleId: m.circleId,
      name: m.name,
      reason: m.reason,
    }));
    return {
      label: 'group-' + (idx + 1),
      reason: members[0].reason,
      payload: JSON.stringify(payload),
    };
  });

  const jobs = hasMain ? [mainJob, ...groupJobs] : groupJobs;

  return {
    jobs,
    targetCount: (hasMain ? 1 : 0) + items.length,
    invalidSkipped,
    truncatedGroups,
  };
}

const isMainEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainEntry) {
  const targetsJson = process.env.TARGETS_JSON || '';
  const reason = process.env.REASON_INPUT || process.env.SYNC_REASON || 'manual';
  const defaults = {
    guildId: process.env.ALLIANCE_GUILD_ID || '',
    circleId: process.env.ALLIANCE_CIRCLE_ID || '',
    name: process.env.ALLIANCE_NAME_FALLBACK || '',
  };
  const result = buildMatrix(targetsJson, defaults, reason);
  const matrix = JSON.stringify({ include: result.jobs });

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'matrix=' + matrix + '\n');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'target_count=' + result.targetCount + '\n');
  } else {
    console.log('[plan] target_count=' + result.targetCount + ' groups=' + result.jobs.length);
    console.log('[plan] matrix=' + matrix);
  }
  if (result.invalidSkipped.length) {
    console.log('[plan] invalid workspaceId skipped: [redacted] indexes=' + result.invalidSkipped.join(','));
  }
  if (result.truncatedGroups) {
    console.log('[plan] truncated groups=' + result.truncatedGroups + ' (MAX_MATRIX_JOBS=' + MAX_MATRIX_JOBS + ')');
  }
}
