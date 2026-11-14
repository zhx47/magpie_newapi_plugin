// 登录问答与账号生成。访问令牌用于管理接口，各分组 API key 用于推理。
// 先读取账号、分组和已有 token，再创建或询问缺少的 key。

import {
  getStatus,
  getUserSelf,
  getPricing,
  isAuthError,
  revealTokenKeys,
  tokenUsable,
} from "./api.mjs";
import {
  cleanLabel,
  hostOf,
  isMaskedKey,
  normalizeApiKey,
  normalizeBase,
  sortGroups,
} from "./util.mjs";
import { TtlCache, cacheKey, groupsOf, knownAccounts, savedAccount } from "./state.mjs";
import { checkKey, createKey } from "./sync.mjs";
import { accountGroups, groupsFromTokens, readSiteGroups, readTokenList } from "./sites.mjs";
import { createdIn, forgetLogin, loginKey, markAsked, wasAsked } from "./session.mjs";
import { bindLanguage, errorText, t, withLanguage, words } from "./i18n.mjs";

const PROVIDER = "newapi";

/** 校验地址；按 Magpie 的约定返回错误文案，合法时返回 undefined。 */
export function validateBase(value) {
  const base = normalizeBase(value);
  if (!base) return t("Enter an http(s) URL, e.g. https://newapi.example.com");
  return undefined;
}

/** 访问令牌可以是 JWT 或不透明字符串，不接受 sk- 开头的推理 key。 */
export function validateAccessToken(value) {
  const s = String(value ?? "").trim();
  if (!s) return t("Enter the site's access token (not an sk- API key)");
  if (/^sk-/i.test(s)) return t("That is a relay API key. Use the access token from the site's account settings.");
  return undefined;
}

/** 将可用 token 按分组归类。 */
export function tokensByGroup(tokens, defaultGroupName) {
  const out = {};
  for (const t of tokens) {
    if (!tokenUsable(t)) continue;
    const group = t.group || defaultGroupName || "default";
    (out[group] ??= []).push(t);
  }
  return out;
}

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
    status = await getStatus(base, { fetchImpl, timeout: 8000 });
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
    readSiteGroups({ base, token, userId, self, fetchImpl, specialHosts }).catch(() => ({})),
    getPricing(base, token, userId, { fetchImpl }).catch(() => null),
    readTokenList({ base, token, userId, self, fetchImpl, specialHosts }).catch(() => []),
  ]);

  const byGroup = tokensByGroup(tokens, self.group);
  // 列表中的明文 key 可直接使用；只有掩码或空 key 才需要 reveal。
  const wantReveal = [];
  const plain = new Map();
  for (const [group, list] of Object.entries(byGroup)) {
    const newest = newestToken(list);
    if (!newest) continue;
    const listed = String(newest.key ?? "").trim();
    if (listed && !isMaskedKey(listed)) plain.set(group, listed);
    else wantReveal.push(newest.id);
  }
  let revealed = new Map();
  if (wantReveal.length) {
    try {
      revealed = await revealTokenKeys(base, token, userId, wantReveal, { fetchImpl });
    } catch {
      revealed = new Map();
    }
  }

  // 每组选择 ID 最大的可用 token，使用明文或 reveal 返回的 key。
  const fromTokens = {};
  for (const [group, list] of Object.entries(byGroup)) {
    if (plain.has(group)) {
      fromTokens[group] = plain.get(group);
      continue;
    }
    const newest = newestToken(list);
    const key = newest ? revealed.get(newest.id) : "";
    if (key) fromTokens[group] = key;
  }

  // 部分站点的聚合 token 支持未公开在分组表中的分组，也需加入账号。
  for (const group of groupsFromTokens(base, tokens, specialHosts)) {
    if (!(group in groups)) groups[group] = { ratio: 0, desc: "" };
  }

  return { base, token, userId, status, self, unreachable, groups, pricing, tokens, revealed, byGroup, fromTokens };
}

/** 按 ID 降序选择一个 token；传入列表已过滤不可用项。 */
function newestToken(list) {
  return [...list].sort((a, b) => b.id - a.id)[0];
}

/** 按站点、令牌和用户 ID 缓存查询结果一分钟。 */
function survey(inputs, fetchImpl, specialHosts) {
  const base = normalizeBase(inputs?.baseURL);
  const token = String(inputs?.accessToken ?? "").trim();
  if (!base || !token) return surveyOnce(inputs, fetchImpl, specialHosts);
  const key = cacheKey(base, "signin", token, String(inputs?.userId ?? ""));
  return surveys.getOr(key, 60_000, () => surveyOnce(inputs, fetchImpl, specialHosts));
}

/** 合并站点 token、已有账号、本次创建和手填的分组 key。 */
export function keysSoFar(found, inputs, picked, { specialHosts } = {}) {
  const out = { ...found.fromTokens };

  const fromPick = {};
  if (picked) {
    for (const [group, g] of Object.entries(groupsOf(picked.metadata))) {
      if (g.key && !g.problem) fromPick[group] = g.key;
    }
  }
  const pasted = {};
  for (const [key, value] of Object.entries(inputs ?? {})) {
    if (!key.startsWith("groupkey:")) continue;
    const group = key.slice("groupkey:".length);
    const k = normalizeApiKey(value);
    if (group && k && !isMaskedKey(k)) pasted[group] = k;
  }

  // 后面的来源覆盖前面的来源，用户手填的 key 优先级最高。
  for (const src of [fromPick, createdIn(loginKey(inputs, found.base)), pasted]) {
    for (const [group, key] of Object.entries(src)) {
      if (key) out[group] = key;
    }
  }
  const entries = Object.fromEntries(Object.entries(out).map(([group, key]) => [group, { key }]));
  const effective = accountGroups(found.base, entries, { siteGroups: found.groups, tokens: found.tokens }, specialHosts);
  return Object.fromEntries(Object.entries(effective).filter(([, g]) => g.key).map(([group, g]) => [group, pasted[group] || g.key]));
}

/** 按稳定顺序返回站点已提供但尚无 key 的分组。 */
function pendingGroupsOf(found, keys) {
  return sortGroups(Object.keys(found.groups ?? {}).filter((g) => !keys[g]));
}

/** 按当前答案生成下一问；缺少的分组 key 逐组询问，全部完成后返回 null。 */
export function nextQuestion(inputs, options = {}) {
  return withLanguage(options.directory, () => questionFor(inputs, options));
}

async function questionFor(inputs, { directory, fetchImpl, specialHosts } = {}) {
  // 选择已有账号可复用其地址、令牌、用户 ID 和站点标识。
  inputs = resolvePick(inputs, directory);
  if (!inputs?.baseURL && inputs?.pick === undefined) {
    const known = knownAccounts(directory);
    if (known.length) {
      return {
        type: "select",
        key: "pick",
        ...words("message", "Which account? Picking one reuses the access token Magpie already has."),
        options: [
          ...known.map((a) => ({
            label: `${a.accountId} — ${a.base.replace(/^https?:\/\//, "")}`,
            value: a.key,
            hint: `${a.groups.length}`,
          })),
          { ...words("label", "Another site (paste its access token)"), value: NEW_SITE },
        ],
      };
    }
  }

  // 基本信息填写完毕后才查询站点。
  if (!inputs?.baseURL) return prompt("baseURL");
  if (!inputs?.accessToken) return prompt("accessToken");
  if (inputs?.userId === undefined) return prompt("userId");
  if (inputs?.siteLabel === undefined) return prompt("siteLabel");

  const found = await survey(inputs, fetchImpl, specialHosts);
  if (found.failed) {
    // 凭据校验失败时重新询问访问令牌。
    const failure = words("message", found.failed, found.reason ? (lang) => ({ why: describe(found.reason, lang) }) : undefined);
    const title = words("message", "Access token");
    return {
      ...prompt("accessToken"),
      message: `${failure.message}\n${title.message}`,
      messages: Object.fromEntries(Object.entries(failure.messages).map(([lang, text]) => [lang, `${text}\n${title.messages[lang]}`])),
    };
  }

  const picked = knownAccounts(directory).find((a) => a.key === inputs?.pick);
  const keys = keysSoFar(found, inputs, picked, { specialHosts });
  let pending = pendingGroupsOf(found, keys);
  const autoCreate = inputs?.autoCreate;

  // 先询问是否创建缺少的 token，再处理需要手填的 key。
  if (pending.length && autoCreate === undefined) {
    const names = pending.join(", ");
    return {
      type: "select",
      key: "autoCreate",
      ...words(
        "message",
        pending.length === 1
          ? "{n} group without a key ({names}). Let the site create one for each?"
          : "{n} groups without a key ({names}). Let the site create one for each?",
        { n: pending.length, names },
      ),
      options: [
        { ...words("label", "Yes, create a token for each"), value: "yes" },
        { ...words("label", "No, I will paste them"), value: "no" },
      ],
    };
  }

  // 会话记录每组的创建尝试，包括失败，避免多轮问答重复创建 token。
  const session = loginKey(inputs, found.base);
  let left = pending;
  if (pending.length && autoCreate === "yes") {
    const todo = pending.filter((group) => !wasAsked(session, group));
    for (const group of todo) {
      const key = await createKey({
        base: found.base,
        token: found.token,
        userId: found.userId,
        label: cleanLabel(inputs?.siteLabel, hostOf(found.base)),
        group,
        tokens: found.tokens ?? [],
        fetchImpl,
        specialHosts,
      }).catch(() => undefined);
      markAsked(session, group, key);
    }
    left = pending.filter((g) => !keys[g] && !createdIn(session)[g]);
  }

  // 未回答的分组逐个询问，答案使用 groupkey:<分组> 作为键。
  if (left.length) {
    for (const group of left) {
      const at = inputKey(group);
      if (typeof inputs?.[at] === "string") continue;

      // 进入下一问前校验已填写的 key；明确被拒时要求重新填写。
      for (const [key, value] of Object.entries(inputs ?? {})) {
        if (!key.startsWith("groupkey:") || !value) continue;
        const forGroup = key.slice("groupkey:".length);
        const verdict = await checkKey(found.base, forGroup, value, { fetchImpl });
        if (verdict.ok || verdict.transient) continue;
        return {
          type: "password",
          key,
          ...words("message", 'API key for group "{group}" — the site refused it', { group: forGroup }),
          placeholder: t("paste another key, or leave empty to skip this group"),
        };
      }

      return {
        type: "password",
        key: at,
        ...words("message", 'API key for group "{group}"', { group }),
        placeholder: t("sk-... (leave empty to skip this group)"),
      };
    }
  }

  return null;
}

