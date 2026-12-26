import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMatrix } from '../plan.mjs';

const defaults = { guildId: 'g-main', circleId: 'c-main', name: '主盟' };

function parsePayload(job) {
  return JSON.parse(job.payload);
}

test('空字符串 targets → 1 个主盟项，workspaceId 为空，payload 含默认 guildId/circleId/name', () => {
  const r = buildMatrix('', defaults, 'manual');
  assert.equal(r.jobs.length, 1);
  const items = parsePayload(r.jobs[0]);
  assert.equal(items.length, 1);
  assert.equal(items[0].workspaceId, '');
  assert.equal(items[0].guildId, 'g-main');
  assert.equal(items[0].circleId, 'c-main');
  assert.equal(items[0].name, '主盟');
  assert.equal(r.targetCount, 1);
});

test("'[]' / null / 缺省 targets 均回落单主盟项，reason 透传", () => {
  for (const raw of ['[]', null, undefined]) {
    const r = buildMatrix(raw, defaults, 'scheduled');
    assert.equal(r.jobs.length, 1);
    assert.equal(parsePayload(r.jobs[0])[0].workspaceId, '');
    assert.equal(r.jobs[0].reason, 'scheduled');
  }
});

test('3 个不同 accountGroup → 3 个 matrix 项（可并行）', () => {
  const targets = [
    { workspaceId: 'ws_abc01', accountGroup: 'acct-1', guildId: 'g1', circleId: 'c1', name: '盟1' },
    { workspaceId: 'ws_abc02', accountGroup: 'acct-2', guildId: 'g2', circleId: 'c2', name: '盟2' },
    { workspaceId: 'ws_abc03', accountGroup: 'acct-3', guildId: 'g3', circleId: 'c3', name: '盟3' },
  ];
  const r = buildMatrix(targets, defaults, 'manual');
  assert.equal(r.jobs.length, 3);
  assert.equal(r.targetCount, 3);
});

test('同一 accountGroup 3 个盟 → 1 个 matrix 项，payload 含 3 个 target 且按 priority 升序', () => {
  const targets = [
    { workspaceId: 'ws_bcd03', accountGroup: 'same', priority: 30, guildId: 'g3', circleId: 'c3', name: '盟3' },
    { workspaceId: 'ws_bcd01', accountGroup: 'same', priority: 10, guildId: 'g1', circleId: 'c1', name: '盟1' },
    { workspaceId: 'ws_bcd02', accountGroup: 'same', priority: 20, guildId: 'g2', circleId: 'c2', name: '盟2' },
  ];
  const r = buildMatrix(targets, defaults, 'manual');
  assert.equal(r.jobs.length, 1);
  const items = parsePayload(r.jobs[0]);
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => i.workspaceId), ['ws_bcd01', 'ws_bcd02', 'ws_bcd03']);
});

test('非法 workspaceId（引号/注入字符/非 ws_ 开头）被过滤且不抛异常', () => {
  const targets = [
    { workspaceId: 'ws_"onclick=alert(1)"', accountGroup: 'x', guildId: 'g' },
    { workspaceId: 'evil;rm -rf /', accountGroup: 'x', guildId: 'g' },
    { workspaceId: 'abc_ws_12345', accountGroup: 'x', guildId: 'g' },
    { workspaceId: 'ws_ok001', accountGroup: 'x', guildId: 'g' },
  ];
  const r = buildMatrix(JSON.stringify(targets), defaults, 'manual');
  assert.equal(r.jobs.length, 1);
  const items = parsePayload(r.jobs[0]);
  assert.equal(items.length, 1);
  assert.equal(items[0].workspaceId, 'ws_ok001');
  assert.equal(r.invalidSkipped.length, 3);
});

