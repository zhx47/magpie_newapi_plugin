// AgentRouter 按当前用户组控制权限。忽略 token 的 group，按列表顺序选第一个可用 token。

import { createToken, listTokens, revealTokenKeys, tokenUsable } from "../api/tokens.mjs";
import { getUserSelf } from "../api/account.mjs";
import { isMaskedKey } from "../shared/util.mjs";

export const requiresSelf = true;
export const HOSTS = ["agentrouter.org", "ps.air-outer.com"];

/** 账号只使用 /api/user/self 返回的当前用户组。 */
export async function readGroups({ base, token, userId = "", self, version, signal, fetchImpl } = {}) {
  const user = self ?? await getUserSelf(base, token, userId, { version, signal, fetchImpl });
  const group = String(user.group ?? "").trim();
  return group ? { [group]: { ratio: 0, desc: "" } } : {};
}

/** 只获取第一个可用 token 的 key，并将其归入当前用户组。 */
export async function readTokens({ base, token, userId = "", self, version, signal, fetchImpl } = {}) {
  const groups = await readGroups({ base, token, userId, self, version, signal, fetchImpl });
  const group = Object.keys(groups)[0];
  if (!group) return [];
  const listed = await listTokens(base, token, userId, { version, signal, fetchImpl });
  const first = listed.find((t) => tokenUsable(t));
  if (!first) return [];
  return [{ ...first, group, autoGroups: [], key: await keyOf(first, { base, token, userId, version, signal, fetchImpl }) }];
}

export function groupsServed(token) {
  return token?.group ? [token.group] : [];
}

/**
 * 登录和同步只保留当前用户组。
 * 用户组变化时仍可复用旧 key；站点返回新 key 时优先使用新值。
 */
export function accountGroups(groups, { siteGroups, tokens } = {}) {
  const group = Object.keys(siteGroups ?? {})[0] ?? tokens?.[0]?.group;
  // 暂时无法读取用户组时保留已有状态，不将其改为 default。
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

/** 已有可用 token 时复用；确认不存在后，为当前用户组创建一个。 */
export async function createKey({ base, token, userId = "", name, self: knownSelf, version, signal, fetchImpl } = {}) {
  // 本轮已读取的用户信息可复用；仍重新列举 token，防止重复创建。
  const self = knownSelf ?? await getUserSelf(base, token, userId, { version, signal, fetchImpl });
  const opts = { base, token, userId, self, version, signal, fetchImpl };
  // 用户组未知时不创建 token，以免对账号状态作出错误判断。
  const groups = await readGroups(opts);
  const userGroup = Object.keys(groups)[0];
  if (!userGroup) return undefined;
  const existing = await readTokens(opts);
  if (existing.length) return existing[0].key || undefined;
  await createToken(base, token, userId, userGroup, name, { version, signal, fetchImpl });
  const after = await readTokens(opts);
  return after[0]?.key || undefined;
}

async function keyOf(first, { base, token, userId, version, signal, fetchImpl }) {
  const plain = String(first.key ?? "").trim();
  if (plain && !isMaskedKey(plain)) return plain;
  const keys = await revealTokenKeys(base, token, userId, [first.id], { version, signal, fetchImpl });
  return keys.get(first.id) ?? "";
}
