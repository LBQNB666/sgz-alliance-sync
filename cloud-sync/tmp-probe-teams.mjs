/**
 * v2.8.0 临时只读探针 #2：验证 clan_id（门阀/同盟圈内各游戏同盟）参数能否切换到目标盟的队伍。
 * 只读、不写任何生产库；日志不输出 token、玩家ID、昵称。
 */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile, withTimeout } from './browser.mjs';
import { buildFastFetchJs, buildResolveGuildJs, guildMemberCheck, DEFAULT_GUILD_ID, DEFAULT_CIRCLE_ID, DEFAULT_PLAYER_ID } from './fast-fetch.js';

const guildId = (process.env.ALLIANCE_GUILD_ID || DEFAULT_GUILD_ID).trim();
const circleId = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function detectPlayerId(storageState) {
  if (process.env.PLAYER_ID) return String(process.env.PLAYER_ID).trim();
  try {
    for (const o of storageState.origins || []) for (const x of (o && o.localStorage) || []) {
      const m = /^(\d+)_latest_guild_id$/.exec(x.name || '');
      if (m) return m[1];
    }
  } catch (e) {}
  return DEFAULT_PLAYER_ID;
}
function overlapStats(teamMembers, activeIds) {
  const arr = Array.isArray(teamMembers) ? teamMembers : [];
  let hitId = 0; const seen = new Set();
  for (const m of arr) {
    const pid = String((m && (m.playerId != null ? m.playerId : m.player_id)) != null ? (m.playerId != null ? m.playerId : m.player_id) : '').trim();
    if (pid && activeIds.has(pid) && !seen.has(pid)) { seen.add(pid); hitId++; }
  }
  return { returned: arr.length, hitId, overlapOfActive: +(hitId / Math.max(1, activeIds.size)).toFixed(3) };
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

    // 1) 目标盟名 + 在盟成员
    let targetName = '';
    try {
      const gr = await withTimeout(page.evaluate(buildResolveGuildJs(guildId, playerId)), 25000, '读取同盟名');
      targetName = (gr && gr.ok && gr.name) ? gr.name : '';
    } catch (e) {}
    const r = await withTimeout(page.evaluate(buildFastFetchJs(guildId, playerId, circleId)), 180000, '读取主快照成员');
    if (!r || !r.ok || !Array.isArray(r.members)) throw new Error('主快照读取失败：' + ((r && r.error) || 'no members'));
    const activeIds = new Set(r.members.filter(m => m && !m.is_leave).map(m => String(m.player_id || '')).filter(Boolean));
    const check = guildMemberCheck(r.members, guildId);
    console.log('[probe2] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok);

    // 2) 捕获默认请求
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
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(cap.headers || {})) {
      if (/^(content-length|host|connection|accept-encoding)$/i.test(k)) continue;
      cleanHeaders[k] = v;
    }
    const callApi = async (bodyObj) => p1.evaluate(async ({ url, headers, body }) => {
      try {
        const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
        const j = await resp.json().catch(() => null);
        return { httpStatus: resp.status, code: j && j.code != null ? String(j.code) : '', message: j && j.message ? String(j.message).slice(0, 100) : '', data: j && j.data ? j.data : null };
      } catch (e) { return { httpStatus: 0, code: 'FETCH_ERROR', message: String(e && e.message || e).slice(0, 100), data: null }; }
    }, { url: cap.url, headers: cleanHeaders, body: bodyObj });

    const baseR = await callApi(Object.assign({}, baseBody, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
    const d0 = baseR.data || {};
    console.log('[probe2] baseline data keys=' + JSON.stringify(Object.keys(d0)));
    console.log('[probe2] baseline guildName=' + d0.guildName + ' total=' + d0.total + ' ' + JSON.stringify(overlapStats(d0.members || [], activeIds)));
    if (Array.isArray(d0.clanList)) {
      console.log('[probe2] clanList=' + JSON.stringify(d0.clanList.map(c => ({ clanId: c.clanId != null ? c.clanId : c.clan_id, clanName: c.clanName != null ? c.clanName : c.clan_name }))));
    } else {
      console.log('[probe2] clanList absent. other fields sample: ' + JSON.stringify(Object.fromEntries(Object.entries(d0).filter(([k]) => k !== 'members').map(([k, v]) => [k, (v && typeof v === 'object') ? (Array.isArray(v) ? ('array(' + v.length + ')') : Object.keys(v).slice(0, 8)) : (typeof v === 'string' ? ('str(' + v.length + ')') : typeof v)]))));
    }
    // 也检查成员条目上有无 clanId/clanName 线索
    const m0 = (d0.members || [])[0] || {};
    console.log('[probe2] member0 keys=' + JSON.stringify(Object.keys(m0)));

    // 3) 通过 clan_id 切换门阀（若 clanList 可用）
    const clanArr = Array.isArray(d0.clanList) ? d0.clanList : [];
    const clanOf = (c) => String(c && (c.clanName != null ? c.clanName : c.clan_name) || '');
    const clanIdOf = (c) => (c && (c.clanId != null ? c.clanId : c.clan_id));
    let hitClan = clanArr.find(c => clanOf(c) === targetName);
    if (!hitClan && targetName) hitClan = clanArr.find(c => clanOf(c).replace(/\s/g, '') === targetName.replace(/\s/g, ''));
    if (clanArr.length) {
      console.log('[probe2] clanMatch target=' + targetName + ' found=' + !!hitClan + ' matchedName=' + (hitClan ? clanOf(hitClan) : ''));
      if (hitClan) {
        const cid = clanIdOf(hitClan);
        console.log('[probe2] hitClanIdType=' + typeof cid);
        for (const variant of [['num', Number(cid)], ['str', String(cid)]]) {
          const body = Object.assign({}, baseBody, { clan_id: variant[1], pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' });
          const rc = await callApi(body);
          const dc = rc.data || {};
          console.log('[probe2] clanRoute_' + variant[0] + ' ' + JSON.stringify({ http: rc.httpStatus, code: rc.code, msg: rc.message, guildName: dc.guildName, total: dc.total, ...overlapStats(dc.members || [], activeIds) }));
          await sleep(400);
        }
        // 若成功再测大页 pageSize=200
        const body200 = Object.assign({}, baseBody, { clan_id: Number(cid), pageNum: 1, pageSize: 200, sort: 'totalMedal', sortOrder: 'desc' });
        const r200 = await callApi(body200);
        const d200 = r200.data || {};
        console.log('[probe2] clanRoute_page200 ' + JSON.stringify({ http: r200.httpStatus, code: r200.code, guildName: d200.guildName, total: d200.total, ...overlapStats(d200.members || [], activeIds) }));
      }
    } else {
      console.log('[probe2] no clanList in response; skip clan route');
    }
    console.log('[probe2] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe2] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });