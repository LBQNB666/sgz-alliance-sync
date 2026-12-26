import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { executeBatch } from '../run-batch.mjs';

const BASE_URL = 'https://sgz-law-pages.pages.dev/api/alliance/snapshot';

function makeFetchImpl() {
  const calls = [];
  const impl = async (url, opts) => {
    let body = null;
    try { body = opts.body ? JSON.parse(opts.body) : null; } catch (e) {}
    calls.push({ url, method: opts.method, headers: opts.headers, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, storageState: { cookies: [], origins: [] } }),
    };
  };
  return { calls, impl };
}

function makeSpawnImpl(spied, exitCode, { writeFlag } = {}) {
  return function spawnImpl(execPath, args, opts) {
    const rec = { env: opts.env, args };
    spied.push(rec);
    if (writeFlag) fs.writeFileSync(opts.env.SYNC_FAILED_FLAG, '1');
    const handlers = {};
    const child = {
      stdout: { on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); } },
      stderr: { on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); } },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
      kill() {},
    };
    setImmediate(() => (handlers.close || []).forEach((fn) => fn(exitCode)));
    return child;
  };
}

function saveEnv() {
  return {
    B64: process.env.SNS_STORAGE_STATE_B64,
    raw: process.env.SNS_STORAGE_STATE,
    token: process.env.SYNC_UPLOAD_TOKEN,
    url: process.env.SNAPSHOT_UPLOAD_URL,
  };
}

function restoreEnv(s) {
  if (s.B64 == null) delete process.env.SNS_STORAGE_STATE_B64; else process.env.SNS_STORAGE_STATE_B64 = s.B64;
  if (s.raw == null) delete process.env.SNS_STORAGE_STATE; else process.env.SNS_STORAGE_STATE = s.raw;
  if (s.token == null) delete process.env.SYNC_UPLOAD_TOKEN; else process.env.SYNC_UPLOAD_TOKEN = s.token;
  if (s.url == null) delete process.env.SNAPSHOT_UPLOAD_URL; else process.env.SNAPSHOT_UPLOAD_URL = s.url;
}

function setBaseEnv() {
  process.env.SNS_STORAGE_STATE_B64 = 'main-secret-b64';
  process.env.SNS_STORAGE_STATE = 'main-raw-state';
  process.env.SYNC_UPLOAD_TOKEN = 'test-token';
  process.env.SNAPSHOT_UPLOAD_URL = BASE_URL;
}

test('非主盟：删除主盟存储态、传 --login-state、请求 /sync/agent-session，临时文件与 flag 已清理', async () => {
  const s = saveEnv();
  setBaseEnv();
  try {
    const spied = [];
    const fetch = makeFetchImpl();
    const targets = [{ workspaceId: 'ws_abc123', guildId: 'g1', circleId: 'c1', name: '盟1', reason: 'manual' }];
    const { results, exitCode } = await executeBatch(targets, { fetchImpl: fetch.impl, spawnImpl: makeSpawnImpl(spied, 0) });
    assert.equal(exitCode, 0);
    assert.equal(results[0].ok, true);
    assert.equal(spied.length, 1);
    const env = spied[0].env;
    assert.equal('SNS_STORAGE_STATE_B64' in env, false);
    assert.equal('SNS_STORAGE_STATE' in env, false);
    assert.equal(env.ALLIANCE_WORKSPACE_ID, 'ws_abc123');
    const li = spied[0].args.indexOf('--login-state');
    assert.ok(li >= 0, 'args 应包含 --login-state');
    const tmpFile = spied[0].args[li + 1];
    assert.ok(tmpFile && tmpFile.includes('sgz-login-'));
    assert.equal(fetch.calls[0].url, BASE_URL.replace(/\/snapshot\/?$/, '/sync/agent-session'));
    assert.equal(fetch.calls[0].body.workspaceId, 'ws_abc123');
    assert.equal(fs.existsSync(tmpFile), false);
    assert.equal(fs.existsSync(env.SYNC_FAILED_FLAG), false);
  } finally {
    restoreEnv(s);
  }
});

test('子进程退出 1 且无 flag → 补报 /sync/fail，body 带该 workspaceId', async () => {
  const s = saveEnv();
  setBaseEnv();
  try {
    const spied = [];
    const fetch = makeFetchImpl();
    const targets = [{ workspaceId: 'ws_flg002', guildId: 'g1', circleId: 'c1', name: '盟1', reason: 'manual' }];
    const { results, exitCode } = await executeBatch(targets, { fetchImpl: fetch.impl, spawnImpl: makeSpawnImpl(spied, 1) });
    assert.equal(exitCode, 1);
    assert.equal(results[0].ok, false);
    assert.equal(results[0].skippedErrorReport, false);
    const fail = fetch.calls.find((c) => c.url.endsWith('/sync/fail'));
    assert.ok(fail, '应补报 /sync/fail');
    assert.equal(fail.body.workspaceId, 'ws_flg002');
    assert.equal(fail.body.code, 'RUNNER_EXIT_1');
  } finally {
    restoreEnv(s);
  }
});

