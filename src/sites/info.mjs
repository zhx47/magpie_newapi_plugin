// 站点设置可跨账号复用；定价依赖账号权限，必须按凭据缓存。
import { getPricing, getStatus } from "../api/account.mjs";
import { caches, cacheKey } from "../shared/cache.mjs";

export function readStatus(base, options = {}) {
  return caches.status.getOr(cacheKey(base, "status"), 10 * 60_000, () => getStatus(base, options));
}

export function readPricing(base, token, userId, options = {}) {
  return caches.pricing.getOr(cacheKey(base, "pricing", token, userId), 60_000, () => getPricing(base, token, userId, options));
}
