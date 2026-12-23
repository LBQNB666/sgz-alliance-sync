/**
 * 云端抓取入口：GitHub Actions / 本地手动运行
 *
 * 必需环境变量：
 *   SNS_STORAGE_STATE_B64  Playwright storageState JSON 的 base64（由 login-save.mjs 生成）
 *   SNAPSHOT_UPLOAD_URL    快照回传地址，例如 https://sgz-law-pages.pages.dev/api/alliance/snapshot
 *   SYNC_UPLOAD_TOKEN      上传密钥（与 Worker 的 SYNC_UPLOAD_TOKEN 一致）
 *
 * 可选环境变量：
 *   ALLIANCE_GUILD_ID      默认 6b13710bafacf100e916bab1
 *   ALLIANCE_CIRCLE_ID     默认 6ab5c6f15980e94408073832
 *   PLAYER_ID              默认从 storageState 的 localStorage 自动识别，找不到用 121090931
 *   SYNC_REASON            manual / scheduled（仅日志）
 *   SYNC_OUT               把快照另存为本地 JSON（调试用）
 *
 * 用法：
 *   node cloud-sync/run-sync.mjs --login-state login-state.json --no-upload --out last-snapshot.json
 */
import fs from 'node:fs';
import {
  DEFAULT_CIRCLE_ID, DEFAULT_GUILD_ID, DEFAULT_PLAYER_ID,
  buildFastFetchJs, buildResolveGuildJs, mapMember, chinaTime, guildMemberCheck,
} from './fast-fetch.js';
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile, withTimeout } from './browser.mjs';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
}
const noUpload = process.argv.includes('--no-upload');
const headed = process.argv.includes('--headed');
const loginStateFile = argValue('--login-state');
const outFile = argValue('--out') || process.env.SYNC_OUT || '';

function detectPlayerId(storageState) {
  if (process.env.PLAYER_ID) return String(process.env.PLAYER_ID).trim();
  try {
    for (const o of storageState.origins || []) {
      for (const x of o.localStorage || []) {
        const m = /^(\d+)_latest_guild_id$/.exec(x.name || '');
        if (m) return m[1];
      }
    }
  } catch (e) {}
  return DEFAULT_PLAYER_ID;
}

function normalizeLoginState(raw) {
  if (loginStateFile) {
    if (!fs.existsSync(loginStateFile)) throw new Error('找不到登录态文件：' + loginStateFile);
    return loadStorageStateFromEnvOrFile(fs.readFileSync(loginStateFile, 'utf8'));
  }
  return loadStorageStateFromEnvOrFile(null);
}

async function failReport(message) {
  const uploadUrl = process.env.SNAPSHOT_UPLOAD_URL || '';
  const token = process.env.SYNC_UPLOAD_TOKEN || '';
  if (!uploadUrl || !token) return false;
  const failUrl = process.env.SNAPSHOT_FAIL_URL || uploadUrl.replace(/\/snapshot\/?$/, '/sync/fail');
  if (!failUrl || failUrl === uploadUrl) return false;
  try {
    const r = await fetch(failUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ error: String(message || '抓取失败').replace(/\s+/g, ' ').trim().slice(0, 280) }),
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch (e) { return false; }
}

