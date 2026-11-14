// hyxware 的 token 列表缺少分组和额度，需要读取详情补全。
// 详情中的 group 与 groups 合并去重后，按每个支持的分组展开为一条 token。

import { listTokens, newapiFetch, revealTokenKeys, tokenUsable } from "./api.mjs";
import { isMaskedKey } from "./util.mjs";

/** 使用此适配器的主机名。 */
export const HOSTS = ["hyxware.com"];

/** 限制 token 详情查询的并发数。 */
const DETAIL_CONCURRENCY = 6;

/** 详情查询的启动预算，超过预算后不再发起新查询。 */
const DETAIL_BUDGET_MS = 6000;

/** 缓存 token 详情十分钟，减少同步和创建后重新列举时的重复请求。 */
const details = new Map();
const DETAIL_TTL = 10 * 60_000;

function cachedDetail(key) {
  const hit = details.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    details.delete(key);
    return null;
  }
  return hit.value;
}

function keepDetail(key, value) {
  details.set(key, { value, expires: Date.now() + DETAIL_TTL });
  while (details.size > 256) details.delete(details.keys().next().value);
}

/**
 * 补全 token 详情，并按支持的分组展开。
 * 详情不可用时跳过该 token，避免将未知分组错误归为 default。
 */
export async function readTokens({ base, token, userId = "", fetchImpl, budgetMs = DETAIL_BUDGET_MS } = {}) {
  const listed = await listTokens(base, token, userId, { fetchImpl });
  if (!listed.length) return [];

  const deadline = Date.now() + budgetMs;
  const found = new Map();
  await eachLimited(listed, DETAIL_CONCURRENCY, async (t) => {
    if (!t.id || Date.now() > deadline) return;
    const hit = cachedDetail(`${base}|${t.id}`);
    if (hit) {
      found.set(t.id, hit);
      return;
    }
    try {
      const { payload } = await newapiFetch(base, `/api/token/${t.id}`, { fetchImpl, token, userId });
      const d = payload?.data ?? payload;
      if (d && typeof d === "object") {
        found.set(t.id, d);
        keepDetail(`${base}|${t.id}`, d);
      }
    } catch {
      // 详情读取失败，本轮跳过该 token。
    }
  });

  // 只为可用且 key 带掩码的 token 调用 reveal。
  const need = [];
  for (const t of listed) {
    const d = found.get(t.id);
    if (!d || !tokenUsable(merged(t, d)) || !isMaskedKey(t.key)) continue;
    if (!need.includes(t.id)) need.push(t.id);
  }
  let revealed = new Map();
  if (need.length) {
    try {
      revealed = await revealTokenKeys(base, token, userId, need, { fetchImpl });
    } catch {
      // 无法获取完整 key 时，保留其他 token 的结果。
      revealed = new Map();
    }
  }

  const out = [];
  for (const t of listed) {
    const d = found.get(t.id);
    if (!d) continue;
    const full = merged(t, d);
    const key = revealed.get(t.id) ?? (isMaskedKey(t.key) ? "" : String(t.key ?? "").trim());
    for (const group of groupsServed(t, d)) out.push({ ...full, group, key });
  }
  return out;
}

/** 合并 group 和 groups 并去重；没有分组信息时使用默认分组。 */
export function groupsServed(listed, detail) {
  const names = [];
  const push = (v) => {
    const s = String(v ?? "").trim();
    if (s && !names.includes(s)) names.push(s);
  };
  push(detail?.group);
  for (const g of Array.isArray(detail?.groups) ? detail.groups : []) push(g);
  push(listed?.group);
  return names.length ? names : ["default"];
}

/** 用详情补齐列表中缺少的额度和有效期字段。 */
function merged(t, d) {
  return {
    ...t,
    status: Number(d?.status ?? t.status) || 1,
    expiredTime: d?.expired_time !== undefined ? Number(d.expired_time) || -1 : t.expiredTime,
    remainQuota: d?.remain_quota !== undefined ? Number(d.remain_quota) || 0 : t.remainQuota,
    unlimitedQuota: d?.unlimited_quota !== undefined ? d.unlimited_quota === true : t.unlimitedQuota,
    modelLimitsEnabled: d?.model_limits_enabled !== undefined ? d.model_limits_enabled === true : t.modelLimitsEnabled,
    modelLimits: d?.model_limits !== undefined ? String(d.model_limits ?? "") : t.modelLimits,
  };
}

/** 按并发上限遍历，避免同时发出过多详情请求。 */
async function eachLimited(items, limit, fn) {
  let at = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (at < items.length) await fn(items[at++]);
  });
  await Promise.all(workers);
}
