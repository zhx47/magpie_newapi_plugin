// 账号状态保存在 Magpie 的 metadata 中，插件不另存账号文件。
// groups 按分组保存 ratio、desc、key、problem（refused / gone）和 tried。
// 每组保留一个 key；tried 表示已尝试创建但未取得 key，避免重复创建。

import fs from "node:fs";
import path from "node:path";

import { hashKey, isMaskedKey, normalizeApiKey, normalizeBase, sortGroups } from "./util.mjs";

const TTL_MS = 60_000;
const MAX_ENTRIES = 64;

/** 有容量上限的 TTL 缓存，按最近使用顺序淘汰条目。 */
export class TtlCache {
  constructor(ttl = TTL_MS) {
    this.ttl = ttl;
    this.map = new Map();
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
    this.map.set(key, { value, expires: Date.now() + ttl });
    while (this.map.size > MAX_ENTRIES) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return value;
  }

  delete(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  /** 命中则返回，否则查询后缓存。失败、null、空数组和空字符串不缓存。 */
  async getOr(key, ttl, make) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const value = await make();
    if (isEmptyAnswer(value)) return value;
    return this.set(key, value, ttl);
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
  return [base, ...parts.map((p) => (typeof p === "string" && p.length > 24 ? hashKey(p) : String(p ?? "")))].join("|");
}

// 分组 key 与账号视图

/**
 * 返回分组当前可用于推理的 key 列表。
 * 每组最多一个 key，存在问题标记时返回空列表。
 */
export function keysToTry(groups, group) {
  const entry = groupsOf({ groups })[group];
  if (!entry?.key || entry.problem) return [];
  return [entry.key];
}

/** 某分组持有的 key，诊断用。 */
export function nextKey(groups, group) {
  return groupsOf({ groups })[group]?.key ?? "";
}

/** 归一化分组字段，过滤掩码 key 和无效属性。 */
export function groupsOf(md) {
  const out = {};
  for (const [name, value] of Object.entries(md?.groups ?? {})) {
    const group = String(name ?? "").trim();
    if (!group) continue;
    const raw = value && typeof value === "object" ? value : {};
    const key = normalizeApiKey(raw.key);
    const entry = {};
    if (Number(raw.ratio) > 0) entry.ratio = Number(raw.ratio);
    if (typeof raw.desc === "string" && raw.desc) entry.desc = raw.desc;
    if (key && !isMaskedKey(key)) entry.key = key;
    if (typeof raw.problem === "string" && raw.problem) entry.problem = raw.problem;
    if (raw.tried === true) entry.tried = true;
    out[group] = entry;
  }
  return out;
}

/** 某分组的 key，没有就返回空串。 */
export function keyOf(md, group) {
  return groupsOf(md)[group]?.key ?? "";
}

/** 判断分组是否有无问题标记的 key。 */
export function usable(md, group) {
  const g = groupsOf(md)[group];
  return !!g?.key && !g.problem;
}

/** 按稳定顺序返回没有 key 且尚未尝试创建的分组。 */
export function groupsMissing(md) {
  return sortGroups(
    Object.entries(groupsOf(md))
      .filter(([, g]) => !g.key && !g.tried)
      .map(([name]) => name),
  );
}

/** 返回带问题标记的分组，例如 key 被拒或分组已移除。 */
export function groupsNeedingAttention(md) {
  return sortGroups(
    Object.entries(groupsOf(md))
      .filter(([, g]) => Boolean(g.problem))
      .map(([name]) => name),
  );
}

/** 复用统一的分组排序：default 在前，其余按名称。 */
export { sortGroups };

/** 统一读取账号的地址、访问令牌和用户 ID，兼容不同保存位置。 */
export function accountOf(auth) {
  const md = auth?.metadata ?? {};
  return {
    md,
    base: String(md.baseURL ?? ""),
    token: String(auth?.key ?? md.accessToken ?? ""),
    userId: String(md.userId ?? ""),
  };
}

/** 将 accountOf 读取的访问令牌补入 metadata，供只接收 metadata 的函数使用。 */
export function runtimeMd(auth) {
  const { md, base, token, userId } = accountOf(auth);
  return { ...md, baseURL: base, accessToken: token, userId };
}

/** 从 Magpie 配置目录的 plugin-auth.json 读取本插件已有账号，供登录选择器复用。 */
export function knownAccounts(directory) {
  if (!directory) return [];
  let all;
  try {
    all = JSON.parse(fs.readFileSync(path.join(directory, "plugin-auth.json"), "utf8"));
  } catch {
    return [];
  }
  const out = [];
  for (const [key, auth] of Object.entries(all ?? {})) {
    if (!key.startsWith("newapi")) continue;
    const md = auth?.metadata ?? {};
    const base = String(md.baseURL ?? "");
    if (!base || !auth?.key) continue;
    out.push({
      key,
      base,
      userId: String(md.userId ?? ""),
      username: String(md.username ?? ""),
      siteLabel: String(md.siteLabel ?? ""),
      accountId: String(md.accountId ?? md.email ?? key),
      accessToken: String(auth.key),
      groups: Object.keys(groupsOf(md)),
      checkin: String(md.checkin ?? "auto"),
      metadata: md,
    });
  }
  return out.sort((a, b) => a.accountId.localeCompare(b.accountId));
}

/** 按站点地址和访问令牌查找已有账号，保留之前保存的分组与手填 key。 */
export function savedAccount(directory, base, token) {
  const site = normalizeBase(base);
  const tok = String(token ?? "");
  if (!site || !tok) return null;
  const mine = knownAccounts(directory).filter((a) => normalizeBase(a.base) === site && a.accessToken === tok);
  if (!mine.length) return null;
  // 重复账号选择分组最多的一份，优先保留较完整的状态。
  return mine.reduce((best, a) => (a.groups.length > best.groups.length ? a : best));
}
