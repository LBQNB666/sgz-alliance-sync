/* 临时只读能力探针 v3：打开官方同盟队伍/土地路由，脱敏记录网络请求/响应结构（不打印任何姓名/ID/完整响应） */
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile } from './browser.mjs';
import { DEFAULT_CIRCLE_ID } from './fast-fetch.js';

const CIRCLE = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const storageState = loadStorageStateFromEnvOrFile(null);
const browser = await launchBrowser({ headless: true });
let ctx, page;
const captured = [];
const safeVal = (v) => {
  if (typeof v === 'string' && v.length > 24) return '<str:' + v.length + '>';
  if (typeof v === 'number' || typeof v === 'boolean' || v == null) return v;
  return typeof v;
};
const sanitizeData = (obj, depth = 0) => {
  if (!obj || typeof obj !== 'object') return safeVal(obj);
  if (depth > 1) return Array.isArray(obj) ? 'array[' + obj.length + ']' : 'obj{' + Object.keys(obj).slice(0, 12).join(',') + '}';
  const out = {};
  for (const k of Object.keys(obj).slice(0, 25)) {
    const v = obj[k];
    if (Array.isArray(v)) out[k] = 'array[' + v.length + ']' + (v[0] && typeof v[0] === 'object' ? ' keys=' + Object.keys(v[0]).slice(0, 20).join(',') : '');
    else if (v && typeof v === 'object') out[k] = sanitizeData(v, depth + 1);
    else out[k] = safeVal(v);
  }
  return out;
};
const interesting = (url) => /guildCombat|allianceCircle|allianceLand/.test(url);
try {
  ({ context: ctx, page } = await openCommunityPage({ browser, storageState, circleId: CIRCLE, timeoutMs: 60000 }));
  page.on('request', (req) => {
    try {
      const u = req.url();
      if (!interesting(u)) return;
      let data = null;
      try { data = JSON.parse(req.postData() || 'null'); } catch (e) { data = req.postData() ? '<non-json ' + req.postData().length + 'b>' : null; }
      captured.push({ dir: 'req', method: req.method(), path: new URL(u).pathname, data: sanitizeData(data) });
    } catch (e) {}
  });
  page.on('response', async (res) => {
    try {
      const u = res.url();
      if (!interesting(u)) return;
      const ct = res.headers()['content-type'] || '';
      const txt = await res.text().catch(() => '');
      let shape = null;
      try {
        const j = JSON.parse(txt);
        const top = j && typeof j === 'object' ? Object.keys(j).slice(0, 20) : [];
        const d = j && j.data && typeof j.data === 'object' ? j.data : null;
        shape = { topKeys: top, code: j.code, msgType: typeof j.msg, dataKeys: d ? Object.keys(d).slice(0, 25) : null, total: d && typeof d === 'object' ? (d.total != null ? d.total : null) : null, hasMembers: !!(d && Array.isArray(d.members)), membersLen: d && Array.isArray(d.members) ? d.members.length : null, member0Keys: d && Array.isArray(d.members) && d.members[0] ? Object.keys(d.members[0]).slice(0, 25) : null, team0Keys: d && Array.isArray(d.members) && d.members[0] && Array.isArray(d.members[0].teams) && d.members[0].teams[0] ? Object.keys(d.members[0].teams[0]).slice(0, 25) : null, hero0Keys: d && Array.isArray(d.members) && d.members[0] && Array.isArray(d.members[0].teams) && d.members[0].teams[0] && Array.isArray(d.members[0].teams[0].heroes) && d.members[0].teams[0].heroes[0] ? Object.keys(d.members[0].teams[0].heroes[0]).slice(0, 25) : null };
      } catch (e) { shape = { nonJson: true }; }
      captured.push({ dir: 'res', status: res.status(), path: new URL(u).pathname, ct: ct.slice(0, 40), bytes: txt.length, shape });
    } catch (e) {}
  });
  const base = 'https://sgzzlb-community.lingxigames.com/s3-yd-prod';
  const routes = [
    ['teams', `${base}#/s3-alliance-teams?sns_guild_union_id=${CIRCLE}`],
    ['land', `${base}#/s3-alliance-land-map?sns_guild_union_id=${CIRCLE}`],
  ];
  for (const [name, url] of routes) {
    captured.push({ dir: 'nav', route: name });
    try { await page.goto(url, { waitUntil: 'commit', timeout: 30000 }); } catch (e) { captured.push({ dir: 'navErr', route: name, msg: String(e && e.message || e).slice(0, 60) }); }
    await new Promise(r => setTimeout(r, 12000));
  }
  console.log('PROBE_RESULT ' + JSON.stringify(captured));
} finally {
  await ctx?.close().catch(() => {});
  await browser?.close().catch(() => {});
}