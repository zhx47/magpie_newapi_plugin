// 登录和同步共用的 token 选择、明文获取、创建和 key 校验。
import { createToken, revealTokenKeys, tokenUsable } from "../api/tokens.mjs";
import { ChallengeError, isAuthError } from "../api/transport.mjs";
import { listModelsForKey } from "../api/models.mjs";
import { readTokenList, siteFor } from "../sites/registry.mjs";
import { caches, cacheKey } from "../shared/cache.mjs";
import { cleanLabel, isMaskedKey, normalizeApiKey } from "../shared/util.mjs";

/** 普通站点每组选择 ID 最大的可用 token；适配器在传入前处理自己的选取规则。 */
export function selectTokens(tokens, groups, defaultGroup = "default") {
  const wanted = groups ? new Set(groups) : null;
  const chosen = new Map();
  for (const token of tokens ?? []) {
    if (!tokenUsable(token)) continue;
    const group = token.group || defaultGroup;
    if (wanted && !wanted.has(group)) continue;
    if (!chosen.has(group) || token.id > chosen.get(group).id) chosen.set(group, token);
  }
  return chosen;
}

/** 明文直接使用，只为选中的掩码或空 key 调用对应版本的读取接口。 */
export async function keysFromTokens({ base, token, userId, groups, tokens, defaultGroup, version, fetchImpl, signal }) {
  const chosen = selectTokens(tokens, groups, defaultGroup);
  const keys = {};
  const ids = [];
  for (const [group, item] of chosen) {
    const key = String(item.key ?? "").trim();
    if (key && !isMaskedKey(key)) keys[group] = key;
    else ids.push(item.id);
  }
  if (ids.length && !signal?.aborted) {
    try {
      const revealed = await revealTokenKeys(base, token, userId, ids, { version, fetchImpl, signal });
      for (const [group, item] of chosen) {
        if (revealed.has(item.id)) keys[group] = revealed.get(item.id);
      }
    } catch (error) {
      if (error.code === "cancelled") throw error;
      // 已有明文仍可用，读取不到的分组继续由问答处理。
    }
  }
  return keys;
}

let sequence = 0;

/**
 * 为确实没有可用 token 的分组创建 key。多组创建完成后只读取一次列表。
 * attempted 只记录已发起的创建，避免预算耗尽时把未处理的分组标为已尝试。
 */
export async function createKeys(context) {
  const { base, token, userId, label, groups, tokens, signal } = context;
  const keys = {};
  const attempted = [];
  if (!Array.isArray(tokens)) return { keys, attempted };
  const site = siteFor(base, context.specialHosts);
  if (site?.createKey) {
    for (const group of groups) {
      if (signal?.aborted) break;
      attempted.push(group);
      const key = await site.createKey({ ...context, group, name: tokenName(label, group) }).catch(() => undefined);
      if (key) keys[group] = key;
    }
    return { keys, attempted };
  }
  const existing = selectTokens(tokens, groups);
  const names = new Map();
  const before = new Set((tokens ?? []).map((item) => item.id));
  for (const group of groups) {
    if (signal?.aborted) break;
    // token 已存在但无法读取 key 时，不再创建第二个 token。
    if (existing.has(group)) continue;
    const name = tokenName(label, group);
    attempted.push(group);
    try {
      await createToken(base, token, userId, group, name, context);
      names.set(group, name);
    } catch {
      // 创建失败的分组保留尝试记录，其他分组继续。
    }
  }
  if (!names.size || signal?.aborted) return { keys, attempted };
  try {
    const after = await readTokenList(context);
    const made = after.filter((item) => !before.has(item.id) && names.has(item.group || "default"));
    // 同时有外部创建时，优先匹配本次提交的名称。
    const exact = made.filter((item) => names.get(item.group || "default") === item.name);
    const namedGroups = new Set(exact.map((item) => item.group || "default"));
    const candidates = [...exact, ...made.filter((item) => !namedGroups.has(item.group || "default"))];
    Object.assign(keys, await keysFromTokens({ ...context, tokens: candidates, groups: [...names.keys()] }));
  } catch {
    // 创建可能成功但明文不可读取；调用方记录 attempted，避免再次创建。
  }
  return { keys, attempted };
}

function tokenName(label, group) {
  const stamp = `${Date.now().toString(36)}${(++sequence).toString(36)}`;
  const safe = String(group).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 16);
  return `magpie-${cleanLabel(label, "site").slice(0, 12)}-${safe}-${stamp}`.slice(0, 50);
}

/** 与模型读取共用缓存。只有明确的认证拒绝才判定 key 失效。 */
export async function checkKey(base, group, key, options = {}) {
  const normalized = normalizeApiKey(key);
  if (!normalized) return { ok: false, why: "no key" };
  const id = cacheKey(base, group || "_", normalized);
  const cached = caches.keyCheck.get(id);
  if (cached) return cached;
  try {
    const models = await caches.modelList.getOr(id, 60_000, () => listModelsForKey(base, normalized, options));
    return caches.keyCheck.set(id, { ok: true, models }, 5 * 60_000);
  } catch (error) {
    if (isAuthError(error) && !(error instanceof ChallengeError)) return caches.keyCheck.set(id, { ok: false, why: "refused" });
    return { ok: false, why: error instanceof ChallengeError ? "captcha" : "unreachable", transient: true };
  }
}
