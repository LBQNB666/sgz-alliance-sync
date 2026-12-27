import { scopedExtraBody } from './sync-scope.mjs';
/**
 * 云同步运行状态心跳（SPEC_V260 2.B.12）
 *
 * 背景：GitHub Actions cron 直接跑 run-sync.mjs 时不经过 Worker 的 triggerSync，
 * 抓取期间 D1 同步状态不会置为 running，中途失败/超时也写不回 error。
 * 本模块在主流程启动 / 结束 / 异常时向 Worker 状态端点上报心跳。
 *
 * 对接契约（端点由后端组在 Worker 上线，cloud-sync 侧只按契约调用）：
 *   POST <心跳URL>
 *   Header: Authorization: Bearer <SYNC_UPLOAD_TOKEN>，Content-Type: application/json
 *   Body:   { status: 'running'|'success'|'error', message?, meta?, workspaceId? }
 *     - workspaceId 仅当 env.ALLIANCE_WORKSPACE_ID 非空时带上
 *     - 鉴权 secret 与现有 teams / 快照上传完全一致（SYNC_UPLOAD_TOKEN）
 *
 * 容错原则：任何心跳异常（网络错误 / 超时 / 非 2xx / 地址未配置）仅打 warn，
 * 绝不抛出中断主同步，也绝不改变原有退出码与错误传播。
 */

const MAX_MESSAGE_LEN = 200;
const DEFAULT_TIMEOUT_MS = 10000;

/**
 * 推导心跳端点地址。
 * 优先 env.SYNC_STATUS_URL；否则由 SNAPSHOT_UPLOAD_URL 同源同 base path 推导：
 *   /api/alliance/snapshot -> /api/alliance/sync/status
 * 推导不出（缺地址或路径不匹配）时返回空串，上层跳过心跳。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveStatusUrl(env = process.env) {
  const direct = (env.SYNC_STATUS_URL || '').trim();
  if (direct) return direct;
  const base = (env.SNAPSHOT_UPLOAD_URL || '').trim();
  if (!base) return '';
  if (/\/snapshot\/?$/.test(base)) return base.replace(/\/snapshot\/?$/, '/sync/status');
  return '';
}

/**
 * 心跳 message 脱敏与限长：剔除 token/Bearer、手机号、长数字 playerId、URL query，
 * 空白折叠后截断到 ≤200 字符。绝不写入完整接口响应体。
 * @param {unknown} input
 * @returns {string}
 */
export function sanitizeMessage(input) {
  let s = input == null ? '' : String(input);
  // Bearer / 各类密钥串
  s = s.replace(/Bearer\s+[A-Za-z0-9._\-~+/=]+/gi, 'Bearer ***');
  s = s.replace(
    /\b(authorization|token|secret|apikey|api_key|access_token|moment-token)\b\s*[:=]\s*[^\s,;"']+/gi,
    '$1=***'
  );
  // URL 去掉 query 与 hash（回调链接可能携带 OAuth code / token）
  s = s.replace(/(https?:\/\/[^\s"'<>?#]+)[^\s"'<>]*/g, (m, path) => path);
  // 11 位手机号
  s = s.replace(/\b1[3-9]\d{9}\b/g, '***');
  // ≥8 位连续数字（playerId 等长 ID）
  s = s.replace(/\d{8,}/g, '***');
  s = s.replace(/\s+/g, ' ').trim();
  return s.slice(0, MAX_MESSAGE_LEN);
}

/**
 * 创建心跳上下文。依赖均可注入（env / fetchImpl / logger），便于单测 mock，
 * 绝不真实请求生产接口。
 *
 * @param {object} [deps]
 * @param {NodeJS.ProcessEnv} [deps.env]       环境变量，默认 process.env
 * @param {typeof fetch} [deps.fetchImpl]      可注入的 fetch 实现
 * @param {number} [deps.timeoutMs]            单次心跳超时，默认 10000ms
 * @param {Console} [deps.logger]              日志输出
 * @param {boolean} [deps.noUpload]            --no-upload 干跑模式（默认不发心跳）
 */
export function createHeartbeat(deps = {}) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const timeoutMs = deps.timeoutMs || DEFAULT_TIMEOUT_MS;
  const logger = deps.logger || console;
  const noUpload = !!deps.noUpload;
  const forceHeartbeat = (env.ALLIANCE_SYNC_HEARTBEAT || '') === '1';

  const url = resolveStatusUrl(env);
  const token = (env.SYNC_UPLOAD_TOKEN || '').trim();
  const enabled = !!url && !!token && (!noUpload || forceHeartbeat);

  if (!enabled) {
    if (noUpload && !forceHeartbeat && (url || token)) {
      logger.warn('[heartbeat] --no-upload 干跑模式，跳过状态心跳（如需强制上报可设 ALLIANCE_SYNC_HEARTBEAT=1）');
    } else if (!url || !token) {
      logger.warn('[heartbeat] 缺少状态心跳地址或上传密钥，跳过状态心跳（不影响主同步）');
    }
  }

  function buildBody(status, message, meta) {
    const body = { status, message: sanitizeMessage(message) };
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) body.meta = meta;
    const wid = (env.ALLIANCE_WORKSPACE_ID || '').trim();
    if (wid) body.workspaceId = wid;
    Object.assign(body, scopedExtraBody(env));
    return body;
  }

  async function post(body) {
    if (!enabled) return { ok: false, skipped: true };
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) throw new Error('心跳上报 HTTP ' + res.status);
      return { ok: true };
    } catch (e) {
      const brief = sanitizeMessage(e && e.message ? e.message : String(e));
      logger.warn('[heartbeat] 状态心跳失败（不影响主同步）：' + brief);
      return { ok: false, reason: brief };
    }
  }

  return {
    enabled,
    url,
    /** 主流程启动：上报 running */
    async start(meta) {
      return post(buildBody('running', '云同步开始', meta));
    },
    /** 主流程成功结束：上报 success */
    async success(meta, message) {
      return post(buildBody('success', message || '云同步完成', meta));
    },
    /** 主流程异常：上报 error（错误摘要已脱敏） */
    async error(err, meta) {
      const msg = err && err.message ? err.message : (err == null ? '云同步失败' : String(err));
      return post(buildBody('error', msg, meta));
    },
  };
}
