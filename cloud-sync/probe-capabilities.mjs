/* 临时只读能力探针（脱敏输出：不打印姓名/ID/完整响应） */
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
    const call = async (service, data) => {
      try {
        const r = await fetcher({ service, method: 'POST', data });
        return { ok: r && (r.code === 0 || r.code === undefined), code: r && r.code, msg: safeMsg(r && (r.message || r.msg)), r };
      } catch (e) { return { ok: false, code: 'THROW', msg: safeMsg(e && e.message), r: null }; }
    };
    const typeOf = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    const shape = (o, depth = 0) => {
      if (!o || typeof o !== 'object') return typeOf(o);
      const res = {};
      for (const k of Object.keys(o).slice(0, 40)) {
        const v = o[k];
        if (v && typeof v === 'object') res[k] = Array.isArray(v) ? ('array[' + v.length + ']') : ('obj{' + Object.keys(v).slice(0, 16).join(',') + '}');
        else res[k] = typeOf(v);
      }
      return res;
    };
    const result = {};

    // 1) myAllianceInfo
    {
      const r = await call('/allianceCircle/myAllianceInfo', {});
      const d = r.r || {};
      result.myAllianceInfo = {
        code: r.code, msg: r.msg, keys: Object.keys(d).slice(0, 30),
        is_manager_type: typeOf(d.is_manager), is_manager_val: d.is_manager === true ? true : d.is_manager === false ? false : null,
        org_type: d.org_type == null ? null : String(d.org_type).slice(0, 20),
        org_keys: d.org && typeof d.org === 'object' ? Object.keys(d.org).slice(0, 20) : null,
        clan_len: Array.isArray(d.clan) ? d.clan.length : (Array.isArray(d.clans) ? d.clans.length : null),
        nested_shapes: { data: d.data ? shape(d.data) : null, alliance: d.alliance ? shape(d.alliance) : null },
      };
    }
    // 2) myServerInfo
    {
      const r = await call('/allianceCircle/myServerInfo', {});
      const d = r.r || {};
      result.myServerInfo = { code: r.code, msg: r.msg, keys: Object.keys(d).slice(0, 30), dataKeys: d.data ? Object.keys(d.data).slice(0, 30) : null };
    }
    // 3) allianceLand/getPlan 多个候选参数
    {
      const variants = [
        ['empty', {}],
        ['guild', { game_guild_id: GUILD }],
        ['circle', { sns_guild_union_id: CIRCLE }],
      ];
      result.getPlan = [];
      for (const [name, data] of variants) {
        const r = await call('/allianceLand/getPlan', data);
        const d = r.r || {};
        const inner = d.data && typeof d.data === 'object' ? d.data : d;
        const plan = inner.plan || inner.land_plan || null;
        const counts = { keys: Object.keys(d).slice(0, 25), dataKeys: d.data ? Object.keys(d.data).slice(0, 25) : null, hasPlan: !!(plan || inner.plan_id || inner.chunks), planType: typeOf(plan), published: inner.published != null ? inner.published : (inner.is_published != null ? inner.is_published : null), clanCount: Array.isArray(inner.clans) ? inner.clans.length : null, chunkCount: Array.isArray((plan && plan.chunks) || inner.chunks) ? ((plan && plan.chunks) || inner.chunks).length : null };
        result.getPlan.push({ variant: name, code: r.code, msg: r.msg, ...counts });
        if (r.ok && (d.data || plan)) break;
      }
    }
    // 4) guildCombat/guildMembersWithTeams 多个候选参数，仅打印结构与计数
    {
      const variants = [
        ['base', { pageNum: 1, pageSize: 10, sort: 'totalMedal', sortOrder: 'desc' }],
        ['game_guild_id', { game_guild_id: GUILD, pageNum: 1, pageSize: 10, sort: 'totalMedal', sortOrder: 'desc' }],
        ['guild_id', { guild_id: GUILD, pageNum: 1, pageSize: 10, sort: 'totalMedal', sortOrder: 'desc' }],
        ['union', { sns_guild_union_id: CIRCLE, game_guild_id: GUILD, pageNum: 1, pageSize: 10, sort: 'totalMedal', sortOrder: 'desc' }],
        ['player', { player_id: PLAYER, game_id: GAME_ID, game_guild_id: GUILD, pageNum: 1, pageSize: 10, sort: 'totalMedal', sortOrder: 'desc' }],
      ];
      result.teams = [];
      for (const [name, data] of variants) {
        const r = await call('/guildCombat/guildMembersWithTeams', data);
        const d = r.r || {};
        const inner = d.data && typeof d.data === 'object' ? d.data : d;
        const list = Array.isArray(inner.members) ? inner.members : (Array.isArray(d.members) ? d.members : null);
        const m0 = list && list[0];
        const t0 = m0 && Array.isArray(m0.teams) ? m0.teams[0] : null;
        const h0 = t0 && Array.isArray(t0.heroes) ? t0.heroes[0] : null;
        const info = {
          variant: name, code: r.code, msg: r.msg, outerKeys: Object.keys(d).slice(0, 25), innerKeys: Object.keys(inner).slice(0, 25),
          total: inner.total != null ? inner.total : (d.total != null ? d.total : null),
          membersLen: list ? list.length : null,
          member0Keys: m0 ? Object.keys(m0).slice(0, 30) : null,
          team0Keys: t0 ? Object.keys(t0).slice(0, 30) : null,
          hero0Keys: h0 ? Object.keys(h0).slice(0, 30) : null,
          teamStagesType: t0 ? typeOf(t0.stages) : null,
          teamStagesShape: t0 && t0.stages && typeof t0.stages === 'object' ? shape(t0.stages) : null,
          tradeRatioType: t0 ? typeOf(t0.tradeRatio) : null,
          heroRedFields: h0 ? Object.keys(h0).filter(k => /red|star|awake|advance/i.test(k)).map(k => [k, typeOf(h0[k]), typeof h0[k] === 'number' ? h0[k] : null]) : null,
          heroKeysCount: t0 && Array.isArray(t0.heroes) ? t0.heroes.length : null,
        };
        result.teams.push(info);
        if (r.ok && list) break;
      }
      // 若 base 成功，再探 pageSize 上限（两次）与参数是否放 data 生效
      const okBase = result.teams[0] && result.teams[0].code === 0;
      if (okBase) {
        result.pageSizes = [];
        for (const ps of [50, 100, 200]) {
          const r = await call('/guildCombat/guildMembersWithTeams', { pageNum: 1, pageSize: ps, sort: 'totalMedal', sortOrder: 'desc' });
          const d = r.r || {}; const inner = d.data && typeof d.data === 'object' ? d.data : d;
          const list = Array.isArray(inner.members) ? inner.members : [];
          result.pageSizes.push({ pageSize: ps, code: r.code, membersLen: list.length, total: inner.total != null ? inner.total : null });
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