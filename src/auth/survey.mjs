// 登录问答共用的站点快照；多轮提问只查询一次。
import { getUserSelf } from "../api/account.mjs";
import { isAuthError } from "../api/transport.mjs";
import { readStatus, readPricing } from "../sites/info.mjs";
import { TtlCache, cacheKey } from "../shared/cache.mjs";
import { normalizeBase } from "../shared/util.mjs";
import { keysFromTokens } from "../account/keys.mjs";
import { groupsFromTokens, readSiteGroups, readTokenList } from "../sites/registry.mjs";

// 多轮问答复用查询结果，避免每次提问都重新读取站点。
const surveys = new TtlCache(60_000);

/** 查询登录所需的信息。失败提示保存文案键，使用时再翻译，避免缓存旧语言。 */
async function surveyOnce(inputs, fetchImpl, specialHosts) {
  const base = normalizeBase(inputs?.baseURL);
  const token = String(inputs?.accessToken ?? "").trim();
  const userId = String(inputs?.userId ?? "").trim();
  if (!base) return { failed: "Enter an http(s) URL, e.g. https://newapi.example.com" };
  if (!token) return { failed: "Enter the site's access token (not an sk- API key)" };

  let status = null;
  try {
    status = await readStatus(base, { fetchImpl, timeout: 8000 });
  } catch {
    // 状态接口只提供显示设置，不影响凭据校验。
  }

  let self;
  let unreachable = false;
  try {
    self = await getUserSelf(base, token, userId, { fetchImpl });
  } catch (e) {
    if (isAuthError(e)) {
      return {
        failed: userId
          ? "The site refused the access token ({why}). Check the token, and the user id."
          : "The site refused the access token ({why}). Older New API needs your user id — fill the User id field.",
        reason: e,
      };
    }
    // 暂时无法读取用户信息时保留输入；若完全无法连接且没有 key，最终登录会失败。
    unreachable = e?.status === 0;
    self = { id: Number(userId) || 0, username: "", group: "", quota: 0, usedQuota: 0, requestCount: 0 };
  }

  const [groups, pricing, tokens] = await Promise.all([
    readSiteGroups({ base, token, userId, self, version: status?.version, fetchImpl, specialHosts }).catch(() => ({})),
    readPricing(base, token, userId, { fetchImpl }).catch(() => null),
    readTokenList({ base, token, userId, self, version: status?.version, fetchImpl, specialHosts }).catch(() => null),
  ]);

  const fromTokens = await keysFromTokens({
    base, token, userId, tokens, defaultGroup: self.group || "default", version: status?.version, fetchImpl,
  });

  // 部分站点的聚合 token 支持未公开在分组表中的分组，也需加入账号。
  for (const group of groupsFromTokens(base, tokens, specialHosts)) {
    if (!(group in groups)) groups[group] = { ratio: 0, desc: "" };
  }

  return { base, token, userId, status, self, unreachable, groups, pricing, tokens, fromTokens };
}

/** 按站点、令牌和用户 ID 缓存查询结果一分钟。 */
export function survey(inputs, fetchImpl, specialHosts) {
  const base = normalizeBase(inputs?.baseURL);
  const token = String(inputs?.accessToken ?? "").trim();
  if (!base || !token) return surveyOnce(inputs, fetchImpl, specialHosts);
  const key = cacheKey(base, "signin", token, String(inputs?.userId ?? ""));
  return surveys.getOr(key, 60_000, () => surveyOnce(inputs, fetchImpl, specialHosts));
}
