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
 * v2.8.0 队伍归属闸门：防止抓到同盟圈内其他同盟的数据（纯函数，便于单测）。
 * opts: { expectedGuildName: string, expectedActiveIds: Set<string>|string[], minRatio?: number(默认 0.6) }
 * 返回 { ok, code?, reason, hit, ratio }
 */
export function verifyTeamsOwnership(members, meta, opts = {}) {
  const list = Array.isArray(members) ? members : [];
  const expIdsRaw = opts.expectedActiveIds ? Array.from(opts.expectedActiveIds).map(String).filter(Boolean) : [];
  const expIdSet = new Set(expIdsRaw);
  const expectedName = cleanStr(opts.expectedGuildName, 80);
  const actualName = cleanStr(meta && meta.guildName != null ? meta.guildName : (opts.docGuildName || ''), 80);
  const minRatio = typeof opts.minRatio === 'number' ? opts.minRatio : 0.6;

  if (expectedName && actualName && expectedName !== actualName) {
    return { ok: false, code: 'GUILD_NAME_MISMATCH', reason: `队伍归属异常：官方返回同盟「${actualName}」，非目标盟「${expectedName}」，已拦截`, hit: 0, ratio: 0 };
  }
  // v2.11.16 F03b：官方返回盟名为空且名单不足以做 ID 交集验证时，无法确认队伍归属，必须拦截防误传
  if (expectedName && !actualName && expIdSet.size < 20) {
    return { ok: false, code: 'GUILD_NAME_EMPTY', reason: `队伍归属校验未通过：官方返回同盟名为空且缺少在盟成员名单交叉验证，无法确认属于目标盟「${expectedName}」，已拦截防误传`, hit: 0, ratio: 0 };
  }
  if (expIdSet.size >= 20) {
    let hit = 0;
    const seen = new Set();
    for (const m of list) {
      const pid = String(m && m.playerId != null ? m.playerId : '').trim();
      if (pid && expIdSet.has(pid) && !seen.has(pid)) { seen.add(pid); hit++; }
    }
    const ratio = hit / expIdSet.size;
    if (ratio < minRatio) {
      return { ok: false, code: 'MEMBER_OVERLAP_LOW', reason: `队伍归属异常：返回 ${list.length} 名玩家中仅 ${hit} 人属于目标盟在盟成员（占比 ${(ratio * 100).toFixed(1)}%），已拦截`, hit, ratio };
    }
    return { ok: true, reason: '', hit, ratio };
  }
  return { ok: true, reason: '', hit: 0, ratio: 1 };
}

// 在官方社区 SPA 内定位其 React Query fetcher（只读取页面上下文，不注入脚本、不读 token）
const FIND_FETCHER_SNIPPET = `
  const findFiberEl = (n) => {
    if (!n || n.nodeType !== 1) return null;
    try { if (Object.keys(n).some(k => k.startsWith('__reactFiber'))) return n; } catch (e) {}
    for (const c of n.children) { const r = findFiberEl(c); if (r) return r; }
    return null;
  };
  const el = findFiberEl(document.querySelector('#app')) || findFiberEl(document.body);
  const fk = el ? Object.keys(el).find(k => k.startsWith('__reactFiber')) : null;
  if (!fk) return { ok: false, code: 'NO_FETCHER', message: '官方社区页面尚未就绪（找不到应用上下文）' };
  let root = el[fk]; while (root.return) root = root.return;
  const queue = [root]; let fetcher = null;
  while (queue.length && !fetcher) {
    const f = queue.shift();
    const v = f && f.memoizedProps && f.memoizedProps.value;
    if (v && typeof v === 'object' && typeof v.fetcher === 'function') { fetcher = v.fetcher; break; }
    if (f && f.child) queue.push(f.child);
    if (f && f.sibling) queue.push(f.sibling);
  }
  if (!fetcher) return { ok: false, code: 'NO_FETCHER', message: '官方社区页面尚未就绪（找不到应用请求器）' };
  const sfxCall = async (service, data) => {
    try {
      const r = await fetcher({ service, method: 'POST', data });
      return { ok: true, r: r || {} };
    } catch (e) { return { ok: false, err: String(e && e.message || e).slice(0, 160) }; }
  };
  const sfxCodeOk = (res) => !!res.ok && (res.r.code == null || Number(res.r.code) === 0 || String(res.r.code) === '0' || String(res.r.code) === 'SUCCESS');
`;
function sfxEval(page, arg, body, timeoutMs, label) {
  const script = `(async (arg) => { ${FIND_FETCHER_SNIPPET} ${body} })(${JSON.stringify(arg)})`;
  return withTimeout(page.evaluate(script), timeoutMs || 30000, label || '官方社区页面操作');
}

/**
 * v2.8.0 官方「切换当前角色」路线（探针 #8/#9 实测唯一有效）：
 * 账号在目标同盟有已绑定角色（如 空丨梦 @ 问鼎丨九霄）时，官方 /user/set_game_player 切换当前角色后，
 * guildMembersWithTeams 即返回目标同盟队伍数据（guildName=问鼎丨九霄，total=297，交集 100%）。
 * 返回 { ok, switched, saved:{ playerId, serverId, guildPlayerId }, roleName? }，不输出任何完整玩家 ID。
 */
export async function switchGuildViewContext(page, opts = {}) {
  const arg = {
    gameId: cleanStr(opts.gameId || '10000100', 20),
    expectedGuildName: cleanStr(opts.expectedGuildName, 80),
    expectedIds: Array.from(opts.expectedActiveIds || []).map(String).filter(Boolean).slice(0, 3000),
  };
  const body = `
    const info = await sfxCall('/user/get_my_info?id=s3', { return_show_player: true });
    if (!info.ok) return { ok: false, code: 'MY_INFO_FAILED', message: '读取社区账号信息失败：' + info.err };
    const ir = info.r || {};
    const spi = ir.show_player_info || {};
    const orig = {
      playerId: String(ir.login_player_id || '').trim(),
      showId: String(spi.player_id || (spi.player_info && spi.player_info.player_id) || ir.login_player_id || '').trim(),
      serverId: String(spi.server_id || '').trim(),
      guildPlayerId: String(ir.guild_player_id || '').trim(),
    };
    // 2026-12-30 修复：get_my_sns_player_infos 只返回社区主页外显角色（可能仅为 1 个外盟角色），
    // 必须查全量已绑定角色 get_my_sns_players（player_infos）为主，合并原外显接口与当前展示角色兜底；
    // 匹配严格优先「同盟名一致且角色 ID 在目标盟在盟成员 ID 集合内」双条件，绝不选明确挂在其他盟名下的角色。
    // v2.11.16 F05：来源优先级 rank（外显 1 < 全量 2 < 当前展示角色 3）；同 rank 只补空，高 rank 才覆盖低 rank 非空盟名
    const addRole = (x, bucket, rankMap, rank) => {
      if (!x || typeof x !== 'object') return;
      const pi = (x.player_info && typeof x.player_info === 'object') ? x.player_info : x;
      const pid = String(x.player_id || pi.player_id || '').trim();
      if (!pid) return;
      const item = {
        playerId: pid,
        serverId: String(x.server_id || pi.server_id || '').trim(),
        name: String(pi.name || pi.nickname || '').slice(0, 40),
        allianceName: String(pi.alliance_name || pi.allianceName || '').trim(),
      };
      const prev = bucket.get(pid);
      if (!prev) { bucket.set(pid, item); rankMap.set(pid, rank || 0); }
      else {
        if (!prev.serverId && item.serverId) prev.serverId = item.serverId;
        if (!prev.name && item.name) prev.name = item.name;
        const prevRank = rankMap.get(pid) || 0;
        if (item.allianceName && (!prev.allianceName || (rank != null && rank > prevRank))) { prev.allianceName = item.allianceName; rankMap.set(pid, rank || 0); }
      }
    };
    const bucket = new Map();
    const anRankMap = new Map();
    const pfull = await sfxCall('/user/get_my_sns_players', { game_id: arg.gameId });
    const fullArr = pfull.ok && pfull.r && Array.isArray(pfull.r.player_infos) ? pfull.r.player_infos : null;
    if (fullArr) fullArr.forEach(x => addRole(x, bucket, anRankMap, 2));
    const pinfo = await sfxCall('/user/get_my_sns_player_infos', { game_id: arg.gameId });
    const extArr = pinfo.ok && pinfo.r && Array.isArray(pinfo.r.player_info_list) ? pinfo.r.player_info_list : null;
    if (extArr) extArr.forEach(x => addRole(x, bucket, anRankMap, 1));
    const spiPi = (spi && spi.player_info && typeof spi.player_info === 'object') ? spi.player_info : {};
    if (orig.showId) addRole({ player_id: orig.showId, server_id: orig.serverId, player_info: { name: spiPi.name || '', alliance_name: spiPi.alliance_name || '' } }, bucket, anRankMap, 3);
    const list = Array.from(bucket.values());
    if (!fullArr && !extArr && list.length === 0) {
      return { ok: false, code: 'PLAYER_LIST_FAILED', message: '读取账号绑定角色失败：全量与外显角色接口均不可用' };
    }
    const idSet = new Set(arg.expectedIds || []);
    const hasIds = idSet.size > 0;
    let target = (hasIds && arg.expectedGuildName) ? list.find(x => x.allianceName === arg.expectedGuildName && idSet.has(x.playerId)) : null;
    // v2.11.16 F03a：第②优先级同名候选多于 1 个且无在盟名单可区分时拒绝盲选，防止误选历史/退盟角色抓错盟
    if (!target && arg.expectedGuildName) {
      const sameGuildRoles = list.filter(x => x.allianceName === arg.expectedGuildName);
      if (!hasIds && sameGuildRoles.length > 1) {
        return { ok: false, code: 'AMBIGUOUS_GUILD_ROLE', message: '账号下存在 ' + sameGuildRoles.length + ' 个同盟名为「' + arg.expectedGuildName + '」的候选角色且当前缺少在盟名单区分，已拒绝盲选防抓错盟；请先在成员同步模式刷新名单或解绑无关角色' };
      }
      target = sameGuildRoles[0] || null;
    }
    if (!target && hasIds) target = list.find(x => idSet.has(x.playerId) && (!x.allianceName || !arg.expectedGuildName || x.allianceName === arg.expectedGuildName));
    if (!target || !target.playerId || !target.serverId) {
      return { ok: false, code: 'NO_BOUND_ROLE', message: '当前社区登录账号已绑定角色列表（共 ' + list.length + ' 个）中未找到属于目标同盟「' + (arg.expectedGuildName || '本盟') + '」的有效游戏角色，无法切换队伍视角；请确认已在官方社区绑定本盟角色后更新登录态' };
    }
    const saved = { playerId: orig.playerId, serverId: orig.serverId, guildPlayerId: orig.guildPlayerId };
    if (orig.showId === target.playerId) {
      // 已经是目标盟角色视角：仅顺手补齐 guild_player_id 偏好，不重复切换
      if (target.playerId && orig.guildPlayerId !== target.playerId) {
        await sfxCall('/logined/user_v2/set_guild_player_id', { player_id: target.playerId, game_id: arg.gameId });
        saved.guildPlayerId = target.playerId;
      }
      return { ok: true, switched: false, saved: saved, roleName: target.name };
    }
    // 未解析到原角色区服时，从绑定列表按 playerId 回查
    if (!saved.serverId || !saved.playerId) {
      const back = list.find(x => x.playerId === (orig.playerId || orig.showId));
      if (back) { saved.playerId = back.playerId; saved.serverId = back.serverId; }
    }
    const sw = await sfxCall('/user/set_game_player', { player_id: target.playerId, server_id: target.serverId, game_id: arg.gameId });
    if (!sfxCodeOk(sw)) return { ok: false, code: 'SWITCH_FAILED', message: '切换本盟角色视角失败：' + (sw.ok ? ('业务码 ' + (sw.r && sw.r.code)) : sw.err) };
    await sfxCall('/logined/user_v2/set_guild_player_id', { player_id: target.playerId, game_id: arg.gameId });
    const chk = await sfxCall('/user/get_my_info?id=s3', { return_show_player: true });
    const chr = (chk.ok && chk.r) || {};
    const cspi = chr.show_player_info || {};
    const nowId = String(cspi.player_id || chr.link_player_id || '').trim();
    if (nowId && nowId !== target.playerId) {
      return { ok: false, code: 'SWITCH_UNVERIFIED', message: '切换本盟角色视角后校验未通过（当前角色仍不是本盟角色）', __saved: saved };
    }
    return { ok: true, switched: true, saved: saved, roleName: target.name };
  `;
  try {
    const r = await sfxEval(page, arg, body, 30000, '切换本盟角色视角');
    // v2.11.16 F04：半途失败（SWITCH_UNVERIFIED）时自动恢复原角色视角，恢复后清除内部字段，保证返回体干净
    if (r && typeof r === 'object' && r.__saved) {
      const rollbackSaved = r.__saved;
      delete r.__saved;
      if (!r.ok) {
        try { await restoreGuildViewContext(page, rollbackSaved, (arg && arg.gameId) || '10000100'); } catch (eRb) {}
      }
    }
    return r && typeof r === 'object' ? r : { ok: false, code: 'SWITCH_ERROR', message: '切换本盟角色视角返回异常' };
  } catch (e) {
    return { ok: false, code: 'SWITCH_TIMEOUT', message: '切换本盟角色视角超时：' + String(e && e.message || e).slice(0, 80) };
  }
}

/** 抓取完成后恢复账号原本的角色视角（失败仅告警，不影响已抓到的数据） */
export async function restoreGuildViewContext(page, saved, gameId = '10000100') {
  if (!saved || !saved.playerId || !saved.serverId) return { ok: false };
  const arg = { gameId: cleanStr(gameId, 20), playerId: String(saved.playerId), serverId: String(saved.serverId), guildPlayerId: String(saved.guildPlayerId || '') };
  const body = `
    const r1 = await sfxCall('/user/set_game_player', { player_id: arg.playerId, server_id: arg.serverId, game_id: arg.gameId });
    if (arg.guildPlayerId && arg.guildPlayerId !== arg.playerId) {
      await sfxCall('/logined/user_v2/set_guild_player_id', { player_id: arg.guildPlayerId, game_id: arg.gameId });
    }
    return { ok: sfxCodeOk(r1), code: r1.ok ? String((r1.r && r1.r.code) || '') : 'ERR' };
  `;
  try {
    return await sfxEval(page, arg, body, 20000, '恢复原角色视角');
  } catch (e) {
    return { ok: false, code: 'RESTORE_ERROR' };
  }
}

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
  const expIds = opts.expectedActiveIds ? Array.from(opts.expectedActiveIds).map(String).filter(Boolean) : [];
  const hasExpected = !!(opts.expectedGuildName || expIds.length >= 1);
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
    while (Date.now() < end && !cap) await onceSleep(150);
  };
  let savedView = null;
  let switched = false;
  try {
    // v2.8.0：官方角色切换路线——账号在目标同盟有绑定角色时，切换当前角色后官方接口即返回本盟队伍
    if (hasExpected && typeof page.evaluate === 'function' && opts.useRoleSwitch !== false) {
      const sw = await switchGuildViewContext(page, {
        expectedGuildName: opts.expectedGuildName, expectedActiveIds: expIds, gameId: opts.gameId,
      });
      if (!sw.ok) throw new Error(sw.message || '切换本盟角色视角失败');
      savedView = sw.saved || null;
      switched = !!sw.switched;
      if (switched) await onceSleep(800);
    }
    try {
      await page.goto(url, { waitUntil: 'commit', timeout: 30000 });
    } catch (e) {}
    await waitForCapture(8000);
    if (!cap) {
      try { await page.goto(url, { waitUntil: 'commit', timeout: 30000 }); } catch (e) {}
      await waitForCapture(8000);
    }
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
    if (pages === 0) throw new Error('官方队伍接口未返回有效分页');
    // v2.8.0 队伍归属闸门：盟名或成员交集不达标一律抛错（由 run-sync 上报 failed，绝不上传 success）
    if (hasExpected) {
      const gate = verifyTeamsOwnership(all, meta, {
        expectedGuildName: opts.expectedGuildName, expectedActiveIds: expIds, minRatio: 0.6,
      });
      if (!gate.ok) throw new Error(gate.reason);
      meta.ownershipHit = gate.hit;
      meta.ownershipRatio = gate.ratio;
    }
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
  } finally {
    if (typeof page.off === 'function') { try { page.off('request', onRequest); } catch (e) {} }
    if (switched && savedView && savedView.playerId && savedView.serverId) {
      try { await restoreGuildViewContext(page, savedView, opts.gameId); } catch (e) {}
    }
  }
}