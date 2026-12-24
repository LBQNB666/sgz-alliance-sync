/**
 * v2.8.0 临时只读探针：验证哪种官方参数路线能稳定返回「本盟（gameGuildId）」的队伍数据。
 * 安全承诺：不读取任何上传地址/上传密钥，不向生产库写入任何数据；日志只输出计数/布尔/长度/盟名，不输出 token、玩家ID、昵称。
 * 本文件与 .github/workflows/tmp-probe-teams.yml 在探针结束后必须从远端与本地删除。
 */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile, withTimeout } from './browser.mjs';
import { buildFastFetchJs, guildMemberCheck, DEFAULT_GUILD_ID, DEFAULT_CIRCLE_ID, DEFAULT_PLAYER_ID } from './fast-fetch.js';

const guildId = (process.env.ALLIANCE_GUILD_ID || DEFAULT_GUILD_ID).trim();
const circleId = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function detectPlayerId(storageState) {
  if (process.env.PLAYER_ID) return String(process.env.PLAYER_ID).trim();
  try {
    for (const o of storageState.origins || []) {
      for (const x of (o && o.localStorage) || []) {
        const m = /^(\d+)_latest_guild_id$/.exec(x.name || '');
        if (m) return m[1];
      }
    }
  } catch (e) {}
  return DEFAULT_PLAYER_ID;
}

function overlapStats(teamMembers, activeIds, activeNames) {
  const arr = Array.isArray(teamMembers) ? teamMembers : [];
  let hitId = 0;
  let hitName = 0;
  const seen = new Set();
  for (const m of arr) {
    const pid = String((m && (m.playerId != null ? m.playerId : m.player_id)) != null ? (m.playerId != null ? m.playerId : m.player_id) : '').trim();
    const nm = String((m && (m.nickname != null ? m.nickname : m.name)) != null ? (m.nickname != null ? m.nickname : m.name) : '').trim();
    if (pid && activeIds.has(pid) && !seen.has(pid)) { seen.add(pid); hitId++; }
    if (nm && activeNames.has(nm)) hitName++;
  }
  const denom = Math.max(1, activeIds.size || activeNames.size);
  return { returned: arr.length, hitId, hitName, overlapOfActive: +(hitId / denom).toFixed(3) };
}

