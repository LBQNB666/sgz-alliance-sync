import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  GAME_ID_DEFAULT, maskPlayerId, normalizeGuildId, collectStorageGuildEntries,
  storageMatchedPlayerIds, orderCandidates, buildResolvePlayerJs, interpretProbeResult, resolvePlayerIdForGuild,
} from '../player-resolve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runSyncSrc = fs.readFileSync(path.join(__dirname, '..', 'run-sync.mjs'), 'utf8');

test('v21119-01 collectStorageGuildEntries 多 origin 多键解析，忽略非纯数字键，值 trim', () => {
  const st = {
    origins: [
      { localStorage: [
        { name: '111_latest_guild_id', value: '  AAA  ' },
        { name: 'foo_latest_guild_id', value: 'X' },
        { name: 'abc_latest_guild_id', value: 'Y' },
        { name: '222_latest_guild_id', value: 'BBB' },
        { name: 'other_key', value: 'Z' },
      ] },
      { localStorage: [{ name: '333_latest_guild_id', value: 'CCC' }] },
      { localStorage: null },
    ],
  };
  const e = collectStorageGuildEntries(st);
  assert.equal(e.length, 3);
  assert.deepEqual(e.map(x => x.playerId), ['111', '222', '333']);
  assert.equal(e[0].guildId, 'AAA');
  assert.equal(e[1].guildId, 'BBB');
  assert.deepEqual(collectStorageGuildEntries(null), []);
  assert.deepEqual(collectStorageGuildEntries({}), []);
});

test('v21119-02 storageMatchedPlayerIds 值===目标盟忽略大小写/无命中空/去重保序/空guildId', () => {
  const st = {
    origins: [{ localStorage: [
      { name: '111_latest_guild_id', value: '6b13710bafacf100e916bab1' },
      { name: '222_latest_guild_id', value: '6B13710BAFACF100E916BAB1' },
      { name: '111_latest_guild_id', value: '6B13710BAFACF100E916BAB1' },
      { name: '333_latest_guild_id', value: 'ffffffffffffffffffffffff' },
    ] }],
  };
  assert.deepEqual(storageMatchedPlayerIds(st, '6b13710bafacf100e916bab1'), ['111', '222']);
  assert.deepEqual(storageMatchedPlayerIds(st, '000000000000000000000000'), []);
  assert.deepEqual(storageMatchedPlayerIds(st, ''), []);
  assert.deepEqual(storageMatchedPlayerIds(null, '6b13710bafacf100e916bab1'), []);
  assert.equal(normalizeGuildId('  ABC '), 'abc');
});

test('v21119-03 orderCandidates 合并顺序/去重/丢弃非数字空/limit 截断', () => {
  const a = ['101', '102', 'abc', '', null, ' 103 '];
  const b = ['102', '104', '105', 'x1'];
  const c = ['106'];
  assert.deepEqual(orderCandidates([a, b, c], 3), ['101', '102', '103']);
  assert.deepEqual(orderCandidates([a, b, c], 20), ['101', '102', '103', '104', '105', '106']);
  const many = Array.from({ length: 30 }, (_, i) => String(1000 + i));
  assert.equal(orderCandidates([many]).length, 20);
  assert.deepEqual(orderCandidates('not-array'), []);
  assert.equal(GAME_ID_DEFAULT, '10000100');
});

test('v21119-04 maskPlayerId 只露尾号', () => {
  assert.equal(maskPlayerId('121090931'), '****0931');
  assert.equal(maskPlayerId(''), '****');
  assert.equal(maskPlayerId(null), '****');
  assert.equal(maskPlayerId(' 555666777 '), '****6777');
});

test('v21119-05 buildResolvePlayerJs 含全部只读接口、guildId/候选注入、正则单反斜杠且可被 vm 解析', () => {
  const js = buildResolvePlayerJs({ guildId: '6b13710bafacf100e916bab1', candidateIds: ['555666777'] });
  assert.equal(typeof js, 'string');
  for (const k of ['/guild/get_game_guild_period', '/guild/list_my_game_guild_members', '/user/get_my_sns_players', '/user/get_my_info?id=s3']) {
    assert.ok(js.includes(k), '缺少 ' + k);
  }
  assert.ok(js.includes('"6b13710bafacf100e916bab1"'));
  assert.ok(js.includes('"555666777"'));
  assert.ok(js.includes('use_player'));
  assert.ok(js.includes('game_guild_id'));
  assert.ok(js.includes('^\\d+$'), '生成脚本应含单反斜杠 \\d');
  assert.ok(!js.includes('\\\\d'), '生成脚本不应含双反斜杠');
  assert.doesNotThrow(() => new vm.Script(js));
});

test('v21119-06 interpretProbeResult 取首个 usable 候选', () => {
  const r = interpretProbeResult({ ok: true, results: [
    { playerId: '111', usable: false, err: 'x' },
    { playerId: '222', usable: true },
    { playerId: '333', usable: true },
  ] });
  assert.equal(r.ok, true);
  assert.equal(r.playerId, '222');
  assert.equal(r.candidates, 3);
});

test('v21119-07 interpretProbeResult 非对象/ok:false → PLAYER_RESOLVE_FAILED 前缀', () => {
  for (const raw of [null, undefined, 'x', 0, [], { ok: false, error: '页面还没加载完' }]) {
    const r = interpretProbeResult(raw);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PLAYER_RESOLVE_FAILED');
    assert.ok(r.message.startsWith('解析抓取角色失败：'), r.message);
  }
});

test('v21119-08 interpretProbeResult 空候选 → NO_ROLE_FOR_GUILD 提示未返回任何已绑定角色', () => {
  const r = interpretProbeResult({ ok: true, results: [] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_ROLE_FOR_GUILD');
  assert.ok(r.message.includes('未返回任何已绑定角色'));
});

test('v21119-09 interpretProbeResult 全败且含 82028 → 文案带 82028/角色未绑定/重新授权（供 Worker 归授权失效）', () => {
  const r = interpretProbeResult({ ok: true, results: [
    { playerId: '111', usable: false, err: 'Failed to fetch' },
    { playerId: '222', usable: false, err: '/guild/get_game_guild_period code=82028 角色未绑定' },
  ] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_ROLE_FOR_GUILD');
  assert.ok(r.message.includes('82028'), r.message);
  assert.ok(r.message.includes('角色未绑定'), r.message);
  assert.ok(r.message.includes('重新授权'), r.message);
  assert.equal(r.candidates, 2);
});

test('v21119-10 interpretProbeResult 全败但仅网络错 → 文案不含 82028/角色未绑定（不误置授权失效）', () => {
  const r = interpretProbeResult({ ok: true, results: [
    { playerId: '111', usable: false, err: 'Failed to fetch' },
    { playerId: '222', usable: false, err: 'Timeout 30000ms exceeded' },
  ] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_ROLE_FOR_GUILD');
  assert.ok(!r.message.includes('82028'), r.message);
  assert.ok(!r.message.includes('角色未绑定'), r.message);
  assert.ok(r.message.includes('重新授权'));
});

test('v21119-11 resolvePlayerIdForGuild 成功路径：storage 命中角色（大小写忽略）优先注入脚本', async () => {
  const calls = [];
  const fakePage = { evaluate: async (script) => { calls.push(script); return { ok: true, results: [{ playerId: '555666777', usable: true }] }; } };
  const st = { origins: [{ localStorage: [{ name: '555666777_latest_guild_id', value: '6B13710BAFACF100E916BAB1' }] }] };
  const r = await resolvePlayerIdForGuild(fakePage, { guildId: '6b13710bafacf100e916bab1', storageState: st });
  assert.equal(r.ok, true);
  assert.equal(r.playerId, '555666777');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('"555666777"'));
  assert.ok(calls[0].includes('"6b13710bafacf100e916bab1"'));
});

test('v21119-12 resolvePlayerIdForGuild 页面未就绪重试一次成功；evaluate 抛错不重试直接失败', async () => {
  let n = 0;
  const page2 = { evaluate: async () => { n++; return n === 1 ? { ok: false, error: '页面还没加载完' } : { ok: true, results: [{ playerId: '222333444', usable: true }] }; } };
  const r2 = await resolvePlayerIdForGuild(page2, { guildId: 'g1' });
  assert.equal(r2.ok, true);
  assert.equal(r2.playerId, '222333444');
  assert.equal(n, 2);

  let m = 0;
  const page3 = { evaluate: async () => { m++; throw new Error('boom evaluate'); } };
  const r3 = await resolvePlayerIdForGuild(page3, { guildId: 'g1' });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'PLAYER_RESOLVE_FAILED');
  assert.equal(m, 3 - 2, 'evaluate 抛错只应调用 1 次');
  assert.ok(r3.message.startsWith('解析抓取角色失败：'));
});

test('v21119-13 源码断言：run-sync 已移除 detectPlayerId/DEFAULT_PLAYER_ID/121090931，接入 resolvePlayerIdForGuild 且 F06 参数未动', () => {
  assert.ok(runSyncSrc.includes('resolvePlayerIdForGuild(page'));
  assert.ok(runSyncSrc.includes('maskPlayerId(playerId)'));
  assert.ok(runSyncSrc.includes("process.env.PLAYER_ID"));
  for (const bad of ['DEFAULT_PLAYER_ID', 'detectPlayerId', '121090931']) {
    assert.ok(!runSyncSrc.includes(bad), 'run-sync.mjs 不应再含 ' + bad);
  }
  assert.ok(runSyncSrc.includes('retryDelayMs: 25000, totalTimeoutMs: 260000'));
});
