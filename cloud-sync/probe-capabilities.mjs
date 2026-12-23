/* 临时只读能力探针 v2（脱敏输出：不打印姓名/ID/完整响应） */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile } from './browser.mjs';
import { DEFAULT_GUILD_ID, DEFAULT_CIRCLE_ID, DEFAULT_PLAYER_ID } from './fast-fetch.js';

const GUILD = (process.env.ALLIANCE_GUILD_ID || DEFAULT_GUILD_ID).trim();
const CIRCLE = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const PLAYER = (process.env.PLAYER_ID || DEFAULT_PLAYER_ID).trim();
const storageState = loadStorageStateFromEnvOrFile(null);
const browser = await launchBrowser({ headless: true });
let ctx, page;
try {
  ({ context: ctx, page } = await openCommunityPage({ browser, storageState, circleId: CIRCLE, timeoutMs: 60000 }));
  const out = await page.evaluate(async ({ GUILD, CIRCLE, PLAYER }) => {
    const GAME_ID = '10000100';
    const findFiberEl = (n) => {
      if (!n || n.nodeType !== 1) return null;
      if (Object.keys(n).some(k => k.startsWith('__reactFiber'))) return n;
      for (const c of n.children) { const r = findFiberEl(c); if (r) return r; }
      return null;
    };
    const el = findFiberEl(document.querySelector('#app')) || findFiberEl(document.body);
    const fk = el ? Object.keys(el).find(k => k.startsWith('__reactFiber')) : null;
    if (!fk) return { error: 'NO_FIBER' };
    let root = el[fk]; while (root.return) root = root.return;
    const queue = [root]; let fetcher = null;
    while (queue.length && !fetcher) {
      const f = queue.shift();
      const v = f && f.memoizedProps && f.memoizedProps.value;
      if (v && typeof v === 'object' && typeof v.fetcher === 'function') { fetcher = v.fetcher; break; }
      if (f && f.child) queue.push(f.child);
      if (f && f.sibling) queue.push(f.sibling);
    }
    if (!fetcher) return { error: 'NO_FETCHER' };
    const safeMsg = (s) => String(s || '').replace(/\d{5,}/g, '<num>').replace(/[\u4e00-\u9fa5]{2,}/g, '<zh>').slice(0, 80);
    const call = async (service, data, method = 'POST') => {
      try {
        const r = await fetcher({ service, method, data });
        if (r && typeof r === 'object' && r.code !== 0 && r.code !== undefined) return { ok: false, code: r.code, msg: safeMsg(r.message || r.msg), r };
        return { ok: true, code: r && r.code, msg: safeMsg(r && (r.message || r.msg)), r };
      } catch (e) { return { ok: false, code: 'THROW', msg: safeMsg(e && e.message), errName: e && e.name, r: null }; }
    };
    const typeOf = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    const shape = (o) => {
      if (!o || typeof o !== 'object') return typeOf(o);
      const res = {};
      for (const k of Object.keys(o).slice(0, 40)) {
        const v = o[k];
        if (v && typeof v === 'object') res[k] = Array.isArray(v) ? ('array[' + v.length + ']') : ('obj{' + Object.keys(v).slice(0, 16).join(',') + '}');
        else res[k] = typeOf(v);
      }
      return res;
    };
    const usePlayer = { player_id: PLAYER, game_id: GAME_ID };
    const result = {};

    // 0) 已知可用接口校验 fetcher 正常
    {
      const r = await call('/guild/get_game_guild_period', { game_guild_id: GUILD, use_player: usePlayer });
      const d = r.r || {};
      result.sanity = { ok: r.ok, code: r.code, msg: r.msg, keys: Object.keys(d).slice(0, 15), hasPeriod: !!(d.period && d.period.id) };
    }
    // 1) myAllianceInfo 多种调用方式
    {
      const variants = [
        ['POST_empty', '{}', 'POST', {}],
        ['GET_empty', '{}', 'GET', {}],
        ['POST_useplayer', '{}', 'POST', { use_player: usePlayer }],
        ['GET_useplayer', '{}', 'GET', { use_player: usePlayer }],
        ['POST_game', '{}', 'POST', { game_id: GAME_ID, player_id: PLAYER, game_guild_id: GUILD, sns_guild_union_id: CIRCLE }],
      ];
      result.myAllianceInfo = [];
      for (const [name, _tag, method, data] of variants) {
        const r = await call('/allianceCircle/myAllianceInfo', data, method);
        const d = r.r || {};
        const arr = Array.isArray(d) ? d[0] : (d.data && Array.isArray(d.data) ? d.data[0] : d);
        const info = arr && typeof arr === 'object' ? arr : {};
        result.myAllianceInfo.push({
          name, ok: r.ok, code: r.code, msg: r.msg, errName: r.errName || null,
          keys: Object.keys(d).slice(0, 25),
          is_manager: info.is_manager === true ? true : info.is_manager === false ? false : typeOf(info.is_manager),
          org_type: info.org_type == null ? null : String(info.org_type).slice(0, 24),
          org_keys: info.org && typeof info.org === 'object' ? Object.keys(info.org).slice(0, 20) : null,
          clan_len: Array.isArray(info.clan) ? info.clan.length : (Array.isArray(info.clans) ? info.clans.length : null),
          clan0_keys: Array.isArray(info.clan) && info.clan[0] ? Object.keys(info.clan[0]).slice(0, 20) : null,
        });
        if (r.ok && Object.keys(d).length) break;
      }
    }
    // 2) getPlan
    {
      const variants = [
        ['GET_empty', 'GET', {}],
        ['GET_guild', 'GET', { game_guild_id: GUILD }],
        ['POST_empty', 'POST', {}],
        ['POST_guild', 'POST', { game_guild_id: GUILD }],
      ];
      result.getPlan = [];
      for (const [name, method, data] of variants) {
        const r = await call('/allianceLand/getPlan', data, method);
        const d = r.r || {};
        const inner = d.data && typeof d.data === 'object' ? d.data : d;
        const plan = inner.plan || inner.land_plan || null;
        const chunks = (plan && plan.chunks) || inner.chunks;
        result.getPlan.push({ name, ok: r.ok, code: r.code, msg: r.msg, errName: r.errName || null, keys: Object.keys(d).slice(0, 20), innerKeys: inner && typeof inner === 'object' ? Object.keys(inner).slice(0, 25) : null, hasPlan: !!(plan || inner.plan_id || chunks), planType: typeOf(plan), published: inner.published != null ? inner.published : (inner.is_published != null ? inner.is_published : null), clanCount: Array.isArray(inner.clans) ? inner.clans.length : null, chunkCount: Array.isArray(chunks) ? chunks.length : null });
        if (r.ok) break;
      }
    }
    // 3) guildMembersWithTeams
    {
      const base = { pageNum: 1, pageSize: 10, sort: 'totalMedal', sortOrder: 'desc' };
      const variants = [
        ['POST_base', 'POST', base],
        ['GET_base', 'GET', base],
        ['POST_game', 'POST', { ...base, game_guild_id: GUILD }],
        ['POST_useplayer', 'POST', { ...base, use_player: usePlayer }],
        ['GET_useplayer', 'GET', { ...base, use_player: usePlayer }],
        ['POST_all', 'POST', { ...base, game_guild_id: GUILD, sns_guild_union_id: CIRCLE, use_player: usePlayer, player_id: PLAYER, game_id: GAME_ID }],
      ];
      result.teams = [];
      for (const [name, method, data] of variants) {
        const r = await call('/guildCombat/guildMembersWithTeams', data, method);
        const d = r.r || {};
        const inner = d.data && typeof d.data === 'object' ? d.data : d;
        const list = Array.isArray(inner.members) ? inner.members : (Array.isArray(d.members) ? d.members : null);
        const m0 = list && list[0];
        const t0 = m0 && Array.isArray(m0.teams) ? m0.teams[0] : null;
        const h0 = t0 && Array.isArray(t0.heroes) ? t0.heroes[0] : null;
        result.teams.push({
          name, ok: r.ok, code: r.code, msg: r.msg, errName: r.errName || null,
          outerKeys: Object.keys(d).slice(0, 25), innerKeys: inner && typeof inner === 'object' ? Object.keys(inner).slice(0, 25) : null,
          total: inner.total != null ? inner.total : (d.total != null ? d.total : null), membersLen: list ? list.length : null,
          member0Keys: m0 ? Object.keys(m0).slice(0, 30) : null, team0Keys: t0 ? Object.keys(t0).slice(0, 30) : null, hero0Keys: h0 ? Object.keys(h0).slice(0, 30) : null,
          teamStagesType: t0 ? typeOf(t0.stages) : null, teamStagesShape: t0 && t0.stages && typeof t0.stages === 'object' ? shape(t0.stages) : null,
          tradeRatioType: t0 ? typeOf(t0.tradeRatio) : null,
          heroRedFields: h0 ? Object.keys(h0).filter(k => /red|star|awake|advance/i.test(k)).map(k => [k, typeOf(h0[k]), typeof h0[k] === 'number' ? h0[k] : null]) : null,
          heroKeysCount: t0 && Array.isArray(t0.heroes) ? t0.heroes.length : null,
        });
        if (r.ok && list) break;
      }
      const okIdx = result.teams.findIndex(x => x.ok && x.membersLen != null);
      if (okIdx >= 0) {
        const good = result.teams[okIdx];
        const goodMethod = variants.find(v => v[0] === good.name);
        result.pageSizes = [];
        for (const ps of [20, 50, 100, 200]) {
          const r = await call('/guildCombat/guildMembersWithTeams', { ...goodMethod[2], pageNum: 1, pageSize: ps }, goodMethod[1]);
          const d = r.r || {}; const inner = d.data && typeof d.data === 'object' ? d.data : d;
          const list = Array.isArray(inner.members) ? inner.members : [];
          result.pageSizes.push({ pageSize: ps, ok: r.ok, code: r.code, membersLen: list.length, total: inner.total != null ? inner.total : null });
        }
      }
    }
    return result;
  }, { GUILD, CIRCLE, PLAYER });
  console.log('PROBE_RESULT ' + JSON.stringify(out));
} finally {
  await ctx?.close().catch(() => {});
  await browser?.close().catch(() => {});
}