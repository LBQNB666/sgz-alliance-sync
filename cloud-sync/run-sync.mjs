/**
 * 云端抓取入口：GitHub Actions / 本地手动运行
 *
 * 必需环境变量：
 *   SNS_STORAGE_STATE_B64  Playwright storageState JSON 的 base64（由 login-save.mjs 生成）
 *   SNAPSHOT_UPLOAD_URL    快照回传地址，例如 https://sgz-law-pages.pages.dev/api/alliance/snapshot
 *   SYNC_UPLOAD_TOKEN      上传密钥（与 Worker 的 SYNC_UPLOAD_TOKEN 一致）
 *
 * 可选环境变量：
 *   ALLIANCE_GUILD_ID      默认 6b13710bafacf100e916bab1
 *   ALLIANCE_CIRCLE_ID     默认 6ab5c6f15980e94408073832
 *   PLAYER_ID              可选：显式指定 use_player 角色 ID（排障用）；不设时由 storageState + 页面接口解析本盟可用角色
 *   SYNC_REASON            manual / scheduled（仅日志）
 *   SYNC_OUT               把快照另存为本地 JSON（调试用）
 *   SYNC_STATUS_URL        心跳状态端点（缺省由 SNAPSHOT_UPLOAD_URL 推导 /sync/status）
 *   ALLIANCE_WORKSPACE_ID  工作区 ID（心跳/队伍上报按需带上）
 *   ALLIANCE_SYNC_HEARTBEAT=1  仅在 --no-upload 干跑模式下强制发送心跳（默认不发）
 *
 * 用法：
 *   node cloud-sync/run-sync.mjs --login-state login-state.json --no-upload --out last-snapshot.json
 */
import fs from 'node:fs';
import {
  DEFAULT_CIRCLE_ID, DEFAULT_GUILD_ID,
  buildFastFetchJs, buildResolveGuildJs, mapMember, chinaTime, guildMemberCheck,
} from './fast-fetch.js';
import { resolvePlayerIdForGuild, maskPlayerId } from './player-resolve.mjs';
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile, withTimeout } from './browser.mjs';
import { fetchTeamsFromOfficial, buildNoAccessPayload, verifyTeamsOwnership } from './team-fetch.js';
import { createHeartbeat } from './heartbeat.mjs';
import { normalizeSyncScope, scopedExtraBody } from './sync-scope.mjs';

const probeReportUrl = String(process.env.SNAPSHOT_UPLOAD_URL || 'https://sgz-law-pages.pages.dev/api/alliance/snapshot')
  .replace(/\/snapshot\/?$/, '/probe-report');

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
}
const noUpload = process.argv.includes('--no-upload');
const headed = process.argv.includes('--headed');
const loginStateFile = argValue('--login-state');
const outFile = argValue('--out') || process.env.SYNC_OUT || '';

// 运行状态心跳（SPEC 2.B.12）：失败仅告警，不影响主同步与退出码
const hb = createHeartbeat({ noUpload });
const syncStart = Date.now();

function normalizeLoginState(raw) {
  if (loginStateFile) {
    if (!fs.existsSync(loginStateFile)) throw new Error('找不到登录态文件：' + loginStateFile);
    return loadStorageStateFromEnvOrFile(fs.readFileSync(loginStateFile, 'utf8'));
  }
  return loadStorageStateFromEnvOrFile(null);
}

