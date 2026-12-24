/**
 * v2.8.0 临时只读探针 #6：测试 guildMembersWithTeams 是否接受 use_player（带正确 game_id）切到目标盟。
 * 只读生产库。
 */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile, withTimeout } from './browser.mjs';
import { buildFastFetchJs, buildResolveGuildJs, guildMemberCheck, DEFAULT_GUILD_ID, DEFAULT_CIRCLE_ID, DEFAULT_PLAYER_ID, GAME_ID_S3 } from './fast-fetch.js';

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
function mask(v) { const s = String(v == null ? '' : v); return s ? (s.length + ':' + s.slice(0, 2) + '…' + s.slice(-2)) : ''; }

async function main() {
  const storageState = loadStorageStateFromEnvOrFile(null);
  const playerId = detectPlayerId(storageState);
  const browser = await launchBrowser({ headless: true });
  let context = null;
  try {
    const opened = await openCommunityPage({ browser, storageState, circleId, timeoutMs: 60000 });
    context = opened.context;
    const page = opened.page;

    let targetName = '';
    try {
      const gr = await withTimeout(page.evaluate(buildResolveGuildJs(guildId, playerId)), 25000, '读取同盟名');
      targetName = (gr && gr.ok && gr.name) ? gr.name : '';
    } catch (e) {}
    const r = await withTimeout(page.evaluate(buildFastFetchJs(guildId, playerId, circleId)), 180000, '读取主快照成员');
    if (!r || !r.ok || !Array.isArray(r.members)) throw new Error('主快照读取失败：' + ((r && r.error) || 'no members'));
    const activeIds = new Set(r.members.filter(m => m && !m.is_leave).map(m => String(m.player_id || '')).filter(Boolean));
    const check = guildMemberCheck(r.members, guildId);
    const samplePid = Array.from(activeIds)[0] || '';
    console.log('[probe6] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok + ' samplePid=' + mask(samplePid) + ' detectedPlayerId=' + mask(playerId));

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
    for (let i = 0; i < 120 && !cap; i++) await sleep(250);
    if (!cap) throw new Error('未捕获到基线 guildMembersWithTeams 请求');
    const baseBody = JSON.parse(cap.postData);
    const clean = cleanHdrs(cap.headers);
    console.log('[probe6] baseBody server=' + JSON.stringify(baseBody.server) + ' keys=' + JSON.stringify(Object.keys(baseBody)));

    const call = async (bodyObj) => p1.evaluate(async ({ url, headers, body }) => {
      try {
        const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
        const j = await resp.json().catch(() => null);
        return { httpStatus: resp.status, code: j && j.code != null ? String(j.code) : '', msg: String(j && (j.message || j.msg) || '').slice(0, 80), guildName: j && j.data ? j.data.guildName : '', total: j && j.data ? j.data.total : null, members: (j && j.data && j.data.members) || [] };
      } catch (e) { return { httpStatus: 0, code: 'ERR', msg: String(e && e.message || e).slice(0, 80), guildName: '', total: null, members: [] }; }
    }, { url: cap.url, headers: clean, body: bodyObj });

    const b0 = await call(Object.assign({}, baseBody, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
    console.log('[probe6] baseline ' + JSON.stringify({ http: b0.httpStatus, code: b0.code, guildName: b0.guildName, total: b0.total, ...overlapStats(b0.members, activeIds) }));
    await sleep(250);

    const up = { player_id: samplePid, game_id: GAME_ID_S3 };
    const variants = [
      ['use_player(sample)', { use_player: up }],
      ['use_player+game_guild_id', { use_player: up, game_guild_id: guildId }],
      ['use_player+sns_union', { use_player: up, sns_guild_union_id: circleId }],
      ['player_id+game_id', { player_id: samplePid, game_id: GAME_ID_S3 }],
      ['use_player(121090931)', { use_player: { player_id: String(playerId), game_id: GAME_ID_S3 } }],
      ['role_data', { role_data: up, use_player: up }],
    ];
    for (const [label, patch] of variants) {
      const rc = await call(Object.assign({}, baseBody, patch, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
      console.log('[probe6] ' + label + ' => ' + JSON.stringify({ http: rc.httpStatus, code: rc.code, msg: rc.msg, guildName: rc.guildName, total: rc.total, ...overlapStats(rc.members, activeIds) }));
      await sleep(350);
    }
    console.log('[probe6] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe6] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });