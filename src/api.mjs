// New API 管理接口及模型列表的 HTTP 封装。
// 管理接口可能用 HTTP 200 返回 success: false，因此同时检查状态码和响应内容。

import { USER_AGENT, fetchWithTimeout, isMaskedKey, joinURL } from "./util.mjs";
import { parseChallenge } from "./runanytime.mjs";
import { errorText, t } from "./i18n.mjs";

// 宿主的模型读取有整体超时，单次请求需要预留其他分组的读取时间。
const DEFAULT_TIMEOUT = 8000;
const LIST_TIMEOUT = 10000;

/** 保留 HTTP 状态码、请求地址和站点原始消息的错误。 */
export class ApiError extends Error {
  constructor(message, { status = 0, code = "", url = "", body = "", messageKey = "", messageVars } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.url = url;
    this.body = body;
    this.messageKey = messageKey;
    this.messageVars = messageVars;
  }
}

/** 判断请求是否收到认证或权限拒绝。 */
export function isAuthError(err) {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

/** 从错误代码或响应文本识别 Cloudflare / Turnstile 质询。 */
export function challengeKind(err) {
  if (err?.code === "cf") return "cf";
  if (err?.code === "turnstile") return "turnstile";
  const text = `${err?.message ?? ""} ${err?.body ?? ""}`.toLowerCase();
  if (/turnstile|cf-challenge|__cf_chl_|just a moment|attention required|checking your browser/.test(text)) {
    return /turnstile/.test(text) ? "turnstile" : "cf";
  }
  return "";
}

/** 用统一的错误类型传递质询信息。 */
export class ChallengeError extends ApiError {
  constructor(kind, message, details = {}) {
    const key = kind === "turnstile" ? "the site asks for a Turnstile token" : "the site asks for a Cloudflare challenge";
    super(message || t(key), {
      ...details,
      code: kind,
      messageKey: message ? "" : key,
    });
    this.name = "ChallengeError";
  }
}

function looksLikeChallenge(res, text) {
  const mitigated = (res.headers.get("cf-mitigated") ?? "").toLowerCase();
  if (mitigated === "challenge") return "cf";
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("text/html")) {
    const lower = text.toLowerCase();
    if (lower.includes("just a moment") || lower.includes("cdn-cgi/challenge-platform") || lower.includes("__cf_chl_")) return "cf";
    if (lower.includes("cf-challenge") || lower.includes("attention required")) return "cf";
  }
  const server = (res.headers.get("server") ?? "").toLowerCase();
  if (res.status === 403 && server.includes("cloudflare")) return "cf";
  return "";
}

/** 读取结构化错误消息；非 JSON 响应才截取正文，避免把整个 JSON 显示成错误。 */
function envelopeMessage(payload, text) {
  if (payload && typeof payload === "object") {
    for (const m of [payload.message, payload.error?.message, payload.msg, payload.detail]) {
      if (typeof m === "string" && m.trim()) return m.trim();
    }
    if (payload.error && typeof payload.error === "object" && typeof payload.error.code === "string") return payload.error.code;
    return "";
  }
  const s = String(text ?? "").trim();
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/**
 * 发送站点请求：token 用于管理接口，apiKey 按推理协议设置认证头。
 * 已知 userId 时附带 New-Api-User，兼容要求该字段的站点。
 */
export async function newapiFetch(base, path, options = {}) {
  try {
    return await newapiFetchOnce(base, path, options);
  } catch (e) {
    // 连接失败且未禁用重试时再请求一次；收到 HTTP 响应后不在这里重试。
    if (e instanceof ApiError && e.status === 0 && e.code !== "cancelled" && options.retry !== false) {
      await new Promise((r) => setTimeout(r, 150));
      return newapiFetchOnce(base, path, { ...options, retry: false });
    }
    throw e;
  }
}

async function newapiFetchOnce(base, path, options = {}) {
  const {
    method = "GET",
    token = "",
    apiKey = "",
    authStyle = "bearer",
    userId = "",
    body,
    query,
    headers: extra,
    timeout = DEFAULT_TIMEOUT,
    fetchImpl = globalThis.fetch,
    signal,
  } = options;

  let url = joinURL(base, path);
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      qs.set(k, String(v));
    }
    const s = qs.toString();
    if (s) url += (url.includes("?") ? "&" : "?") + s;
  }

  const headers = { accept: "application/json", "user-agent": USER_AGENT };
  for (const [k, v] of Object.entries(extra ?? {})) headers[k] = String(v);
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  else if (apiKey) {
    if (authStyle === "anthropic") headers["x-api-key"] = apiKey;
    else if (authStyle === "gemini") headers["x-goog-api-key"] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  }
  if (userId) headers["New-Api-User"] = String(userId);

  let res;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      },
      timeout,
    );
  } catch (e) {
    if (signal?.aborted || e?.name === "AbortError") throw new ApiError(t("the request was cancelled"), {
      url, code: "cancelled", messageKey: "the request was cancelled",
    });
    if (e?.name === "TimeoutError") throw new ApiError(errorText(e), {
      url, code: "timeout", messageKey: Number.isFinite(e.timeoutMs) ? "the request timed out after {ms} ms" : "the request timed out",
      messageVars: { ms: e.timeoutMs },
    });
    // 保留 cause 中的 DNS、连接或证书错误，便于定位 fetch failed 的具体原因。
    const cause = e?.cause?.code ?? e?.cause?.errno ?? "";
    const why = cause ? `${errorText(e)} (${cause})` : errorText(e);
    throw new ApiError(t("could not reach {url}: {why}", { url, why }), { url });
  }

  const text = await res.text();
  const kind = looksLikeChallenge(res, text);
  if (kind) throw new ChallengeError(kind, "", { status: res.status, url, body: text.slice(0, 500) });

  let payload;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }

  if (!res.ok) {
    const message = envelopeMessage(payload, text);
    throw new ApiError(message || t("the site returned HTTP {status}", { status: res.status }), {
      status: res.status,
      url,
      body: text.slice(0, 500),
      messageKey: message ? "" : "the site returned HTTP {status}",
      messageVars: { status: res.status },
    });
  }

  if (payload && typeof payload === "object" && payload.success === false) {
    const message = envelopeMessage(payload, text);
    const turnstile = /turnstile/i.test(message) || /captcha/i.test(message);
    if (turnstile) throw new ChallengeError("turnstile", message, { status: res.status, url, body: text.slice(0, 500) });
    throw new ApiError(message || t("New API refused the request"), {
      status: res.status, url, body: text.slice(0, 500), messageKey: message ? "" : "New API refused the request",
    });
  }

  return { payload, status: res.status, url, text };
}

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

/**
 * 依次尝试 GET /api/user/self/groups 和 /api/user/groups。
 * 404、连接失败或空结果时尝试下一个地址；认证拒绝向上传递。
 */
export async function getUserGroups(base, token, userId, opts = {}) {
  const paths = ["/api/user/self/groups", "/api/user/groups"];
  let lastError;
  for (const path of paths) {
    try {
      const { payload } = await newapiFetch(base, path, { ...opts, token, userId });
      const groups = parseGroupPayload(payload);
      if (Object.keys(groups).length) return groups;
    } catch (e) {
      if (e instanceof ChallengeError) throw e;
      lastError = e;
      if (isAuthError(e)) throw e;
      const status = /** @type {ApiError} */ (e)?.status;
      if (status !== 404 && status !== 0) throw e;
    }
  }
  if (lastError) return {};
  return {};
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

/** 兼容 token 列表直接返回数组或 data.items 的响应格式。 */
function parseTokenPage(payload) {
  const data = payload?.data ?? payload ?? {};
  const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  const total = Number(data?.total) || items.length;
  return { items, total };
}

/**
 * 分页读取 token，每页 100 条，最多十页。
 * key 可能是明文或掩码；掩码需要通过 revealTokenKeys 获取完整值。
 */
export async function listTokens(base, token, userId, opts = {}) {
  const pageSize = 100;
  const maxPages = 10;
  const all = [];
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    const { payload } = await newapiFetch(base, "/api/token/", {
      ...opts,
      token,
      userId,
      query: { p: page, page_size: pageSize, size: pageSize },
      timeout: LIST_TIMEOUT,
    });
    const { items, total: t } = parseTokenPage(payload);
    total = t || total;
    all.push(...items);
    if (items.length < pageSize) break;
    if (total && all.length >= total) break;
  }

  return all.map((item, index) => {
    const group = String(item.group ?? item.token_group ?? item.group_name ?? "").trim();
    const autoGroups = Array.isArray(item.auto_groups)
      ? item.auto_groups.map(String)
      : typeof item.auto_groups === "string" && item.auto_groups
        ? (() => {
            try {
              const v = JSON.parse(item.auto_groups);
              return Array.isArray(v) ? v.map(String) : [];
            } catch {
              return [];
            }
          })()
        : [];
    return {
      id: Number(item.id) || 0,
      name: String(item.name ?? `token-${index + 1}`),
      key: String(item.key ?? ""),
      group,
      autoGroups,
      status: Number(item.status ?? 1),
      expiredTime: Number(item.expired_time ?? -1),
      remainQuota: Number(item.remain_quota) || 0,
      unlimitedQuota: item.unlimited_quota === true,
      modelLimitsEnabled: item.model_limits_enabled === true,
      modelLimits: String(item.model_limits ?? ""),
      allowUserQuotaQuery: item.allow_user_quota_query !== false,
      accessedTime: Number(item.accessed_time) || 0,
      raw: item,
    };
  });
}

/** 过滤已禁用、已过期或额度耗尽的 token。 */
export function tokenUsable(t, now = Date.now() / 1000) {
  if (!t) return false;
  if (t.status === 2 || t.status === 3) return false; // 已禁用 / 已过期
  if (t.expiredTime > 0 && t.expiredTime < now) return false;
  if (!t.unlimitedQuota && t.remainQuota <= 0) return false;
  return true;
}

/**
 * 先批量获取 key，再逐个获取缺少的项；返回成功获取的结果。
 * 质询错误向上传递，其他失败由调用方处理缺少的 key。
 */
export async function revealTokenKeys(base, token, userId, ids, opts = {}) {
  const keys = new Map();
  const pending = [...new Set(ids.filter((id) => Number(id) > 0))];
  if (!pending.length) return keys;

  if (!opts.skipBatch) {
    for (let i = 0; i < pending.length; i += 100) {
      const chunk = pending.slice(i, i + 100);
      try {
        const { payload } = await newapiFetch(base, "/api/token/batch/keys", {
          ...opts,
          token,
          userId,
          method: "POST",
          body: { ids: chunk },
        });
        const map = payload?.data?.keys ?? payload?.keys ?? {};
        for (const [id, key] of Object.entries(map)) {
          const k = String(key ?? "").trim();
          if (k && !isMaskedKey(k)) keys.set(Number(id), k);
        }
      } catch (e) {
        // 批量获取失败后仍可尝试单个 token 接口。
        if (e instanceof ChallengeError) throw e;
      }
    }
  }

  for (const id of pending) {
    if (keys.has(id)) continue;
    const key = await revealOne(base, token, userId, id, opts);
    if (key) keys.set(id, key);
  }
  return keys;
}

/**
 * 先用 POST 获取 key；方法不支持或未返回明文时尝试 GET。
 * 不接受掩码；未取得完整 key 时返回 null，质询错误向上传递。
 */
export async function revealOne(base, token, userId, id, opts = {}) {
  for (const method of ["POST", "GET"]) {
    try {
      const { payload } = await newapiFetch(base, `/api/token/${id}/key`, { ...opts, token, userId, method });
      const key = String(payload?.data?.key ?? payload?.key ?? "").trim();
      if (key && !isMaskedKey(key)) return key;
    } catch (e) {
      if (e instanceof ChallengeError) throw e;
      // 认证拒绝不再切换方法；只有 404 / 405 表示可尝试其他方法。
      if (isAuthError(e)) return null;
      const status = /** @type {ApiError} */ (e)?.status;
      if (status !== 404 && status !== 405) return null;
    }
  }
  return null;
}

/** POST /api/token/ 创建分组 token。响应通常不含 ID 和 key，创建后需重新查询。 */
export async function createToken(base, token, userId, group, name, opts = {}) {
  await newapiFetch(base, "/api/token/", {
    ...opts,
    token,
    userId,
    method: "POST",
    body: {
      name: String(name).slice(0, 50),
      unlimited_quota: true,
      expired_time: -1,
      remain_quota: 0,
      allow_ips: "",
      model_limits_enabled: false,
      model_limits: "",
      group: String(group),
    },
  });
}

/** 用推理 key 调用 GET /v1/models，读取该 key 可使用的模型。 */
export async function listModelsForKey(base, key, opts = {}) {
  const { payload } = await newapiFetch(base, "/v1/models", {
    ...opts,
    apiKey: key,
    timeout: opts.timeout ?? LIST_TIMEOUT,
  });
  const data = payload?.data ?? payload?.models ?? [];
  const out = [];
  if (Array.isArray(data)) {
    for (const item of data) {
      const id = typeof item === "string" ? item : String(item?.id ?? "");
      if (id) out.push(id);
    }
  } else if (data && typeof data === "object") {
    // Gemini 风格：{ models: [ { name: "models/x" } ] }
    for (const item of data.models ?? []) {
      const raw = String(item?.name ?? item?.id ?? "");
      if (raw) out.push(raw.replace(/^models\//, ""));
    }
  }
  return [...new Set(out)];
}

/** GET /api/user/models?group=：模型广场不可用时的后备列表。 */
export async function listUserModels(base, token, userId, group, opts = {}) {
  const { payload } = await newapiFetch(base, "/api/user/models", {
    ...opts,
    token,
    userId,
    query: group ? { group } : undefined,
  });
  const data = payload?.data ?? [];
  if (Array.isArray(data)) return data.map(String).filter(Boolean);
  if (data && typeof data === "object") return Object.keys(data).filter(Boolean);
  return [];
}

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
