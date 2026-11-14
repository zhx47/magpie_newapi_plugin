// 账号、站点设置、分组与模型定价接口。
import { ChallengeError, newapiFetch } from "./transport.mjs";
import { apiForVersion } from "./version.mjs";

/** GET /api/status：额度单位、货币显示及签到设置。 */
export async function getStatus(base, opts = {}) {
  const { payload } = await newapiFetch(base, "/api/status", { ...opts, timeout: opts.timeout ?? 8000 });
  const data = payload?.data ?? payload ?? {};
  return {
    version: String(data.version ?? ""),
    systemName: String(data.system_name ?? ""),
    logo: String(data.logo ?? ""),
    quotaPerUnit: Number(data.quota_per_unit) > 0 ? Number(data.quota_per_unit) : 500000,
    displayInCurrency: data.display_in_currency !== false,
    quotaDisplayType: String(data.quota_display_type ?? ""),
    customCurrencySymbol: String(data.custom_currency_symbol ?? ""),
    customCurrencyExchangeRate: Number(data.custom_currency_exchange_rate) || 1,
    usdExchangeRate: Number(data.usd_exchange_rate) > 0 ? Number(data.usd_exchange_rate) : Number(data.price) > 0 ? Number(data.price) : 1,
    checkinEnabled: data.checkin_enabled === true,
    turnstile: data.turnstile_check === true || data.turnstile === true,
    turnstileSiteKey: String(data.turnstile_site_key ?? ""),
    raw: data,
  };
}

/** GET /api/user/self：用户身份、分组和额度信息。 */
export async function getUserSelf(base, token, userId, opts = {}) {
  const { payload } = await newapiFetch(base, "/api/user/self", { ...opts, token, userId });
  const data = payload?.data ?? payload ?? {};
  return {
    id: Number(data.id) || 0,
    username: String(data.username ?? ""),
    displayName: String(data.display_name ?? ""),
    group: String(data.group ?? ""),
    quota: Number(data.quota) || 0,
    usedQuota: Number(data.used_quota) || 0,
    requestCount: Number(data.request_count) || 0,
    affQuota: Number(data.aff_quota) || 0,
    raw: data,
  };
}

function parseGroupPayload(payload) {
  const data = payload?.data ?? payload ?? {};
  const out = {};
  if (!data || typeof data !== "object") return out;
  if (Array.isArray(data)) {
    // 有些分支直接返回一串名字。
    for (const item of data) {
      if (typeof item === "string" && item.trim()) out[item.trim()] = { ratio: 0, desc: "" };
      else if (item && typeof item === "object") {
        const name = String(item.group ?? item.name ?? item.key ?? "").trim();
        if (name) out[name] = { ratio: Number(item.ratio) || 0, desc: String(item.desc ?? item.description ?? "") };
      }
    }
    return out;
  }
  for (const [name, value] of Object.entries(data)) {
    if (!name.trim()) continue;
    if (value && typeof value === "object") {
      out[name] = {
        ratio: Number(value.ratio) || 0,
        desc: String(value.desc ?? value.description ?? ""),
      };
    } else {
      out[name] = { ratio: Number(value) || 0, desc: "" };
    }
  }
  return out;
}

/** 已知版本使用对应的分组接口；未知版本只在 404 时使用旧地址。 */
export async function getUserGroups(base, token, userId, opts = {}) {
  const api = apiForVersion(opts.version);
  try {
    const { payload } = await newapiFetch(base, api.groups, { ...opts, token, userId });
    return parseGroupPayload(payload);
  } catch (error) {
    if (api.keys !== "unknown" || error.status !== 404) throw error;
    try {
      const { payload } = await newapiFetch(base, "/api/user/groups", { ...opts, token, userId });
      return parseGroupPayload(payload);
    } catch (fallback) {
      if (fallback.status === 404) return {};
      throw fallback;
    }
  }
}

/**
 * GET /api/pricing：模型、分组、端点类型和定价信息。
 * 读取失败返回 null，质询错误向上传递，调用方可使用后备模型列表。
 */
export async function getPricing(base, token, userId, opts = {}) {
  let payload;
  try {
    ({ payload } = await newapiFetch(base, "/api/pricing", {
      ...opts,
      token,
      userId,
      timeout: opts.timeout ?? 15000,
    }));
  } catch (e) {
    if (e instanceof ChallengeError) throw e;
    return null;
  }

  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const models = new Map();
  for (const item of list) {
    const name = String(item?.model_name ?? item?.model ?? "").trim();
    if (!name) continue;
    models.set(name.toLowerCase(), {
      model: name,
      groups: Array.isArray(item.enable_groups) ? item.enable_groups.map(String) : [],
      endpoints: Array.isArray(item.supported_endpoint_types) ? item.supported_endpoint_types.map(String) : [],
      quotaType: Number(item.quota_type) || 0,
      modelRatio: Number(item.model_ratio) || 0,
      modelPrice: Number(item.model_price) || 0,
      completionRatio: Number(item.completion_ratio) || 0,
      cacheRatio: item.cache_ratio === undefined ? undefined : Number(item.cache_ratio),
      ownerBy: String(item.owner_by ?? ""),
    });
  }

  const groupRatio = {};
  for (const [name, value] of Object.entries(payload?.group_ratio ?? {})) {
    const n = Number(value);
    if (Number.isFinite(n)) groupRatio[name] = n;
  }
  const usableGroup = {};
  for (const [name, desc] of Object.entries(payload?.usable_group ?? {})) {
    usableGroup[name] = String(desc ?? "");
  }
  const autoGroups = Array.isArray(payload?.auto_groups) ? payload.auto_groups.map(String) : [];
  return { models, groupRatio, usableGroup, autoGroups, pricingVersion: String(payload?.pricing_version ?? "") };
}
