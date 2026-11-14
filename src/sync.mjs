// 同步站点分组、补充分组 key 并更新可用状态。
// 由用量和签到钩子调用；模型钩子只读取信息，不创建 token 或写回账号。

import {
  ChallengeError,
  createToken,
  isAuthError,
  listModelsForKey,
  revealTokenKeys,
  tokenUsable,
} from "./api.mjs";
import { accountGroups, groupsFromTokens, readSiteGroups, readTokenList, siteFor } from "./sites.mjs";
import { caches, cacheKey, groupsOf, sortGroups } from "./state.mjs";
import { cleanLabel, isMaskedKey, normalizeApiKey } from "./util.mjs";
import { t } from "./i18n.mjs";

/** 同一账号的同步间隔，强制同步不受此限制。 */
export const SYNC_EVERY_MS = 10 * 60_000;

/** 同步时间保存在内存中，不依赖 metadata 是否发生变化并写回。 */
const lastSync = new Map();

/**
 * 用 /v1/models 校验 key，与模型读取共用缓存。
 * 返回 ok、失败原因 why，以及连接失败时的 transient 标记。
 */
export async function checkKey(base, group, key, { fetchImpl } = {}) {
  const k = normalizeApiKey(key);
  if (!k) return { ok: false, why: "no key" };
  const cache = cacheKey(base, group || "_", k);
  const verdict = caches.keyCheck.get(cache);
  if (verdict) return verdict;

  let out;
  try {
    const models = await caches.modelList.getOr(cache, 60_000, () => listModelsForKey(base, k, { fetchImpl }));
    out = { ok: true, models };
  } catch (e) {
    if (e instanceof ChallengeError) return { ok: false, why: "captcha" };
    if (isAuthError(e)) out = { ok: false, why: "refused" };
    else if (e?.status === 0) return { ok: false, why: "unreachable", transient: true };
    else out = { ok: false, why: "refused" };
  }
  // 连接失败不缓存，后续调用可以重新校验。
  if (!out.transient) caches.keyCheck.set(cache, out, 5 * 60_000);
  return out;
}

/** 读取站点分组。空结果或普通读取失败返回 null，认证与质询错误向上传递。 */
export async function readGroups({ base, token, userId, fetchImpl, specialHosts }) {
  try {
    const groups = await readSiteGroups({ base, token, userId, fetchImpl, specialHosts });
    return Object.keys(groups).length ? groups : null;
  } catch (e) {
    if (e instanceof ChallengeError || isAuthError(e)) throw e;
    return null;
  }
}

/**
 * 按传入列表顺序，为每组选择第一个可用 token。
 * 明文 key 直接使用，掩码通过 reveal 获取；此函数不创建 token。
 */
export async function keysFromTokens({ base, token, userId, groups, tokens, fetchImpl }) {
  const found = {};
  const wanted = new Set(groups ?? []);
  const newest = new Map();
  for (const t of (tokens ?? []).filter((x) => tokenUsable(x))) {
    const group = t.group || "default";
    if (!wanted.has(group) || newest.has(group)) continue;
    newest.set(group, t);
  }
  if (!newest.size) return found;

  // 只有掩码或空 key 才需要调用 reveal。
  const need = [];
  for (const [group, tk] of newest) {
    const listed = String(tk.key ?? "").trim();
    if (listed && !isMaskedKey(listed)) found[group] = listed;
    else need.push(tk.id);
  }
  if (!need.length) return found;

  try {
    const revealed = await revealTokenKeys(base, token, userId, need, { fetchImpl });
    for (const [group, tk] of newest) {
      const key = revealed.get(tk.id);
      if (key) found[group] = key;
    }
  } catch {
    // 保留已获取的 key，缺少的由调用方继续处理。
  }
  return found;
}

/**
 * 为一个分组创建 token 并读取 key，失败返回 undefined。
 * 按创建前后新增的 ID 查找 token，避免站点截断或修改名称导致匹配失败。
 */
export async function createKey({ base, token, userId, label, group, tokens, fetchImpl, specialHosts }) {
  const before = new Set((tokens ?? []).map((t) => t.id));
  const stamp = Date.now().toString(36).slice(-5);
  const safe = String(group).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 20);
  const name = `magpie-${cleanLabel(label, "site")}-${safe}-${stamp}`.slice(0, 50);

  const site = siteFor(base, specialHosts);
  if (site?.createKey) {
    try {
      return await site.createKey({ base, token, userId, group, name, fetchImpl });
    } catch {
      return undefined;
    }
  }

  try {
    await createToken(base, token, userId, group, name, { fetchImpl });
  } catch {
    return undefined;
  }
  try {
    // 适配后的 token 列表已按分组展开，使用 group 匹配新 token。
    const after = await readTokenList({ base, token, userId, fetchImpl, specialHosts });
    const made = after.filter((t) => (t.group || "default") === group).filter((t) => !before.has(t.id)).sort((a, b) => b.id - a.id)[0];
    if (!made) return undefined;
    const revealed = await revealTokenKeys(base, token, userId, [made.id], { fetchImpl });
    return revealed.get(made.id);
  } catch {
    return undefined;
  }
}

/**
 * 返回更新后的 groups、是否变化的 changed 和诊断 notes。
 * 站点信息不完整时保留已有分组与 key。
 */
export async function syncAccount(md, { fetchImpl, autoCreate = false, now = Date.now(), force = false, budgetMs = 8000, specialHosts } = {}) {
  const base = String(md?.baseURL ?? "");
  const token = String(md?.accessToken ?? md?.token ?? "");
  const userId = String(md?.userId ?? "");
  const before = groupsOf(md);
  const notes = [];

  if (!base || !token) return { groups: before, changed: false, notes: [t("not signed in")] };
  const id = `${base}|${userId || "user"}`;
  const last = lastSync.get(id) ?? 0;
  if (!force && now - last < SYNC_EVERY_MS) return { groups: before, changed: false, notes: [] };
  lastSync.set(id, now);

  // 部分步骤受时间预算限制，超时先返回已有结果；Promise.race 不会取消进行中的请求。
  const deadline = now + budgetMs;
  const left = () => deadline - Date.now();
  const inTime = async (p) => {
    let timer;
    try {
      return await Promise.race([
        p,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(0, left()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // 读取站点当前的分组倍率和描述。
  let siteGroups = null;
  try {
    siteGroups = await inTime(readGroups({ base, token, userId, fetchImpl, specialHosts }));
    if (!siteGroups) notes.push(t("the site's groups could not be read"));
  } catch (e) {
    notes.push(`读不到站点的分组：${String(e?.message ?? e).slice(0, 100)}`);
  }

  // 适配站点可能需要从聚合 token 补充可用分组，通用站点无需提前读取 token。
  const special = siteFor(base, specialHosts);
  let tokens = special ? (await inTime(readTokenList({ base, token, userId, fetchImpl, specialHosts }).catch(() => []))) ?? [] : null;
  const extraGroups = special && tokens ? groupsFromTokens(base, tokens, specialHosts) : [];

  // 读取到站点分组时更新表；否则从已有表开始，避免权限或网络问题清除已保存的 key。
  let next = {};
  if (siteGroups) {
    for (const [name, info] of Object.entries(siteGroups)) {
      next[name] = carried(info, before[name]);
    }
    for (const name of extraGroups) {
      if (!(name in next)) next[name] = carried(before[name] ?? {}, before[name]);
    }
    // 已移除的分组标为 gone，保留 key，但不再列模型或用于推理。
    for (const [name, old] of Object.entries(before)) {
      if (name in next) continue;
      next[name] = { ...old, problem: "gone" };
    }
  } else {
    for (const [name, old] of Object.entries(before)) next[name] = { ...old };
    for (const name of extraGroups) {
      if (!(name in next)) next[name] = carried(before[name] ?? {}, before[name]);
    }
  }

  next = accountGroups(base, next, { siteGroups, tokens }, specialHosts);
  const siteNames = Object.keys(next);

  // 先复用已有 token，允许自动创建时再补建缺少的 key。
  let needKeys = sortGroups(siteNames.filter((g) => !next[g]?.key && !next[g]?.tried && next[g]?.problem !== "gone"));
  if (needKeys.length) {
    // 复用上面已读取的 token 列表，通用站点此时才按需读取。
    if (!tokens) {
      tokens = (await inTime(readTokenList({ base, token, userId, fetchImpl, specialHosts }).catch(() => []))) ?? [];
    }
    const found = await keysFromTokens({ base, token, userId, groups: needKeys, tokens, fetchImpl });
    for (const [group, key] of Object.entries(found)) {
      next[group] = { ...next[group], key };
      notes.push(`从站点找到了 ${group} 的 key`);
    }
    needKeys = needKeys.filter((g) => !next[g]?.key);

    if (autoCreate && needKeys.length && left() > 1500) {
      for (const group of needKeys) {
        if (left() <= 0) break;
        const key = await inTime(
          createKey({ base, token, userId, label: md?.siteLabel ?? "", group, tokens, fetchImpl, specialHosts }),
        );
        if (key) {
          next[group] = { ...next[group], key };
          delete next[group].tried;
          notes.push(`为 ${group} 创建了 key`);
        } else {
          next[group] = { ...next[group], tried: true };
        }
      }
    }
  }

  // 校验现有 key；明确失败时标为 refused，连接失败保留原状态。
  await inTime(
    Promise.all(
      sortGroups(Object.keys(next))
        .filter((g) => next[g]?.key && next[g]?.problem !== "gone")
        .map(async (group) => {
          const verdict = await checkKey(base, group, next[group].key, { fetchImpl });
          if (verdict.ok) {
            if (next[group].problem === "refused") delete next[group].problem;
            return;
          }
          if (verdict.transient) {
            notes.push(`${group}: ${verdict.why}`);
            return;
          }
          next[group] = { ...next[group], problem: "refused" };
          notes.push(`${group}: 被站点拒绝`);
        }),
    ),
  );

  if (same(next, before)) return { groups: before, changed: false, notes };
  return { groups: next, changed: true, notes };
}

function same(a, b) {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

/**
 * 合并站点信息与原 key 的状态。
 * 保留原 key 对应的问题；分组重新出现时清除过时的 gone 标记。
 */
function carried(info, old = {}) {
  const entry = {};
  const ratio = Number(info?.ratio);
  if (ratio > 0) entry.ratio = ratio;
  if (typeof info?.desc === "string" && info.desc) entry.desc = info.desc;
  if (old?.key) entry.key = old.key;
  if (old?.problem && old.problem !== "gone" && old.key) entry.problem = old.problem;
  if (!entry.key && old?.tried) entry.tried = true;
  return entry;
}

function sorted(map) {
  return Object.fromEntries(sortGroups(Object.keys(map)).map((k) => [k, map[k]]));
}
