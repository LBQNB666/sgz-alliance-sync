/**
 * v2.11.16 Runner 热修守护测试（F03 / F04 / F05 / F06 / F07）
 * 纯本地、零外网、零真实数据、不依赖第三方包：team-fetch.js 经 vm 沙箱加载（剥离 ./browser.mjs 导入，
 * withTimeout 用恒等 mock），run-sync.mjs / run-batch.mjs 做源码级常量与不等式断言。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_SYNC_DIR = path.resolve(HERE, '..');
const TEAM_FETCH_PATH = path.join(CLOUD_SYNC_DIR, 'team-fetch.js');
const RUN_SYNC_PATH = path.join(CLOUD_SYNC_DIR, 'run-sync.mjs');
const RUN_BATCH_PATH = path.join(CLOUD_SYNC_DIR, 'run-batch.mjs');

const EXPECT = '问鼎丨九霄';
const OLD = '白马醉春风';

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function transform(src) {
  let s = src;
  s = s.replace(/import\s*\{\s*withTimeout\s*\}\s*from\s*'\.\/browser\.mjs';?/, '');
  const exported = [];
  s = s.replace(/export\s+(async\s+function|function|const)\s+([A-Za-z0-9_$]+)/g, (m, kind, name) => {
    exported.push(name);
    return kind + ' ' + name;
  });
  s += '\n;globalThis.__exp = {' + [...new Set(exported)].map((n) => n + ':' + n).join(',') + '};';
  return s;
}

function createBackend(handlers) {
  const calls = [];
  return {
    calls,
    async dispatch(req) {
      calls.push({ service: req.service, data: req.data });
      const h = handlers && handlers[req.service];
      if (!h) return { code: 0, message: 'NO_HANDLER' };
      return (await h(req.data)) || { code: 0 };
    },
  };
}

function createContext(backend, pageFetch) {
  const sandbox = {
    console, JSON, Map, Set, String, Array, Number, Math, Promise, Error, Date, Object, RegExp,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
    withTimeout: async (p) => await p,
    fetch: async (url, opts) => {
      if (!pageFetch) return { status: 0, json: async () => null };
      const raw = await pageFetch(url, opts);
      if (raw && typeof raw.json === 'function') return raw;
      return { status: 200, json: async () => raw };
    },
  };
  sandbox.globalThis = sandbox;
  const fakeFiber = { memoizedProps: { value: { fetcher: (req) => backend.dispatch(req) } }, child: null, sibling: null };
  fakeFiber.return = null;
  const fakeEl = { nodeType: 1, children: [], __reactFiberFake: fakeFiber };
  sandbox.document = { querySelector: () => fakeEl, body: fakeEl };
  return vm.createContext(sandbox);
}

function mockPage(ctx) {
  const handlers = {};
  return {
    on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
    off(ev, fn) { handlers[ev] = (handlers[ev] || []).filter((x) => x !== fn); },
    async goto() {
      const req = {
        url: () => 'https://sgzzlb-community.lingxigames.com/web/s3/guildCombat/guildMembersWithTeams',
        method: () => 'POST',
        headers: () => ({ 'content-type': 'application/json', 'moment-token': 'fake-token', 'product-code': 'fake-product' }),
        postData: () => JSON.stringify({ pageNum: 1, pageSize: 200 }),
      };
      for (const fn of handlers.request || []) fn(req);
      return { status: () => 200 };
    },
    async evaluate(fn, arg) {
      if (typeof fn === 'function') return await fn(arg);
      return vm.runInContext(fn, ctx, { filename: 'page-evaluate.js' });
    },
  };
}

function loadTeamFetch(handlers, pageFetch, sourceOverride) {
  const backend = createBackend(handlers || {});
  const ctx = createContext(backend, pageFetch);
  const src = sourceOverride != null ? sourceOverride : read(TEAM_FETCH_PATH);
  vm.runInContext(transform(src), ctx, { filename: 'team-fetch.js' });
  return { exp: ctx.__exp, ctx, backend, page: mockPage(ctx) };
}

function infoResp(o = {}) {
  const showId = o.showId || 'pOrig';
  return {
    code: 0,
    login_player_id: o.loginPlayerId || showId,
    guild_player_id: o.guildPlayerId || showId,
    show_player_info: {
      player_id: showId,
      server_id: o.serverId || 's0',
      player_info: { name: o.name || '', alliance_name: o.allianceName || '' },
    },
  };
}

function makeRoleHandlers(o = {}) {
  let infoN = 0;
  return {
    '/user/get_my_info?id=s3': async () => { infoN++; return infoN === 1 ? o.info : (o.secondInfo || o.info); },
    '/user/get_my_sns_players': async () => ({ code: 0, player_infos: o.fullArr ? o.fullArr : null }),
    '/user/get_my_sns_player_infos': async () => ({ code: 0, player_info_list: o.extArr ? o.extArr : null }),
    '/user/set_game_player': async () => ({ code: 0 }),
    '/logined/user_v2/set_guild_player_id': async () => ({ code: 0 }),
  };
}

function teamsData({ guildName, members, total }) {
  return {
    code: 'SUCCESS',
    success: true,
    data: {
      snapshotDate: '20261230',
      serverId: 's1',
      dramaId: 'd1',
      dramaName: '剧本',
      guildName: guildName || '',
      total: total != null ? total : members.length,
      members,
    },
  };
}

function role(pid, alliance, name) {
  return { player_id: pid, server_id: 's1', player_info: { name: name || pid, alliance_name: alliance || '' } };
}

// ---------------- F03a：同名多候选 + 无在盟名单 → 拒绝盲选 ----------------

test('F03a 同名多候选且无在盟名单 → AMBIGUOUS_GUILD_ROLE 且未调用 set_game_player', async () => {
  const rolesBothMatch = [
    role('pB', EXPECT, 'RoleB'),
    role('pA', EXPECT, 'RoleA'),
  ];
  const handlers = makeRoleHandlers({
    info: infoResp({ showId: 'pOrig', serverId: 's0', allianceName: EXPECT }),
    secondInfo: infoResp({ showId: 'pB', serverId: 's2', allianceName: EXPECT }),
    fullArr: rolesBothMatch,
    extArr: [],
  });
  const { exp, page, backend } = loadTeamFetch(handlers);
  const res = await exp.switchGuildViewContext(page, { expectedGuildName: EXPECT, expectedActiveIds: [], gameId: '10000100' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'AMBIGUOUS_GUILD_ROLE');
  assert.ok(res.message.includes('拒绝盲选'), res.message);
  assert.ok(res.message.includes(EXPECT), res.message);
  assert.equal(backend.calls.filter((c) => c.service === '/user/set_game_player').length, 0);
});

// ---------------- F03b：同名唯一候选 → 正常选中 ----------------

test('F03b 同名唯一候选（无在盟名单）→ 正常选中并切换视角', async () => {
  const handlers = makeRoleHandlers({
    info: infoResp({ showId: 'pOrig', serverId: 's0', allianceName: '外盟' }),
    secondInfo: infoResp({ showId: 'pA', serverId: 's1', allianceName: EXPECT }),
    fullArr: [role('pA', EXPECT, 'RoleA')],
    extArr: [],
  });
  const { exp, page, backend } = loadTeamFetch(handlers);
  const res = await exp.switchGuildViewContext(page, { expectedGuildName: EXPECT, expectedActiveIds: [], gameId: '10000100' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.switched, true);
  assert.equal(res.roleName, 'RoleA');
  const sw = backend.calls.filter((c) => c.service === '/user/set_game_player');
  assert.equal(sw.length, 1);
  assert.equal(sw[0].data.player_id, 'pA');
});

// ---------------- F03c：verifyTeamsOwnership 四分支 ----------------

test('F03c verifyTeamsOwnership：空盟名无名单拦截 / 同名放行 / 空盟名+30人交集放行 / 外盟拦截', () => {
  const { exp } = loadTeamFetch({});
  const ids20 = Array.from({ length: 20 }, (_, i) => 'f' + i);
  // ① 官方盟名为空 + 无在盟名单（<20）→ GUILD_NAME_EMPTY 拦截
  const r1 = exp.verifyTeamsOwnership([{ playerId: 'x' }], { guildName: '' }, { expectedGuildName: EXPECT, expectedActiveIds: [], minRatio: 0.6 });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'GUILD_NAME_EMPTY');
  // ② 盟名一致 + 空 ids → 放行
  const r2 = exp.verifyTeamsOwnership([{ playerId: 'x' }], { guildName: EXPECT }, { expectedGuildName: EXPECT, expectedActiveIds: [], minRatio: 0.6 });
  assert.equal(r2.ok, true);
  // ③ 空盟名 + 30 个在盟 ID 匹配（交集闸门生效）→ 放行
  const members30 = Array.from({ length: 30 }, (_, i) => ({ playerId: 'm' + i }));
  const r3 = exp.verifyTeamsOwnership(members30, { guildName: '' }, { expectedGuildName: EXPECT, expectedActiveIds: members30.map((m) => m.playerId), minRatio: 0.6 });
  assert.equal(r3.ok, true);
  assert.equal(r3.hit, 30);
  // ④ 外盟名 → GUILD_NAME_MISMATCH 拦截
  const r4 = exp.verifyTeamsOwnership([{ playerId: 'x' }], { guildName: '外盟' }, { expectedGuildName: EXPECT, expectedActiveIds: ['x'], minRatio: 0.6 });
  assert.equal(r4.ok, false);
  assert.equal(r4.code, 'GUILD_NAME_MISMATCH');
  // 旧复现里"空盟名 + ids 空"的放行缺口已不存在（对照 ids20 合成外盟数据）
  const r5 = exp.verifyTeamsOwnership(ids20.map((p) => ({ playerId: p })), { guildName: '' }, { expectedGuildName: EXPECT, expectedActiveIds: [], minRatio: 0.6 });
  assert.equal(r5.ok, false);
  assert.equal(r5.code, 'GUILD_NAME_EMPTY');
});

// ---------------- F04a：半途 SWITCH_UNVERIFIED → 自动恢复原角色视角 ----------------

test('F04a 半途 SWITCH_UNVERIFIED → 自动恢复原角色视角（第 2 次 set_game_player 回 pOrig），返回体不带 saved/__saved', async () => {
  const handlers = makeRoleHandlers({
    info: infoResp({ showId: 'pOrig', serverId: 's0', allianceName: EXPECT, loginPlayerId: 'pOrig', guildPlayerId: 'pOrig' }),
    secondInfo: infoResp({ showId: 'pOld', serverId: 's1', allianceName: EXPECT }),
    fullArr: [role('pA', EXPECT, 'RoleA')],
    extArr: [],
  });
  const { exp, page, backend } = loadTeamFetch(handlers);
  const res = await exp.switchGuildViewContext(page, { expectedGuildName: EXPECT, expectedActiveIds: ['pA'], gameId: '10000100' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'SWITCH_UNVERIFIED');
  assert.equal('saved' in res, false);
  assert.equal('__saved' in res, false);
  const sw = backend.calls.filter((c) => c.service === '/user/set_game_player');
  assert.equal(sw.length, 2, '切到 pA 后必须再恢复一次 pOrig');
  assert.equal(sw[0].data.player_id, 'pA');
  assert.equal(sw[1].data.player_id, 'pOrig');
  assert.equal(sw[1].data.server_id, 's0');
});

// ---------------- F04b：成功路径仅 finally 恢复 1 次 ----------------

test('F04b 切换成功路径 → 仅 finally 恢复 1 次（共 2 次 set_game_player，第 2 次回 pOrig）', async () => {
  const handlers = makeRoleHandlers({
    info: infoResp({ showId: 'pOrig', serverId: 's0', allianceName: '外盟', loginPlayerId: 'pOrig', guildPlayerId: 'pOrig' }),
    secondInfo: infoResp({ showId: 'pA', serverId: 's1', allianceName: EXPECT }),
    fullArr: [role('pA', EXPECT, 'RoleA')],
    extArr: [],
  });
  const mod = loadTeamFetch(handlers, async () => teamsData({ guildName: EXPECT, members: [] }));
  const out = await mod.exp.fetchTeamsFromOfficial(mod.page, { circleId: 'c', expectedGuildName: EXPECT, expectedActiveIds: ['pA'], maxPages: 1 });
  assert.ok(out && (out.status === 'success' || out.status === 'empty'), JSON.stringify(out && out.status));
  const sw = mod.backend.calls.filter((c) => c.service === '/user/set_game_player');
  assert.equal(sw.length, 2);
  assert.equal(sw[0].data.player_id, 'pA');
  assert.equal(sw[1].data.player_id, 'pOrig');
});

// ---------------- F05：addRole 合并优先级 ----------------

async function runF05({ infoShow, infoAlliance, fullArr, extArr }) {
  const handlers = makeRoleHandlers({
    info: infoResp({ showId: infoShow, serverId: 's1', allianceName: infoAlliance }),
    secondInfo: infoResp({ showId: infoShow, serverId: 's1', allianceName: infoAlliance }),
    fullArr,
    extArr,
  });
  const { exp, page } = loadTeamFetch(handlers);
  return exp.switchGuildViewContext(page, { expectedGuildName: EXPECT, expectedActiveIds: ['pT'], gameId: '10000100' });
}

test('F05a Z1 全量陈旧 OLD + 当前展示角色最新 EXPECT → 取 EXPECT 命中自身角色', async () => {
  const z1 = await runF05({ infoShow: 'pT', infoAlliance: EXPECT, fullArr: [role('pT', OLD, 'RoleT')], extArr: [] });
  assert.equal(z1.ok, true, JSON.stringify(z1));
  assert.equal(z1.roleName, 'RoleT');
});

test('F05b Z2 全量最新 EXPECT + 外显陈旧 OLD → 保持 EXPECT', async () => {
  const z2 = await runF05({ infoShow: 'pT', infoAlliance: EXPECT, fullArr: [role('pT', EXPECT, 'RoleT')], extArr: [role('pT', OLD, 'RoleT')] });
  assert.equal(z2.ok, true, JSON.stringify(z2));
  assert.equal(z2.roleName, 'RoleT');
});

test('F05c Z3 全量空 + 外显陈旧 OLD + 当前展示角色最新 EXPECT → 取 EXPECT', async () => {
  const z3 = await runF05({ infoShow: 'pT', infoAlliance: EXPECT, fullArr: [], extArr: [role('pT', OLD, 'RoleT')] });
  assert.equal(z3.ok, true, JSON.stringify(z3));
  assert.equal(z3.roleName, 'RoleT');
});

test('F05d 角色项对象键集合固定为 allianceName/name/playerId/serverId（无 rank 等多余字段）', async () => {
  const src = read(TEAM_FETCH_PATH);
  const tail = 'return { ok: true, switched: false, saved: saved, roleName: target.name };';
  assert.ok(src.includes(tail), '早退 return 锚点缺失');
  // 仅在测试内存中把内部 list 挂到返回体上，用于核对条目键集合（不改磁盘源码）
  const patched = src.replace(
    tail,
    '{ const __r = { ok: true, switched: false, saved: saved, roleName: target.name }; __r.__list = list; return __r; }'
  );
  const handlers = makeRoleHandlers({
    info: infoResp({ showId: 'pT', serverId: 's1', allianceName: EXPECT }),
    secondInfo: infoResp({ showId: 'pT', serverId: 's1', allianceName: EXPECT }),
    fullArr: [role('pT', OLD, 'RoleT')],
    extArr: [],
  });
  const { exp, page } = loadTeamFetch(handlers, null, patched);
  const res = await exp.switchGuildViewContext(page, { expectedGuildName: EXPECT, expectedActiveIds: ['pT'], gameId: '10000100' });
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(res.__list) && res.__list.length === 1);
  assert.deepEqual(Object.keys(res.__list[0]).sort(), ['allianceName', 'name', 'playerId', 'serverId']);
  assert.equal(res.__list[0].allianceName, EXPECT);
  assert.equal(res.__list[0].name, 'RoleT');
});

// ---------------- F06：run-sync.mjs 打开页总预算 ----------------

test('F06 run-sync.mjs totalTimeoutMs=260000，保留 60000/45000/3/25000 且第 3 次导航拖满后 ready 预算不被裁剪', () => {
  const rs = read(RUN_SYNC_PATH);
  const m = /timeoutMs:\s*(\d+),\s*navTimeoutMs:\s*(\d+),\s*maxAttempts:\s*(\d+),\s*retryDelayMs:\s*(\d+),\s*totalTimeoutMs:\s*(\d+)/.exec(rs);
  assert.ok(m, 'openCommunityPage 参数行未定位');
  const [, tMs, nav, att, delay, total] = m.map(Number);
  assert.equal(tMs, 60000);
  assert.equal(nav, 45000);
  assert.equal(att, 3);
  assert.equal(delay, 25000);
  assert.equal(total, 260000);
  // 最坏：3 次导航各拖满 45s + 2 次重试间隔 25s，剩余给 ready 的预算须 >= 60000ms
  const worstBeforeReady = nav * att + delay * (att - 1);
  const readyRemain = total - worstBeforeReady;
  assert.ok(readyRemain >= 60000, `第 3 次导航拖满后 ready 剩余 ${readyRemain}ms < 60000ms`);
  assert.equal(readyRemain, 75000);
});

// ---------------- F07：run-batch.mjs 超时常量 ----------------

test('F07 run-batch.mjs MAIN=15min / SUB=14min，覆盖最坏耗时且 +15s 补报 < 后端 staleRunningSec 1200s', () => {
  const rb = read(RUN_BATCH_PATH);
  const mm = /MAIN_TIMEOUT_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/.exec(rb);
  const sm = /SUB_TIMEOUT_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/.exec(rb);
  assert.ok(mm && sm, '超时常量未定位');
  const MAIN = Number(mm[1]) * 60 * 1000;
  const SUB = Number(sm[1]) * 60 * 1000;
  assert.equal(MAIN, 15 * 60 * 1000);
  assert.equal(SUB, 14 * 60 * 1000);
  // 最坏路径（对齐审计 E2 预算口径，open 取 run-sync 当前 totalTimeoutMs）
  const rs = read(RUN_SYNC_PATH);
  const open = Number(/totalTimeoutMs:\s*(\d+)/.exec(rs)[1]);
  const worstMembersMs = open + (25000 * 2 + 1200) + (150000 * 2 + 1500) + 60000;
  const worstAllMs = worstMembersMs + 120000 + 45000;
  assert.ok(worstMembersMs < SUB, `members-only 最坏 ${worstMembersMs}ms 须 < SUB ${SUB}ms`);
  assert.ok(worstAllMs < MAIN, `all/mixed 最坏 ${worstAllMs}ms 须 < MAIN ${MAIN}ms`);
  const STALE = 1200 * 1000;
  assert.ok(SUB + 15000 < STALE, 'SUB + 15s 补报须 < 1200s 后端锁过期阈值');
  assert.ok(MAIN + 15000 < STALE, 'MAIN + 15s 补报须 < 1200s 后端锁过期阈值');
});
