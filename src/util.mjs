// 共用工具：地址与 key 处理、缓存哈希、额度换算及带超时的 fetch。

import { numberText, t } from "./i18n.mjs";

/** 管理和推理请求统一使用 Codex CLI 格式的 User-Agent，兼容按 UA 过滤请求的站点。 */
export const USER_AGENT = "codex_cli_rs/0.146.1 (Ubuntu 22.4.0; x86_64) WindowsTerminal";

/** 归一化站点地址，保留可选代理子路径，去掉末尾斜杠。 */
export function normalizeBase(input) {
  let s = String(input ?? "").trim();
  if (!s) return "";
  // 没有协议时补 https；显式指定的其他协议不接受。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (!/^https?:\/\//i.test(s)) return "";
  } else {
    s = "https://" + s;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  if (!u.host) return ""; 
  // 去掉末尾的接口前缀，统一站点根地址。
  let path = u.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(v1beta|v1|api)$/i, "");
  u.hash = "";
  u.search = "";
  return `${u.protocol}//${u.host}${path}`;
}

/** 使用主机名作为默认站点标识。 */
export function hostOf(base) {
  try {
    return new URL(base).host;
  } catch {
    return "";
  }
}

/** 清理站点标识中的空格和斜杠，使其可用于模型 ID。 */
export function cleanLabel(input, fallback = "") {
  const s = String(input ?? "").trim();
  if (!s) return fallback;
  return s.replace(/[\s/\\]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || fallback;
}

/** 拼接 base 与路径，不会出现重复斜杠。 */
export function joinURL(base, path) {
  const b = String(base ?? "").replace(/\/+$/, "");
  const p = String(path ?? "").replace(/^\/+/, "");
  return p ? `${b}/${p}` : b;
}

/** 非加密哈希，用于内存缓存键，不用于安全校验。 */
export function hashKey(s) {
  let h = 2166136261;
  const str = String(s ?? "");
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** 密钥显示时只保留前四位和后四位。 */
export function maskSecret(s) {
  const str = String(s ?? "");
  if (!str) return "";
  if (str.length <= 8) return "*".repeat(str.length);
  return `${str.slice(0, 4)}${"*".repeat(10)}${str.slice(-4)}`;
}

/** 将文本中已知的密钥替换为掩码。 */
export function scrubSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets ?? []) {
    const secret = String(s ?? "").trim();
    if (secret.length >= 8 && out.includes(secret)) out = out.split(secret).join(maskSecret(secret));
  }
  return out;
}

/** 清理 API key 两端空白，保留站点或用户提供的格式。 */
export function normalizeApiKey(input) {
  return String(input ?? "").trim();
}

/** 识别列表接口返回的掩码 key，避免将其用于认证。 */
export function isMaskedKey(value) {
  const s = String(value ?? "");
  if (!s) return false;
  return s.includes("*") || s.includes("•");
}

/** 分组名按稳定顺序：default 在前，其余按字母。 */
export function sortGroups(names) {
  return [...new Set(names.filter(Boolean))].sort((a, b) => {
    if (a === "default") return -1;
    if (b === "default") return 1;
    return a.localeCompare(b);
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

/** 为 fetch 设置超时，并转发调用方的取消信号。 */
export async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    const reason = new Error(t("the request timed out after {ms} ms", { ms: timeoutMs }));
    reason.name = "TimeoutError";
    reason.timeoutMs = timeoutMs;
    ctrl.abort(reason);
  }, Math.max(1, timeoutMs));
  const outer = init?.signal;
  const onAbort = () => ctrl.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) ctrl.abort(outer.reason);
    else outer.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener("abort", onAbort);
  }
}
