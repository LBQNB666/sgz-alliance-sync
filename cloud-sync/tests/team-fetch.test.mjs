import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTeamsData, normalizeTeam, normalizeTeamMember, teamBucketOf,
  normalizeTradeRatio, fetchTeamsFromOfficial,
} from '../team-fetch.js';

function rawMember(i, opts = {}) {
  return {
    playerId: 'p' + i,
    nickname: '成员' + i,
    avatar: 'https://example.invalid/long-avatar-url-' + i,
    position: '成员',
    menfa: opts.menfa || '一团',
    clanId: 'c1',
    totalMedal: 10000 - i,
    teams: [
      {
        heroKeyId: 'k1', heroKey: '周瑜,陆逊,吕蒙',
        heroes: [{ heroId: 10016, rawHeroId: 1, spine: 'a', spineShowId: 1 }, { heroId: 10018 }, { heroId: 10023 }],
        totalMedal: 9000, tradeRatio: '<0.3', stages: [5, 5, 5], stageBucket: 'high', extra: 'drop',
      },
      {
        heroKeyId: 'k2', heroKey: '关羽,张飞,赵云',
        heroes: [{ heroId: 1 }, { heroId: 2 }, { heroId: 3 }],
        totalMedal: 8000, tradeRatio: 0, stages: [2, 2, 2], stageBucket: 'mid',
      },
      {
        heroKeyId: 'k3', heroKey: 'A,B,C',
        heroes: [{ heroId: 4 }, { heroId: 5 }, { heroId: 6 }],
        totalMedal: 7000, tradeRatio: null, stages: [0, 0, 1], stageBucket: 'low',
      },
    ],
  };
}

test('队伍红度：3 武将合计与档案边界 0-5/6-10/11-15；heroKey 名字拆分；tradeRatio 保留官方字符串/0/null', () => {
  const t = normalizeTeam(rawMember(1).teams[0]);
  assert.deepEqual(t.heroes.map(h => h.name), ['周瑜', '陆逊', '吕蒙']);
  assert.equal(t.red, 15);
  assert.equal(t.bucket, 'high');
  assert.equal(t.tradeRatio, '<0.3');
  assert.equal(t.stageBucket, 'high');
  assert.equal(t.extra, undefined);
  assert.equal(teamBucketOf(0), 'low');
  assert.equal(teamBucketOf(5), 'low');
  assert.equal(teamBucketOf(6), 'mid');
  assert.equal(teamBucketOf(10), 'mid');
  assert.equal(teamBucketOf(11), 'high');
  assert.equal(teamBucketOf(15), 'high');
  assert.equal(normalizeTradeRatio(0), 0);
  assert.equal(normalizeTradeRatio(null), null);
  assert.equal(normalizeTradeRatio(''), null);
  assert.equal(normalizeTradeRatio('0.55'), 0.55);
  assert.equal(normalizeTradeRatio('<0.3'), '<0.3');
  // 兼容 hero.red_level 替代 stages
  const alt = normalizeTeam({ heroKey: '甲,乙,丙', heroes: [{ heroId: 1, red_level: 4 }, { heroId: 2, red_level: 2 }, { heroId: 3, red_level: 1 }], totalMedal: 1 });
  assert.equal(alt.red, 7);
  assert.equal(alt.bucket, 'mid');
});

test('归一化：去重成员、最多 5 队、限长、剔除 avatar/重复字段、体积可控', () => {
  const raw = {
    serverId: 123, dramaId: 'd1', dramaName: '剧本', guildName: '盟', snapshotDate: '20261223', total: 3,
    members: [rawMember(1), rawMember(1), rawMember(2, { menfa: '二团' + 'x'.repeat(80) })],
  };
  raw.members[0].teams = Array.from({ length: 8 }, (_, i) => raw.members[0].teams[0]);
  const out = normalizeTeamsData(raw, { gameGuildId: 'guild01', fetchedAt: '2026-12-23T15:00:00.000Z', fetchedAtLocal: '2026-12-23 23:00:00' });
  assert.equal(out.members.length, 2);
  assert.equal(out.members[0].teams.length, 5);
  assert.equal(out.members[0].avatar, undefined);
  assert.equal(out.members[0].clanId, undefined);
  assert.equal(out.members[0].teams[0].extra, undefined);
  assert.equal(out.members[1].menfa.length, 40);
  assert.equal(out.total, 3);
  assert.ok(JSON.stringify(out).length < 500 * 1024);
});

function fakePage(handler) {
  const handlers = {};
  const calls = [];
  return {
    calls,
    on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
    off(ev, fn) { handlers[ev] = (handlers[ev] || []).filter(x => x !== fn); },
    async goto() {
      const req = {
        url: () => 'https://sgzzlb-community.lingxigames.com/web/s3/guildCombat/guildMembersWithTeams',
        method: () => 'POST',
        headers: () => ({ 'content-type': 'application/json', 'moment-token': 'secret', 'product-code': 'p', 'content-length': '999', host: 'x' }),
        postData: () => JSON.stringify({ pageNum: 1, pageSize: 10, clientUser: 'u', clientDevice: 'd', clientGameInfo: {}, server: 1 }),
      };
      for (const fn of handlers.request || []) fn(req);
      return { status: () => 200 };
    },
    async evaluate(fn, arg) {
      calls.push(arg);
      return handler(arg);
    },
  };
}

test('分页抓取：复用官方请求头/模板、强制 pageSize=200/sort=totalMedal/desc，拉全量 total，不打印敏感值', async () => {
  const page = fakePage((arg) => {
    assert.equal(arg.body.pageSize, 200);
    assert.equal(arg.body.sort, 'totalMedal');
    assert.equal(arg.body.sortOrder, 'desc');
    assert.equal(arg.headers['content-length'], undefined);
    assert.equal(arg.headers['moment-token'], 'secret');
    const pn = arg.body.pageNum;
    const total = 230;
    const start = (pn - 1) * 200;
    const n = Math.max(0, Math.min(200, total - start));
    const members = Array.from({ length: n }, (_, i) => rawMember(start + i));
    return { httpStatus: 200, code: 'SUCCESS', success: true, data: { total, members, snapshotDate: '20261223', serverId: 1, dramaId: 'd', dramaName: 'n', guildName: 'g' } };
  });
  const res = await fetchTeamsFromOfficial(page, {
    circleId: 'circle01', pageSize: 200,
    fetchedAt: '2026-12-23T15:00:00.000Z', fetchedAtLocal: '2026-12-23 23:00:00', gameGuildId: 'guild01',
  });
  assert.equal(res.status, 'success');
  assert.equal(res.total, 230);
  assert.equal(res.members.length, 230);
  assert.equal(res.pages, 2);
  assert.equal(page.calls.length, 2);
  assert.equal(page.calls[1].body.pageNum, 2);
  assert.equal(res.payload.gameGuildId, 'guild01');
});

test('无权限：业务码 NO_ACCESS 或 HTTP 403 返回 no_access 状态而不是抛错', async () => {
  for (const r of [{ httpStatus: 200, code: 'NO_ACCESS', success: false, data: null }, { httpStatus: 403, code: 'FORBIDDEN', success: false, data: null }]) {
    const page = fakePage(() => r);
    const res = await fetchTeamsFromOfficial(page, { circleId: 'c', maxPages: 1 });
    assert.equal(res.status, 'no_access');
    assert.equal(res.members.length, 0);
  }
});