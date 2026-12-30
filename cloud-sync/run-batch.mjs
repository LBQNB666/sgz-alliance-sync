/**
 * run-batch.mjs — 在一个 matrix job 内按数组顺序串行执行一批盟的同步抓取。
 *
 * 安全红线（与执行指导书 7.4 一致）：
 *  - 非主盟子进程必须 delete SNS_STORAGE_STATE_B64 与 SNS_STORAGE_STATE，绝不回退主盟 Cookie。
 *  - 每个 target 独立 SYNC_FAILED_FLAG 临时文件；跑完 finally 删除登录态临时文件与 flag。
 *  - 子进程失败且 flag 不存在时，按 workspaceId 精确补报 /sync/fail；已写 flag 不重复补报。
 *  - 主盟不传 --login-state，保留主盟 Secret；补报 body 不含 workspaceId。
 *
 * executeBatch(targets, deps) 为可注入纯函数式入口（spawnImpl/fetchImpl/tmpdir 可替换），便于单测。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scopedExtraBody } from './sync-scope.mjs';
import { fileURLToPath } from 'node:url';

const runSyncPath = fileURLToPath(new URL('./run-sync.mjs', import.meta.url));
const DEFAULT_UPLOAD_URL = 'https://sgz-law-pages.pages.dev/api/alliance/snapshot';
const MAIN_TIMEOUT_MS = 15 * 60 * 1000;
const SUB_TIMEOUT_MS = 14 * 60 * 1000;

function baseUrl() {
  return String(process.env.SNAPSHOT_UPLOAD_URL || DEFAULT_UPLOAD_URL).trim() || DEFAULT_UPLOAD_URL;
}
function agentSessionUrl() {
  return baseUrl().replace(/\/snapshot\/?$/, '/sync/agent-session');
}
function failReportUrl() {
  return baseUrl().replace(/\/snapshot\/?$/, '/sync/fail');
}

function redact(line) {
  return String(line || '').replace(/Bearer\s+\S+/gi, 'Bearer ***');
}

function randomHex6() {
  const c = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 6; i++) s += c[Math.floor(Math.random() * 16)];
  return s;
}

function parseBatchTargets(raw) {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch (e) {
    return null;
  }
}

function mainTargetFromEnv() {
  return {
    workspaceId: '',
    guildId: process.env.ALLIANCE_GUILD_ID || '',
    circleId: process.env.ALLIANCE_CIRCLE_ID || '',
    name: process.env.ALLIANCE_NAME_FALLBACK || '',
    reason: process.env.BATCH_REASON || process.env.REASON || 'manual',
  };
}

async function reportFailure(fetchImpl, wid, errorMsg, code) {
  const token = process.env.SYNC_UPLOAD_TOKEN || '';
  if (!token) return;
  const body = {
    ...scopedExtraBody(process.env),
    error: errorMsg,
    workspaceId: wid || undefined,
    code: code || undefined,
  };
  try {
    await fetchImpl(failReportUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    // 补报失败不影响后续 target 执行
  }
}

function pumpLines(stream, out, prefix) {
  if (!stream) return;
  stream.on('data', (chunk) => {
    const text = String(chunk);
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) out('[' + prefix + '] ' + redact(line));
    }
  });
}

/**
 * 串行执行一批 target。
 * @param {Array|null} targets  目标数组；空/非法时由入口构造单个主盟 target
 * @param {{spawnImpl?:Function, fetchImpl?:Function, tmpdir?:string}} deps 可注入依赖
 * @returns {Promise<{results: Array, exitCode: number}>}
 */