async function main() {
  const storageState = loadStorageStateFromEnvOrFile(null);
  const playerId = detectPlayerId(storageState);
  const browser = await launchBrowser({ headless: true });
  let context = null;
  try {
    const opened = await openCommunityPage({ browser, storageState, circleId, timeoutMs: 60000 });
    context = opened.context;
    const page = opened.page;

    // 1) 本盟真实在盟成员（与 run-sync 同源方式）
    const r = await withTimeout(page.evaluate(buildFastFetchJs(guildId, playerId, circleId)), 180000, '读取主快照成员');
    if (!r || !r.ok || !Array.isArray(r.members)) throw new Error('主快照读取失败：' + ((r && r.error) || 'no members'));
    const list = r.members;
    const activeList = list.filter((m) => m && !m.is_leave);
    const activeIds = new Set(activeList.map((m) => String(m.player_id || '')).filter(Boolean));
    const activeNames = new Set(activeList.map((m) => String(m.name || '')).filter(Boolean));
    const check = guildMemberCheck(list, guildId);
    const samplePid = Array.from(activeIds)[0] || '';
    console.log('[probe] roster size=' + list.length + ' active=' + activeList.length + ' ids=' + activeIds.size + ' names=' + activeNames.size + ' guildCheckOk=' + check.ok + ' mine=' + check.mine + ' samplePidPresent=' + !!samplePid);
    if (!samplePid) throw new Error('没有拿到在盟玩家样本');

    // 2) 官方队伍页：捕获默认请求模板
    const p1 = await context.newPage();
    p1.on('pageerror', () => {});
    let cap = null;
    p1.on('request', (req) => {
      try {
        if (cap) return;
        if (/guildMembersWithTeams/.test(req.url()) && req.method() === 'POST') {
          const pd = req.postData() || '';
          if (pd) cap = { url: req.url(), headers: req.headers(), postData: pd };
        }
      } catch (e) {}
    });
    const teamsUrl = `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-alliance-teams?sns_guild_union_id=${encodeURIComponent(circleId)}`;
    try { await p1.goto(teamsUrl, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
    for (let i = 0; i < 80 && !cap; i++) await sleep(250);
    if (!cap) throw new Error('未捕获到官方 guildMembersWithTeams 请求');
    const baseBody = JSON.parse(cap.postData);
    const shape = {};
    for (const k of Object.keys(baseBody)) {
      const v = baseBody[k];
      if (v === null) shape[k] = 'null';
      else if (Array.isArray(v)) shape[k] = 'array(' + v.length + ')';
      else if (typeof v === 'object') shape[k] = 'object{' + Object.keys(v).join(',') + '}';
      else shape[k] = typeof v;
    }
    console.log('[probe] baseBody keys=' + JSON.stringify(Object.keys(baseBody)));
    console.log('[probe] baseBody shape=' + JSON.stringify(shape));

    const cleanHeaders = {};
    for (const [k, v] of Object.entries(cap.headers || {})) {
      if (/^(content-length|host|connection|accept-encoding)$/i.test(k)) continue;
      cleanHeaders[k] = v;
    }
    const callApi = async (bodyObj) => p1.evaluate(async ({ url, headers, body }) => {
      try {
        const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
        const j = await resp.json().catch(() => null);
        return {
          httpStatus: resp.status,
          code: j && j.code != null ? String(j.code) : '',
          success: !!(j && j.success),
          message: j && j.message ? String(j.message).slice(0, 100) : '',
          data: j && j.data ? j.data : null,
        };
      } catch (e) {
        return { httpStatus: 0, code: 'FETCH_ERROR', success: false, message: String(e && e.message || e).slice(0, 100), data: null };
      }
    }, { url: cap.url, headers: cleanHeaders, body: bodyObj });

    const summarize = (label, resp, extra) => {
      const d = resp && resp.data;
      const ms = d ? (Array.isArray(d.members) ? d.members : (Array.isArray(d.list) ? d.list : [])) : [];
      const st = overlapStats(ms, activeIds, activeNames);
      console.log('[probe] ' + label + ' ' + JSON.stringify(Object.assign({
        http: resp && resp.httpStatus, code: resp && resp.code, msg: resp && resp.message,
        guildName: d && d.guildName, total: d && d.total,
      }, st, extra || {})));
      return { resp, ms };
    };

    // 3) 基线：默认重放第 1 页（pageSize 50）
    const baseR = await callApi(Object.assign({}, baseBody, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
    summarize('baseline_default', baseR);

    // 4) 路线 B：memberIds 分批过滤（官方原生参数）
    const batch1 = Array.from(activeIds).slice(0, 50).map(String);
    const batchSet = new Set(batch1);
    const rB = await callApi(Object.assign({}, baseBody, { memberIds: batch1, pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
    const sB = summarize('routeB_memberIds', rB);
    const outsideBatch = (sB.ms || []).filter((m) => !batchSet.has(String(m && (m.playerId != null ? m.playerId : m.player_id) || ''))).length;
    console.log('[probe] routeB_extra ' + JSON.stringify({ batchSize: batch1.length, outsideBatch }));
    await sleep(400);

    // 5) 路线 C：角色上下文字段尝试（只加/改已有字段名）
    const gameIdGuess = baseBody.game_id || baseBody.gameId || (baseBody.use_player && baseBody.use_player.game_id) || '10000100';
    const patches = [
      ['use_player', { use_player: { player_id: samplePid, game_id: gameIdGuess } }],
      ['roleId', { roleId: samplePid }],
      ['role_id', { role_id: samplePid }],
      ['guild_player_id', { guild_player_id: samplePid }],
      ['playerId', { playerId: samplePid }],
      ['guildPlayerId', { guildPlayerId: samplePid }],
      ['game_guild_id', { game_guild_id: guildId }],
    ];
    for (const [nm, patch] of patches) {
      const rc = await callApi(Object.assign({}, baseBody, patch, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
      summarize('routeC_' + nm, rc);
      await sleep(400);
    }

    // 6) 路线 A：localStorage['guild_player_id']=本盟成员（官方页面自己用本盟角色发出请求并签名）
    const p2 = await context.newPage();
    p2.on('pageerror', () => {});
    await p2.addInitScript((pid) => { try { localStorage.setItem('guild_player_id', String(pid)); } catch (e) {} }, samplePid).catch(() => {});
    const autoResponses = [];
    p2.on('response', async (resp) => {
      try {
        if (autoResponses.length >= 4) return;
        if (/guildMembersWithTeams/.test(resp.url()) && resp.request().method() === 'POST') {
          const j = await resp.json().catch(() => null);
          const pd = resp.request().postData() || '{}';
          let keys = [];
          try { keys = Object.keys(JSON.parse(pd)); } catch (e) {}
          autoResponses.push({ j, keys });
        }
      } catch (e) {}
    });
    try { await p2.goto(teamsUrl, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
    for (let i = 0; i < 80 && !autoResponses.length; i++) await sleep(250);
    await sleep(1500);
    if (!autoResponses.length) console.log('[probe] routeA_auto NONE captured');
    autoResponses.forEach((ar, idx) => {
      const d = ar.j && ar.j.data;
      const ms = d ? (Array.isArray(d.members) ? d.members : []) : [];
      const st = overlapStats(ms, activeIds, activeNames);
      console.log('[probe] routeA_auto#' + (idx + 1) + ' ' + JSON.stringify(Object.assign({
        code: ar.j && ar.j.code, guildName: d && d.guildName, total: d && d.total, keys: ar.keys,
      }, st)));
    });

    // 7) 路线 D：hash 路由参数 guildPlayerIdQuery
    const p3 = await context.newPage();
    p3.on('pageerror', () => {});
    await p3.addInitScript((pid) => { try { localStorage.setItem('guild_player_id', String(pid)); } catch (e) {} }, samplePid).catch(() => {});
    const dResponses = [];
    p3.on('response', async (resp) => {
      try {
        if (dResponses.length >= 3) return;
        if (/guildMembersWithTeams/.test(resp.url()) && resp.request().method() === 'POST') {
          const j = await resp.json().catch(() => null);
          dResponses.push({ j });
        }
      } catch (e) {}
    });
    const teamsUrlD = teamsUrl + '&guildPlayerIdQuery=' + encodeURIComponent(samplePid);
    try { await p3.goto(teamsUrlD, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
    for (let i = 0; i < 60 && !dResponses.length; i++) await sleep(250);
    await sleep(1000);
    if (!dResponses.length) console.log('[probe] routeD_query NONE captured');
    dResponses.forEach((ar, idx) => {
      const d = ar.j && ar.j.data;
      const ms = d ? (Array.isArray(d.members) ? d.members : []) : [];
      const st = overlapStats(ms, activeIds, activeNames);
      console.log('[probe] routeD_query#' + (idx + 1) + ' ' + JSON.stringify(Object.assign({ code: ar.j && ar.j.code, guildName: d && d.guildName, total: d && d.total }, st)));
    });

    console.log('[probe] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

main().catch((e) => { console.error('[probe] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });