/**
 * 临时只读验收（v2.5.0）：用真实登录态抓取官方同盟队伍，只输出脱敏聚合指标用于与云端入库数据核对。
 * 不输出昵称 / playerId / 响应正文 / token；运行后由发布流程删除本文件。
 */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile, withTimeout } from './browser.mjs';
import { fetchTeamsFromOfficial } from './team-fetch.js';
import { DEFAULT_CIRCLE_ID, DEFAULT_GUILD_ID } from './fast-fetch.js';

function bucketOf(red) { return red >= 11 ? 'high' : (red >= 6 ? 'mid' : 'low'); }
function mainTeam(m) {
  const teams = Array.isArray(m.teams) ? m.teams.slice() : [];
  if (!teams.length) return null;
  let best = null;
  for (const t of teams) {
    if (!best || (Number(t.totalMedal) || 0) > (Number(best.totalMedal) || 0)) best = t;
  }
  return best;
}
function summarize(data) {
  const members = Array.isArray(data.members) ? data.members : [];
  const sorted = members.slice().sort((a, b) => (Number(b.totalMedal) || 0) - (Number(a.totalMedal) || 0));
  let sumMedal = 0, sumMainRed = 0, high = 0, mid = 0, low = 0, teamCount = 0, fullRed = 0;
  const ranks = {};
  const samples = new Set([0, 9, 49, 99, 199, sorted.length - 1]);
  sorted.forEach((m, i) => {
    sumMedal += Number(m.totalMedal) || 0;
    const mt = mainTeam(m);
    const mr = mt ? (Number(mt.red) || 0) : 0;
    sumMainRed += mr;
    const b = bucketOf(mr); if (b === 'high') high++; else if (b === 'mid') mid++; else low++;
    (m.teams || []).forEach(t => { teamCount++; if ((Number(t.red) || 0) === 15) fullRed++; });
    if (samples.has(i)) ranks['rank_' + (i + 1)] = { totalMedal: Number(m.totalMedal) || 0, mainRed: mr, mainBucket: b, teamCount: (m.teams || []).length };
  });
  return {
    officialTotal: data.total, members: members.length, sumMedal, sumMainRed,
    mainBuckets: { high, mid, low }, avgMainRed: members.length ? Number((sumMainRed / members.length).toFixed(2)) : null,
    teamCount, fullRedTeams: fullRed, fullRedPct: teamCount ? Number(((fullRed / teamCount) * 100).toFixed(1)) : 0,
    samples: ranks,
  };
}
async function main() {
  const guildId = (process.env.ALLIANCE_GUILD_ID || DEFAULT_GUILD_ID).trim();
  const circleId = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
  const storageState = loadStorageStateFromEnvOrFile(null);
  const browser = await launchBrowser({ headless: true });
  try {
    const { page } = await openCommunityPage({ browser, storageState, circleId, timeoutMs: 60000 });
    const res = await withTimeout(fetchTeamsFromOfficial(page, { circleId, timeoutMs: 90000, gameGuildId: guildId }), 120000, '抓取官方队伍');
    const out = { status: res.status, total: res.total, pages: res.pages, pageSize: res.pageSize, ...summarize(res) };
    console.log('VERIFY_SANITIZED ' + JSON.stringify(out));
  } finally { await browser.close(); }
}
main().catch((e) => { console.error('VERIFY_FAILED ' + String((e && e.message) || e).slice(0, 200)); process.exit(1); });