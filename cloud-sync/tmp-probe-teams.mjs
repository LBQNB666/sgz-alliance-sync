/**
 * v2.8.0 临时只读探针 #9：账号在 问鼎丨九霄 有已绑定角色（空丨梦 PK2900108），
 * 测试官方「切换角色」 /user/set_game_player 后，官方 guildMembersWithTeams 是否返回九霄队伍；结束切回原角色（诸葛虹影 PK2900109）。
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
          if (!respSummary && j && j.data) respSummary = { code: String(j.code), total: j.data.total, guildName: j.data.guildName, members: j.data.members || [], serverId: j.data.serverId, dramaId: j.data.dramaId, snapshotDate: j.data.snapshotDate };
        }).catch(() => {});
      }
    } catch (e) {}
  });
  const teamsUrl = `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-alliance-teams?sns_guild_union_id=${encodeURIComponent(circleId)}`;
  try { await p.goto(teamsUrl, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
  for (let i = 0; i < 120 && !(cap && respSummary); i++) await sleepMs(250);
  return { p, cap, respSummary };
}

const MY_INFO_BODY = `
  const c = await call('/user/get_my_info?id=s3', { return_show_player: true });
  if (!c.ok || !c.r) return { ok: false, err: c.err };
  const r = c.r;
  return { ok: true, login_player_id: r.login_player_id, link_player_id: r.link_player_id, guild_player_id: r.guild_player_id, show_player_id: r.show_player_info && (r.show_player_info.player_id || (r.show_player_info.player_info && r.show_player_info.player_info.player_id)), alliance_name: r.show_player_info && r.show_player_info.player_info && r.show_player_info.player_info.alliance_name, server_id: r.show_player_info && r.show_player_info.server_id };
`;
const PLAYERS_BODY = `
  const b = await call('/user/get_my_sns_player_infos', { game_id: String(arg.gameId) });
  if (!b.ok || !b.r) return { ok: false, err: b.err };
  const list = (b.r.player_info_list || []).map(x => ({ player_id: x.player_id, server_id: x.server_id, name: x.player_info && x.player_info.name, alliance_name: x.player_info && x.player_info.alliance_name }));
  return { ok: true, list };
`;
const SWITCH_BODY = `
  const r = await call('/user/set_game_player', { player_id: String(arg.playerId), server_id: String(arg.serverId), game_id: String(arg.gameId) });
  if (!r.ok) return { ok: false, err: r.err };
  const x = r.r || {};
  return { ok: true, keys: typeof x === 'object' ? Object.keys(x).slice(0, 12) : [], code: x && x.code != null ? String(x.code) : '', msg: String(x && (x.message || x.msg) || '').slice(0, 120) };
`;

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
    console.log('[probe9] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok);

    const before = await page.evaluate(fetcherExpr({}, MY_INFO_BODY));
    console.log('[probe9] myInfo before=' + JSON.stringify({ ok: before.ok, login: mask(before.login_player_id), link: mask(before.link_player_id), guild: mask(before.guild_player_id), show: mask(before.show_player_id), alliance: before.alliance_name, server: before.server_id }));

    const pl = await page.evaluate(fetcherExpr({ gameId: GAME_ID_S3 }, PLAYERS_BODY));
    const list = (pl && pl.list) || [];
    console.log('[probe9] players=' + JSON.stringify(list.map(x => ({ id: mask(x.player_id), server: x.server_id, name: x.name, alliance: x.alliance_name, inTarget: activeIds.has(String(x.player_id)) }))));
    const targetRole = list.find(x => String(x.alliance_name || '') === targetName) || list.find(x => activeIds.has(String(x.player_id)));
    const origRole = list.find(x => String(x.player_id) === String(before.login_player_id)) || list.find(x => x.player_id !== (targetRole && targetRole.player_id) && String(x.alliance_name || '') !== targetName);
    if (!targetRole) { console.log('[probe9] 未找到九霄绑定角色，终止'); return; }
    console.log('[probe9] targetRole=' + mask(targetRole.player_id) + '@' + targetRole.server_id + ' origRole=' + (origRole ? (mask(origRole.player_id) + '@' + origRole.server_id) : 'none'));

    const base = await captureTeams(context, sleep);
    console.log('[probe9] baseline=' + (base.respSummary ? JSON.stringify({ code: base.respSummary.code, guildName: base.respSummary.guildName, total: base.respSummary.total, ...overlapStats(base.respSummary.members, activeIds) }) : 'no resp'));
    await base.p.close().catch(() => {});

    // 切换角色到 九霄 绑定角色
    const sw = await page.evaluate(fetcherExpr({ playerId: targetRole.player_id, serverId: targetRole.server_id, gameId: GAME_ID_S3 }, SWITCH_BODY));
    console.log('[probe9] set_game_player(九霄角色) => ' + JSON.stringify(sw));
    await sleep(1500);

    const mid = await page.evaluate(fetcherExpr({}, MY_INFO_BODY));
    console.log('[probe9] myInfo after switch=' + JSON.stringify({ ok: mid.ok, login: mask(mid.login_player_id), link: mask(mid.link_player_id), guild: mask(mid.guild_player_id), show: mask(mid.show_player_id), alliance: mid.alliance_name, server: mid.server_id }));

    const after = await captureTeams(context, sleep);
    console.log('[probe9] after=' + (after.respSummary ? JSON.stringify({ code: after.respSummary.code, guildName: after.respSummary.guildName, total: after.respSummary.total, ...overlapStats(after.respSummary.members, activeIds) }) : 'no resp'));

    const ok = after.respSummary && String(after.respSummary.guildName || '') === targetName && after.cap;
    if (ok) {
      const ab = JSON.parse(after.cap.postData);
      const cleanA = {};
      for (const [k, v] of Object.entries(after.cap.headers || {})) { if (!/^(content-length|host|connection|accept-encoding)$/i.test(k)) cleanA[k] = v; }
      const call = async (pageNum, pageSize) => after.p.evaluate(async ({ url, headers, body }) => {
        try {
          const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
          const j = await resp.json().catch(() => null);
          return { http: resp.status, code: j && j.code != null ? String(j.code) : '', guildName: j && j.data ? j.data.guildName : '', total: j && j.data ? j.data.total : null, members: (j && j.data && j.data.members) || [] };
        } catch (e) { return { http: 0, code: 'ERR', guildName: '', total: null, members: [] }; }
      }, { url: after.cap.url, headers: cleanA, body: Object.assign({}, ab, { pageNum, pageSize, sort: 'totalMedal', sortOrder: 'desc' }) });
      const p200 = await call(1, 200);
      console.log('[probe9] pageSize200 ' + JSON.stringify({ http: p200.http, code: p200.code, guildName: p200.guildName, total: p200.total, ...overlapStats(p200.members, activeIds) }));
      const p2 = await call(2, 200);
      console.log('[probe9] page2x200 ' + JSON.stringify({ http: p2.http, code: p2.code, guildName: p2.guildName, total: p2.total, ...overlapStats(p2.members, activeIds) }));
      const m0 = p200.members[0];
      const t0 = m0 && m0.teams && m0.teams[0];
      console.log('[probe9] member0 keys=' + JSON.stringify(m0 ? Object.keys(m0) : []) + ' team0 keys=' + JSON.stringify(t0 ? Object.keys(t0) : []) + ' teamsPerMember=' + (m0 && m0.teams ? m0.teams.length : 0));
      const withTeams = p200.members.filter(m => m && Array.isArray(m.teams) && m.teams.length > 0).length;
      console.log('[probe9] membersWithTeams(p200)=' + withTeams + '/' + p200.members.length + ' sampleTeam=' + JSON.stringify(t0 ? { heroKeyId: t0.heroKeyId ? 'yes' : 'no', heroKey: t0.heroKey ? Object.keys(t0.heroKey).slice(0, 6) : null } : null));
    }

    // 恢复原角色
    if (origRole) {
      const rs = await page.evaluate(fetcherExpr({ playerId: origRole.player_id, serverId: origRole.server_id, gameId: GAME_ID_S3 }, SWITCH_BODY));
      console.log('[probe9] restore => ' + JSON.stringify(rs));
      await sleep(1000);
      const back = await page.evaluate(fetcherExpr({}, MY_INFO_BODY));
      console.log('[probe9] myInfo restored=' + JSON.stringify({ login: mask(back.login_player_id), show: mask(back.show_player_id), alliance: back.alliance_name, server: back.server_id }));
    }
    console.log('[probe9] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe9] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });