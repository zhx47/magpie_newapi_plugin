// 同步分组、补充 key 并校验状态；所有请求共用一个可取消的时间预算。
import { getUserSelf } from "../api/account.mjs";
import { readStatus } from "../sites/info.mjs";
import { checkKey, createKeys, keysFromTokens } from "./keys.mjs";
import { accountGroups, groupsFromTokens, readSiteGroups, readTokenList, siteFor } from "../sites/registry.mjs";
import { groupsOf } from "./state.mjs";
import { TtlCache, cacheKey } from "../shared/cache.mjs";
import { sortGroups } from "../shared/util.mjs";
import { mapLimited, withBudget } from "../shared/async.mjs";

export const SYNC_EVERY_MS = 10 * 60_000;
const lastSync = new TtlCache(SYNC_EVERY_MS);
const running = new Map();

/** 按账号凭据隔离节流与并发同步；force 只跳过时间间隔，不重复启动正在运行的同步。 */
export async function syncAccount(md, options = {}) {
  const { force = false, autoCreate = false, now = Date.now(), budgetMs = 8000 } = options;
  const base = String(md?.baseURL ?? "");
  const token = String(md?.accessToken ?? md?.token ?? "");
  const userId = String(md?.userId ?? "");
  const before = groupsOf(md);
  if (!base || !token) return { groups: before, changed: false };
  const id = cacheKey(base, "sync", token, userId, autoCreate);
  if (running.has(id)) return running.get(id);
  const last = lastSync.get(id);
  if (!force && last !== undefined && now - last < SYNC_EVERY_MS) return { groups: before, changed: false };
  const request = withBudget(budgetMs, async (budget) => {
    const result = await synchronize(md, before, { ...options, base, token, userId, autoCreate, ...budget });
    if (!budget.signal.aborted) lastSync.set(id, now);
    return result;
  }, options.signal).finally(() => running.delete(id));
  running.set(id, request);
  return request;
}

async function synchronize(md, before, context) {
  const { base, token, userId, fetchImpl, specialHosts, signal, run, autoCreate } = context;
  const status = await run(() => readStatus(base, { fetchImpl, signal }).catch(() => null));
  const version = status?.version ?? md.status?.version;
  const special = siteFor(base, specialHosts);
  const self = special?.requiresSelf
    ? await run(() => getUserSelf(base, token, userId, { fetchImpl, signal }).catch(() => null)) : undefined;
  const options = { base, token, userId, self, version, fetchImpl, signal, specialHosts };
  const read = await run(() => readSiteGroups(options).catch(() => null));
  const siteGroups = read && Object.keys(read).length ? read : null;
  let tokens = special ? await run(() => readTokenList(options).catch(() => null)) : null;
  const extra = groupsFromTokens(base, tokens, specialHosts);
  let next = mergeGroups(before, siteGroups, extra);
  next = accountGroups(base, next, { siteGroups, tokens }, specialHosts);

  const need = sortGroups(Object.keys(next).filter((group) => !next[group].key && !next[group].tried && next[group].problem !== "gone"));
  if (need.length && !signal.aborted) {
    if (!tokens) tokens = await run(() => readTokenList(options).catch(() => null));
    // 无法列举 token 时不创建，避免把已有但未读到的 token 重复创建。
    if (tokens) {
      const keys = await run(() => keysFromTokens({ ...options, groups: need, tokens }));
      for (const [group, key] of Object.entries(keys ?? {})) next[group] = { ...next[group], key };
      const missing = need.filter((group) => !next[group].key);
      if (autoCreate && missing.length && !signal.aborted) {
        const made = await run(() => createKeys({ ...options, label: md.siteLabel, groups: missing, tokens }));
        for (const group of made?.attempted ?? []) {
          const key = made.keys[group];
          next[group] = key ? { ...next[group], key } : { ...next[group], tried: true };
          if (key) delete next[group].tried;
        }
      }
    }
  }

  const groups = sortGroups(Object.keys(next).filter((group) => next[group].key && next[group].problem !== "gone"));
  const verdicts = await run(() => mapLimited(groups, 6, async (group) => ({
    group, verdict: await checkKey(base, group, next[group].key, { fetchImpl, signal }),
  }), signal));
  // 异步步骤只返回数据，在这里统一修改状态，超时后的请求不会修改已返回的对象。
  for (const result of verdicts ?? []) {
    if (!result) continue;
    const { group, verdict } = result;
    if (verdict.ok && next[group].problem === "refused") delete next[group].problem;
    else if (!verdict.ok && !verdict.transient) next[group] = { ...next[group], problem: "refused" };
  }
  const changed = JSON.stringify(ordered(next)) !== JSON.stringify(ordered(before));
  return { groups: changed ? next : before, changed };
}

/** 更新已读取的分组；无法读取时保留原表，移除的分组保留 key 并标为 gone。 */
function mergeGroups(before, siteGroups, extra) {
  const next = {};
  for (const [name, info] of Object.entries(siteGroups ?? before)) next[name] = siteGroups ? carried(info, before[name]) : { ...info };
  for (const name of extra) if (!(name in next)) next[name] = carried(before[name] ?? {}, before[name]);
  if (siteGroups) {
    for (const [name, old] of Object.entries(before)) if (!(name in next)) next[name] = { ...old, problem: "gone" };
  }
  return next;
}

function carried(info, old = {}) {
  const entry = {};
  if (Number(info?.ratio) > 0) entry.ratio = Number(info.ratio);
  if (typeof info?.desc === "string" && info.desc) entry.desc = info.desc;
  if (old.key) entry.key = old.key;
  if (old.problem && old.problem !== "gone" && old.key) entry.problem = old.problem;
  if (!entry.key && old.tried) entry.tried = true;
  return entry;
}

function ordered(map) {
  return Object.fromEntries(sortGroups(Object.keys(map)).map((key) => [key, map[key]]));
}
