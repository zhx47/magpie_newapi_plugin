// 让账号保持最新。
//
// New API 站点的分组会变：管理员新增、改名或关闭分组，key 也可能被吊销。
// 账号的 metadata 里有一张分组表（见 state.mjs），登录之后只有这个模块写它：
//
//   - 站点提供的每个分组都在表里，带倍率和描述；
//   - 站点已有可用 token 的分组，直接取它的 key；
//   - 站点拒绝某个 key 时，把该分组标成 refused；
//   - 站点不再提供的分组标成 gone，key 仍然保留；
//   - 没有 key 的分组向站点要一次（开了自动创建才要）；
//     要不到就标成 tried，以后不再建第二个。
//
// 它只在 `auth.usage`（10 分钟节流）和 `auth.checkin`（每天一次）里跑，
// 绝不在 `provider.models` 里跑：Magpie 给那个钩子一共 20 秒，
// 还和其他供应商共用，所以它必须是纯读。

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

/** 一次读取信任它上次看到的结果多久。 */
export const SYNC_EVERY_MS = 10 * 60_000;

/**
 * 每个账号上次同步的时间，只放内存。写成 metadata 字段的话，
 * 只有别的东西也变了才会写回，于是分组稳定的账号每次读取都会重新同步
 * ——这正是它取代的那个 bug。
 */
const lastSync = new Map();

/**
 * 一个 key 能不能用：向站点要它能调的模型。这和列举模型时对同一分组发的
 * 是同一个请求，所以共用那个缓存键：登录、同步、列模型加起来只花
 * 每个 key 一次请求，而不是三次。
 *
 * 回答里的 `why` 就是分组的 `problem` 记的东西："refused"。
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
  // 网络抖动不是判定结果，不缓存。
  if (!out.transient) caches.keyCheck.set(cache, out, 5 * 60_000);
  return out;
}

/** 站点当前的分组，问不到就返回 null。 */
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
 * 给还没有 key 的分组找 key，来源是站点已经有的 token：
 * 每个分组取最新那条可用的 token，reveal 出它的 key。这里不创建任何东西。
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

  // 列表里已经是明文的分组不用再问：只有掩码或空着的才值得 reveal。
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
    // 读不出来：这些分组交给用户手填
  }
  return found;
}

/**
 * 让站点为某个分组建一个 token 并取回 key。一个 token、一个分组、不重试：
 * 返回 `undefined` 表示「没要到」，调用方据此把分组标成 tried。
 *
 * 新 token 靠「列表里多出来的 id」找，不靠名字：名字会被截断并带时间戳，
 * 一旦对不上就像「什么都没建成」，于是被无限重试——一个分组就这样堆出
 * 一百多个 token。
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
    // 特化站点读回来的列表已经按分组拆好了（一个 token 服务的每个分组
    // 各一条），所以这里一律按 `group` 认。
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
 * 把账号的 `groups` 更新到最新。
 *
 * 返回 `{ groups, changed, notes }`：`groups` 是要写回的整张表，
 * 什么都没变时就是原来那张。站点连不上就原样不动。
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

  // 预算用完前读到多少就写多少，剩下的留到下一次。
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

  // 站点自己的分组表：名字、倍率、描述。
  let siteGroups = null;
  try {
    siteGroups = await inTime(readGroups({ base, token, userId, fetchImpl, specialHosts }));
    if (!siteGroups) notes.push(t("the site's groups could not be read"));
  } catch (e) {
    notes.push(`读不到站点的分组：${String(e?.message ?? e).slice(0, 100)}`);
  }

  // 站点懂的所有分组：站点自己的分组表，加上特化站点才有的
  // 「token 另外认领的分组」（hyxware 的聚合 token：分组表里没有 A，
  // 但一条 A,B 的 token 说明 A 能用）。通用站点不读这一遍，
  // 分组表仍然完全以站点为准。
  const special = siteFor(base, specialHosts);
  let tokens = special ? (await inTime(readTokenList({ base, token, userId, fetchImpl, specialHosts }).catch(() => []))) ?? [] : null;
  const extraGroups = special && tokens ? groupsFromTokens(base, tokens, specialHosts) : [];

  // 站点给了分组表就以它为准；读不到就**从账号现有的表出发**。
  // 从空表出发会把整张表（包括手填的 key）一起清掉——很多站点把
  // /api/user/self/groups 藏在权限后面，那个接口一 403，账号就空了。
  let next = {};
  if (siteGroups) {
    for (const [name, info] of Object.entries(siteGroups)) {
      next[name] = carried(info, before[name]);
    }
    for (const name of extraGroups) {
      if (!(name in next)) next[name] = carried(before[name] ?? {}, before[name]);
    }
    // 站点不再提供的分组：key 留着（分组可能回来），标成 gone，
    // 这样没有地方会列出或使用它。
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

  // 没有 key 的分组：先看站点已有的 token，允许创建时再建新的。
  let needKeys = sortGroups(siteNames.filter((g) => !next[g]?.key && !next[g]?.tried && next[g]?.problem !== "gone"));
  if (needKeys.length) {
    // 通用站点到这一步才读 token 列表，行为和以前一样；特化站点上面
    // 已经为了分组读过了，直接用。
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

  // 账号持有的每个 key 都校验一遍：被拒的等于没有，
  // 把它说出来，用户才会去换。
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
 * 站点表里的一行，带上账号原来那条 key 和它的判定。
 *
 * 问题是针对「站点手里的那个 key」的，不是针对分组：只要还持有当初
 * 被判定的那个 key，就保留这个判定；gone 例外，站点这次仍然提供这个
 * 分组，旧判定已经过时。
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
