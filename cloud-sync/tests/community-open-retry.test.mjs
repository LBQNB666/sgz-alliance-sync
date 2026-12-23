import test from 'node:test';
import assert from 'node:assert/strict';
import { openCommunityPage, AuthExpiredError } from '../browser.mjs';

function makeHarness(specs) {
  const calls = { contexts: 0, closed: 0 };
  const logs = [];
  const log = { log: (...a) => logs.push(['log', a.join(' ')]), warn: (...a) => logs.push(['warn', a.join(' ')]) };
  const browser = {
    async newContext() {
      const idx = calls.contexts++;
      const spec = specs[idx] || specs[specs.length - 1] || {};
      const handlers = {};
      let contextClosed = false;
      const page = {
        on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
        async goto(url, opts) {
          if (spec.emit401) {
            for (const fn of handlers.response || []) fn({ status: () => 401, url: () => 'https://sgzzlb-community.lingxigames.com/api/user/get_my_info' });
          }
          if (spec.gotoError) {
            const e = new Error(spec.gotoError);
            e.name = 'TimeoutError';
            throw e;
          }
          if (spec.release401) {
            for (const fn of handlers.response || []) fn({ status: () => 401, url: () => 'https://sgzzlb-community.lingxigames.com/api/user/get_my_info' });
          }
          return { status: () => 200 };
        },
        async evaluate(script) {
          const s = String(script);
          if (s.includes('readyState')) return !!spec.ready;
          if (s.includes('originLoaded')) infoEvalCount++;
          if (s.includes('originLoaded')) return {
            title: '社区', url: 'https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-union-member',
            body: spec.body || '', tokenLen: spec.tokenLen == null ? 12 : spec.tokenLen,
            originLoaded: spec.originLoaded !== false,
          };
          return true;
        },
      };
      const context = {
        async newPage() { return page; },
        async close() { if (!contextClosed) { contextClosed = true; calls.closed++; } },
      };
      return context;
    },
  };
  let infoEvalCount = 0;
  return { browser, calls, logs, log, get infoEvalCount() { return infoEvalCount; } };
}

const baseArgs = { storageState: { cookies: [], origins: [] }, circleId: 'circle-test', navTimeoutMs: 1200, timeoutMs: 80, retryDelayMs: 5, totalTimeoutMs: 5000, pollIntervalMs: 10 };

test('openCommunityPage：首次导航超时、第二次成功（重建 context，日志记录第几次/耗时/原始错误）', async () => {
  const h = makeHarness([{ gotoError: 'page.goto: Timeout 45000ms exceeded.' }, { ready: true }]);
  const res = await openCommunityPage({ ...baseArgs, browser: h.browser, log: h.log });
  assert.ok(res.page, '应返回成功页面');
  assert.equal(h.calls.contexts, 2, '应创建两次 context');
  assert.equal(h.calls.closed, 1, '失败的 context 应关闭');
  assert.ok(h.logs.some(([lvl, s]) => lvl === 'warn' && /第 1\/3 次.*失败.*耗时 \d+ms.*Timeout/.test(s)), '失败日志应含次数/耗时/原始错误');
  assert.ok(h.logs.some(([lvl, s]) => lvl === 'log' && /第 2\/3 次打开社区页面/.test(s)), '应记录第二次尝试');
  await res.context.close();
});

test('openCommunityPage：持续导航超时时重试 3 次后失败，报错含尝试次数/每次耗时/原始错误且 ≤280 字', async () => {
  const h = makeHarness([{ gotoError: 'page.goto: Timeout 45000ms exceeded. navigating to "https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-union-member?sns_guild_union_id=6ab5c6f15980e94408073832", waiting until "commit"' }]);
  let err = null;
  try {
    await openCommunityPage({ ...baseArgs, maxAttempts: 3, browser: h.browser, log: h.log });
  } catch (e) { err = e; }
  assert.ok(err, '应抛错');
  assert.equal(h.calls.contexts, 3, '应尝试 3 次');
  assert.equal(h.calls.closed, 3, '每次失败 context 都应关闭');
  assert.match(err.message, /已尝试 3 次/);
  assert.match(err.message, /#1\(\d+ms\) 导航失败/);
  assert.match(err.message, /#2\(\d+ms\) 导航失败/);
  assert.match(err.message, /#3\(\d+ms\) 导航失败/);
  assert.match(err.message, /Timeout 45000ms exceeded/);
  assert.ok(err.message.length <= 280, '报错长度应 ≤280，实际 ' + err.message.length);
  assert.equal(h.logs.filter(([lvl, s]) => lvl === 'warn' && /次打开社区页面失败/.test(s)).length, 3);
});

test('openCommunityPage：首次 commit 成功但页面未就绪（READY 超时）→ 第二次成功', async () => {
  const h = makeHarness([
    { ready: false, tokenLen: 12, originLoaded: true, body: '空白页' },
    { ready: true },
  ]);
  const res = await openCommunityPage({ ...baseArgs, browser: h.browser, log: h.log });
  assert.ok(res.page);
  assert.equal(h.calls.contexts, 2);
  assert.equal(h.calls.closed, 1);
  assert.ok(h.logs.some(([lvl, s]) => lvl === 'warn' && /页面未就绪/.test(s)));
  await res.context.close();
});

test('openCommunityPage：遇到 401 登录失效立即抛 AuthExpiredError，不重试、不吞掉', async () => {
  const h = makeHarness([{ emit401: true, ready: false, tokenLen: 0, originLoaded: true }]);
  let err = null;
  try {
    await openCommunityPage({ ...baseArgs, browser: h.browser, log: h.log });
  } catch (e) { err = e; }
  assert.ok(err instanceof AuthExpiredError, '应抛 AuthExpiredError');
  assert.equal(err.code, 'SNS_AUTH_EXPIRED');
  assert.equal(h.calls.contexts, 1, '登录失效不应重试');
  assert.equal(h.calls.closed, 1);
});