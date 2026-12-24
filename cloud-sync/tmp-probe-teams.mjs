/**
 * v2.8.0 临时只读探针 #8：列出当前灵犀账号已绑定的游戏角色（/user/get_my_sns_players），
 * 看是否有角色在 问鼎丨九霄 在盟名册中；若有，调用 set_guild_player_id 后验证 guildMembersWithTeams。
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
function mask(v) { const s = String(v == null ? '' : v); return s ? (s.length + ':' + s.slice(0, 2) + '…' + s.slice(-2)) : ''; }

const FIND_FETCHER = `
  const findFiberEl = (n) => {
    if (!n || n.nodeType !== 1) return null;
    if (Object.keys(n).some(k => k.startsWith('__reactFiber'))) return n;
    for (const c of n.children) { const r = findFiberEl(c); if (r) return r; }
    return null;
  };
  const el = findFiberEl(document.querySelector('#app')) || findFiberEl(document.body);
  const fk = el ? Object.keys(el).find(k => k.startsWith('__reactFiber')) : null;
  if (!fk) return { ok: false, error: 'no react fiber' };
  let root = el[fk]; while (root.return) root = root.return;
  const queue = [root]; let fetcher = null;
  while (queue.length && !fetcher) {
    const f = queue.shift();
    const v = f && f.memoizedProps && f.memoizedProps.value;
    if (v && typeof v === 'object' && typeof v.fetcher === 'function') { fetcher = v.fetcher; break; }
    if (f && f.child) queue.push(f.child);
    if (f && f.sibling) queue.push(f.sibling);
  }
  if (!fetcher) return { ok: false, error: 'no fetcher' };
  const call = async (service, data) => {
    try {
      const r = await fetcher({ service, method: 'POST', data });
      return { ok: true, r };
    } catch (e) { return { ok: false, err: String(e && e.message || e).slice(0, 160) }; }
  };
`;
function fetcherExpr(arg, bodyJs) {
  return `(async (arg) => { ${FIND_FETCHER} ${bodyJs} })(${JSON.stringify(arg)})`;
}

async function captureTeams(context, sleepMs) {
  const p = await context.newPage();
  p.on('pageerror', () => {});
  let cap = null; let respSummary = null;
  p.on('request', (req) => {
    try {
      if (cap) return;
      if (/guildMembersWithTeams/.test(req.url()) && req.method() === 'POST') {
        const pd = req.postData() || '';
        if (pd) cap = { url: req.url(), headers: req.headers(), postData: pd };
      }
    } catch (e) {}
  });
  p.on('response', (resp) => {
    try {
      if (respSummary) return;
      if (/guildMembersWithTeams/.test(resp.url()) && resp.request().method() === 'POST') {
        resp.json().then((j) => {
          if (!respSummary && j && j.data) respSummary = { code: String(j.code), total: j.data.total, guildName: j.data.guildName, members: j.data.members || [], serverId: j.data.serverId, dramaId: j.data.dramaId };
        }).catch(() => {});
      }
    } catch (e) {}
  });
  const teamsUrl = `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-alliance-teams?sns_guild_union_id=${encodeURIComponent(circleId)}`;
  try { await p.goto(teamsUrl, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
  for (let i = 0; i < 120 && !(cap && respSummary); i++) await sleepMs(250);
  return { p, cap, respSummary };
}

const BOUND_BODY = `
  const out = {};
  const a = await call('/user/get_my_sns_players', { game_id: String(arg.gameId) });
  if (a.ok && a.r) { const r = a.r; out.snsPlayers = { type: typeof r, keys: typeof r === 'object' && r ? Object.keys(r).slice(0, 20) : [], data: r }; }
  else out.snsPlayers = { err: a.err };
  const b = await call('/user/get_my_sns_player_infos', { game_id: String(arg.gameId) });
  if (b.ok && b.r) { const r = b.r; out.snsPlayerInfos = { type: typeof r, keys: typeof r === 'object' && r ? Object.keys(r).slice(0, 20) : [], data: r }; }
  else out.snsPlayerInfos = { err: b.err };
  const c = await call('/user/get_my_info?id=s3', { return_show_player: true });
  if (c.ok && c.r) { const r = c.r; out.myInfo = { keys: Object.keys(r || {}).slice(0, 30), login_player_id: r.login_player_id, link_player_id: r.link_player_id, guild_player_id: r.guild_player_id, sns_uid: r.sns_uid, show_player_info: r.show_player_info ? Object.keys(r.show_player_info) : null, player_info: r.show_player_info && r.show_player_info.player_info ? r.show_player_info.player_info : null }; }
  else out.myInfo = { err: c.err };
  return out;
`;
const SET_PID_BODY = `
  const r = await call('/logined/user_v2/set_guild_player_id', { player_id: String(arg.pid), game_id: String(arg.gameId) });
  if (!r.ok) return { ok: false, err: r.err };
  const x = r.r || {};
  return { ok: true, keys: x && typeof x === 'object' ? Object.keys(x).slice(0, 12) : [], code: x && x.code != null ? String(x.code) : '', msg: String(x && (x.message || x.msg) || '').slice(0, 120) };
`;

function maskDeep(v, depth) {
  depth = depth || 0;
  if (v == null) return v;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return /^\d{5,}$/.test(v) ? mask(v) : (v.length > 40 ? v.slice(0, 40) + '…' : v);
  if (Array.isArray(v)) return depth > 3 ? '[arr:' + v.length + ']' : v.slice(0, 8).map(x => maskDeep(x, depth + 1));
  if (typeof v === 'object') {
    if (depth > 3) return '[obj]';
    const o = {};
    for (const k of Object.keys(v).slice(0, 25)) {
      if (/token|cookie|session/i.test(k)) { o[k] = '[redacted]'; continue; }
      o[k] = maskDeep(v[k], depth + 1);
    }
    return o;
  }
  return String(v);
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

    let targetName = '';
    try {
      const gr = await withTimeout(page.evaluate(buildResolveGuildJs(guildId, playerId)), 25000, '读取同盟名');
      targetName = (gr && gr.ok && gr.name) ? gr.name : '';
    } catch (e) {}
    const r = await withTimeout(page.evaluate(buildFastFetchJs(guildId, playerId, circleId)), 180000, '读取主快照成员');
    if (!r || !r.ok || !Array.isArray(r.members)) throw new Error('主快照读取失败：' + ((r && r.error) || 'no members'));
    const activeIds = new Set(r.members.filter(m => m && !m.is_leave).map(m => String(m.player_id || '')).filter(Boolean));
    const check = guildMemberCheck(r.members, guildId);
    console.log('[probe8] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok + ' detected=' + mask(playerId) + ' detectedInTarget=' + activeIds.has(String(playerId)));

    // 1) 账号绑定角色
    const bd = await page.evaluate(fetcherExpr({ gameId: GAME_ID_S3, playerId }, BOUND_BODY));
    const sp = bd && bd.snsPlayers && bd.snsPlayers.data;
    console.log('[probe8] snsPlayers=' + JSON.stringify(maskDeep(sp)));
    const spi = bd && bd.snsPlayerInfos && bd.snsPlayerInfos.data;
    console.log('[probe8] snsPlayerInfos=' + JSON.stringify(maskDeep(spi)));
    console.log('[probe8] myInfo=' + JSON.stringify(maskDeep(bd && bd.myInfo)));

    // 2) 从 snsPlayers 数据里收集所有可能的 player id，看在盟交集（只输出计数与掩码）
    const cand = new Set();
    const walk = (v, d) => {
      if (v == null || d > 6) return;
      if (Array.isArray(v)) { v.forEach(x => walk(x, d + 1)); return; }
      if (typeof v === 'object') {
        for (const k of Object.keys(v)) {
          const val = v[k];
          if (/^(player_?id|role_?id|roleid)$/i.test(k) && val != null && String(val).length >= 5) cand.add(String(val));
          else walk(val, d + 1);
        }
      }
    };
    walk(sp, 0); walk(spi, 0);
    // myInfo ids
    const mi = (bd && bd.myInfo) || {};
    [mi.login_player_id, mi.link_player_id].forEach(x => { if (x) cand.add(String(x)); });
    const inTarget = [];
    for (const c of cand) { if (activeIds.has(c)) inTarget.push(c); }
    console.log('[probe8] boundCandidates=' + cand.size + ' inTarget=' + inTarget.length + ' candList=' + JSON.stringify(Array.from(cand).map(x => mask(x) + (activeIds.has(x) ? '*' : ''))));

    // 3) 基线
    const base = await captureTeams(context, sleep);
    console.log('[probe8] baseline=' + (base.respSummary ? JSON.stringify({ code: base.respSummary.code, guildName: base.respSummary.guildName, total: base.respSummary.total, ...overlapStats(base.respSummary.members, activeIds) }) : 'no resp'));
    await base.p.close().catch(() => {});

    // 4) 若绑定角色中有在九霄的，尝试 set_guild_player_id 并重测
    if (inTarget.length) {
      const pid = inTarget[0];
      const sw = await page.evaluate(fetcherExpr({ pid, gameId: GAME_ID_S3 }, SET_PID_BODY));
      console.log('[probe8] set_guild_player_id(九霄在盟绑定角色) => ' + JSON.stringify(sw));
      await sleep(1200);
      const after = await captureTeams(context, sleep);
      console.log('[probe8] after=' + (after.respSummary ? JSON.stringify({ code: after.respSummary.code, guildName: after.respSummary.guildName, total: after.respSummary.total, ...overlapStats(after.respSummary.members, activeIds) }) : 'no resp'));
    } else {
      console.log('[probe8] 绑定角色中无九霄在盟成员，set_guild_player_id 不可行');
    }
    console.log('[probe8] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe8] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });