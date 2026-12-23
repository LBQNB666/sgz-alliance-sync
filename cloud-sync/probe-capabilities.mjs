/* 临时只读能力探针 v6：土地页 myAllianceInfo/getPlan 脱敏汇总（不打印姓名/ID/token/方案内容） */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile } from './browser.mjs';
import { DEFAULT_CIRCLE_ID } from './fast-fetch.js';

const CIRCLE = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const storageState = loadStorageStateFromEnvOrFile(null);
const browser = await launchBrowser({ headless: true });
let ctx, page;
let allianceInfo = null, planInfo = null;
try {
  ({ context: ctx, page } = await openCommunityPage({ browser, storageState, circleId: CIRCLE, timeoutMs: 60000 }));
  page.on('response', async (res) => {
    try {
      const u = res.url();
      if (/allianceCircle\/myAllianceInfo/.test(u) && !allianceInfo) {
        const j = await res.json().catch(() => null);
        const d = (j && j.data) || {};
        allianceInfo = {
          code: j && j.code, status: d.status != null ? typeof d.status : null,
          is_manager: d.is_manager === true ? true : d.is_manager === false ? false : typeof d.is_manager,
          can_grant_role: d.can_grant_role === true ? true : d.can_grant_role === false ? false : typeof d.can_grant_role,
          org_type: d.org_type == null ? null : String(d.org_type).slice(0, 20),
          clan_count: Array.isArray(d.clan_list) ? d.clan_list.length : null,
          clan0_keys: Array.isArray(d.clan_list) && d.clan_list[0] ? Object.keys(d.clan_list[0]).slice(0, 20) : null,
          member_count_type: typeof d.member_count,
          keys: Object.keys(d).slice(0, 25),
        };
      }
      if (/allianceLand\/getPlan/.test(u) && !planInfo) {
        const j = await res.json().catch(() => null);
        const d = (j && j.data) || {};
        planInfo = { code: j && j.code, keys: Object.keys(d), status: d.status, published: d.published, publishVersion: d.publishVersion, version: d.version, pendingVersion: d.pendingVersion, hasPlan: !!(d.plan || d.planId || d.chunks || d.regions), planKeys: d.plan ? Object.keys(d.plan) : null, chunkCount: Array.isArray(d.chunks) ? d.chunks.length : null };
      }
    } catch (e) {}
  });
  const base = 'https://sgzzlb-community.lingxigames.com/s3-yd-prod';
  await page.goto(`${base}#/s3-alliance-land-map?sns_guild_union_id=${CIRCLE}`, { waitUntil: 'commit', timeout: 30000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 10000));
  console.log('PROBE_RESULT ' + JSON.stringify({ allianceInfo, planInfo }));
} finally {
  await ctx?.close().catch(() => {});
  await browser?.close().catch(() => {});
}