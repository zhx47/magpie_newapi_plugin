// 签到状态、PoW 题目与签到提交接口。
import { ApiError, ChallengeError, isAuthError, newapiFetch } from "./transport.mjs";
import { parseChallenge } from "../checkin/runanytime.mjs";
import { t } from "../i18n/translate.mjs";

/** GET /api/user/checkin：签到开关和当天状态。 */
export async function getCheckinStatus(base, token, userId, opts = {}) {
  const { payload, url } = await newapiFetch(base, "/api/user/checkin", { ...opts, token, userId, timeout: opts.timeout ?? 8000 });
  // HTTP 200 也可能返回网页或空正文，不能将其当作签到状态。
  if (payload?.data === undefined && payload?.success === undefined) {
    throw new ApiError(t("the site answered no check-in state"), { url, messageKey: "the site answered no check-in state" });
  }
  const data = payload?.data ?? payload ?? {};
  const stats = data.stats ?? {};
  const records = Array.isArray(stats.records) ? stats.records : Array.isArray(data.records) ? data.records : [];
  return {
    enabled: data.enabled === true,
    minQuota: Number(data.min_quota) || 0,
    maxQuota: Number(data.max_quota) || 0,
    checkedInToday: stats.checked_in_today === true,
    totalCheckins: Number(stats.total_checkins) || Number(stats.checkin_count) || 0,
    totalQuota: Number(stats.total_quota) || 0,
    records,
  };
}

/** 读取 PoW 题目；404 / 405 或无效数据返回 null，由调用方继续普通签到流程。 */
export async function getPowChallenge(base, token, userId, opts = {}) {
  try {
    const { payload } = await newapiFetch(base, "/api/user/pow/challenge", {
      ...opts,
      token,
      userId,
      query: { action: "checkin" },
      timeout: opts.timeout ?? 8000,
    });
    return parseChallenge(payload);
  } catch (e) {
    if (e instanceof ChallengeError || isAuthError(e)) throw e;
    if (e?.status === 404 || e?.status === 405) return null;
    // 题目格式无效时无法求解，返回 null。
    throw e;
  }
}

/**
 * POST /api/user/checkin 提交签到。
 * pow 中的 challengeId 和 nonce 作为查询参数提交给支持 PoW 的站点。
 */
export async function postCheckin(base, token, userId, opts = {}) {
  const pow = opts.pow ?? null;
  const query = pow ? { pow_challenge: pow.challengeId, pow_nonce: pow.nonce } : undefined;
  try {
    const { payload } = await newapiFetch(base, "/api/user/checkin", { ...opts, token, userId, method: "POST", query });
    const r = checkinResult(payload);
    // 兼容只有 data.reward、没有 success 的成功响应。
    if (!r.success && payload?.data?.reward !== undefined) {
      return { success: true, message: r.message, data: { quota_awarded: Number(payload.data.reward) || 0, checkin_date: String(payload.data.checkin_date ?? "") } };
    }
    return r;
  } catch (e) {
    if (e instanceof ChallengeError || isAuthError(e)) throw e;
    // 业务拒绝保留站点消息，由调用方区分已签到、未开启和 PoW 失败。
    if (e?.status === 200 || e?.status === 400 || e?.status === 422) {
      return { success: false, message: String(e?.message ?? "") };
    }
    throw e;
  }
}

function checkinResult(payload) {
  const data = payload?.data ?? payload ?? {};
  const success = payload?.success !== false && (payload?.success === true || data.success === true || payload?.message === "success");
  return {
    success,
    message: String(payload?.message ?? data.message ?? ""),
    data: {
      quota_awarded: Number(data.quota_awarded ?? data.reward ?? 0) || 0,
      checkin_date: String(data.checkin_date ?? ""),
    },
  };
}
