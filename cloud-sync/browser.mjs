import { chromium } from 'playwright-core';
import zlib from 'node:zlib';
import { memberUrl } from './fast-fetch.js';

// 灵犀账号 OAuth 登录页（手机号 + 短信验证码 / 密码）。
// 回调直接指向社区站点，登录成功后会带着 code 回到社区；再由 /#/account-login 路由换取 sns_token / sns_key。
export const LOGIN_URL = 'https://account-lingxi.aligames.com/#/oauth?clientId=sns&redirectUri=' + encodeURIComponent('https://sgzzlb-community.lingxigames.com/s3-yd-prod/') + '&responseType=code&scope=profiles&state=1&falseRedirect=' + encodeURIComponent('https://sgzzlb-community.lingxigames.com/s3-yd-prod/');
export const COMMUNITY_ORIGIN = 'https://sgzzlb-community.lingxigames.com';
export function communityLoginCallbackUrl(code) {
  return `${COMMUNITY_ORIGIN}/s3-yd-prod/?code=${encodeURIComponent(code)}&redirectRoute=%2Fhome#/account-login`;
}
export function extractOAuthCode(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.origin !== COMMUNITY_ORIGIN) return '';
    let code = u.searchParams.get('code') || '';
    if (!code && u.hash.includes('?')) code = new URLSearchParams(u.hash.slice(u.hash.indexOf('?') + 1)).get('code') || '';
    return code || '';
  } catch (e) { return ''; }
}

export class AuthExpiredError extends Error {
  constructor(message) {
    super(message);
    this.code = 'SNS_AUTH_EXPIRED';
  }
}

