/**
 * 本地登录官方社区并导出登录态（只需偶尔执行一次）
 *
 * 用法：
 *   node cloud-sync/login-save.mjs --out login-state.json
 * 打开浏览器窗口后，在「灵犀账号登录」页面用手机号 + 短信验证码或密码登录，
 * 登录成功并跳回社区、能正常读取主战盟成员列表后，脚本会自动保存 storageState。
 * 直接关闭浏览器窗口也会安全退出，不会残留等待中的进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, openCommunityPage, LOGIN_URL, COMMUNITY_ORIGIN, communityLoginCallbackUrl, extractOAuthCode } from './browser.mjs';
import { DEFAULT_CIRCLE_ID } from './fast-fetch.js';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
}
const outFile = argValue('--out') || 'login-state.json';
const circleId = (process.env.ALLIANCE_CIRCLE_ID || DEFAULT_CIRCLE_ID).trim();
const timeoutMs = Math.max(60, Number(argValue('--timeout') || 600)) * 1000;
const phone = (argValue('--phone') || process.env.LOGIN_PHONE || '').replace(/\D/g, '');
const codeFile = argValue('--code-file') || path.join(process.cwd(), 'sms-code.txt');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readCommunityTokens(state) {
  const origin = state && Array.isArray(state.origins)
    ? state.origins.find((o) => o && o.origin === COMMUNITY_ORIGIN)
    : null;
  const list = origin && Array.isArray(origin.localStorage) ? origin.localStorage : [];
  const get = (name) => (list.find((x) => x && x.name === name)?.value || '');
  return { token: get('sns_token'), key: get('sns_key') };
}

async function main() {
  try { if (phone && fs.existsSync(codeFile)) fs.unlinkSync(codeFile); } catch (e) {}
  console.log('[login] 正在打开灵犀账号登录页面，请在弹出的浏览器窗口里登录（手机号+验证码 或 密码）……');
  const browser = await launchBrowser({ headless: false });
  let closed = false;
  browser.on('disconnected', () => { closed = true; });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
    });
    // 在每个页面注入“取消登录”提示：按 Esc 或点击右上角提示即可安全退出并关闭浏览器
    // 注意：必须在 newPage 之前注册，保证首个打开的登录页也能生效
    await context.addInitScript(() => {
      if (window.__sgzCancelLoginInit) return;
      window.__sgzCancelLoginInit = true;
      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') document.title = '__SGZ_CANCEL_LOGIN__';
      });
      const addTip = () => {
        if (!document.body || document.getElementById('sgz-login-cancel-tip')) return;
        const tip = document.createElement('div');
        tip.id = 'sgz-login-cancel-tip';
        tip.textContent = '取消登录（按 Esc 或点这里）';
        tip.style.cssText = 'position:fixed;top:8px;right:8px;z-index:2147483647;background:rgba(20,20,20,.82);color:#fff;padding:6px 10px;border-radius:6px;font:12px/1.5 sans-serif;cursor:pointer;user-select:none;';
        tip.addEventListener('click', () => { document.title = '__SGZ_CANCEL_LOGIN__'; });
        document.body.appendChild(tip);
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addTip); else addTip();
    });
    const page = await context.newPage();
    let exchangeError = '';
    let oauthCode = '';
    const captureCode = (u) => {
      const c = extractOAuthCode(u);
      if (c && !oauthCode) oauthCode = c;
    };
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) captureCode(f.url()); });
    page.on('request', (req) => { if (req.isNavigationRequest()) captureCode(req.url()); });
    page.on('response', async (res) => {
      try {
        if (!/\/wx\/login_and_bind_lingxi_account/.test(res.url())) return;
        const data = await res.json().catch(() => null);
        if (data && data.code !== undefined && Number(data.code) !== 0) {
          exchangeError = (data.error && data.error.message) || data.message || `登录码交换失败（${data.code}）`;
        }
      } catch (e) {}
    });
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    console.log('[login] 登录页已打开。登录成功后会自动继续；不想登录时按 Esc 或点页面右上角「取消登录」，也可直接关闭标签页。');
    if (phone) {
      const phoneInput = page.locator('input[placeholder="手机号码"]').first();
      await phoneInput.waitFor({ state: 'visible', timeout: 30000 });
      await phoneInput.fill(phone);
      console.log('[login] 已填入手机号：' + phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'));
      await page.getByText('获取验证码', { exact: true }).first().click({ force: true }).catch(async () => {
        await page.getByText('获取验证码', { exact: false }).first().click();
      });
      await sleep(1200);
      let tipText = '';
      try { tipText = (await page.evaluate(() => (document.body.innerText || '').slice(0, 600))).replace(/\n/g, ' | '); } catch (e) {}
      console.log('[login] 已点击「获取验证码」。如窗口出现拼图/滑块验证，请在窗口中拖动完成；收到短信验证码后发给助手。');
      if (/拼图|滑块|拖动|安全验证/.test(tipText)) console.log('[login] 页面提示需要完成安全验证，请在窗口中操作。');
      console.log('[login] 手机号已提交，等待短信验证码……');
    }

    const deadline = Date.now() + timeoutMs;
    let state = null;
    let cancelled = false;
    let callbackOpened = false;
    let codeSubmitted = false;
    while (Date.now() < deadline) {
      if (closed) { cancelled = true; break; }
      if (page.isClosed()) { cancelled = true; break; }
      if (exchangeError) throw new Error(`官方社区登录失败：${exchangeError}`);
      try {
        if ((await page.title().catch(() => '')) === '__SGZ_CANCEL_LOGIN__') { cancelled = true; break; }
        const cur = await context.storageState();
        const tk = readCommunityTokens(cur);
        if (tk.token && tk.key) {
          state = cur;
          break;
        }
        // 如果助手把用户发来的短信验证码写进了 sms-code.txt，就自动填入并提交登录
        if (phone && !codeSubmitted && !callbackOpened && fs.existsSync(codeFile)) {
          let raw = '';
          try { raw = fs.readFileSync(codeFile, 'utf8'); } catch (e) {}
          const m = raw.match(/\d{4,8}/);
          if (m) {
            try { fs.unlinkSync(codeFile); } catch (e) {}
            const codeInput = page.locator('input[placeholder="短信验证码"]').first();
            if (await codeInput.count()) {
              const cb = page.locator('input[type="checkbox"]').first();
              if (await cb.count() && !(await cb.isChecked().catch(() => false))) {
                await cb.check({ force: true }).catch(async () => { await page.getByText('我已详细阅读并同意', { exact: false }).first().click({ force: true }).catch(() => {}); });
              }
              await codeInput.fill(m[0]);
              await page.getByText('登录或注册', { exact: true }).first().click({ force: true });
              codeSubmitted = true;
              console.log('[login] 已填入短信验证码并点击「登录或注册」，正在等待登录结果……');
              continue;
            }
          }
        }
        if (!callbackOpened) {
          const code = oauthCode || extractOAuthCode(page.url());
          if (code) {
            callbackOpened = true;
            console.log('[login] 登录成功，正在回跳社区完成登录……');
            page.goto(communityLoginCallbackUrl(code), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          }
        }
      } catch (e) {
        if (closed || page.isClosed()) { cancelled = true; break; }
      }
      await sleep(500);
    }
    if (cancelled) throw new Error('已取消登录');
    if (!state) throw new Error(exchangeError ? `官方社区登录失败：${exchangeError}` : `等待登录超时（${Math.round(timeoutMs / 1000)} 秒），请重新运行脚本再登录一次`);

    console.log('[login] 检测到社区登录态，正在确认主战盟成员页面可以正常读取……');
    // 等页面从灵犀账号跳回社区（若已跳回则立即通过）
    try { await page.waitForURL(/sgzzlb-community\.lingxigames\.com/, { timeout: 20000 }); } catch (e) {}
    const verify = await openCommunityPage({ browser, storageState: state, circleId, timeoutMs: 90000, allowLogin: false });
    await verify.context.close().catch(() => {});

    // 重新读取一次最新登录态（社区页面可能刷新了令牌）
    const latest = await context.storageState().catch(() => state);
    const tk = readCommunityTokens(latest);
    const rawState = tk.token && tk.key ? latest : state;
    // 只保留社区站点必需的数据，去掉第三方域名的 cookie/缓存，避免体积超过 GitHub Secret 48KB 上限
    const keepCookie = (c) => /(^|\.)lingxigames\.com$/i.test(String(c && c.domain || '').replace(/^\./, ''));
    const origin = 'https://sgzzlb-community.lingxigames.com';
    const entry = (rawState.origins || []).find(o => o && String(o.origin || '').replace(/\/$/, '') === origin) || { origin, localStorage: [] };
    const finalState = {
      cookies: (rawState.cookies || []).filter(keepCookie),
      origins: [{ origin, localStorage: Array.isArray(entry.localStorage) ? entry.localStorage : [] }],
    };
    const json = JSON.stringify(finalState);
    fs.writeFileSync(outFile, json, { encoding: 'utf8', mode: 0o600 });
    console.log(`[login] 已保存登录态：${outFile}（精简后 ${Buffer.byteLength(json)} 字节，原 ${Buffer.byteLength(JSON.stringify(rawState))} 字节）`);
    console.log('[login] 下一步会自动压缩并写入 GitHub 仓库 Secret：SNS_STORAGE_STATE_B64');
    await context.close().catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((e) => {
  console.error('[login] 失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});