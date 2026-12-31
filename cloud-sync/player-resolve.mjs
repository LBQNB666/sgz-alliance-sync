/**
 * v2.11.19 多角色账号 playerId 解析（成员抓取 use_player 用）
 * 背景：v2.11.18 及之前 run-sync.mjs 的 detectPlayerId 只扫 storageState localStorage 的第一个
 *   `<pid>_latest_guild_id` 键，找不到就硬编码回落 121090931（主盟角色）—— 客户账号多角色 /
 *   新授权 / 最近查看的是别的盟时会拿错角色请求官方接口（82028 或读不到本盟）。
 * 新规则（只读、可单测、绝不回落任何固定玩家 ID）：
 *   1) PLAYER_ID 环境变量显式指定时直接使用（见 run-sync.mjs）；
 *   2) 候选顺序：storageState 中 `<数字>_latest_guild_id` 值 == 目标同盟编号的角色（最强证据）
 *      → 页面 /user/get_my_sns_players 全量绑定角色 → /user/get_my_info?id=s3 当前角色，去重最多 20 个；
 *   3) 逐个候选在页面内只读探测：/guild/get_game_guild_period + /guild/list_my_game_guild_members(page=1,size=15)
 *      → 周期可读、且首页成员全部 game_guild_id === 目标同盟编号才算可用；
 *   4) 第一个可用候选即本次抓取 playerId；全部不可用 → 可读报错（code=NO_ROLE_FOR_GUILD）。
 */

export const GAME_ID_DEFAULT = '10000100';
const MAX_CANDIDATES = 20;

export function maskPlayerId(pid) {
  const s = String(pid == null ? '' : pid).trim();
  return s ? ('****' + s.slice(-4)) : '****';
}

export function normalizeGuildId(v) {
  return String(v == null ? '' : v).trim().toLowerCase();
}

export function collectStorageGuildEntries(storageState) {
  const out = [];
  let origins = [];
  try { origins = (storageState && storageState.origins) || []; } catch (e) { origins = []; }
  if (!Array.isArray(origins)) return out;
  for (const o of origins) {
    const ls = (o && o.localStorage) || [];
    if (!Array.isArray(ls)) continue;
    for (const x of ls) {
      const m = /^(\d+)_latest_guild_id$/.exec(String((x && x.name) || ''));
      if (m) out.push({ playerId: m[1], guildId: String((x && x.value) == null ? '' : x.value).trim() });
    }
  }
  return out;
}

export function storageMatchedPlayerIds(storageState, guildId) {
  const target = normalizeGuildId(guildId);
  const seen = new Set();
  const out = [];
  if (!target) return out;
  for (const e of collectStorageGuildEntries(storageState)) {
    if (normalizeGuildId(e.guildId) !== target) continue;
    if (seen.has(e.playerId)) continue;
    seen.add(e.playerId);
    out.push(e.playerId);
  }
  return out;
}

