// 按主机名选择站点适配器，处理分组和 token 接口的差异。
// 未匹配的站点使用通用 New API 接口。

import { getUserGroups } from "../api/account.mjs";
import { listTokens } from "../api/tokens.mjs";
import { HOSTS as HYXWARE_HOSTS, groupsServed, readTokens as readHyxwareTokens } from "./hyxware.mjs";
import * as agentrouter from "./agentrouter.mjs";

/** hyxware 适配器。 */
const HYXWARE = { hosts: HYXWARE_HOSTS, readTokens: readHyxwareTokens, groupsServed };

/** 按主机名索引的适配器。 */
const SITES = [HYXWARE, { hosts: agentrouter.HOSTS, ...agentrouter }];

/** 提取小写主机名，无效地址返回空字符串。 */
function hostnameOf(base) {
  try {
    return new URL(String(base ?? "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * 返回站点适配器，未匹配返回 null。
 * hosts 供测试将本地模拟站点映射到 hyxware 适配器。
 */
export function siteFor(base, hosts) {
  const host = hostnameOf(base);
  if (!host) return null;
  if (hosts) return hosts.includes(host) ? HYXWARE : null;
  return SITES.find((s) => s.hosts.includes(host)) ?? null;
}

/** 读取 token 列表。通用接口每个 token 一条，聚合 token 适配器可按分组展开。 */
export async function readTokenList({ base, token, userId = "", self, version, signal, fetchImpl, specialHosts, budgetMs } = {}) {
  const site = siteFor(base, specialHosts);
  if (site) return site.readTokens({ base, token, userId, self, version, signal, fetchImpl, budgetMs });
  return listTokens(base, token, userId, { version, signal, fetchImpl });
}

/** 默认读取可选分组表，适配器可改为当前用户组。 */
export async function readSiteGroups({ base, token, userId = "", self, version, signal, fetchImpl, specialHosts } = {}) {
  const site = siteFor(base, specialHosts);
  if (site?.readGroups) return site.readGroups({ base, token, userId, self, version, signal, fetchImpl });
  return getUserGroups(base, token, userId, { version, signal, fetchImpl });
}

/** 让适配器按站点权限规则调整账号的有效分组。 */
export function accountGroups(base, groups, context, specialHosts) {
  return siteFor(base, specialHosts)?.accountGroups?.(groups, context) ?? groups;
}

/**
 * 补充聚合 token 支持但站点分组表未列出的分组。
 * 通用站点返回空数组，以站点分组表为准。
 */
export function groupsFromTokens(base, tokens, specialHosts) {
  const site = siteFor(base, specialHosts);
  if (!site) return [];
  const names = new Set();
  for (const t of tokens ?? []) {
    for (const g of site.groupsServed(t)) names.add(g);
  }
  return [...names];
}
