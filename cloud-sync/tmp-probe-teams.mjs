/**
 * v2.8.0 临时只读探针 #5：
 *  1) 读取 /user/get_my_info 看登录账号绑定了哪些角色，是否有问鼎丨九霄 的绑定角色可直接 set_guild_player_id；
 *  2) 枚举 guildMembersWithTeams 可能的同盟选择参数（guild_id 等）看服务端是否支持显式指定同盟。
 * 只读生产库；若切换了 guild_player_id 结束时恢复原值。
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

const MYINFO_BODY = `
  const out = {};
  for (const idv of [String(arg || ''), 'yd', 's3yd', 'sgzzlb']) {
    try {
      if (!idv) continue;
      const r = await fetcher({ service: '/user/get_my_info?id=' + encodeURIComponent(idv), method: 'POST', data: { return_show_player: true } });
      if (!r || typeof r !== 'object') { out['err_' + idv] = 'non-object:' + typeof r; continue; }
      const body = (r.data && typeof r.data === 'object' && !Array.isArray(r.data) && (r.code === 0 || r.code === 'SUCCESS' || r.code === undefined)) ? r.data : r;
      out.try = idv;
      out.keys = Object.keys(body || {}).slice(0, 40);
      out.codeStr = r.code != null ? String(r.code) : '';
      const pi = body && (body.player_infos || body.player_list || body.bind_players);
      if (pi && typeof pi === 'object') {
        out.playerInfosType = Array.isArray(pi) ? 'array' : 'object';
        out.playerInfoIds = (Array.isArray(pi) ? pi : Object.keys(pi)).map(x => String(x && typeof x === 'object' ? (x.player_id || x.role_id || x.id || '') : x)).filter(Boolean);
      }
      out.ids = { login: String(body && body.login_player_id || ''), link: String(body && body.link_player_id || ''), guildPlayer: String(body && body.guild_player_id || ''), account: String(body && body.account_id || '') };
      const sp = body && body.show_player_info;
      out.showPlayerPlayerId = String(sp && (sp.player_id || (sp.player_info && sp.player_info.player_id)) || '');
      out.showPlayerKeys = sp ? Object.keys(sp).slice(0, 20) : [];
      if (sp && typeof sp === 'object') {
        const sub = {};
        for (const k of Object.keys(sp)) { const v = sp[k]; if (Array.isArray(v)) sub[k] = 'array(' + v.length + ')'; else if (v && typeof v === 'object') sub[k] = Object.keys(v).slice(0, 12); else sub[k] = typeof v; }
        out.showPlayerFields = sub;
      }
      if (out.keys && out.keys.length) break;
    } catch (e) { out['err_' + idv] = String(e && e.message || e).slice(0, 120); }
  }
  return out;
`;
const SET_GUILD_BODY = `
  try {
    const r = await fetcher({ service: '/logined/user_v2/set_guild_player_id', method: 'POST', data: { player_id: String(arg.pid), game_id: String(arg.gameId) }, silent: true });
    const sum = (x) => !x || typeof x !== 'object' ? { val: String(x).slice(0, 40) } : { keys: Object.keys(x).slice(0, 10), code: x.code != null ? String(x.code) : (x.data && x.data.code != null ? String(x.data.code) : ''), msg: String(x.message || x.msg || (x.data && x.data.message) || '').slice(0, 80), success: !!(x.success || (x.data && x.data.success)) };
    return { ok: true, resp: sum(r) };
  } catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 120) }; }
`;

async function main() {
  const storageState = loadStorageStateFromEnvOrFile(null);
  const playerId = detectPlayerId(storageState);
  const browser = await launchBrowser({ headless: true });
  let context = null; let originalPid = '';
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
    console.log('[probe5] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok + ' detectedPlayerId=' + mask(playerId) + ' detectedInTarget=' + activeIds.has(String(playerId)));

    // 1) myInfo
    const info = await page.evaluate(fetcherExpr('s3', MYINFO_BODY));
    const infoSummary = Object.assign({}, info);
    if (info && info.ids) {
      infoSummary.idsMasked = { login: mask(info.ids.login), link: mask(info.ids.link), guildPlayer: mask(info.ids.guildPlayer), account: mask(info.ids.account) };
      infoSummary.idsInTarget = { login: activeIds.has(info.ids.login), link: activeIds.has(info.ids.link), guildPlayer: activeIds.has(info.ids.guildPlayer) };
      infoSummary.showPlayerInTarget = activeIds.has(String(info.showPlayerPlayerId || ''));
      infoSummary.showPlayerIdMasked = mask(info.showPlayerPlayerId);
      delete infoSummary.ids; delete infoSummary.showPlayerPlayerId;
    }
    if (info && Array.isArray(info.playerInfoIds)) {
      const uniq = Array.from(new Set(info.playerInfoIds.filter(Boolean).map(String)));
      infoSummary.playerInfosSummary = uniq.slice(0, 30).map(x => ({ id: mask(x), inTarget: activeIds.has(x) }));
      infoSummary.playerInfoInTargetHit = uniq.filter(x => activeIds.has(x)).length;
      delete infoSummary.playerInfoIds;
    }
    console.log('[probe5] myInfo=' + JSON.stringify(infoSummary));

    // 2) 基线捕获
    const base = await captureTeams(context, sleep);
    if (!base.cap) throw new Error('未捕获到基线 guildMembersWithTeams 请求');
    const baseBody = JSON.parse(base.cap.postData);
    originalPid = String((baseBody.clientUser || {}).playerId || '');
    const clean = cleanHdrs(base.cap.headers);
    const call = async (p, bodyObj) => p.evaluate(async ({ url, headers, body }) => {
      try {
        const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
        const j = await resp.json().catch(() => null);
        return { httpStatus: resp.status, code: j && j.code != null ? String(j.code) : '', msg: String(j && (j.message || j.msg) || '').slice(0, 80), guildName: j && j.data ? j.data.guildName : '', total: j && j.data ? j.data.total : null, members: (j && j.data && j.data.members) || [] };
      } catch (e) { return { httpStatus: 0, code: 'ERR', msg: String(e && e.message || e).slice(0, 80), guildName: '', total: null, members: [] }; }
    }, { url: base.cap.url, headers: clean, body: bodyObj });

    const b0 = await call(base.p, Object.assign({}, baseBody, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
    console.log('[probe5] baseline ' + JSON.stringify({ http: b0.httpStatus, code: b0.code, guildName: b0.guildName, total: b0.total, ...overlapStats(b0.members, activeIds) }));
    await sleep(250);

    // 3) 枚举候选同盟选择参数
    const candidates = [
      ['guild_id', guildId], ['game_guild_id', guildId], ['guildId', guildId], ['gameGuildId', guildId],
      ['subject_guild_id', guildId], ['target_guild_id', guildId], ['sns_guild_union_id', circleId], ['union_id', circleId],
    ];
    for (const [k, v] of candidates) {
      const patch = {}; patch[k] = v;
      const rc = await call(base.p, Object.assign({}, baseBody, patch, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }));
      console.log('[probe5] param ' + k + ' => ' + JSON.stringify({ http: rc.httpStatus, code: rc.code, msg: rc.msg, guildName: rc.guildName, total: rc.total, ...overlapStats(rc.members, activeIds) }));
      await sleep(300);
    }

    // 4) 若 myInfo 里有九霄绑定的角色 → 尝试切换并复测
    const allBound = new Set();
    for (const k of ['playerInfoIds']) if (info && Array.isArray(info[k])) info[k].forEach(x => allBound.add(String(x)));
    if (info && info.ids) ['login', 'link', 'guildPlayer'].forEach(k => { if (info.ids[k]) allBound.add(String(info.ids[k])); });
    if (info && info.showPlayerPlayerId) allBound.add(String(info.showPlayerPlayerId));
    const targetBound = Array.from(allBound).filter(x => activeIds.has(x));
    if (targetBound.length) {
      const pid = targetBound[0];
      const sw = await page.evaluate(fetcherExpr({ pid, gameId: GAME_ID_S3 }, SET_GUILD_BODY));
      console.log('[probe5] set_guild_player_id(bound 九霄 role) => ' + JSON.stringify(sw));
      await sleep(1000);
      const after = await captureTeams(context, sleep);
      if (after.respSummary) console.log('[probe5] after switch resp ' + JSON.stringify({ code: after.respSummary.code, guildName: after.respSummary.guildName, total: after.respSummary.total, ...overlapStats(after.respSummary.members, activeIds) }));
      else console.log('[probe5] after switch: no captured resp');
      // 恢复
      if (originalPid) {
        const rs = await page.evaluate(fetcherExpr({ pid: originalPid, gameId: GAME_ID_S3 }, SET_GUILD_BODY));
        console.log('[probe5] restore => ' + JSON.stringify(rs));
      }
    } else {
      console.log('[probe5] no bound target-guild role found in myInfo');
    }
    console.log('[probe5] done');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe5] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });