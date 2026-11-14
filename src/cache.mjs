// 请求缓存与凭据分区。
import { hashKey } from "./util.mjs";

const TTL_MS = 60_000;
const MAX_ENTRIES = 64;

/** 有容量上限的 TTL 缓存，按最近使用顺序淘汰条目。 */
export class TtlCache {
  constructor(ttl = TTL_MS, capacity = MAX_ENTRIES) {
    this.ttl = ttl;
    this.capacity = capacity;
    this.map = new Map();
    this.pending = new Map();
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    // 重新插入以更新最近使用顺序。
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key, value, ttl = this.ttl) {
    this.map.delete(key);
    this.pending.delete(key);
    this.map.set(key, { value, expires: Date.now() + ttl });
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return value;
  }

  delete(key) {
    this.map.delete(key);
    this.pending.delete(key);
  }

  clear() {
    this.map.clear();
    this.pending.clear();
  }

  /** 合并同一项的并发读取；失效后的旧请求不再写回缓存。空结果和失败不缓存。 */
  async getOr(key, ttl, make) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    if (this.pending.has(key)) return this.pending.get(key);
    const request = Promise.resolve().then(make).then((value) => {
      if (this.pending.get(key) === request && !isEmptyAnswer(value)) this.set(key, value, ttl);
      return value;
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }
}

function isEmptyAnswer(value) {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "string") return value === "";
  return false;
}

/** 各类请求的内存缓存，凭据通过哈希参与分区。 */
export const caches = {
  status: new TtlCache(10 * 60_000),
  // 缓存 key 校验结果，减少登录、同步和模型读取之间的重复请求。
  keyCheck: new TtlCache(5 * 60_000),
  pricing: new TtlCache(TTL_MS),
  modelList: new TtlCache(TTL_MS),
  userModels: new TtlCache(TTL_MS),
  usage: new TtlCache(30_000),
};

/** 按站点和调用方提供的分区字段生成缓存键。 */
export function cacheKey(base, ...parts) {
  return JSON.stringify([base, ...parts.map((part) => hashKey(String(part ?? "")))]);
}
