/**
 * 云同步抓取核心（与桌面版 sync_web.js 保持同一套官方接口读取逻辑）
 * 由 Playwright 打开官方社区页面，借用页面 React 上下文里的 fetcher 读取全量主战盟成员。
 */
export const DEFAULT_CIRCLE_ID = '6ab5c6f15980e94408073832';
export const DEFAULT_GUILD_ID = '6b13710bafacf100e916bab1';
export const DEFAULT_PLAYER_ID = '121090931';
export const GAME_ID_S3 = '10000100';

export function memberUrl(circleId = DEFAULT_CIRCLE_ID) {
  return `https://sgzzlb-community.lingxigames.com/s3-yd-prod#/s3-union-member?sns_guild_union_id=${circleId}`;
}

const JOB_MAP = {
  101: '盟主',
  201: '副盟主',
  301: '指挥官',
  302: '指挥官',
  401: '外交官',
  501: '官员', 502: '官员', 503: '官员', 504: '官员', 505: '官员', 506: '官员',
  507: '官员', 508: '官员', 509: '官员', 510: '官员', 511: '官员', 512: '官员',
  601: '成员',
  701: '将作大匠',
  9999: '成员',
};

function buildApiJs(bodyJs) {
  return `(async () => {
    const GAME_ID = ${JSON.stringify(GAME_ID_S3)};
    const findFiberEl = (n) => {
      if (!n || n.nodeType !== 1) return null;
      if (Object.keys(n).some(k => k.startsWith('__reactFiber'))) return n;
      for (const c of n.children) { const r = findFiberEl(c); if (r) return r; }
      return null;
    };
    const el = findFiberEl(document.querySelector('#app')) || findFiberEl(document.body);
    const fk = el ? Object.keys(el).find(k => k.startsWith('__reactFiber')) : null;
    if (!fk) return { ok: false, error: '页面还没加载完，请稍等几秒再试' };
    let root = el[fk]; while (root.return) root = root.return;
    const queue = [root]; let fetcher = null;
    while (queue.length && !fetcher) {
      const f = queue.shift();
      const v = f && f.memoizedProps && f.memoizedProps.value;
      if (v && typeof v === 'object' && typeof v.fetcher === 'function') { fetcher = v.fetcher; break; }
      if (f && f.child) queue.push(f.child);
      if (f && f.sibling) queue.push(f.sibling);
    }
    if (!fetcher) return { ok: false, error: '页面还没准备好' };
    const call = async (service, data) => {
      const r = await fetcher({ service, method: 'POST', data });
      if (!r || (r.code !== 0 && r.code !== undefined)) throw new Error(service + ' code=' + (r && r.code) + ' ' + (r && (r.message || '')));
      return r;
    };
    ${bodyJs}
  })()`;
}