export async function executeBatch(targets, deps = {}) {
  const spawnImpl = deps.spawnImpl || spawn;
  const fetchImpl = deps.fetchImpl || fetch;
  const tmpdir = deps.tmpdir || os.tmpdir();
  const list = Array.isArray(targets) && targets.length ? targets : [mainTargetFromEnv()];
  const results = [];

  for (let idx = 0; idx < list.length; idx++) {
    const t = list[idx] || {};
    const wid = String(t.workspaceId || '').trim();
    const isMain = !wid;
    const prefix = isMain ? 'main' : wid.slice(0, 14);
    let tmpFile = '';
    let flagFile = '';
    let child = null;
    let timedOut = false;
    let code = 0;
    let setupError = null;
    let alreadyReported = false;

    try {
      // 非主盟：先取该空间独立登录态（不继承主盟 Secret）
      if (!isMain) {
        const token = process.env.SYNC_UPLOAD_TOKEN || '';
        if (!token) throw new Error('缺少 SYNC_UPLOAD_TOKEN，无法获取空间登录态');
        const res = await fetchImpl(agentSessionUrl(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ workspaceId: wid }),
          signal: AbortSignal.timeout(30000),
        });
        let data = null;
        try { data = await res.json(); } catch (e) { data = null; }
        if (!res.ok || !data || data.ok === false) {
          throw new Error('获取空间登录态失败 HTTP ' + res.status + ' code=' + ((data && data.error) || ''));
        }
        const loginState = data.storageState;
        if (!loginState || typeof loginState !== 'object') {
          throw new Error('登录态响应缺少 storageState');
        }
        tmpFile = path.join(tmpdir, 'sgz-login-' + process.pid + '-' + idx + '-' + randomHex6() + '.json');
        fs.writeFileSync(tmpFile, JSON.stringify(loginState), { mode: 0o600 });
      }

      flagFile = path.join(tmpdir, 'sgz-flag-' + process.pid + '-' + idx + '-' + randomHex6() + '.flag');
      if (fs.existsSync(flagFile)) fs.rmSync(flagFile, { force: true });

      const childEnv = Object.assign({}, process.env);
      childEnv.SYNC_FAILED_FLAG = flagFile;
      childEnv.SYNC_REASON = t.reason === 'test' ? 'test' : (String(t.reason || '').trim() || 'manual');
      childEnv.SYNC_PROBE_ONLY = t.reason === 'test' ? '1' : '';
      delete childEnv.ALLIANCE_WORKSPACE_ID;
      delete childEnv.SYNC_LOGIN_STATE_FILE;

      let args;
      let timeoutMs;
      if (isMain) {
        delete childEnv.ALLIANCE_WORKSPACE_ID;
        delete childEnv.SYNC_PROBE_ONLY;
        args = [runSyncPath];
        timeoutMs = MAIN_TIMEOUT_MS;
      } else {
        childEnv.ALLIANCE_WORKSPACE_ID = wid;
        childEnv.ALLIANCE_GUILD_ID = String(t.guildId || '');
        childEnv.ALLIANCE_CIRCLE_ID = String(t.circleId || '');
        childEnv.ALLIANCE_NAME_FALLBACK = String(t.name || '同盟');
        // 核心防串盟红线：非主盟绝不继承主盟存储态
        delete childEnv.SNS_STORAGE_STATE_B64;
        delete childEnv.SNS_STORAGE_STATE;
        args = [runSyncPath, '--login-state', tmpFile];
        timeoutMs = SUB_TIMEOUT_MS;
      }

      child = spawnImpl(process.execPath, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      pumpLines(child.stdout, console.log, prefix);
      pumpLines(child.stderr, console.error, prefix);

      code = await new Promise((resolve) => {
        let timer = null;
        const onClose = (c) => {
          if (timer) clearTimeout(timer);
          resolve(c == null ? 1 : c);
        };
        child.on('close', onClose);
        child.on('error', () => onClose(1));
        timer = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGKILL'); } catch (e) {}
        }, timeoutMs);
      });
      alreadyReported = !!(flagFile && fs.existsSync(flagFile));
    } catch (e) {
      setupError = e;
      code = -1;
    } finally {
      try { if (tmpFile) fs.rmSync(tmpFile, { force: true }); } catch (e) {}
      try { if (flagFile) fs.rmSync(flagFile, { force: true }); } catch (e) {}
    }

    let skippedErrorReport = false;
    if (code !== 0) {
      if (alreadyReported) {
        skippedErrorReport = true;
      } else {
        const errMsg = setupError
          ? String(setupError.message || setupError)
          : (isMain ? 'runner 进程异常退出 code=' + code : '子进程异常退出 code=' + code + ' 空间 ' + wid);
        const failCode = timedOut
          ? 'RUNNER_TIMEOUT'
          : (setupError ? 'BATCH_SETUP_ERROR' : 'RUNNER_EXIT_' + code);
        await reportFailure(fetchImpl, wid, errMsg, failCode);
      }
    }
    results.push({ workspaceId: wid, ok: code === 0, code, skippedErrorReport });
  }

  const anyFail = results.some((r) => !r.ok);
  return { results, exitCode: anyFail ? 1 : 0 };
}

const isMainEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainEntry) {
  const targets = parseBatchTargets(process.env.BATCH_TARGETS || '');
  executeBatch(targets, {}).then(({ exitCode }) => {
    process.exitCode = exitCode;
  }).catch((e) => {
    console.error('[run-batch] 批次异常：' + (e && e.message ? e.message : String(e)));
    process.exitCode = 1;
  });
}
