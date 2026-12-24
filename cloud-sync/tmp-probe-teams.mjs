/**
 * v2.8.0 临时只读探针 #3：先取同盟圈 myAllianceInfo 的 clan_list，再用 clan_id 切到目标盟队伍。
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
function cleanHdrs(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (/^(content-length|host|connection|accept-encoding)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}
function pathOf(u) { try { const x = new URL(u); return x.origin + x.pathname; } catch (e) { return String(u).slice(0, 160); } }
function normName(s) { return String(s || '').replace(/\s|丨|\|/g, '').toLowerCase(); }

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
    console.log('[probe3] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok);

    // 2) 打开队伍页，捕获 guildMembersWithTeams 与 /allianceCircle/myAllianceInfo
    const p1 = await context.newPage();
    p1.on('pageerror', () => {});
    let capTeams = null;
    let capAlli = null;
    let allianceJson = null;
    const postPaths = [];
    p1.on('request', (req) => {
      try {
        if (req.method() !== 'POST') return;
        const u = req.url();
        const pd = req.postData() || '';
        const base = pathOf(u);
        if (postPaths.length < 40 && !postPaths.includes(base)) postPaths.push(base);
        if (/guildMembersWithTeams/.test(u) && !capTeams && pd) capTeams = { url: u, headers: req.headers(), postData: pd };
        if (/allianceCircle\/myAllianceInfo/.test(u) && !capAlli) capAlli = { url: u, headers: req.headers(), postData: pd || '{}' };
      } catch (e) {}
    });
    p1.on('response', (resp) => {
      try {
        const u = resp.url();
        if (!/allianceCircle\/myAllianceInfo/.test(u)) return;
        resp.json().then((j) => { if (j && j.data && !allianceJson) allianceJson = j.data; }).catch(() => {});
      } catch (e) {}
    });
    const teamsUrl = `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-alliance-teams?sns_guild_union_id=${encodeURIComponent(circleId)}`;
    try { await p1.goto(teamsUrl, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
    for (let i = 0; i < 120 && !(capTeams && (allianceJson || capAlli)); i++) await sleep(250);
    if (!capTeams) {
      console.log('[probe3] postPaths=' + JSON.stringify(postPaths));
      throw new Error('未捕获到官方 guildMembersWithTeams 请求');
    }
    console.log('[probe3] teamsUrlPath=' + pathOf(capTeams.url) + ' allianceCaptured=' + !!(allianceJson || capAlli));
    const baseBody = JSON.parse(capTeams.postData);
    const cleanTeams = cleanHdrs(capTeams.headers);

    const callApi = async (url, headers, bodyObj) => p1.evaluate(async ({ url, headers, body }) => {
      try {
        const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
        const j = await resp.json().catch(() => null);
        return { httpStatus: resp.status, code: j && j.code != null ? String(j.code) : '', message: j && j.message ? String(j.message).slice(0, 100) : '', data: j && j.data ? j.data : null };
      } catch (e) { return { httpStatus: 0, code: 'FETCH_ERROR', message: String(e && e.message || e).slice(0, 100), data: null }; }
    }, { url, headers, body: bodyObj });

    // 3) 取 myAllianceInfo
    if (!allianceJson) {
      let alliUrl = capAlli ? capAlli.url : '';
      let alliBody = baseBody;
      let alliHdrs = cleanTeams;
      if (capAlli) {
        try { Object.assign(alliBody, JSON.parse(capAlli.postData)); } catch (e) {}
        alliHdrs = cleanHdrs(capAlli.headers);
      } else {
        alliUrl = capTeams.url.replace(/guildCombat\/guildMembersWithTeams(?:\?.*)?$/, 'allianceCircle/myAllianceInfo');
        console.log('[probe3] manual myAllianceInfo url=' + pathOf(alliUrl));
      }
      const ra = await callApi(alliUrl, alliHdrs, alliBody);
      console.log('[probe3] myAllianceInfo http=' + ra.httpStatus + ' code=' + ra.code + ' msg=' + JSON.stringify(ra.message));
      allianceJson = ra.data || null;
    }
    const info = allianceJson || {};
    const clans = Array.isArray(info.clan_list) ? info.clan_list : (Array.isArray(info.clanList) ? info.clanList : []);
    console.log('[probe3] info keys=' + JSON.stringify(Object.keys(info)) + ' org_type=' + info.org_type + ' clanCount=' + clans.length);
    const clanNameOf = (c) => String(c && (c.clan_name != null ? c.clan_name : c.clanName) || '');
    const clanIdOf = (c) => (c && (c.clan_id != null ? c.clan_id : c.clanId));
    console.log('[probe3] clans=' + JSON.stringify(clans.map(c => ({ id: clanIdOf(c), idType: typeof clanIdOf(c), name: clanNameOf(c), keys: Object.keys(c || {}) }))));
    let hitClan = clans.find(c => clanNameOf(c) === targetName);
    if (!hitClan && targetName) hitClan = clans.find(c => normName(clanNameOf(c)) === normName(targetName));
    if (!hitClan && targetName) hitClan = clans.find(c => normName(clanNameOf(c)).includes(normName(targetName)) || normName(targetName).includes(normName(clanNameOf(c))));
    console.log('[probe3] clanMatch target=' + JSON.stringify(targetName) + ' found=' + !!hitClan + ' matchedName=' + (hitClan ? JSON.stringify(clanNameOf(hitClan)) : ''));

    // 4) 基线
    const baseR = await callApi(capTeams.url, cleanTeams, Object.assign({}, baseBody, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
    const d0 = baseR.data || {};
    console.log('[probe3] baseline guildName=' + d0.guildName + ' total=' + d0.total + ' ' + JSON.stringify(overlapStats(d0.members || [], activeIds)) + ' member0clanId=' + JSON.stringify(((d0.members || [])[0] || {}).clanId));
    await sleep(300);

    if (hitClan) {
      const cidRaw = clanIdOf(hitClan);
      for (const variant of [['num', Number(cidRaw)], ['str', String(cidRaw)]]) {
        const rc = await callApi(capTeams.url, cleanTeams, Object.assign({}, baseBody, { clan_id: variant[1], pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
        const dc = rc.data || {};
        console.log('[probe3] clanRoute_' + variant[0] + ' ' + JSON.stringify({ http: rc.httpStatus, code: rc.code, msg: rc.message, guildName: dc.guildName, total: dc.total, ...overlapStats(dc.members || [], activeIds) }));
        await sleep(400);
      }
      const r200 = await callApi(capTeams.url, cleanTeams, Object.assign({}, baseBody, { clan_id: Number(cidRaw), pageNum: 1, pageSize: 200, sort: 'totalMedal', sortOrder: 'desc' }));
      const d200 = r200.data || {};
      console.log('[probe3] clanRoute_page200 ' + JSON.stringify({ http: r200.httpStatus, code: r200.code, msg: r200.message, guildName: d200.guildName, total: d200.total, ...overlapStats(d200.members || [], activeIds) }));
    } else {
      console.log('[probe3] no matched clan; skip clan route');
    }
    console.log('[probe3] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe3] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });