// 每日签到及结果转换。Cloudflare 拦截可持久保存，Turnstile 要求每次重新检查。
// Magpie 控制是否调用签到钩子；runanytime 使用单独的 PoW 提交流程。

import { ChallengeError, getCheckinStatus, getPowChallenge, postCheckin, challengeKind } from "./api.mjs";
import { PowError, isRunAnyTimeSite, solveChallenge } from "./runanytime.mjs";
import { formatQuota, quotaAsNumber, quotaInfo } from "./util.mjs";
import { t } from "./i18n.mjs";

/** 质询类型对应的提示文案，均返回 captcha 结果。 */
const CAPTCHA_KEY = {
  cf: "This site asks for a Cloudflare challenge. Check in on its website.",
  turnstile: "This site asks for a captcha. Check in on its website.",
};

/** PoW 求解失败原因对应的提示文案。 */
const POW_MESSAGES = {
  timeout: "The site's proof of work did not finish in time. Check in on its website.",
  exhausted: "The site's proof of work could not be solved. Check in on its website.",
};

/** 为已保存的签到拦截类型生成提示。 */
export function blockedResult(kind) {
  return {
    outcome: "captcha",
    message: t(CAPTCHA_KEY[kind] ?? CAPTCHA_KEY.cf),
  };
}

/**
 * Cloudflare 结果带 blocked，供入口保存。
 * Turnstile 不持久保存，以便站点关闭验证后下次能继续签到。
 */
function challengeResult(kind) {
  const message = t(CAPTCHA_KEY[kind] ?? CAPTCHA_KEY.cf);
  return kind === "cf" ? { outcome: "captcha", message, blocked: "cf" } : { outcome: "captcha", message };
}

/** 读取签到所需的站点地址、访问令牌和用户 ID。 */
function partsOf(md) {
  return {
    base: String(md?.baseURL ?? md?.base ?? ""),
    token: String(md?.accessToken ?? md?.token ?? ""),
    userId: String(md?.userId ?? ""),
  };
}

/** 读取账号保存的额度显示设置，用于换算签到奖励。 */
function infoOf(md) {
  return quotaInfo({
    quota_per_unit: md.status?.quotaPerUnit,
    display_in_currency: md.status?.currency,
    quota_display_type: md.status?.quotaDisplayType,
    custom_currency_symbol: md.status?.currencySymbol,
    custom_currency_exchange_rate: md.status?.currencyRate,
    usd_exchange_rate: md.status?.usdExchangeRate,
  });
}

/** 获取并求解 PoW，返回 { challengeId, nonce }；无有效题目时返回 null。 */
async function powFor(base, token, userId, opts) {
  const challenge = await getPowChallenge(base, token, userId, opts);
  if (!challenge) return null;
  return { challengeId: challenge.challengeId, nonce: solveChallenge(challenge) };
}

/** 判断站点是否因 PoW 校验失败而拒绝签到。 */
function powRefused(result) {
  return !result.success && /pow/i.test(String(result.message ?? ""));
}

/** 读取签到状态，不提交签到。 */
export async function checkinState(md, opts = {}) {
  const { base, token, userId } = partsOf(md);
  return withTransportRetry(() => getCheckinStatus(base, token, userId, opts));
}

/** 连接失败（status 0）时重试一次，收到业务响应后不在这里重试。 */
async function withTransportRetry(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e?.status !== 0 || e.code === "cancelled") throw e;
    return fn();
  }
}

/** 提交签到并返回 Magpie 结果；Cloudflare 拦截额外返回 blocked: cf。 */
export async function pressCheckin(md, opts = {}) {
  const { base, token, userId } = partsOf(md);
  if (!base || !token) return { outcome: "failed", message: t("not signed in") };

  const info = infoOf(md);

  // runanytime 的状态接口需要 Turnstile，但访问令牌可提交 PoW 签到，因此跳过状态读取。
  if (isRunAnyTimeSite(base, opts?.specialHosts)) {
    return pressRunAnyTime(base, token, userId, info, opts);
  }

  let state;
  try {
    state = await checkinState(md, opts);
  } catch (e) {
    if (e instanceof ChallengeError) {
      return challengeResult(e.code);
    }
    const kind = challengeKind(e);
    if (kind) return challengeResult(kind);
    // 原版 New API 未开启签到时，GET 状态接口直接返回业务错误。
    if ([200, 400, 422].includes(e?.status)) return answerOf({ success: false, message: String(e?.message ?? "") }, info);
    throw e;
  }
  if (state) {
    if (!state.enabled) {
      return { outcome: "inactive", message: t("Check-in is not enabled on this site") };
    }
    if (state.checkedInToday) {
      const credit = state.records?.[0]?.quota_awarded;
      return {
        outcome: "done",
        credit: credit ? quotaAsNumber(credit, info) : 0,
        message: credit
          ? t("Already checked in today · +{credit}", { credit: formatQuota(credit, info) })
          : t("Already checked in today"),
      };
    }
  }
  // 站点已要求 Turnstile 时直接提示；该状态不持久保存，下次重新检查。
  if (md.status?.turnstile) {
    return { outcome: "captcha", message: t(CAPTCHA_KEY.turnstile) };
  }

  let result;
  try {
    result = await withTransportRetry(() => postCheckin(base, token, userId, opts));
  } catch (e) {
    if (e instanceof ChallengeError) return challengeResult(e.code);
    const kind = challengeKind(e);
    if (kind) return challengeResult(kind);
    throw e;
  }
  return answerOf(result, info);
}

/**
 * runanytime 先获取 PoW、求解并提交签到，不读取状态接口。
 * PoW 被拒后最多获取新题重试一次；没有题目时直接提交普通签到。
 */
async function pressRunAnyTime(base, token, userId, info, opts) {
  try {
    const pow = await powFor(base, token, userId, opts);
    let result = await withTransportRetry(() => postCheckin(base, token, userId, { ...opts, ...(pow ? { pow } : {}) }));
    if (pow && powRefused(result)) {
      const again = await powFor(base, token, userId, opts);
      if (again) {
        result = await withTransportRetry(() => postCheckin(base, token, userId, { ...opts, pow: again }));
      }
    }
    return answerOf(result, info);
  } catch (e) {
    if (e instanceof PowError) return { outcome: "failed", message: t(POW_MESSAGES[e.reason] ?? POW_MESSAGES.exhausted) };
    if (e instanceof ChallengeError) return challengeResult(e.code);
    const kind = challengeKind(e);
    if (kind) return challengeResult(kind);
    throw e;
  }
}

/** 已识别的签到状态使用本地文案，无法识别的失败保留站点消息。 */
function answerOf(result, info) {
  if (result.success) {
    const awarded = Number(result.data?.quota_awarded) || 0;
    return {
      outcome: "claimed",
      credit: awarded ? quotaAsNumber(awarded, info) : 0,
      message: awarded ? t("Checked in · +{credit}", { credit: formatQuota(awarded, info) }) : t("Checked in"),
    };
  }

  const message = String(result.message ?? "").trim();
  if (/already checked in|已签到|已簽到/i.test(message)) return { outcome: "done", message: t("Already checked in today") };
  if (/not enabled|disabled|未开启|未開啟|未启用|未啟用/i.test(message)) return { outcome: "inactive", message: t("Check-in is not enabled on this site") };
  if (/turnstile|captcha|verification failed|验证|驗證/i.test(message)) {
    return { outcome: "captcha", message: t(CAPTCHA_KEY.turnstile) };
  }
  return { outcome: "failed", message: message ? t("check-in failed: {why}", { why: message }) : t("check-in failed") };
}
