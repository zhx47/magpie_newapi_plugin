// token 列举、创建及明文 key 读取。
import { ChallengeError, newapiFetch } from "./transport.mjs";
import { isMaskedKey } from "../shared/util.mjs";
import { apiForVersion } from "./version.mjs";
import { TtlCache, cacheKey } from "../shared/cache.mjs";
import { mapLimited } from "../shared/async.mjs";
const methods = new TtlCache(10 * 60_000);
const LIST_TIMEOUT = 10000;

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
  if (t.status !== 1) return false; // 只使用启用状态，排除禁用、过期和耗尽。
  if (t.expiredTime > 0 && t.expiredTime < now) return false;
  if (!t.unlimitedQuota && t.remainQuota <= 0) return false;
  return true;
}

/** 按版本选择明文读取接口；只为版本不明的站点探测一次 POST/GET 差异。 */
export async function revealTokenKeys(base, token, userId, ids, opts = {}) {
  const keys = new Map();
  const pending = [...new Set(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const mode = apiForVersion(opts.version).keys;
  if (!pending.length || mode === "plain" || opts.signal?.aborted) return keys;
  if (mode === "batch") {
    for (let i = 0; i < pending.length && !opts.signal?.aborted; i += 100) {
      const chunk = pending.slice(i, i + 100);
      try {
        const { payload } = await newapiFetch(base, "/api/token/batch/keys", {
          ...opts, token, userId, method: "POST", body: { ids: chunk },
        });
        const found = payload?.data?.keys ?? payload?.keys ?? {};
        for (const id of chunk) {
          const key = plainKey(found[id]);
          if (key) keys.set(id, key);
        }
      } catch (error) {
        if (error instanceof ChallengeError || error.code === "cancelled") throw error;
        // 已知批量接口失败时不再逐个尝试，缺少的 key 交由用户填写。
        return keys;
      }
    }
    return keys;
  }
  const partition = cacheKey(base, "key-method", token, userId);
  const read = async (id) => {
    const method = mode === "unknown" ? methods.get(partition) ?? "POST" : "POST";
    if (method === "none") return;
    const request = async (verb) => {
      const { payload } = await newapiFetch(base, `/api/token/${id}/key`, { ...opts, token, userId, method: verb });
      return plainKey(payload?.data?.key ?? payload?.key);
    };
    try {
      const key = await request(method);
      if (mode === "unknown") methods.set(partition, method);
      if (key) keys.set(id, key);
    } catch (error) {
      if (error instanceof ChallengeError || error.code === "cancelled") throw error;
      if (mode !== "unknown" || methods.get(partition) || method !== "POST" || ![404, 405].includes(error.status)) return;
      methods.set(partition, "GET");
      try {
        const key = await request("GET");
        if (key) keys.set(id, key);
      } catch (error) {
        if (error instanceof ChallengeError || error.code === "cancelled") throw error;
        if ([404, 405].includes(error.status)) methods.set(partition, "none");
      }
    }
  };
  // 先确定未知站点的方法，剩余 ID 可并发读取，不重复探测。
  if (mode === "unknown") await read(pending.shift());
  await mapLimited(pending, 6, read, opts.signal);
  return keys;
}

function plainKey(value) {
  const key = String(value ?? "").trim();
  return key && !isMaskedKey(key) ? key : "";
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
