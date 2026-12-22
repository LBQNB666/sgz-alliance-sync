/**
 * 本地扫码登录并导出官方社区登录态（只需偶尔执行一次）
 *
 * 用法：
 *   node cloud-sync/login-save.mjs --out login-state.json
 * 打开窗口后扫码登录，页面出现「主战盟」成员列表后脚本会自动保存 storageState。
 */
import fs from 'node:fs';
import { launchBrowser, openCommunityPage } from './browser.mjs';
import { DEFAULT_CIRCLE_ID } from './fast-fetch.js';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
}
const outFile = argValue('--out') || 'login-state.json';
const circleId = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const timeoutMs = Math.max(60, Number(argValue('--timeout') || 600)) * 1000;

async function main() {
  console.log('[login] 正在打开官方社区页面，请在弹出的浏览器窗口里扫码登录……');
  const browser = await launchBrowser({ headless: false });
  try {
    // 先用空登录态打开，让用户登录
    const { context, page } = await openCommunityPage({
      browser,
      storageState: { cookies: [], origins: [] },
      circleId,
      timeoutMs,
      allowLogin: true,
    });
    const state = await context.storageState();
    const origin = state.origins.find(o => o.origin === 'https://sgzzlb-community.lingxigames.com');
    const names = origin ? origin.localStorage.map(x => x.name) : [];
    if (!names.includes('sns_token') || !names.includes('sns_key')) {
      throw new Error('登录态里仍然没有 sns_token / sns_key，请确认已完整登录社区账号');
    }
    fs.writeFileSync(outFile, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    console.log(`[login] 已保存登录态：${outFile}`);
    console.log('[login] 请把它转成 base64 后填入 GitHub 仓库 Secret：SNS_STORAGE_STATE_B64');
    console.log('[login] Windows PowerShell： [Convert]::ToBase64String([IO.File]::ReadAllBytes("' + outFile + '"))');
    console.log('[login] Linux/macOS：        base64 -w0 ' + outFile);
    await context.close().catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((e) => {
  console.error('[login] 失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});