/* 临时只读能力探针 v5：复用官方页面请求头测试 pageSize 上限；脱敏输出（不打印任何姓名/玩家ID/token） */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile } from './browser.mjs';
import { DEFAULT_CIRCLE_ID } from './fast-fetch.js';

const CIRCLE = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const storageState = loadStorageStateFromEnvOrFile(null);
const browser = await launchBrowser({ headless: true });
let ctx, page;
let cap = null;
let allianceInfo = null;
try {
  ({ context: ctx, page } = await openCommunityPage({ browser, storageState, circleId: CIRCLE, timeoutMs: 60000 }));
  page.on('request', (req) => {
    try {
      if (/guildMembersWithTeams/.test(req.url()) && !cap && req.method() === 'POST') {
        cap = { url: req.url(), headers: req.headers(), postData: req.postData() || '' };
      }
    } catch (e) {}
  });
  page.on('response', async (res) => {
    try {
      if (/allianceCircle\/myAllianceInfo/.test(res.url()) && !allianceInfo) {
        const j = await res.json().catch(() => null);
        const d = (j && j.data) || {};
        allianceInfo = { code: j && j.code, is_manager: d.is_manager === true ? true : d.is_manager === false ? false : typeof d.is_manager, can_grant_role: d.can_grant_role === true ? true : d.can_grant_role === false ? false : typeof d.can_grant_role, org_type: d.org_type == null ? null : String(d.org_type).slice(0, 20), clan_count: Array.isArray(d.clan_list) ? d.clan_list.length : null, clan0_keys: Array.isArray(d.clan_list) && d.clan_list[0] ? Object.keys(d.clan_list[0]).slice(0, 20) : null, member_count_type: typeof d.member_count, status_type: typeof d.status };
      }
    } catch (e) {}
  });
  const base = 'https://sgzzlb-community.lingxigames.com/s3-yd-prod';
  await page.goto(`${base}#/s3-alliance-teams?sns_guild_union_id=${CIRCLE}`, { waitUntil: 'commit', timeout: 30000 }).catch(() => {});
  for (let i = 0; i < 30 && !cap; i++) await new Promise(r => setTimeout(r, 500));
  const headerKeys = cap ? Object.keys(cap.headers) : [];
  let pageTests = [];
  if (cap) {
    const body0 = JSON.parse(cap.postData);
    const headers = {};
    for (const [k, v] of Object.entries(cap.headers)) {
      if (/^(content-length|host|connection|accept-encoding)$/i.test(k)) continue;
      headers[k] = v;
    }
    pageTests = await page.evaluate(async ({ url, headers, body0 }) => {
      const out = [];
      const set = (b, ps, pn) => { const x = JSON.parse(JSON.stringify(b)); x.pageSize = ps; x.pageNum = pn; return x; };
      for (const ps of [10, 20, 50, 100, 200]) {
        try {
          const r = await fetch(url, { method: 'POST', headers, credentials: 'include', body: JSON.stringify(set(body0, ps, 1)) });
          const j = await r.json().catch(() => null);
          const d = (j && j.data) || {};
          out.push({ pageSize: ps, status: r.status, code: j && j.code, success: j && j.success, membersLen: Array.isArray(d.members) ? d.members.length : null, total: d.total != null ? d.total : null });
        } catch (e) { out.push({ pageSize: ps, error: String(e && e.message || e).slice(0, 50) }); }
      }
      return out;
    }, { url: cap.url, headers, body0 });
  }
  console.log('PROBE_RESULT ' + JSON.stringify({ headerKeys: headerKeys.filter(k => !/cookie|authorization/i.test(k)), hasCap: !!cap, pageTests, allianceInfo }));
} finally {
  await ctx?.close().catch(() => {});
  await browser?.close().catch(() => {});
}