export async function launchBrowser({ headless = true } = {}) {
  const attempts = [];
  if (process.env.BROWSER_EXECUTABLE) attempts.push({ executablePath: process.env.BROWSER_EXECUTABLE });
  if (process.env.PW_CHANNEL) attempts.push({ channel: process.env.PW_CHANNEL });
  attempts.push({ channel: 'chrome' });
  attempts.push({});
  let lastErr = null;
  for (const opt of attempts) {
    try {
      return await chromium.launch({
        headless,
        args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'],
        ...opt,
      });
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error('无法启动浏览器（已尝试系统 Chrome / 内置 Chromium）：' + (lastErr && lastErr.message ? lastErr.message : lastErr));
}

export function loadStorageStateFromEnvOrFile(filePath) {
  let rawText = '';
  if (filePath) {
    rawText = String(filePath);
  } else if (process.env.SNS_STORAGE_STATE_B64) {
    // 登录态可能以 gzip+base64 保存（GitHub Secret 单值上限 48KB，压缩后体积很小）
    const buf = Buffer.from(process.env.SNS_STORAGE_STATE_B64, 'base64');
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      try { rawText = zlib.gunzipSync(buf).toString('utf8'); } catch (e) { throw new AuthExpiredError('官方社区登录态压缩数据损坏，请重新导出'); }
    } else {
      rawText = buf.toString('utf8');
    }
  } else if (process.env.SNS_STORAGE_STATE) {
    rawText = process.env.SNS_STORAGE_STATE;
  }
  if (!rawText) throw new AuthExpiredError('未提供官方社区登录态（缺少 SNS_STORAGE_STATE_B64）');
  let state;
  try { state = JSON.parse(rawText); } catch (e) { throw new AuthExpiredError('官方社区登录态不是有效 JSON，请重新导出'); }
  if (!state || typeof state !== 'object') throw new AuthExpiredError('官方社区登录态格式不正确');
  if (!Array.isArray(state.cookies)) state.cookies = [];
  if (!Array.isArray(state.origins)) state.origins = [];
  const origin = 'https://sgzzlb-community.lingxigames.com';
  let entry = state.origins.find(o => o && typeof o.origin === 'string' && o.origin.replace(/\/$/, '') === origin);
  if (!entry) {
    entry = { origin, localStorage: [] };
    state.origins.push(entry);
  }
  if (!Array.isArray(entry.localStorage)) entry.localStorage = [];
  const get = (name) => entry.localStorage.find(x => x && x.name === name)?.value || '';
  if (!get('sns_token')) throw new AuthExpiredError('登录态里缺少 sns_token，请重新扫码登录后导出');
  if (!get('sns_key')) throw new AuthExpiredError('登录态里缺少 sns_key，请重新扫码登录后导出');
  return state;
}

const READY_JS = `(() => {
  if (document.readyState !== 'complete') return false;
  // 未登录时页面也会渲染出导航标签，必须同时确认本地已有社区登录令牌，避免扫码前就误判为“已就绪”
  const token = localStorage.getItem('sns_token') || '';
  const key = localStorage.getItem('sns_key') || '';
  if (!token || !key) return false;
  const tabs = [...document.querySelectorAll('.at-tabs__item')];
  if (tabs.some(e => /主战盟|圈子/.test(e.textContent || ''))) {
    if (tabs.some(e => /主战盟/.test(e.textContent || ''))) return true;
  }
  const findFiberEl = (n) => {
    if (!n || n.nodeType !== 1) return null;
    if (Object.keys(n).some(k => k.startsWith('__reactFiber'))) return n;
    for (const c of n.children) { const r = findFiberEl(c); if (r) return r; }
    return null;
  };
  const el = findFiberEl(document.querySelector('#app')) || findFiberEl(document.body);
  const fk = el ? Object.keys(el).find(k => k.startsWith('__reactFiber')) : null;
  if (!fk) return false;
  let root = el[fk]; while (root.return) root = root.return;
  const queue = [root];
  while (queue.length) {
    const f = queue.shift();
    const v = f && f.memoizedProps && f.memoizedProps.value;
    if (v && typeof v === 'object' && typeof v.fetcher === 'function') return true;
    if (f && f.child) queue.push(f.child);
    if (f && f.sibling) queue.push(f.sibling);
  }
  return false;
})()`;

export async function openCommunityPage({ browser, storageState, circleId, timeoutMs = 60000, allowLogin = false }) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  });
  const page = await context.newPage();
  let authExpired = false;
  page.on('response', (res) => {
    try {
      if (res.status() === 401 && /\/api\/user\/get_my_info/.test(res.url())) authExpired = true;
    } catch (e) {}
  });
  page.on('pageerror', () => {});
  await page.goto(memberUrl(circleId), { waitUntil: 'domcontentloaded', timeout: 60000 });
  const deadline = Date.now() + timeoutMs;
  let ready = false;
  while (Date.now() < deadline) {
    if (authExpired && !allowLogin) break;
    try {
      ready = await page.evaluate(READY_JS);
      if (ready) break;
    } catch (e) {}
    await new Promise(r => setTimeout(r, 800));
  }
  if (!ready) {
    let info = { title: '', url: '', body: '', tokenLen: 0 };
    try {
      info = await page.evaluate(`({
        title: document.title,
        url: location.href,
        body: (document.body.innerText || '').slice(0, 160),
        tokenLen: (localStorage.getItem('sns_token') || '').length,
      })`);
    } catch (e) {}
    await context.close().catch(() => {});
    if (allowLogin) {
      throw new Error(`等待扫码登录超时（${Math.round(timeoutMs / 1000)} 秒），未检测到「主战盟」成员页面`);
    }
    if (authExpired || !info.tokenLen) {
      throw new AuthExpiredError('官方社区登录已失效（HTTP 401 或缺少登录令牌），请重新扫码登录并更新 GitHub Secret SNS_STORAGE_STATE_B64');
    }
    throw new Error(`社区页面未在 ${Math.round(timeoutMs / 1000)} 秒内加载完成（${info.title || '无标题'} ${info.url || ''}）：${info.body || '空白页'}`);
  }
  // 切到「主战盟」标签，尽量与桌面版一致（接口读取不依赖表格，失败不阻断）
  try {
    await page.evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.at-tabs__item')];
      const main = tabs.find(e => /主战盟/.test(e.textContent || ''));
      if (main && !main.className.includes('active')) main.click();
      return true;
    })()`);
    await new Promise(r => setTimeout(r, 1200));
  } catch (e) {}
  return { context, page };
}

export async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label + ' 超时（' + Math.round(ms / 1000) + ' 秒）')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}