export function orderCandidates(lists, limit) {
  const cap = Number(limit) > 0 ? Number(limit) : MAX_CANDIDATES;
  const seen = new Set();
  const out = [];
  const arr = Array.isArray(lists) ? lists : [lists];
  for (const list of arr) {
    if (!Array.isArray(list)) continue;
    for (const v of list) {
      const pid = String(v == null ? '' : v).trim();
      if (!/^\d+$/.test(pid) || seen.has(pid)) continue;
      seen.add(pid);
      out.push(pid);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

export function buildResolvePlayerJs(opts) {
  const o = opts || {};
  const guildId = String(o.guildId || '');
  const gameId = String(o.gameId || GAME_ID_DEFAULT);
  const storageIds = Array.isArray(o.candidateIds) ? o.candidateIds.map(String) : [];
  const maxProbe = Number(o.maxProbe) > 0 ? Number(o.maxProbe) : MAX_CANDIDATES;
  return `(async () => {
    const GAME_ID = ${JSON.stringify(gameId)};
    const GUILD = ${JSON.stringify(guildId)};
    const STORAGE_IDS = ${JSON.stringify(storageIds)};
    const MAX_PROBE = ${Number(maxProbe)};
    const findFiberEl = (n) => {
      if (!n || n.nodeType !== 1) return null;
      if (Object.keys(n).some(k => k.startsWith('__reactFiber'))) return n;
      for (const c of n.children) { const r = findFiberEl(c); if (r) return r; }
      return null;
    };
    const el = findFiberEl(document.querySelector('#app')) || findFiberEl(document.body);
    const fk = el ? Object.keys(el).find(k => k.startsWith('__reactFiber')) : null;
    if (!fk) return { ok: false, error: '页面还没加载完，请稍等几秒再试' };
    let root = el[fk]; while (root.return) root = root.return;
    const queue = [root]; let fetcher = null;
    while (queue.length && !fetcher) {
      const f = queue.shift();
      const v = f && f.memoizedProps && f.memoizedProps.value;
      if (v && typeof v === 'object' && typeof v.fetcher === 'function') { fetcher = v.fetcher; break; }
      if (f && f.child) queue.push(f.child);
      if (f && f.sibling) queue.push(f.sibling);
    }
    if (!fetcher) return { ok: false, error: '页面还没准备好' };
    const call = async (service, data) => {
      const r = await fetcher({ service, method: 'POST', data });
      if (!r || (r.code !== 0 && r.code !== undefined)) throw new Error(service + ' code=' + (r && r.code) + ' ' + (r && (r.message || '')));
      return r;
    };
    const extra = [];
    try {
      const sp = await call('/user/get_my_sns_players', { game_id: GAME_ID });
      const arr = (sp && Array.isArray(sp.player_infos)) ? sp.player_infos : [];
      for (const x of arr) {
        const pi = (x && x.player_info && typeof x.player_info === 'object') ? x.player_info : x;
        const pid = String((x && (x.player_id || (pi && pi.player_id))) || '').trim();
        if (pid) extra.push(pid);
      }
    } catch (e) {}
    let infoPid = '';
    try {
      const ir = await call('/user/get_my_info?id=s3', { return_show_player: true });
      const spi = (ir && ir.show_player_info) || {};
      infoPid = String((ir && ir.login_player_id) || spi.player_id || (spi.player_info && spi.player_info.player_id) || '').trim();
    } catch (e) {}
    const seen = new Set();
    const cands = [];
    for (const p of [].concat(STORAGE_IDS, extra, infoPid ? [infoPid] : [])) {
      const pid = String(p == null ? '' : p).trim();
      if (!/^\\d+$/.test(pid) || seen.has(pid)) continue;
      seen.add(pid); cands.push(pid);
      if (cands.length >= MAX_PROBE) break;
    }
    const results = [];
    for (const pid of cands) {
      const usePlayer = { player_id: pid, game_id: GAME_ID };
      try {
        const period = await call('/guild/get_game_guild_period', { game_guild_id: GUILD, use_player: usePlayer });
        const seasonId = period && period.period && period.period.id;
        const weekTime = period && period.cur_week_time;
        if (!seasonId || !weekTime) throw new Error('没拿到赛季周期');
        const r1 = await call('/guild/list_my_game_guild_members', { page: 1, size: 15, game_guild_id: GUILD, use_player: usePlayer, season_period_id: seasonId, week_period_time: weekTime });
        const list = (r1 && r1.members) || [];
        if (!list.length) throw new Error('目标同盟成员首页为空');
        let foreign = 0, missing = 0;
        for (const m of list) { const g = m && m.game_guild_id; if (!g) missing++; else if (g !== GUILD) foreign++; }
        if (foreign || missing) throw new Error('成员不属于目标同盟（外盟 ' + foreign + ' / 缺编号 ' + missing + '）');
        results.push({ playerId: pid, usable: true });
        break;
      } catch (e) {
        results.push({ playerId: pid, usable: false, err: String((e && e.message) || e).slice(0, 100) });
      }
    }
    return { ok: true, results: results, total: cands.length };
  })()`;
}

export function interpretProbeResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'PLAYER_RESOLVE_FAILED', message: '解析抓取角色失败：页面脚本未返回有效结果', candidates: 0, results: [] };
  }
  if (raw.ok !== true) {
    return { ok: false, code: 'PLAYER_RESOLVE_FAILED', message: '解析抓取角色失败：' + String(raw.error || '页面未就绪'), candidates: 0, results: [] };
  }
  const results = Array.isArray(raw.results) ? raw.results : [];
  const hit = results.find(r => r && r.usable === true && /^\d+$/.test(String(r.playerId || '')));
  if (hit) {
    return { ok: true, playerId: String(hit.playerId), candidates: results.length, results };
  }
  if (!results.length) {
    return { ok: false, code: 'NO_ROLE_FOR_GUILD', message: '未找到可用于目标同盟的角色：当前社区账号未返回任何已绑定角色，请稍后重试；若持续失败请重新授权灵犀账号', candidates: 0, results: [] };
  }
  const authLike = results.some(r => r && r.usable !== true && /82028|角色未绑定/.test(String(r.err || '')));
  const msg = authLike
    ? ('未找到可用于目标同盟的有效角色：已尝试账号下 ' + results.length + ' 个绑定角色均无法读取该同盟（角色未绑定 82028），请确认登录的灵犀账号已绑定本同盟角色后重新授权')
    : ('未找到可用于目标同盟的有效角色：已尝试账号下 ' + results.length + ' 个绑定角色均无法读取该同盟，请确认登录的灵犀账号已绑定本同盟角色后重新授权');
  return { ok: false, code: 'NO_ROLE_FOR_GUILD', message: msg, candidates: results.length, results };
}

export async function resolvePlayerIdForGuild(page, opts) {
  const o = opts || {};
  const guildId = String(o.guildId || '').trim();
  const gameId = String(o.gameId || GAME_ID_DEFAULT);
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 30000;
  const maxAttempts = Number(o.maxAttempts) > 0 ? Number(o.maxAttempts) : 2;
  const limit = Number(o.limit) > 0 ? Number(o.limit) : MAX_CANDIDATES;
  const storageIds = storageMatchedPlayerIds(o.storageState, guildId);
  const script = buildResolvePlayerJs({ guildId, gameId, candidateIds: storageIds, maxProbe: limit });
  let raw = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let timer = null;
    try {
      const evaluated = await Promise.race([
        page.evaluate(script),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('解析抓取角色超时')), timeoutMs); }),
      ]);
      if (timer) { clearTimeout(timer); timer = null; }
      raw = evaluated;
      if (raw && raw.ok === true) break;
      lastErr = new Error(String((raw && raw.error) || '页面未就绪'));
    } catch (e) {
      if (timer) { clearTimeout(timer); timer = null; }
      lastErr = e;
      raw = null;
      break; // 超时或 page.evaluate 抛错：不重试
    }
    if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 1200));
  }
  if (!raw || raw.ok !== true) {
    const brief = String((lastErr && lastErr.message) || lastErr || '页面未就绪').replace(/\s+/g, ' ').slice(0, 160);
    return { ok: false, code: 'PLAYER_RESOLVE_FAILED', message: '解析抓取角色失败：' + brief, candidates: 0, results: [] };
  }
  return interpretProbeResult(raw);
}