// 这里只保存原文；提问时再翻译，避免模块导入早于语言设置读取。
const FIRST_PROMPTS = {
  baseURL: {
    type: "text",
    key: "baseURL",
    message: "New API base URL",
    placeholder: "https://newapi.example.com",
    validate: validateBase,
  },
  accessToken: {
    type: "password",
    key: "accessToken",
    message: "Access token",
    placeholder: "Enter the site's access token (not an sk- API key)",
    validate: validateAccessToken,
  },
  userId: {
    type: "text",
    key: "userId",
    message: "User id (old New API only; leave empty)",
    placeholder: "1",
  },
  siteLabel: {
    type: "text",
    key: "siteLabel",
    message: "Site label (the model prefix; empty uses the host)",
    placeholder: "example",
  },
};

function prompt(key) {
  const p = FIRST_PROMPTS[key];
  return {
    ...p, ...words("message", p.message), placeholder: t(p.placeholder),
    ...(p.validate ? { validate: bindLanguage(p.validate) } : {}),
  };
}

/** 本次问答中分组 key 的输入键，不作为账号字段保存。 */
export function inputKey(group) {
  return `groupkey:${group}`;
}

/** 账号选择器中“新增站点”的选项值。 */
export const NEW_SITE = "__new__";

/** 用已有账号补全未填写的答案，用户输入优先。 */
export function resolvePick(inputs, directory) {
  const pick = inputs?.pick;
  if (!pick || pick === NEW_SITE) return inputs;
  const known = knownAccounts(directory).find((a) => a.key === pick);
  if (!known) return inputs;
  return {
    ...inputs,
    baseURL: inputs.baseURL || known.base,
    accessToken: inputs.accessToken || known.accessToken,
    userId: inputs.userId ?? known.userId,
    siteLabel: inputs.siteLabel || known.siteLabel,
  };
}

/** 完成凭据校验并生成账号；directory 是 Magpie 的配置目录。 */
export function signIn(rawInputs, options = {}) {
  return withLanguage(options.directory, () => signInFor(rawInputs, options));
}

async function signInFor(rawInputs, { directory, fetchImpl, specialHosts } = {}) {
  const inputs = resolvePick(rawInputs, directory);
  const found = await survey(inputs, fetchImpl, specialHosts);
  if (found.failed) return { type: "failed", error: t(found.failed, found.reason ? { why: describe(found.reason) } : undefined) };
  const { base, token, userId, status, self, unreachable, groups, pricing, tokens } = found;

  const label = cleanLabel(inputs?.siteLabel, hostOf(base));
  const accountId = `${label} (${self.username || self.id || userId || "user"})`;
  const picked = knownAccounts(directory).find((a) => a.key === inputs?.pick) ?? savedAccount(directory, base, token);

  const keys = keysSoFar(found, inputs, picked, { specialHosts });
  const had = accountGroups(base, picked ? groupsOf(picked.metadata) : {}, { siteGroups: groups }, specialHosts);

  // 合并站点分组与已有账号分组，避免接口暂不可用时丢失已保存的 key。
  const known = new Set([
    ...Object.keys(groups ?? {}),
    ...Object.keys(keys),
    ...Object.keys(had),
  ]);
  const siteGroups = [...known];

  const session = loginKey(inputs, base);
  if (inputs?.autoCreate === "yes") {
    // 直接调用 authorize 时也可创建 token；问答阶段已尝试过的分组跳过。
    const todo = sortGroups(siteGroups.filter((g) => !keys[g] && !wasAsked(session, g)));
    for (const group of todo) {
      const key = await createKey({ base, token, userId, label, group, tokens, fetchImpl, specialHosts }).catch(() => undefined);
      markAsked(session, group, key);
      if (key) keys[group] = key;
    }
  }

  // 无法连接站点且没有可用 key 时，不能确认账号可用。
  if (unreachable && !Object.keys(keys).length) {
    return {
      type: "failed",
      error: t("Could not reach {base}. Check the URL and the network, then sign in again.", { base }),
    };
  }

  // 每个分组保存倍率、描述、key 和必要的问题状态。
  const groupsMap = {};
  for (const name of sortGroups([...siteGroups, ...Object.keys(keys)])) {
    const info = groups?.[name] ?? {};
    const entry = {};
    const ratio = Number(info.ratio ?? had[name]?.ratio);
    if (ratio > 0) entry.ratio = ratio;
    const desc = String(info.desc ?? had[name]?.desc ?? "");
    if (desc) entry.desc = desc;
    if (keys[name]) entry.key = keys[name];
    // 没有新 key 时保留已有的问题状态，交给后续同步重新校验。
    else if (had[name]?.problem) entry.problem = had[name].problem;
    groupsMap[name] = entry;
  }

  forgetLogin(loginKey(inputs, base));

  return {
    type: "success",
    key: token,
    metadata: interviewKeysCleared({
      accountId,
      email: accountId, // 宿主的 whoOf() 使用此字段识别账号。
      baseURL: base,
      userId: self.id || Number(userId) || undefined,
      username: self.username || "",
      displayName: self.displayName || "",
      siteLabel: label,
      groups: groupsMap,
      checkinBlocked: "",
      status: {
        quotaPerUnit: status?.quotaPerUnit ?? 500000,
        currency: status?.displayInCurrency ?? true,
        quotaDisplayType: status?.quotaDisplayType ?? "",
        currencySymbol: status?.customCurrencySymbol ?? "",
        currencyRate: status?.customCurrencyExchangeRate ?? 1,
        usdExchangeRate: status?.usdExchangeRate ?? 1,
        checkin: status?.checkinEnabled ?? false,
        turnstile: status?.turnstile ?? false,
        systemName: status?.systemName ?? "",
        version: status?.version ?? "",
      },
      pricingVersion: pricing?.pricingVersion ?? "",
      updatedAt: new Date().toISOString(),
    }, inputs),
  };
}

/**
 * 清除只用于问答的字段，兼容会将输入合并到 metadata 的宿主版本。
 * 置为 undefined 后不会写入 JSON，避免重复保存访问令牌和分组 key。
 */
function interviewKeysCleared(metadata, inputs) {
  const out = { ...metadata };
  for (const key of INTERVIEW_KEYS) out[key] = undefined;
  for (const key of Object.keys(inputs ?? {})) {
    if (key.startsWith("groupkey:")) out[key] = undefined;
  }
  return out;
}

/** 只用于问答的字段。 */
const INTERVIEW_KEYS = ["accessToken", "pick", "autoCreate"];

function describe(e, lang) {
  const message = errorText(e, lang);
  return message.length > 160 ? `${message.slice(0, 160)}…` : message || t("no reason given");
}

export { PROVIDER };