async function failReport(message, code) {
  const uploadUrl = process.env.SNAPSHOT_UPLOAD_URL || '';
  const token = process.env.SYNC_UPLOAD_TOKEN || '';
  if (!uploadUrl || !token) return false;
  const failUrl = process.env.SNAPSHOT_FAIL_URL || uploadUrl.replace(/\/snapshot\/?$/, '/sync/fail');
  if (!failUrl || failUrl === uploadUrl) return false;
  try {
    const r = await fetch(failUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({
        ...scopedExtraBody(process.env),
        error: String(message || '抓取失败').replace(/\s+/g, ' ').trim().slice(0, 280),
        workspaceId: (process.env.ALLIANCE_WORKSPACE_ID || '').trim() || undefined,
        code: String(code || '').trim() || undefined,
      }),
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch (e) { return false; }
}


// v2.11.4 队伍抓取与上传独立步骤（供混合模式与纯队伍模式复用）
// throwOnFail=false（混合模式）：队伍失败不影响主快照，返回 teamsStatus=failed；
// throwOnFail=true（纯队伍模式）：失败先向 /teams/sync 上报 failed 释放队伍锁，再抛错走失败退出流程。
async function runTeamsOnlyStep({ page, guildId, circleId, guildName, activePlayerIdSet, throwOnFail }) {
  const uploadUrl = process.env.SNAPSHOT_UPLOAD_URL || '';
  const token = process.env.SYNC_UPLOAD_TOKEN || '';
  if (!token) throw new Error('缺少 SYNC_UPLOAD_TOKEN，无法回传队伍数据');
  const teamsUrl = process.env.TEAMS_SYNC_URL || uploadUrl.replace(/\/snapshot\/?$/, '/teams/sync');
  const t0 = Date.now();
  try {
    const ct2 = chinaTime(new Date());
    const expIds = activePlayerIdSet || new Set();
    const tr = await fetchTeamsFromOfficial(page, {
      circleId,
      timeoutMs: 120000,
      fetchedAt: new Date().toISOString(),
      fetchedAtLocal: ct2.text,
      gameGuildId: guildId,
      guildName,
      expectedGuildName: guildName,
      expectedActiveIds: expIds,
    });
    let teamsPayload = null;
    if (tr.status === 'no_access') {
      teamsPayload = buildNoAccessPayload({ gameGuildId: guildId, fetchedAt: new Date().toISOString(), fetchedAtLocal: ct2.text, error: 'NO_ACCESS' });
    } else {
      teamsPayload = Object.assign({}, tr.payload, {
        gameGuildId: guildId,
        guildName: (tr.meta && tr.meta.guildName) ? tr.meta.guildName : (tr.payload.guildName || guildName),
      });
      const gate2 = verifyTeamsOwnership(teamsPayload.members, { guildName: teamsPayload.guildName }, {
        expectedGuildName: guildName, expectedActiveIds: expIds, minRatio: 0.6,
      });
      if (!gate2.ok) throw new Error(gate2.reason);
      if (!teamsPayload.members || !teamsPayload.members.length) {
        teamsPayload.status = 'empty';
        teamsPayload.error = '官方队伍接口返回空数据';
      }
    }
    teamsPayload.workspaceId = (process.env.ALLIANCE_WORKSPACE_ID || '').trim() || undefined;
    const tbytes = Buffer.byteLength(JSON.stringify(teamsPayload), 'utf8');
    if (tbytes > 500 * 1024) console.warn('[sync] 队伍数据体积 ' + Math.round(tbytes / 1024) + 'KB 超过目标 500KB');
    const tRes = await fetch(teamsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(teamsPayload),
      signal: AbortSignal.timeout(45000),
    });
    const tText = await tRes.text();
    let tBody = null;
    try { tBody = JSON.parse(tText); } catch (e) {}
    if (!tRes.ok || !tBody || !tBody.ok) {
      throw new Error('队伍数据回传失败（HTTP ' + tRes.status + '）' + ((tBody && tBody.message) ? '：' + String(tBody.message).slice(0, 100) : ''));
    }
    const teamsStatus = tBody.status || teamsPayload.status || 'success';
    console.log('[sync] 队伍同步成功：状态=' + teamsStatus + ' 成员=' + (teamsPayload.members ? teamsPayload.members.length : 0) + ' 官方total=' + (teamsPayload.total || 0) + ' 体积=' + Math.round(tbytes / 1024) + 'KB 耗时=' + (Date.now() - t0) + 'ms');
    return { teamsStatus, uploaded: true };
  } catch (teamsErr) {
    const brief = String((teamsErr && teamsErr.message) || teamsErr).replace(/\s+/g, ' ').slice(0, 180);
    console.warn('[sync] 队伍同步失败：' + brief + (throwOnFail ? '（纯队伍模式按失败上报）' : '（不影响主快照）'));
    try {
      const ct3 = chinaTime(new Date());
      await fetch(teamsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          gameGuildId: guildId,
          workspaceId: (process.env.ALLIANCE_WORKSPACE_ID || '').trim() || undefined,
          status: 'failed',
          error: brief,
          fetchedAt: new Date().toISOString(),
          fetchedAtLocal: ct3.text,
        }),
        signal: AbortSignal.timeout(20000),
      }).then(() => {}).catch(() => {});
    } catch (e2) {}
    if (throwOnFail) {
      const err = new Error('队伍抓取失败：' + brief);
      err.code = 'TEAM_FETCH_FAILED';
      throw err;
    }
    return { teamsStatus: 'failed', uploaded: false };
  }
}
async function main() {
  await hb.start({ reason: process.env.SYNC_REASON || 'manual' });
  const guildId = (process.env.ALLIANCE_GUILD_ID || DEFAULT_GUILD_ID).trim();
  const circleId = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
  let teamsStatus = '';
  const syncScope = normalizeSyncScope(process.env.SYNC_SCOPE);
  console.log('[sync] 同步范围 SYNC_SCOPE=' + syncScope);
  const storageState = normalizeLoginState();
  let playerId = String(process.env.PLAYER_ID || '').trim();
  if (playerId) console.log('[sync] 使用 PLAYER_ID 环境变量指定角色（尾号 ' + maskPlayerId(playerId) + '）');
  console.log(`[sync] 开始抓取：guild=${guildId} circle=${circleId} reason=${process.env.SYNC_REASON || 'manual'}`);
  const browser = await launchBrowser({ headless: !headed });
  let context, page;
  try {
    ({ context, page } = await openCommunityPage({ browser, storageState, circleId, timeoutMs: 60000, navTimeoutMs: 45000, maxAttempts: 3, retryDelayMs: 25000, totalTimeoutMs: 260000 }));

    // v2.11.19：多角色账号按目标盟解析可用 playerId（不再用 localStorage 第一个键，不再硬编码回落主盟玩家 ID）
    if (!playerId) {
      const prd = await resolvePlayerIdForGuild(page, { guildId, storageState });
      if (!prd || !prd.ok || !prd.playerId) {
        const rErr = new Error((prd && prd.message) || '解析抓取角色失败');
        rErr.code = (prd && prd.code) || 'NO_ROLE_FOR_GUILD';
        throw rErr;
      }
      playerId = prd.playerId;
      console.log('[sync] 角色解析完成：候选 ' + prd.candidates + ' 个，已选中可用角色（尾号 ' + maskPlayerId(playerId) + '）');
    }

    // 1) 读取同盟名
    let guildName = '', unionName = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await withTimeout(page.evaluate(buildResolveGuildJs(guildId, playerId)), 25000, '读取同盟名');
        if (r && r.ok && r.name) { guildName = r.name; unionName = r.unionName || ''; break; }
      } catch (e) {
        if (attempt === 2) console.warn('[sync] 读取同盟名失败，使用兜底名称：' + e.message);
      }
      if (attempt < 2) await new Promise(r => setTimeout(r, 1200));
    }
    if (!guildName) guildName = (process.env.ALLIANCE_NAME_FALLBACK || '未命名同盟').trim();

    // v2.11.4 纯队伍模式：跳过官方全盟刷新等待、跳过成员抓取与快照上传，直接抓队伍并上传
    if (syncScope === 'teams' && String(process.env.SYNC_PROBE_ONLY || '') !== '1') {
      if (noUpload) throw new Error('纯队伍模式需正式上传到后端，不支持 --no-upload 干跑');
      const trOnly = await runTeamsOnlyStep({ page, guildId, circleId, guildName, activePlayerIdSet: new Set(), throwOnFail: true });
      await hb.success({ teamsStatus: trOnly.teamsStatus, scope: 'teams', durationMs: Date.now() - syncStart }, '队伍同步完成：状态=' + trOnly.teamsStatus);
      return;
    }

    // 2) 借用页面 fetcher 读取全量成员（含触发官方全圈刷新与等待）
    let data = null, lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await withTimeout(page.evaluate(buildFastFetchJs(guildId, playerId, circleId)), 150000, '读取官方成员数据');
        if (r && r.ok && Array.isArray(r.members)) { data = r; break; }
        lastErr = new Error((r && r.error) || '页面没有返回成员数据');
        if (r && r.pending) break; // 官方刷新未结束，不重复触发第二次
      } catch (e) {
        lastErr = e;
      }
      if (attempt < 2) await new Promise(r => setTimeout(r, 1500));
    }
    if (!data) throw lastErr || new Error('读取成员数据失败');

    // 3) 二次闸门：每条成员都必须属于目标主战盟
    const check = guildMemberCheck(data.members, guildId);
    if (!check.ok) throw new Error('成员归属校验失败：' + check.errs.join('；') + '（主战盟 ' + check.mine + ' 人）');
    const activeRaw = data.members.filter(m => !m.is_leave).length;
    if (activeRaw < 1) throw new Error('没有读到在盟成员');

    // 4) 映射为看板统一结构
    const ct = chinaTime(new Date());
    const syncedAt = ct.text;
    const members = data.members.map(m => mapMember(m, syncedAt, guildId, guildName));
    const active = members.filter(m => !m.isLeave).length;
    if (active !== activeRaw) throw new Error('成员状态统计不一致');
    const payload = {
      source: '官方社区网页版（云端自动抓取）',
      alliance: guildName,
      gameGuildId: guildId,
      unionName: unionName || '',
      circleId: data.circleId || circleId,
      workspaceId: (process.env.ALLIANCE_WORKSPACE_ID || '').trim() || undefined,
      fetchedAt: new Date().toISOString(),
      fetchedAtLocal: syncedAt,
      total: members.length,
      active,
      syncTriggered: !!data.syncTriggered,
      waitedOfficial: !!data.waitedOfficial,
      syncNote: data.syncNote || '',
      members,
    };
    if (outFile) {
      fs.writeFileSync(outFile, JSON.stringify(payload, null, 2), 'utf8');
      console.log('[sync] 已写入本地快照：' + outFile);
    }
    console.log(`[sync] 抓取成功：总成员=${members.length} 在盟=${active} 退盟=${members.length - active} 触发官方刷新=${payload.syncTriggered} 等待官方完成=${payload.waitedOfficial}${payload.syncNote ? ' 备注=' + payload.syncNote : ''}`);

    // 探针模式：只上报归属盟与成员数，不上传正式快照与队伍
    if (String(process.env.SYNC_PROBE_ONLY || '') === '1') {
      if (noUpload) {
        console.log('[probe] --no-upload 生效，仅本地验证完成不上报');
      } else {
        const probeToken = process.env.SYNC_UPLOAD_TOKEN || '';
        const memberGuild = (Array.isArray(members) && members.length > 0 && members[0] && members[0].guildId)
          ? String(members[0].guildId).trim() : '';
        const memberCount = Array.isArray(members) ? members.length : (payload.members ? payload.members.length : 0);
        const pr = await fetch(probeReportUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + probeToken },
          body: JSON.stringify({
            workspaceId: (process.env.ALLIANCE_WORKSPACE_ID || '').trim(),
            gameGuildId: memberGuild || String(payload.gameGuildId || '').trim(),
            circleId: String(payload.circleId || circleId || '').trim(),
            guildName: String(guildName || payload.alliance || '').slice(0, 40),
            playerId: String(playerId || '').trim(),
            memberCount,
          }),
        });
        if (!pr.ok) throw new Error('probe-report 上报失败 HTTP ' + pr.status);
        console.log('[probe] 归属探针结果已上报完成（不上传正式快照与队伍）');
      }
      try { if (typeof context !== 'undefined' && context) await context.close(); } catch (_) {}
      try { if (typeof browser !== 'undefined' && browser) await browser.close(); } catch (_) {}
      process.exit(0);
    }

    // 5) 回传云端
    if (!noUpload) {
      const uploadUrl = process.env.SNAPSHOT_UPLOAD_URL || '';
      const token = process.env.SYNC_UPLOAD_TOKEN || '';
      if (!uploadUrl || !token) throw new Error('缺少 SNAPSHOT_UPLOAD_URL 或 SYNC_UPLOAD_TOKEN，无法回传云端');
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch (e) {}
      if (!res.ok || !body || !body.ok) {
        throw new Error(`快照回传失败（HTTP ${res.status}）：${(body && body.message) || text.slice(0, 200)}`);
      }
      console.log(`[sync] 云端回传成功：快照编号=${body.item && body.item.id} 重复=${!!body.duplicate}`);

      // v2.5.0 / v2.11.4：混合模式下队伍红度数据（members 模式跳过，绝不抓队伍）
      const teamsUrl = process.env.TEAMS_SYNC_URL || uploadUrl.replace(/\/snapshot\/?$/, '/teams/sync');
      if (teamsUrl && token && syncScope !== 'members') {
        const activePlayerIdSet = new Set(members.filter(m => !m.isLeave && m.playerId).map(m => String(m.playerId)));
        const mixedRes = await runTeamsOnlyStep({ page, guildId, circleId, guildName, activePlayerIdSet, throwOnFail: false });
        teamsStatus = mixedRes.teamsStatus;
      }
    }

    // 6) 主流程成功：上报 success 心跳（失败仅告警，不影响主同步与退出码）
    const durationMs = Date.now() - syncStart;
    const summary = `抓取完成：成员=${members.length} 在盟=${active} 退盟=${members.length - active}${teamsStatus ? ' 队伍=' + teamsStatus : ''}`;
    await hb.success({ members: members.length, active, teamsStatus: teamsStatus || 'skipped', durationMs }, summary);
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

main().catch(async (e) => {
  const msg = e && e.message ? e.message : String(e);
  console.error('[sync] 失败：' + msg);
  await hb.error(e, { durationMs: Date.now() - syncStart });
  const reported = await failReport(msg, (e && e.code) || '');
  if (reported) {
    try { fs.writeFileSync(process.env.SYNC_FAILED_FLAG || '.sync-failed-reported', '1'); } catch (e2) {}
  }
  process.exit(1);
});