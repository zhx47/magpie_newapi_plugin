// 额度、货币与本地化显示。
import { numberText, t } from "../i18n/translate.mjs";

/** 将新读取的站点设置与账号保存的设置合并，用量和签到共用同一换算规则。 */
export function accountQuota(saved, fresh) {
  return quotaInfo({
    quota_per_unit: fresh?.quotaPerUnit ?? saved?.quotaPerUnit,
    display_in_currency: fresh?.displayInCurrency ?? saved?.currency,
    quota_display_type: fresh?.quotaDisplayType ?? saved?.quotaDisplayType,
    custom_currency_symbol: fresh?.customCurrencySymbol ?? saved?.currencySymbol,
    custom_currency_exchange_rate: fresh?.customCurrencyExchangeRate ?? saved?.currencyRate,
    usd_exchange_rate: fresh?.usdExchangeRate ?? saved?.usdExchangeRate,
  });
}

/**
 * 读取站点额度显示设置。quota_per_unit 是一个美元单位对应的额度点数。
 * 货币显示使用币种及汇率，TOKENS 模式保留原始额度。
 */
export function quotaInfo(status) {
  const perUnit = Number(status?.quota_per_unit) > 0 ? Number(status.quota_per_unit) : 500000;
  const displayType = String(status?.quota_display_type ?? "").toUpperCase();
  const currency = status?.display_in_currency !== false && displayType !== "TOKENS";
  const symbol =
    displayType === "CNY"
      ? "¥"
      : displayType === "CUSTOM"
        ? String(status?.custom_currency_symbol ?? "") || "¤"
        : displayType === "USD"
          ? "$"
          : String(status?.custom_currency_symbol ?? "") || "$";
  // USD 汇率为 1，CNY 使用 usd_exchange_rate，CUSTOM 使用自定义汇率，TOKENS 不换算货币。
  const usdRate = Number(status?.usd_exchange_rate ?? status?.price) > 0 ? Number(status?.usd_exchange_rate ?? status?.price) : 1;
  const customRate =
    Number(status?.custom_currency_exchange_rate) > 0 ? Number(status.custom_currency_exchange_rate) : 1;
  const rate =
    displayType === "CNY" ? usdRate : displayType === "CUSTOM" ? customRate : 1;
  return { perUnit, currency, symbol, rate, displayType };
}

/** 按站点设置将额度格式化为金额或原始点数。 */
export function formatQuota(quota, info) {
  const q = Number(quota);
  if (!Number.isFinite(q)) return "—";
  if (!info?.currency) return `${numberText(Math.round(q))} ${t("quota")}`;
  const money = (q / info.perUnit) * (info.rate || 1);
  // 金额不足一个单位时增加小数位，避免小额余额显示为零。
  const digits = Math.abs(money) >= 1 ? 2 : 4;
  return `${info.symbol}${numberText(money, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** 将额度换算为钱包窗口使用的数值，不带货币符号。 */
export function quotaAsNumber(quota, info) {
  const q = Number(quota) || 0;
  if (!info?.currency) return q;
  return Number(((q / info.perUnit) * (info.rate || 1)).toFixed(6));
}

/** 钱包窗口显示的货币单位。 */
export function quotaUnit(info) {
  return info?.currency ? info.symbol || "$" : t("quota");
}
