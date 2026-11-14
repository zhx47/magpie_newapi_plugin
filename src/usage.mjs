// 将账号余额和已用额度合并为一个用量窗口，并提示需要处理的分组 key。

import { getStatus, getUserSelf } from "./api.mjs";
import { caches, cacheKey, groupsMissing, groupsNeedingAttention, groupsOf } from "./state.mjs";

import { formatQuota, quotaAsNumber, quotaInfo, quotaUnit } from "./util.mjs";
import { t } from "./i18n.mjs";

/** 用户余额缓存 30 秒，减少用量页面的重复请求。 */
export async function readAccount(md, opts = {}) {
  const base = md.baseURL;
  const key = cacheKey(base, "self", md.accessToken);
  return caches.usage.getOr(key, 30_000, () => retried(() => getUserSelf(base, md.accessToken, md.userId, { ...opts, timeout: 10_000 })));
}

/** 连接失败（status 0）时重试一次。 */
async function retried(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e?.status !== 0 || e.code === "cancelled") throw e;
    return fn();
  }
}

/** 站点显示设置缓存十分钟。 */
export async function readStatus(md, opts = {}) {
  return caches.status.getOr(cacheKey(md.baseURL, "status"), 10 * 60_000, () => getStatus(md.baseURL, { ...opts, timeout: 8000 }));
}

/** 生成 Magpie 用量结果；用户信息读取失败时抛错，由入口保留账号登录状态。 */
export async function buildUsage(md, opts = {}) {
  const self = await readAccount(md, opts);
  let status;
  try {
    status = await readStatus(md, opts);
  } catch {
    status = null;
  }

  const info = quotaInfo({
    quota_per_unit: status?.quotaPerUnit ?? md.status?.quotaPerUnit,
    display_in_currency: status?.displayInCurrency ?? md.status?.currency,
    quota_display_type: status?.quotaDisplayType ?? md.status?.quotaDisplayType,
    custom_currency_symbol: status?.customCurrencySymbol ?? md.status?.currencySymbol,
    custom_currency_exchange_rate: status?.customCurrencyExchangeRate ?? md.status?.currencyRate,
    // 人民币金额在美元基准上乘以 usd_exchange_rate。
    usd_exchange_rate: status?.usdExchangeRate ?? md.status?.usdExchangeRate,
  });

  const windows = [walletWindow(self, info)];

  // 将缺少、被拒或已移除的 key 合并成一行提示，不提供 used，避免被当作额度。
  const missing = groupsMissing(md);
  const problems = groupsNeedingAttention(md).filter((g) => !missing.includes(g));
  if (missing.length || problems.length) {
    const groupsMap = groupsOf(md);
    const bits = [];
    if (missing.length) bits.push(t("no key: {groups}", { groups: missing.join(", ") }));
    if (problems.length) {
      const refused = problems.filter((g) => groupsMap[g]?.problem !== "gone");
      const gone = problems.filter((g) => groupsMap[g]?.problem === "gone");
      if (refused.length) bits.push(t("refused: {groups}", { groups: refused.join(", ") }));
      if (gone.length) bits.push(t("gone: {groups}", { groups: gone.join(", ") }));
    }
    windows.push({
      name: t("Group keys"),
      display: `${bits.join(" · ")}${t("— sign in again to fix")}`,
    });
  }

  // 成功读取不设置 signIn，Magpie 据此清除失效标记。
  // user 使用带站点标识的账号名；该字段也用于区分各账号的用量历史。
  return {
    plan: self.group || "",
    // 旧账号可能只在 email 中保存账号名。
    user: md.accountId || md.email || self.username || "",
    windows,
  };
}

/**
 * used 是已用百分比，amount / limit / unit 提供金额显示。
 * 正常钱包不设置 aside，否则 Magpie 路由会忽略这份额度。
 */
export function walletWindow(self, info) {
  const left = quotaAsNumber(self.quota, info);
  const spent = quotaAsNumber(self.usedQuota, info);
  const total = left + spent;
  const name = t("Balance");

  // 总额不足 0.01 时只显示余额，避免显示四舍五入为零的总额和无意义的比例。
  if (!(total >= 0.01)) {
    return { name, display: t("{left} left", { left: formatQuota(self.quota, info) }), aside: true };
  }

  const used = Math.round(Math.max(0, Math.min(100, (spent / total) * 100)) * 10) / 10;
  return {
    name,
    used,
    amount: spent,
    limit: total,
    unit: quotaUnit(info),
  };
}
