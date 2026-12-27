/**
 * v2.11.4 同步范围与上报标记（纯函数、零副作用，便于单测）
 * scope 取值：
 *  - members：只抓成员（成员定时与成员手动）
 *  - teams  ：只抓队伍（队伍 6/18 点定时与队伍手动独立配额）
 *  - all    ：旧版混合模式（本地未设置环境变量时的兼容默认）
 */
export function normalizeSyncScope(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return (s === 'members' || s === 'teams') ? s : 'all';
}

/**
 * 仅队伍模式需要给后端上报 body 额外打 scope:teams 标记；
 * 其他模式返回空对象（保持原有上报 body 字段与历史版本 100% 一致）。
 */
export function scopedExtraBody(env = process.env) {
  return normalizeSyncScope(env && env.SYNC_SCOPE) === 'teams' ? { scope: 'teams' } : {};
}