async function main() {
  const guildId = (process.env.ALLIANCE_GUILD_ID || DEFAULT_GUILD_ID).trim();
  const circleId = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
  const storageState = normalizeLoginState();
  const playerId = detectPlayerId(storageState);
  console.log(`[sync] 开始抓取：guild=${guildId} circle=${circleId} player=${playerId} reason=${process.env.SYNC_REASON || 'manual'}`);
  const browser = await launchBrowser({ headless: !headed });
  let context, page;
  try {
    ({ context, page } = await openCommunityPage({ browser, storageState, circleId, timeoutMs: 60000 }));

    // 1) 读取同盟名
    let guildName = '', unionName = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await withTimeout(page.evaluate(buildResolveGuildJs(guildId, playerId)), 25000, '读取同盟名');
        if (r && r.ok && r.name) { guildName = r.name; unionName = r.unionName || ''; break; }
      } catch (e) {
        if (attempt === 2) console.warn('[sync] 读取同盟名失败，使用兜底名称：' + e.message);
      }
      if (attempt < 2) await new Promise(r => setTimeout(r, 1200));
    }
    if (!guildName) guildName = (process.env.ALLIANCE_NAME_FALLBACK || '未命名同盟').trim();

    // 2) 借用页面 fetcher 读取全量成员（含触发官方全圈刷新与等待）
    let data = null, lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await withTimeout(page.evaluate(buildFastFetchJs(guildId, playerId, circleId)), 150000, '读取官方成员数据');
        if (r && r.ok && Array.isArray(r.members)) { data = r; break; }
        lastErr = new Error((r && r.error) || '页面没有返回成员数据');
        if (r && r.pending) break; // 官方刷新未结束，不重复触发第二次
      } catch (e) {
        lastErr = e;
      }
      if (attempt < 2) await new Promise(r => setTimeout(r, 1500));
    }
    if (!data) throw lastErr || new Error('读取成员数据失败');

    // 3) 二次闸门：每条成员都必须属于目标主战盟
    const check = guildMemberCheck(data.members, guildId);
    if (!check.ok) throw new Error('成员归属校验失败：' + check.errs.join('；') + '（主战盟 ' + check.mine + ' 人）');
    const activeRaw = data.members.filter(m => !m.is_leave).length;
    if (activeRaw < 1) throw new Error('没有读到在盟成员');

    // 4) 映射为看板统一结构
    const ct = chinaTime(new Date());
    const syncedAt = ct.text;
    const members = data.members.map(m => mapMember(m, syncedAt, guildId, guildName));
    const active = members.filter(m => !m.isLeave).length;
    if (active !== activeRaw) throw new Error('成员状态统计不一致');
    const payload = {
      source: '官方社区网页版（云端自动抓取）',
      alliance: guildName,
      gameGuildId: guildId,
      unionName: unionName || '',
      circleId: data.circleId || circleId,
      fetchedAt: new Date().toISOString(),
      fetchedAtLocal: syncedAt,
      total: members.length,
      active,
      syncTriggered: !!data.syncTriggered,
      waitedOfficial: !!data.waitedOfficial,
      syncNote: data.syncNote || '',
      members,
    };
    if (outFile) {
      fs.writeFileSync(outFile, JSON.stringify(payload, null, 2), 'utf8');
      console.log('[sync] 已写入本地快照：' + outFile);
    }
    console.log(`[sync] 抓取成功：同盟=${guildName} 总成员=${members.length} 在盟=${active} 触发官方刷新=${payload.syncTriggered} 等待官方完成=${payload.waitedOfficial}${payload.syncNote ? ' 备注=' + payload.syncNote : ''}`);

    // 5) 回传云端
    if (!noUpload) {
      const uploadUrl = process.env.SNAPSHOT_UPLOAD_URL || '';
      const token = process.env.SYNC_UPLOAD_TOKEN || '';
      if (!uploadUrl || !token) throw new Error('缺少 SNAPSHOT_UPLOAD_URL 或 SYNC_UPLOAD_TOKEN，无法回传云端');
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch (e) {}
      if (!res.ok || !body || !body.ok) {
        throw new Error(`快照回传失败（HTTP ${res.status}）：${(body && body.message) || text.slice(0, 200)}`);
      }
      console.log(`[sync] 云端回传成功：快照编号=${body.item && body.item.id} 重复=${!!body.duplicate}`);
    }
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

main().catch(async (e) => {
  const msg = e && e.message ? e.message : String(e);
  console.error('[sync] 失败：' + msg);
  const reported = await failReport(msg);
  if (reported) {
    try { fs.writeFileSync(process.env.SYNC_FAILED_FLAG || '.sync-failed-reported', '1'); } catch (e2) {}
  }
  process.exit(1);
});