// 临时诊断脚本：只输出接口状态、字段结构与布尔判断，不打印任何令牌、角色名或成员数据
import { launchBrowser, openCommunityPage, loadStorageStateFromEnvOrFile } from './browser.mjs';
import { DEFAULT_CIRCLE_ID } from './fast-fetch.js';

const storageState = loadStorageStateFromEnvOrFile(null);
const browser = await launchBrowser({ headless: true });
try {
  const { context, page } = await openCommunityPage({ browser, storageState, circleId: DEFAULT_CIRCLE_ID, timeoutMs: 60000 });
  const out = await page.evaluate(async () => {
    const findFiberEl = (n) => {
      if (!n || n.nodeType !== 1) return null;
      if (Object.keys(n).some(k => k.startsWith('__reactFiber'))) return n;
      for (const c of n.children) { const r = findFiberEl(c); if (r) return r; }
      return null;
    };
    const el = findFiberEl(document.querySelector('#app')) || findFiberEl(document.body);
    const fk = el ? Object.keys(el).find(k => k.startsWith('__reactFiber')) : null;
    if (!fk) return { err: 'no fiber' };
    let root = el[fk]; while (root.return) root = root.return;
    const q = [root]; let fetcher = null;
    while (q.length && !fetcher) {
      const f = q.shift(); const v = f && f.memoizedProps && f.memoizedProps.value;
      if (v && typeof v === 'object' && typeof v.fetcher === 'function') { fetcher = v.fetcher; break; }
      if (f && f.child) q.push(f.child); if (f && f.sibling) q.push(f.sibling);
    }
    if (!fetcher) return { err: 'no fetcher' };
    const shape = (v, depth = 0) => {
      if (v === null) return 'null';
      if (Array.isArray(v)) return 'array(' + v.length + ')' + (v.length && depth < 2 ? '[' + shape(v[0], depth + 1) + ']' : '');
      if (typeof v === 'object') return depth >= 2 ? 'object' : '{' + Object.keys(v).slice(0, 18).map(k => k + ':' + shape(v[k], depth + 1)).join(',') + '}';
      return typeof v;
    };
    const callRaw = async (service, data) => {
      try {
        const r = await fetcher({ service, method: 'POST', data });
        if (r === undefined) return { undefined: true };
        return { code: r.code ?? null, message: String(r.message || '').slice(0, 80), keys: r && typeof r === 'object' ? Object.keys(r).slice(0, 18) : [], shape: shape(r) };
      } catch (e) { return { threw: String(e && e.message || e).slice(0, 160) }; }
    };
    const res = {};
    res.players = await callRaw('/user/get_my_sns_players', { game_id: '10000100' });
    res.playerInfos = await callRaw('/user/get_my_sns_player_infos', { game_id: '10000100' });
    res.period = await callRaw('/guild/get_game_guild_period', { game_guild_id: '6b13710bafacf100e916bab1', use_player: { player_id: '121090931', game_id: '10000100' } });
    return res;
  });
  console.log(JSON.stringify(out, null, 1));
  await context.close();
} finally { await browser.close(); }