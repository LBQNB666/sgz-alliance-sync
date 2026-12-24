/**
 * v2.8.0 临时只读探针 #7：测试官方 /guild/set_current_game_guild 能否把当前同盟上下文切到 问鼎丨九霄，
 * 切换后官方 guildMembersWithTeams 是否返回九霄队伍；结束恢复原同盟。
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
          if (!respSummary && j && j.data) respSummary = { code: String(j.code), total: j.data.total, guildName: j.data.guildName, members: j.data.members || [] };
        }).catch(() => {});
      }
    } catch (e) {}
  });
  const teamsUrl = `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-alliance-teams?sns_guild_union_id=${encodeURIComponent(circleId)}`;
  try { await p.goto(teamsUrl, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
  for (let i = 0; i < 120 && !(cap && respSummary); i++) await sleepMs(250);
  return { p, cap, respSummary };
}

const LIST_GUILDS_BODY = `
  const up = { player_id: String(arg.playerId), game_id: String(arg.gameId) };
  const r = await call('/guild/get_union_guilds', { guild_union_id: String(arg.circleId), player_id: String(arg.playerId), page: 1, size: 50 });
  if (!r.ok) return { ok: false, err: r.err };
  const g = r.r || {};
  const list = (g.guilds || g.list || []).map(x => ({ id: String(x.id || x.game_guild_id || ''), name: String(x.name || x.guild_name || '') }));
  return { ok: true, code: g.code != null ? String(g.code) : '', keys: Object.keys(g).slice(0, 15), guilds: list };
`;
const SET_CUR_BODY = `
  const data = { use_player: { player_id: String(arg.playerId), game_id: String(arg.gameId) }, game_guild_id: String(arg.guildId), sns_guild_union_id: String(arg.circleId) };
  const r = await call('/guild/set_current_game_guild', data);
  if (!r.ok) return { ok: false, err: r.err };
  const x = r.r || {};
  return { ok: true, type: typeof x, keys: x && typeof x === 'object' ? Object.keys(x).slice(0, 12) : [], code: x && x.code != null ? String(x.code) : '', msg: String(x && (x.message || x.msg) || '').slice(0, 120) };
`;

async function main() {
  const storageState = loadStorageStateFromEnvOrFile(null);
  const playerId = detectPlayerId(storageState);
  const browser = await launchBrowser({ headless: true });
  let context = null; let origGuildId = '';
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
    console.log('[probe7] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok + ' playerId=' + mask(playerId) + ' inTarget=' + activeIds.has(String(playerId)));

    // 1) 同盟圈里的同盟列表
    const gl = await page.evaluate(fetcherExpr({ playerId, gameId: GAME_ID_S3, circleId }, LIST_GUILDS_BODY));
    console.log('[probe7] unionGuilds=' + JSON.stringify(gl));
    if (gl && gl.ok && Array.isArray(gl.guilds)) {
      const hit = gl.guilds.find(x => x.id === guildId);
      console.log('[probe7] targetInList=' + (hit ? JSON.stringify(hit) : 'no'));
      const bai = gl.guilds.find(x => x.name && x.name.indexOf('白马') >= 0);
      if (bai) origGuildId = bai.id;
      console.log('[probe7] origGuildIdFound=' + (origGuildId ? mask(origGuildId) : 'no'));
    }

    // 2) 基线
    const base = await captureTeams(context, sleep);
    console.log('[probe7] baseline=' + (base.respSummary ? JSON.stringify({ code: base.respSummary.code, guildName: base.respSummary.guildName, total: base.respSummary.total, ...overlapStats(base.respSummary.members, activeIds) }) : 'no resp'));
    const capUrl = base.cap ? base.cap.url : '';
    const clean = {};
    if (base.cap) { for (const [k, v] of Object.entries(base.cap.headers || {})) { if (!/^(content-length|host|connection|accept-encoding)$/i.test(k)) clean[k] = v; } }

    // 3) 切换当前同盟到九霄
    const sw = await page.evaluate(fetcherExpr({ playerId, gameId: GAME_ID_S3, guildId, circleId }, SET_CUR_BODY));
    console.log('[probe7] set_current_game_guild(九霄) => ' + JSON.stringify(sw));
    await sleep(1200);

    // 4) 再捕获
    const after = await captureTeams(context, sleep);
    console.log('[probe7] after=' + (after.respSummary ? JSON.stringify({ code: after.respSummary.code, guildName: after.respSummary.guildName, total: after.respSummary.total, ...overlapStats(after.respSummary.members, activeIds) }) : 'no resp'));

    if (after.respSummary && String(after.respSummary.guildName || '') === targetName && after.cap) {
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
      console.log('[probe7] pageSize200 ' + JSON.stringify({ http: p200.http, code: p200.code, guildName: p200.guildName, total: p200.total, ...overlapStats(p200.members, activeIds) }));
      const p2 = await call(2, 200);
      console.log('[probe7] page2x200 ' + JSON.stringify({ http: p2.http, code: p2.code, guildName: p2.guildName, total: p2.total, ...overlapStats(p2.members, activeIds) }));
      const keysOfMember = p200.members[0] ? Object.keys(p200.members[0]) : [];
      const t0 = p200.members[0] && p200.members[0].teams && p200.members[0].teams[0];
      console.log('[probe7] member0 keys=' + JSON.stringify(keysOfMember) + ' team0 keys=' + JSON.stringify(t0 ? Object.keys(t0) : []));
    }

    // 5) 恢复原同盟
    if (origGuildId) {
      const rs = await page.evaluate(fetcherExpr({ playerId, gameId: GAME_ID_S3, guildId: origGuildId, circleId }, SET_CUR_BODY));
      console.log('[probe7] restore(白马) => ' + JSON.stringify(rs));
    } else {
      console.log('[probe7] no origGuildId, skip restore');
    }
    console.log('[probe7] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe7] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });