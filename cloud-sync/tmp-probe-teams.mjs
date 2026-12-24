/**
 * v2.8.0 临时只读探针 #4：验证官方 /logined/user_v2/set_guild_player_id 切换当前同盟上下文后，
 * 官方 guildMembersWithTeams 是否返回「问鼎丨九霄」的队伍。只读生产库；结束时恢复原上下文。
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
          if (!respSummary && j && j.data) respSummary = { code: String(j.code), total: j.data.total, guildName: j.data.guildName, n: (j.data.members || []).length, members: j.data.members || [] };
        }).catch(() => {});
      }
    } catch (e) {}
  });
  const teamsUrl = `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-alliance-teams?sns_guild_union_id=${encodeURIComponent(circleId)}`;
  try { await p.goto(teamsUrl, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
  for (let i = 0; i < 120 && !(cap && respSummary); i++) await sleepMs(250);
  return { p, cap, respSummary };
}

async function callSetGuildPlayer(page, pid) {
  return page.evaluate(async ({ pid, gameId }) => {
    try {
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
      const r = await fetcher({ service: '/logined/user_v2/set_guild_player_id', method: 'POST', data: { player_id: String(pid), game_id: String(gameId) }, silent: true });
      const sum = (x) => {
        if (!x || typeof x !== 'object') return { type: typeof x, val: String(x).slice(0, 60) };
        return { keys: Object.keys(x).slice(0, 12), code: x.code != null ? String(x.code) : (x.data && x.data.code != null ? String(x.data.code) : ''), msg: String(x.message || (x.data && x.data.message) || x.msg || '').slice(0, 120), success: !!(x.success || (x.data && x.data.success)) };
      };
      return { ok: true, resp: sum(r) };
    } catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) }; }
  }, { pid, gameId: GAME_ID_S3 });
}

async function main() {
  const storageState = loadStorageStateFromEnvOrFile(null);
  const playerId = detectPlayerId(storageState);
  const browser = await launchBrowser({ headless: true });
  let context = null;
  let originalPid = '';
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
    console.log('[probe4] targetName=' + targetName + ' activeIds=' + activeIds.size + ' guildCheckOk=' + check.ok + ' samplePid=' + mask(samplePid));

    // 基线
    const base = await captureTeams(context, sleep);
    if (!base.cap) throw new Error('未捕获到基线 guildMembersWithTeams 请求');
    const baseBody = JSON.parse(base.cap.postData);
    const baseCU = baseBody.clientUser || {};
    originalPid = String(baseCU.playerId || '');
    console.log('[probe4] baseline captured resp=' + (base.respSummary ? JSON.stringify({ code: base.respSummary.code, guildName: base.respSummary.guildName, total: base.respSummary.total, n: base.respSummary.n, ...overlapStats(base.respSummary.members, activeIds) }) : 'none'));
    console.log('[probe4] baseline clientUser playerId=' + mask(baseCU.playerId) + ' sessionId=' + mask(baseCU.sessionId) + ' snsUid=' + mask(baseCU.snsUid) + ' eqAccount=' + (String(baseCU.playerId) === String(playerId)) + ' eqSample=' + (String(baseCU.playerId) === String(samplePid)) + ' headerKeys=' + JSON.stringify(Object.keys(base.cap.headers || {})));

    // 通过官方接口切换 guild_player_id 到九霄成员
    const sw = await callSetGuildPlayer(page, samplePid);
    console.log('[probe4] set_guild_player_id(sample) => ' + JSON.stringify(sw));
    await sleep(1200);

    // 重新打开队伍页，捕获切换后的官方请求
    const after = await captureTeams(context, sleep);
    if (!after.cap) { console.log('[probe4] after-switch: 未捕获到请求'); }
    else {
      const afterBody = JSON.parse(after.cap.postData);
      const aCU = afterBody.clientUser || {};
      console.log('[probe4] after clientUser playerId=' + mask(aCU.playerId) + ' eqSample=' + (String(aCU.playerId) === String(samplePid)) + ' eqOriginal=' + (String(aCU.playerId) === String(originalPid)) + ' bodyKeysSame=' + (JSON.stringify(Object.keys(afterBody).sort()) === JSON.stringify(Object.keys(baseBody).sort())));
      console.log('[probe4] after captured resp=' + (after.respSummary ? JSON.stringify({ code: after.respSummary.code, guildName: after.respSummary.guildName, total: after.respSummary.total, n: after.respSummary.n, ...overlapStats(after.respSummary.members, activeIds) }) : 'none'));
      // 用旧模板重放一次（clientUser 仍是旧的）看是否受 server 端上下文影响
      const cleanA = cleanHdrs(after.cap.headers);
      const replay = await after.p.evaluate(async ({ url, headers, body }) => {
        try {
          const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
          const j = await resp.json().catch(() => null);
          return { httpStatus: resp.status, code: j && j.code != null ? String(j.code) : '', guildName: j && j.data ? j.data.guildName : '', total: j && j.data ? j.data.total : null, members: (j && j.data && j.data.members) || [] };
        } catch (e) { return { httpStatus: 0, code: 'ERR', guildName: '', total: null, members: [] }; }
      }, { url: after.cap.url, headers: cleanA, body: Object.assign({}, afterBody, { pageNum: 1, pageSize: 50, sort: 'totalMedal', sortOrder: 'desc' }) });
      console.log('[probe4] after replay(new template) ' + JSON.stringify({ http: replay.httpStatus, code: replay.code, guildName: replay.guildName, total: replay.total, ...overlapStats(replay.members, activeIds) }));
      if (after.respSummary && String(after.respSummary.guildName || '') === targetName) {
        const r200 = await after.p.evaluate(async ({ url, headers, body }) => {
          try {
            const resp = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
            const j = await resp.json().catch(() => null);
            return { httpStatus: resp.status, code: j && j.code != null ? String(j.code) : '', guildName: j && j.data ? j.data.guildName : '', total: j && j.data ? j.data.total : null, members: (j && j.data && j.data.members) || [] };
          } catch (e) { return { httpStatus: 0, code: 'ERR', guildName: '', total: null, members: [] }; }
        }, { url: after.cap.url, headers: cleanA, body: Object.assign({}, afterBody, { pageNum: 1, pageSize: 200, sort: 'totalMedal', sortOrder: 'desc' }) });
        console.log('[probe4] after pageSize200 ' + JSON.stringify({ http: r200.httpStatus, code: r200.code, guildName: r200.guildName, total: r200.total, ...overlapStats(r200.members, activeIds) }));
      }
    }
    console.log('[probe4] done');
  } finally {
    if (originalPid && context) {
      try {
        const pages = context.pages();
        const p = pages[0];
        if (p) {
          const rs = await callSetGuildPlayer(p, originalPid);
          console.log('[probe4] restore set_guild_player_id(original) => ' + JSON.stringify(rs));
        }
      } catch (e) { console.log('[probe4] restore failed: ' + String(e && e.message || e).slice(0, 120)); }
    }
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
main().catch((e) => { console.error('[probe4] FATAL: ' + (e && e.message ? e.message : e)); process.exit(1); });