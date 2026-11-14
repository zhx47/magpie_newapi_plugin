// AgentRouter 按用户组控制权限，token 上的 group 没有作用。
// 只认 /api/user/self 的当前用户组，按列表顺序取第一条可用 token。

import { createToken, getUserSelf, listTokens, revealTokenKeys, tokenUsable } from "./api.mjs";
import { isMaskedKey } from "./util.mjs";

export const HOSTS = ["agentrouter.org", "ps.air-outer.com"];

/** 不读可选 token 分组表；账号只有当前用户组。 */
export async function readGroups({ base, token, userId = "", self, fetchImpl } = {}) {
  const user = self ?? await getUserSelf(base, token, userId, { fetchImpl });
  const group = String(user.group ?? "").trim();
  return group ? { [group]: { ratio: 0, desc: "" } } : {};
}

/** 只 reveal 第一条可用 token，完全忽略它原来的分组。 */
export async function readTokens({ base, token, userId = "", self, fetchImpl } = {}) {
  const groups = await readGroups({ base, token, userId, self, fetchImpl });
  const group = Object.keys(groups)[0];
  if (!group) return [];
  const listed = await listTokens(base, token, userId, { fetchImpl });
  const first = listed.find((t) => tokenUsable(t));
  if (!first) return [];
  return [{ ...first, group, autoGroups: [], key: await keyOf(first, { base, token, userId, fetchImpl }) }];
}

export function groupsServed(token) {
  return token?.group ? [token.group] : [];
}

/**
 * 登录和同步都收敛为当前用户组。已有账号升级或用户组改变时，旧 key
 * 仍能服务新用户组；站点能读出第一条 key 时，以站点的结果为准。
 */
export function accountGroups(groups, { siteGroups, tokens } = {}) {
  const group = Object.keys(siteGroups ?? {})[0] ?? tokens?.[0]?.group;
  // 用户信息暂时读不到时，保留已有状态，不能猜一个 default 覆盖它。
  if (!group) return groups;
  const current = groups[group] ?? {};
  const saved = current.key ? current : Object.values(groups).find((g) => g.key && g.problem !== "refused") ?? current;
  const first = tokens?.[0];
  const key = first?.group === group && first.key && !isMaskedKey(first.key) ? first.key : saved.key;
  const entry = { ...current };
  if (key) {
    entry.key = key;
    delete entry.tried;
    if (key !== current.key) delete entry.problem;
    if (saved.problem === "refused" && key === saved.key) entry.problem = "refused";
  }
  if (entry.problem === "gone") delete entry.problem;
  return { [group]: entry };
}

/** 有 token 就复用；确实没有可用 token 时只创建一条，分组填用户组即可。 */
export async function createKey({ base, token, userId = "", name, fetchImpl } = {}) {
  // 再查一次，避免登录缓存过期或 reveal 被拒时误建重复 token。
  const self = await getUserSelf(base, token, userId, { fetchImpl });
  const opts = { base, token, userId, self, fetchImpl };
  // 用户组未知时不能证明站点没有 token，也不能安全创建。
  const groups = await readGroups(opts);
  const userGroup = Object.keys(groups)[0];
  if (!userGroup) return undefined;
  const existing = await readTokens(opts);
  if (existing.length) return existing[0].key || undefined;
  await createToken(base, token, userId, userGroup, name, { fetchImpl });
  const after = await readTokens(opts);
  return after[0]?.key || undefined;
}

async function keyOf(first, { base, token, userId, fetchImpl }) {
  const plain = String(first.key ?? "").trim();
  if (plain && !isMaskedKey(plain)) return plain;
  const keys = await revealTokenKeys(base, token, userId, [first.id], { fetchImpl });
  return keys.get(first.id) ?? "";
}
