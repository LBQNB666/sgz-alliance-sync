/**
 * v2.5.0 官方「同盟队伍」抓取与归一化（只读）
 * 官方接口：POST /web/s3/guildCombat/guildMembersWithTeams（页面登录态 + 官方 SDK 注入的 moment-token/product-code 等请求头）
 * 说明：旧 React fetcher 只适配 /guild/* 老接口；这里通过官方页面 UI 路由发出请求后复用其请求模板分页读取。
 * 安全：所有日志只允许输出状态/计数/耗时，绝不输出 token、玩家ID、昵称、完整响应。
 */
import { withTimeout } from './browser.mjs';

export const TEAMS_PAGE_SIZE = 200;
export const TEAMS_MAX_PAGES = 20;
export const TEAMS_MAX_MEMBERS = 1500;

function cleanStr(v, maxLen) {
  return String(v == null ? '' : v).trim().slice(0, maxLen);
}
function cleanInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const r = Math.round(n);
  if (r < min) return min;
  if (r > max) return max;
  return r;
}
export function teamBucketOf(red) {
  const r = cleanInt(red, 0, 15, 0);
  return r <= 5 ? 'low' : r <= 10 ? 'mid' : 'high';
}
export function normalizeTradeRatio(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim().slice(0, 20);
    if (!s) return null;
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    }
    return s;
  }
  return null;
}
export function normalizeTeam(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawHeroes = Array.isArray(raw.heroes) ? raw.heroes.slice(0, 3) : [];
  const stages = Array.isArray(raw.stages) ? raw.stages : [];
  const names = cleanStr(raw.heroKey, 90).split(/[,，、]/).map(s => s.trim()).filter(Boolean);
  const heroes = [];
  let redSum = 0;
  const count = Math.min(3, Math.max(rawHeroes.length, names.length));
  for (let i = 0; i < count; i++) {
    const h = rawHeroes[i] && typeof rawHeroes[i] === 'object' ? rawHeroes[i] : {};
    let red = h.red;
    if (red == null && h.red_level != null) red = h.red_level;
    if (red == null && stages[i] != null) red = stages[i];
    const r = cleanInt(red, 0, 5, 0);
    redSum += r;
    const idRaw = h.id != null ? h.id : (h.heroId != null ? h.heroId : '');
    heroes.push({
      id: cleanStr(idRaw, 24),
      name: cleanStr(h.name || names[i] || '', 24),
      red: r,
    });
  }
  if (!heroes.length) return null;
  const red = raw.red != null ? cleanInt(raw.red, 0, 15, redSum) : redSum;
  return {
    heroKeyId: cleanStr(raw.heroKeyId, 80),
    heroes,
    red,
    bucket: teamBucketOf(red),
    totalMedal: cleanInt(raw.totalMedal, 0, 1e12, 0),
    tradeRatio: normalizeTradeRatio(raw.tradeRatio),
    stageBucket: cleanStr(raw.stageBucket, 10) || teamBucketOf(red),
  };
}
export function normalizeTeamMember(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const playerId = cleanStr(raw.playerId, 80);
  const nickname = cleanStr(raw.nickname, 40);
  if (!playerId && !nickname) return null;
  const teamsRaw = Array.isArray(raw.teams) ? raw.teams.slice(0, 5) : [];
  const teams = [];
  for (const t of teamsRaw) {
    const n = normalizeTeam(t);
    if (n) teams.push(n);
  }
  return {
    playerId,
    nickname,
    menfa: cleanStr(raw.menfa, 40),
    position: cleanStr(raw.position, 40),
    totalMedal: cleanInt(raw.totalMedal, 0, 1e12, 0),
    teams,
  };
}

export function isNoAccessCode(code, httpStatus) {
  if (Number(httpStatus) === 403) return true;
  return /NO_ACCESS|NO_PERMISSION|PERMISSION_DENIED|FORBIDDEN|NOT_ALLOWED|UNAUTHORIZED|无权限|未开放/i.test(String(code || ''));
}

/**
 * 把官方 guildMembersWithTeams 的 data 归一化为紧凑入库结构（严格白名单、去重、限长）。
 */
export function normalizeTeamsData(raw, opts = {}) {
  const data = (raw && raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) ? raw.data : (raw || {});
  const seen = new Set();
  const members = [];
  const arr = Array.isArray(data.members) ? data.members : [];
  for (const m of arr) {
    const n = normalizeTeamMember(m);
    if (!n) continue;
    const k = n.playerId ? ('p:' + n.playerId) : ('n:' + n.nickname);
    if (seen.has(k)) continue;
    seen.add(k);
    members.push(n);
    if (members.length >= TEAMS_MAX_MEMBERS) break;
  }
  const total = cleanInt(data.total, 0, 1e6, members.length);
  const now = opts.fetchedAt || new Date().toISOString();
  return {
    version: 1,
    gameGuildId: cleanStr(opts.gameGuildId, 80),
    fetchedAt: now,
    fetchedAtLocal: cleanStr(opts.fetchedAtLocal || '', 40),
    snapshotDate: cleanStr(data.snapshotDate, 20),
    serverId: cleanStr(data.serverId, 40),
    dramaId: cleanStr(data.dramaId, 40),
    dramaName: cleanStr(data.dramaName, 60),
    guildName: cleanStr(data.guildName || opts.guildName || '', 80),
    total,
    members,
  };
}

export function buildNoAccessPayload(opts = {}) {
  return {
    version: 1,
    gameGuildId: cleanStr(opts.gameGuildId, 80),
    fetchedAt: opts.fetchedAt || new Date().toISOString(),
    fetchedAtLocal: cleanStr(opts.fetchedAtLocal || '', 40),
    status: 'no_access',
    error: cleanStr(opts.error || 'NO_ACCESS', 120),
    snapshotDate: '',
    serverId: '',
    dramaId: '',
    dramaName: '',
    guildName: '',
    total: 0,
    members: [],
  };
}

export function teamsPageUrl(circleId) {
  return `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-alliance-teams?sns_guild_union_id=${encodeURIComponent(String(circleId || ''))}`;
}

function onceSleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * 打开官方「同盟队伍」路由并复用官方 SDK 的真实请求模板分页读取全量（最多 TEAMS_MAX_PAGES 页）。
 * 返回：{ status:'success'|'empty'|'no_access', total, members, meta, pages, pageSize }
 * 失败时抛错（由调用方隔离并上报 failed，绝不影响主成员快照）。
 */
export async function fetchTeamsFromOfficial(page, opts = {}) {
  const circleId = opts.circleId || '';
  const pageSize = Math.max(1, Math.min(500, Number(opts.pageSize) || TEAMS_PAGE_SIZE));
  const maxPages = Math.max(1, Math.min(50, Number(opts.maxPages) || TEAMS_MAX_PAGES));
  const timeoutMs = Math.max(30000, Number(opts.timeoutMs) || 90000);
  const started = Date.now();
  let cap = null;
  const onRequest = (req) => {
    try {
      if (cap) return;
      if (/guildMembersWithTeams/.test(req.url()) && req.method() === 'POST') {
        const pd = req.postData() || '';
        if (pd) cap = { url: req.url(), headers: req.headers(), postData: pd };
      }
    } catch (e) {}
  };
  page.on('request', onRequest);
  const url = teamsPageUrl(circleId);
  const waitForCapture = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !cap) await onceSleep(250);
  };
  try {
    try { await page.goto(url, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
    await waitForCapture(15000);
    if (!cap) {
      try { await page.goto(url, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
      await waitForCapture(15000);
    }
  } catch (e) {}
  if (!cap) throw new Error('官方队伍页面未发出 guildMembersWithTeams 请求（可能页面未加载完成或功能未开放）');
  let baseBody;
  try { baseBody = JSON.parse(cap.postData); } catch (e) { throw new Error('官方队伍请求模板解析失败'); }
  if (!baseBody || typeof baseBody !== 'object') throw new Error('官方队伍请求模板格式异常');
  const headers = {};
  for (const [k, v] of Object.entries(cap.headers || {})) {
    if (/^(content-length|host|connection|accept-encoding)$/i.test(k)) continue;
    headers[k] = v;
  }
  const reqUrl = cap.url;
  const pageTimeout = Math.max(8000, Math.min(25000, Math.floor(timeoutMs / 3)));
  const fetchPage = async (pageNum) => {
    const body = Object.assign({}, baseBody, { pageSize, pageNum, sort: 'totalMedal', sortOrder: 'desc' });
    return await withTimeout(page.evaluate(async ({ url, headers, body }) => {
      try {
        const r = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) });
        const j = await r.json().catch(() => null);
        return {
          httpStatus: r.status,
          code: j && j.code != null ? String(j.code) : '',
          success: !!(j && j.success),
          message: j && j.message ? String(j.message).slice(0, 80) : '',
          data: j && j.data ? j.data : null,
        };
      } catch (e) {
        return { httpStatus: 0, code: 'FETCH_ERROR', success: false, message: String(e && e.message || e).slice(0, 80), data: null };
      }
    }, { url: reqUrl, headers, body }), pageTimeout, '读取官方队伍第' + pageNum + '页');
  };

  const all = [];
  let total = 0;
  let meta = null;
  let pages = 0;
  for (let pn = 1; pn <= maxPages; pn++) {
    if (Date.now() - started > timeoutMs) break;
    const r = await fetchPage(pn);
    if (isNoAccessCode(r.code, r.httpStatus)) {
      if (typeof page.off === 'function') { try { page.off('request', onRequest); } catch (e) {} }
      return { status: 'no_access', total: 0, members: [], meta: null, pages, pageSize, code: cleanStr(r.code || ('HTTP_' + r.httpStatus), 40) };
    }
    if (!r.httpStatus || r.httpStatus < 200 || r.httpStatus >= 300 || r.code !== 'SUCCESS' || !r.data) {
      throw new Error('官方队伍接口返回异常（HTTP ' + (r.httpStatus || 0) + '，业务码 ' + (r.code || 'EMPTY') + '）');
    }
    const d = r.data;
    if (!meta) {
      meta = {
        snapshotDate: d.snapshotDate, serverId: d.serverId, dramaId: d.dramaId,
        dramaName: d.dramaName, guildName: d.guildName,
      };
    }
    total = cleanInt(d.total, 0, 1e6, 0);
    const ms = Array.isArray(d.members) ? d.members : [];
    all.push(...ms);
    pages++;
    if (!ms.length) break;
    if (total > 0 && all.length >= total) break;
    if (ms.length < pageSize) break;
    if (all.length >= TEAMS_MAX_MEMBERS) break;
  }
  if (typeof page.off === 'function') { try { page.off('request', onRequest); } catch (e) {} }
  if (pages === 0) throw new Error('官方队伍接口未返回有效分页');
  const norm = normalizeTeamsData({ data: { ...meta, total, members: all } }, opts);
  return {
    status: norm.members.length ? 'success' : 'empty',
    total: norm.total,
    members: norm.members,
    meta,
    pages,
    pageSize,
    payload: { ...norm, status: norm.members.length ? 'success' : 'empty' },
  };
}