test('MAX_MATRIX_JOBS=90 上限生效：120 个独立账号只输出 90 组并记录截断', () => {
  const targets = [];
  for (let i = 0; i < 120; i++) {
    targets.push({ workspaceId: 'ws_' + String(i).padStart(6, '0'), accountGroup: 'acct-' + i, priority: i });
  }
  const r = buildMatrix(targets, defaults, 'manual');
  assert.equal(r.jobs.length, 90);
  assert.equal(r.truncatedGroups, 30);
  assert.equal(r.targetCount, 120);
});

test('无 accountGroup 的空间各自独立分组（solo）', () => {
  const targets = [
    { workspaceId: 'ws_ss001', guildId: 'g1', circleId: 'c1' },
    { workspaceId: 'ws_ss002', guildId: 'g2', circleId: 'c2' },
  ];
  const r = buildMatrix(targets, defaults, 'test');
  assert.equal(r.jobs.length, 2);
  assert.equal(r.jobs[0].reason, 'test');
});

test('reason 不在白名单归为 manual；test/scheduled 原样保留', () => {
  const targets = [
    { workspaceId: 'ws_rr001', reason: 'zoom', guildId: 'g' },
    { workspaceId: 'ws_rr002', reason: 'test', guildId: 'g' },
    { workspaceId: 'ws_rr003', reason: 'scheduled', guildId: 'g' },
  ];
  const r = buildMatrix(targets, defaults, 'manual');
  const flat = r.jobs.flatMap((j) => parsePayload(j));
  const m = Object.fromEntries(flat.map((i) => [i.workspaceId, i.reason]));
  assert.equal(m['ws_rr001'], 'manual');
  assert.equal(m['ws_rr002'], 'test');
  assert.equal(m['ws_rr003'], 'scheduled');
});

test('JSON 非法字符串回落单主盟项', () => {
  const r = buildMatrix('{not-json', defaults, 'manual');
  assert.equal(r.jobs.length, 1);
  assert.equal(parsePayload(r.jobs[0])[0].workspaceId, '');
});

test('guildId/circleId 去换行并截断 64 字符', () => {
  const long = 'x'.repeat(80);
  const targets = [{ workspaceId: 'ws_tt001', guildId: long + '\n', circleId: 'c\n1' }];
  const r = buildMatrix(targets, defaults, 'manual');
  const it = parsePayload(r.jobs[0])[0];
  assert.equal(it.guildId.length, 64);
  assert.equal(it.circleId, 'c1');
});

test('混合主盟空项与非主盟：主盟单独成项（payload 仅 1 项），非主盟单独成项', () => {
  const targets = [
    { workspaceId: '' },
    { workspaceId: 'ws_abcd1234', guildId: 'g', circleId: 'c', priority: 1 },
  ];
  const r = buildMatrix(targets, defaults, 'manual');
  assert.equal(r.jobs.length, 2);
  assert.equal(r.targetCount, 2);
  const mainItems = parsePayload(r.jobs[0]);
  assert.equal(mainItems.length, 1);
  assert.equal(mainItems[0].workspaceId, '');
  assert.equal(mainItems[0].guildId, 'g-main');
  assert.equal(mainItems[0].circleId, 'c-main');
  assert.equal(mainItems[0].name, '主盟');
  assert.equal(mainItems[0].reason, 'manual');
  const others = r.jobs.slice(1).flatMap(parsePayload);
  assert.deepEqual(others.map((i) => i.workspaceId), ['ws_abcd1234']);
  assert.equal(r.invalidSkipped.length, 0);
});

test('非空数组但仅含主盟空项 → 单个主盟项，不重复成项', () => {
  const r = buildMatrix([{ workspaceId: '' }, { workspaceId: '' }], defaults, 'test');
  assert.equal(r.jobs.length, 1);
  const items = parsePayload(r.jobs[0]);
  assert.equal(items.length, 1);
  assert.equal(items[0].workspaceId, '');
  assert.equal(r.jobs[0].reason, 'test');
  assert.equal(r.targetCount, 1);
});