export function buildFastFetchJs(guildId, playerId, circleId = DEFAULT_CIRCLE_ID) {
  return buildApiJs(`
    const GUILD = ${JSON.stringify(guildId)};
    const PLAYER = ${JSON.stringify(playerId)};
    const usePlayer = { player_id: PLAYER, game_id: GAME_ID };
    const period = await call('/guild/get_game_guild_period', { game_guild_id: GUILD, use_player: usePlayer });
    const seasonId = period.period && period.period.id;
    const weekTime = period.cur_week_time;
    if (!seasonId || !weekTime) return { ok: false, error: '没拿到赛季周期' };
    let circleId = ${JSON.stringify(circleId || '')};
    if (!circleId) {
      try {
        const u = await call('/guild/get_my_guild_union', { player_id: PLAYER, game_id: GAME_ID });
        const gu = (u && u.guild_union) || {};
        circleId = gu.sns_guild_union_id || gu.id || '';
      } catch (e) { circleId = ''; }
    }

    const SIZE = 15; const MAX_PAGES = 80;
    const base = { game_guild_id: GUILD, size: SIZE, use_player: usePlayer, season_period_id: seasonId, week_period_time: weekTime };
    const check = (list, totalCount) => {
      let foreign = 0, missing = 0; const gids = new Set();
      for (const m of list) {
        const g = m && m.game_guild_id;
        if (!g) { missing++; continue; }
        gids.add(g);
        if (g !== GUILD) foreign++;
      }
      if (foreign || gids.size > 1) throw new Error('读取到的名单混入了其他同盟成员（' + foreign + ' 人，共 ' + gids.size + ' 个同盟），不是主战盟名单');
      if (missing) throw new Error('有 ' + missing + ' 人缺少同盟编号，无法确认是主战盟名单');
      const active = list.filter(m => !m.is_leave).length;
      if (totalCount != null && active !== totalCount) throw new Error('主战盟人数对不上：读到 ' + active + ' 人，官方显示 ' + totalCount + ' 人');
    };
    const readAll = async () => {
      const members = []; const seen = new Set(); const errors = []; let done = false; let page = 1; let totalCount = null;
      const worker = async () => {
        while (!done) {
          const p = page++;
          if (p > MAX_PAGES) { done = true; return; }
          try {
            const r = await call('/guild/list_my_game_guild_members', Object.assign({ page: p }, base));
            if (r && r.total_count != null) totalCount = Number(r.total_count);
            const list = (r && r.members) || [];
            for (const m of list) { const key = m.player_id || m.name; if (!seen.has(key)) { seen.add(key); members.push(m); } }
            if (list.length < SIZE) done = true;
          } catch (e) { errors.push(String(e && e.message || e)); done = true; }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      if (errors.length) throw new Error(errors[0]);
      check(members, totalCount);
      return members;
    };
    const weigh = (list) => {
      let g = 0, s = 0;
      for (const m of list) {
        const w = (m && m.week_score_data && m.week_score_data.game_values) || {};
        g += Number(w['5']) || 0;
        s += Number(w['1']) || 0;
      }
      return g + '|' + s;
    };
    const sleepMs = (ms) => new Promise(r => setTimeout(r, ms));
    const listUploadTasks = async () => {
      for (let i = 0; i < 2; i++) {
        try {
          const r = await call('/guild/get_upload_task', {
            use_player: usePlayer,
            status: ['NEW'],
            upload_type: 'SyncMemberGameVals',
          });
          if (Array.isArray(r && r.tasks)) return r.tasks;
        } catch (e) {}
        if (i === 0) await sleepMs(400);
      }
      return null;
    };
    const mineTasks = (tasks) => (tasks || []).filter(t => t && (!circleId || !t.sns_guild_union_id || t.sns_guild_union_id === circleId));
    const waitOfficiallyDone = async (maxMs) => {
      const end = Date.now() + maxMs;
      let sawTask = false, polls = 0, nullPolls = 0;
      while (Date.now() < end) {
        await sleepMs(1500);
        const tasks = await listUploadTasks();
        polls++;
        if (tasks === null) {
          nullPolls++;
          if (nullPolls >= 3 && !sawTask) return { known: false, done: false, sawTask };
          continue;
        }
        nullPolls = 0;
        if (mineTasks(tasks).length) { sawTask = true; continue; }
        if (sawTask || polls >= 5) return { known: true, done: true, sawTask };
      }
      return { known: true, done: false, sawTask };
    };

    let syncTriggered = false;
    let waitedOfficial = false;
    let syncNote = '';
    if (circleId) {
      const preTasks = await listUploadTasks();
      if (mineTasks(preTasks).length) {
        waitedOfficial = true;
        syncNote = '检测到官方刷新任务正在进行，已等待它完成';
      } else {
        try {
          await call('/guild/sync_union_member_game_values', {
            sns_guild_union_id: circleId,
            sync_type: 'all',
            enable_sync_guild_member_game_values: true,
            use_player: usePlayer,
          });
          syncTriggered = true;
        } catch (e) {
          syncNote = '官方刷新没触发（可能不是盟主）：' + String(e && e.message || e);
          let afterTasks = null;
          for (let k = 0; k < 3; k++) {
            afterTasks = await listUploadTasks();
            if (afterTasks !== null) break;
            await sleepMs(1000);
          }
          if (mineTasks(afterTasks).length) waitedOfficial = true;
          else if (afterTasks === null) {
            waitedOfficial = true;
            syncNote += '；拿不到官方任务状态，先按等待兜底';
          }
        }
      }
    }
    if (syncTriggered || waitedOfficial) {
      const w = await waitOfficiallyDone(80000);
      if (w.known && !w.done) {
        return { ok: false, pending: true, error: '官方还在刷新全圈战况，请等 1 分钟后再试' };
      }
      if (w.known) {
        await sleepMs(1200);
      } else {
        syncNote = (syncNote ? syncNote + '；' : '') + '没拿到官方刷新进度，按等待兜底读取';
        await sleepMs(15000);
        let prevSig = null, stable = 0;
        for (let i = 0; i < 6; i++) {
          try {
            const probe = await readAll();
            const sig = weigh(probe);
            if (prevSig !== null && sig === prevSig) stable++; else stable = 0;
            prevSig = sig;
            if (stable >= 2) break;
          } catch (e) { break; }
          if (i < 5) await sleepMs(3000);
        }
      }
    }
    let members = null, lastReadErr = null;
    for (let i = 0; i < 2 && !members; i++) {
      try { members = await readAll(); }
      catch (e) { lastReadErr = e; await sleepMs(1200); }
    }
    if (!members) throw lastReadErr || new Error('没有读取到成员数据');
    return { ok: true, members, seasonId, weekTime, circleId, syncTriggered, waitedOfficial, syncNote };
  `);
}

