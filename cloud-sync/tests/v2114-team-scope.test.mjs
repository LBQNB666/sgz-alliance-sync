import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSyncScope, scopedExtraBody } from '../sync-scope.mjs';
import { createHeartbeat } from '../heartbeat.mjs';
import { executeBatch } from '../run-batch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('v2.11.4 R01 normalizeSyncScope 与 scopedExtraBody 纯函数边界：仅 teams 打标记，其他模式 body 不变', () => {
  assert.equal(normalizeSyncScope('teams'), 'teams');
  assert.equal(normalizeSyncScope(' TEAMS '), 'teams');
  assert.equal(normalizeSyncScope('members'), 'members');
  assert.equal(normalizeSyncScope('all'), 'all');
  assert.equal(normalizeSyncScope(''), 'all');
  assert.equal(normalizeSyncScope(undefined), 'all');
  assert.equal(normalizeSyncScope('weird'), 'all');
  assert.deepEqual(scopedExtraBody({ SYNC_SCOPE: 'teams' }), { scope: 'teams' });
  assert.deepEqual(scopedExtraBody({ SYNC_SCOPE: 'members' }), {});
  assert.deepEqual(scopedExtraBody({}), {});
});

test('v2.11.4 R02 createHeartbeat：teams 模式心跳带 scope:teams；members 模式不携带 scope 字段（兼容后端成员逻辑）', async () => {
  const sent = [];
  const fetchImpl = async (url, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true, status: 200, json: async () => ({}) }; };
  const envT = { SNAPSHOT_UPLOAD_URL: 'https://example.test/api/alliance/snapshot', SYNC_UPLOAD_TOKEN: 'tok-test-123456', SYNC_SCOPE: 'teams', ALLIANCE_WORKSPACE_ID: 'ws_test1' };
  const hbT = createHeartbeat({ env: envT, fetchImpl, noUpload: false });
  await hbT.start({ reason: 'manual' });
  await hbT.success({ teamsStatus: 'success' }, '队伍完成');
  await hbT.error(new Error('队伍异常'), {});
  assert.equal(sent.length, 3);
  for (const b of sent) assert.equal(b.scope, 'teams', 'teams 模式每次心跳都必须带 scope:teams');

  sent.length = 0;
  const envM = { ...envT, SYNC_SCOPE: 'members' };
  const hbM = createHeartbeat({ env: envM, fetchImpl, noUpload: false });
  await hbM.start({ reason: 'manual' });
  await hbM.success({}, '成员完成');
  assert.equal(sent.length, 2);
  for (const b of sent) assert.equal('scope' in b, false, 'members 模式心跳不得多出 scope 字段');
});

test('v2.11.4 R03 run-batch 补报 /sync/fail：teams 模式带 scope:teams；members 模式不带 scope（不污染成员失败状态）', async () => {
  const prevScope = process.env.SYNC_SCOPE;
  const prevTok = process.env.SYNC_UPLOAD_TOKEN;
  process.env.SYNC_UPLOAD_TOKEN = 'test_upload_token_v2114_self_contained';
  try {
    for (const [scopeVal, expectHas] of [['teams', true], ['members', false]]) {
      if (scopeVal == null) delete process.env.SYNC_SCOPE; else process.env.SYNC_SCOPE = scopeVal;
      const calls = [];
      const fetchImpl = async (url, opts) => {
        if (String(url).includes('/sync/fail')) { calls.push(opts && opts.body ? JSON.parse(opts.body) : null); return { ok: true, status: 200, json: async () => ({}) }; }
        return { ok: true, status: 200, json: async () => ({ ok: true, storageState: { origins: [{ origin: 'https://sgzzlb-community.lingxigames.com', localStorage: [] }] } }) };
      };
      // 用 EventEmitter 模拟子进程退出 1（不写 flag）触发 run-batch 补报 /sync/fail
      const { EventEmitter } = await import('node:events');
      const { PassThrough } = await import('node:stream');
      const makeSpawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough();
        child.kill = () => {};
        setTimeout(() => { child.emit('close', 1); }, 5);
        return child;
      };
      // 临时目录隔离 flag 文件
      const os = await import('node:os');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2114-rb-'));
      try {
        await executeBatch([{ workspaceId: 'ws_fail_test', guildId: 'g1', circleId: 'c1', reason: 'manual' }], {
          spawnImpl: makeSpawn, fetchImpl, tmpdir: tmp,
        });
        assert.equal(calls.length, 1, scopeVal + ' 模式下退出 1 且无 flag 应恰好补报 1 次 /sync/fail');
        if (expectHas) assert.equal(calls[0].scope, 'teams', 'teams 模式补报 body 必须带 scope:teams');
        else assert.equal('scope' in calls[0], false, 'members 模式补报 body 不得多出 scope 字段');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevScope === undefined) delete process.env.SYNC_SCOPE; else process.env.SYNC_SCOPE = prevScope;
    if (prevTok === undefined) delete process.env.SYNC_UPLOAD_TOKEN; else process.env.SYNC_UPLOAD_TOKEN = prevTok;
  }
});

test('v2.11.4 R04 workflow YAML 与 run-sync.mjs 静态契约：scope input 默认 members、SYNC_SCOPE env 注入、纯队伍直通分支', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'alliance-sync.yml'), 'utf8');
  assert.ok(yml.includes('scope:\n        description: sync scope (all, members, teams); default members'));
  assert.ok(yml.includes('default: "members"'));
  assert.ok(yml.includes("SYNC_SCOPE: ${{ inputs.scope || 'members' }}"));

  const rs = fs.readFileSync(path.join(__dirname, '..', 'run-sync.mjs'), 'utf8');
  assert.ok(rs.includes("if (syncScope === 'teams' && String(process.env.SYNC_PROBE_ONLY || '') !== '1')"), '含纯队伍直通分支');
  assert.ok(rs.includes("if (teamsUrl && token && syncScope !== 'members')"), '成员模式跳过队伍段');
  assert.ok(rs.includes('...scopedExtraBody(process.env)'), 'failReport 带 teams scope 标记');
  assert.ok(rs.includes('async function runTeamsOnlyStep('), '队伍步骤复用函数存在');
});


