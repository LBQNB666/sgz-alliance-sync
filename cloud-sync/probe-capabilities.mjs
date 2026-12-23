/* 临时只读能力探针 v4：脱敏输出队伍字段样例与配置资源路径（不打印姓名/玩家ID/完整响应） */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile } from './browser.mjs';
import { DEFAULT_CIRCLE_ID } from './fast-fetch.js';

const CIRCLE = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const storageState = loadStorageStateFromEnvOrFile(null);
const browser = await launchBrowser({ headless: true });
let ctx, page;
const urls = new Set();
let teamSample = null;
let landSample = null;
try {
  ({ context: ctx, page } = await openCommunityPage({ browser, storageState, circleId: CIRCLE, timeoutMs: 60000 }));
  page.on('response', async (res) => {
    try {
      const u = res.url();
      if (/\.json|public_config|cfg-|hero-skin/i.test(u)) urls.add(new URL(u).pathname + (new URL(u).search || '').replace(/\?.*/, ''));
      if (/guildCombat\/guildMembersWithTeams/.test(u) && !teamSample) {
        const j = await res.json().catch(() => null);
        const d = j && j.data;
        if (d && Array.isArray(d.members) && d.members[0]) {
          const m = d.members[0];
          const t = (m.teams || [])[0] || null;
          teamSample = {
            topKeys: Object.keys(d), total: d.total, membersLen: d.members.length,
            snapshotDateType: typeof d.snapshotDate, snapshotDateLen: String(d.snapshotDate || '').length,
            memberKeys: Object.keys(m), menfaType: typeof m.menfa, positionType: typeof m.position, totalMedalType: typeof m.totalMedal,
            teamsLen: Array.isArray(m.teams) ? m.teams.length : null,
            teamKeys: t ? Object.keys(t) : null,
            team: t ? { heroKeyIdType: typeof t.heroKeyId, heroKey: typeof t.heroKey === 'string' ? t.heroKey : typeof t.heroKey, heroesLen: Array.isArray(t.heroes) ? t.heroes.length : null, heroes: (t.heroes || []).map(h => ({ keys: Object.keys(h), heroId: h.heroId, rawHeroId: h.rawHeroId, heroKey: h.heroKey || null, stage: h.stage, red_level: h.red_level })), stages: t.stages, stageBucket: t.stageBucket, tradeRatio: t.tradeRatio, tradeRatioType: typeof t.tradeRatio, totalMedal: t.totalMedal } : null,
          };
        }
      }
      if (/allianceLand\/getPlan/.test(u) && !landSample) {
        const j = await res.json().catch(() => null);
        const d = (j && j.data) || {};
        landSample = { keys: Object.keys(d), status: d.status, published: d.published, publishVersion: d.publishVersion, version: d.version, pendingVersion: d.pendingVersion, planKeys: d.plan ? Object.keys(d.plan) : null, chunkCount: Array.isArray(d.chunks) ? d.chunks.length : null };
      }
    } catch (e) {}
  });
  const base = 'https://sgzzlb-community.lingxigames.com/s3-yd-prod';
  await page.goto(`${base}#/s3-alliance-teams?sns_guild_union_id=${CIRCLE}`, { waitUntil: 'commit', timeout: 30000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 14000));
  await page.goto(`${base}#/s3-alliance-land-map?sns_guild_union_id=${CIRCLE}`, { waitUntil: 'commit', timeout: 30000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 9000));
  const storageKeys = await page.evaluate(() => {
    const out = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); out.push({ k: String(k).replace(/\d{5,}/g, '<num>').slice(0, 50), len: (localStorage.getItem(k) || '').length }); }
    return out.slice(0, 40);
  });
  console.log('PROBE_RESULT ' + JSON.stringify({ teamSample, landSample, storageKeys, urls: [...urls].slice(0, 30) }));
} finally {
  await ctx?.close().catch(() => {});
  await browser?.close().catch(() => {});
}