test('子进程已写 flag 后退出 1 → 不再重复补报 /sync/fail', async () => {
  const s = saveEnv();
  setBaseEnv();
  try {
    const spied = [];
    const fetch = makeFetchImpl();
    const targets = [{ workspaceId: 'ws_flg001', guildId: 'g1', circleId: 'c1', name: '盟1', reason: 'manual' }];
    const { results, exitCode } = await executeBatch(targets, { fetchImpl: fetch.impl, spawnImpl: makeSpawnImpl(spied, 1, { writeFlag: true }) });
    assert.equal(exitCode, 1);
    assert.equal(results[0].skippedErrorReport, true);
    assert.equal(fetch.calls.some((c) => c.url.endsWith('/sync/fail')), false);
  } finally {
    restoreEnv(s);
  }
});

test('主盟：不传 --login-state、保留 SNS_STORAGE_STATE_B64，补报 body 不含 workspaceId', async () => {
  const s = saveEnv();
  setBaseEnv();
  try {
    const spied = [];
    const fetch = makeFetchImpl();
    const targets = [{ workspaceId: '', guildId: '', circleId: '', name: '', reason: 'manual' }];
    const { results } = await executeBatch(targets, { fetchImpl: fetch.impl, spawnImpl: makeSpawnImpl(spied, 1) });
    const env = spied[0].env;
    assert.equal(spied[0].args.includes('--login-state'), false);
    assert.equal(env.SNS_STORAGE_STATE_B64, 'main-secret-b64');
    assert.equal('ALLIANCE_WORKSPACE_ID' in env, false);
    const fail = fetch.calls.find((c) => c.url.endsWith('/sync/fail'));
    assert.ok(fail, '主盟失败也应补报');
    assert.equal('workspaceId' in fail.body, false);
    assert.equal(results[0].workspaceId, '');
  } finally {
    restoreEnv(s);
  }
});

test("reason='test' 子进程 SYNC_PROBE_ONLY=1/SYNC_REASON=test；普通 target 为空串/manual", async () => {
  const s = saveEnv();
  setBaseEnv();
  try {
    const spied = [];
    const fetch = makeFetchImpl();
    const targets = [
      { workspaceId: 'ws_pp001', reason: 'test', guildId: 'g1', circleId: 'c1', name: '盟1' },
      { workspaceId: 'ws_pp002', reason: 'manual', guildId: 'g2', circleId: 'c2', name: '盟2' },
    ];
    await executeBatch(targets, { fetchImpl: fetch.impl, spawnImpl: makeSpawnImpl(spied, 0) });
    assert.equal(spied.length, 2);
    assert.equal(spied[0].env.SYNC_PROBE_ONLY, '1');
    assert.equal(spied[0].env.SYNC_REASON, 'test');
    assert.equal(spied[1].env.SYNC_PROBE_ONLY, '');
    assert.equal(spied[1].env.SYNC_REASON, 'manual');
  } finally {
    restoreEnv(s);
  }
});

test('第 1 个盟失败后第 2 个盟仍继续执行', async () => {
  const s = saveEnv();
  setBaseEnv();
  try {
    const spied = [];
    const fetch = makeFetchImpl();
    const targets = [
      { workspaceId: 'ws_cc001', reason: 'manual', guildId: 'g1', circleId: 'c1', name: '盟1' },
      { workspaceId: 'ws_cc002', reason: 'manual', guildId: 'g2', circleId: 'c2', name: '盟2' },
    ];
    const impl = function (execPath, args, opts) {
      const code = spied.length === 0 ? 1 : 0;
      return makeSpawnImpl(spied, code)(execPath, args, opts);
    };
    const { results, exitCode } = await executeBatch(targets, { fetchImpl: fetch.impl, spawnImpl: impl });
    assert.equal(spied.length, 2);
    assert.equal(results[0].ok, false);
    assert.equal(results[1].ok, true);
    assert.equal(exitCode, 1);
  } finally {
    restoreEnv(s);
  }
});

test('targets 为空/非法时构造单个主盟 target', async () => {
  const s = saveEnv();
  setBaseEnv();
  try {
    const spied = [];
    const fetch = makeFetchImpl();
    const { results } = await executeBatch(null, { fetchImpl: fetch.impl, spawnImpl: makeSpawnImpl(spied, 0) });
    assert.equal(results.length, 1);
    assert.equal(results[0].workspaceId, '');
  } finally {
    restoreEnv(s);
  }
});