export function buildResolveGuildJs(guildId, playerId) {
  return buildApiJs(`
    const PLAYER = ${JSON.stringify(playerId)};
    const GUILD = ${JSON.stringify(guildId)};
    const my = await call('/guild/get_my_guild_union', { player_id: PLAYER, game_id: GAME_ID });
    const unionId = my && my.guild_union ? my.guild_union.sns_guild_union_id : '';
    if (unionId) {
      const g = await call('/guild/get_union_guilds', { guild_union_id: unionId, player_id: PLAYER, page: 1, size: 50 });
      const hit = (g.guilds || []).find(x => x.id === GUILD);
      if (hit && hit.name) return { ok: true, name: hit.name, unionName: my.guild_union.name || '' };
    }
    return { ok: false };
  `);
}

function toNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function mapMember(m, syncedAt, guildId, guildName) {
  const season = m.season_score_data || {};
  const week = m.week_score_data || {};
  const sg = season.game_values || {};
  const wg = week.game_values || {};
  const ss = season.score_values || {};
  const ws = week.score_values || {};
  const server = m.server_info || {};
  const playerId = m.player_id || '';
  const name = m.name || '';
  const totalGong = toNum(sg['5']);
  const weekGong = toNum(wg['5']);
  const totalFandi = toNum(sg['6']);
  const weekFandi = toNum(wg['6']);
  const totalChaichu = toNum(sg['7']);
  const weekChaichu = toNum(wg['7']);
  const totalSiegeCount = toNum(sg['1']);
  const weekSiegeCount = toNum(wg['1']);
  const totalSiegeKill = toNum(sg['2']);
  const weekSiegeKill = toNum(wg['2']);
  const totalSiegeDemo = toNum(sg['3']);
  const weekSiegeDemo = toNum(wg['3']);
  const power = toNum(m.sphere);
  const totalPoints = toNum(ss.increment);
  const weekPoints = toNum(ws.increment);
  const seasonPower = toNum(sg['15']);
  const weekPower = toNum(wg['15']);
  const hasData = [totalGong, totalFandi, totalChaichu, totalSiegeCount, totalSiegeKill, totalSiegeDemo, power]
    .some(v => v != null && v !== 0);
  return {
    playerId,
    name,
    nickName: m.nick_name || '',
    gameName: name,
    guild: guildName,
    guildId,
    isLeave: !!m.is_leave,
    power,
    totalGong,
    weekGong,
    totalFandi,
    weekFandi,
    totalChaichu,
    weekChaichu,
    totalSiegeCount,
    weekSiegeCount,
    totalSiegeKill,
    weekSiegeKill,
    totalSiegeDemo,
    weekSiegeDemo,
    totalPoints,
    weekPoints,
    seasonPower,
    weekPower,
    guildRole: JOB_MAP[m.gang_job] || '',
    gangJob: m.gang_job || null,
    server: server.name || server.main_server_name || '',
    hasData,
    syncedAt,
  };
}

export function chinaTime(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = p.value;
    return acc;
  }, {});
  return {
    ...parts,
    text: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`,
    stamp: `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`,
  };
}

export function guildMemberCheck(list, guildId) {
  const gids = new Set();
  let mine = 0, foreign = 0, missing = 0;
  for (const m of list) {
    const g = m && m.game_guild_id;
    if (!g) { missing++; continue; }
    gids.add(g);
    if (g === guildId) mine++; else foreign++;
  }
  const errs = [];
  if (foreign) errs.push(foreign + ' 人不属于主战盟');
  if (gids.size > 1) errs.push('名单里出现 ' + gids.size + ' 个不同同盟');
  if (missing) errs.push(missing + ' 人缺少同盟编号');
  return { mine, foreign, missing, gids: gids.size, ok: !errs.length, errs };
}