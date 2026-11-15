// OpenCode v1 插件入口。每个账号保存一个站点的分组、key 和显示设置。

import { ChallengeError, isAuthError } from "./src/api/transport.mjs";
import { blockedResult, pressCheckin } from "./src/checkin/service.mjs";
import { makeFetch } from "./src/provider/fetch.mjs";
import { buildModels, discover } from "./src/provider/models.mjs";
import { PROVIDER, nextQuestion, signIn } from "./src/auth/signin.mjs";
import { accountOf, groupsOf, runtimeMd } from "./src/account/state.mjs";
import { caches } from "./src/shared/cache.mjs";
import { syncAccount } from "./src/account/sync.mjs";
import { buildUsage } from "./src/usage/wallet.mjs";
import { errorText, t, withLanguage, words } from "./src/i18n/translate.mjs";

const pkg = {
  name: "New API",
  npm: "@ai-sdk/openai-compatible",
  api: "",
};

// 选项原文与默认值共用一份定义，读取默认值时无需生成翻译。
const OPTION_SPECS = [
  {
    key: "auto-create-keys",
    label: "Create missing group keys",
    description: "Ask the site to create an API token for each group Magpie has no key for.",
    default: false,
    confirm: "This creates API tokens named magpie-... on your New API site.",
  },
  {
    key: "expose-all-protocols",
    label: "List every protocol a model supports",
    description: "Show a separate model for chat, Responses, Messages and Gemini when the site supports more than one.",
    default: false,
  },
  {
    key: "prefer-responses",
    label: "Prefer Responses for GPT-5 and Codex models",
    description: "Send GPT-5 class models on OpenAI's Responses API when the site offers it.",
    default: true,
  },
  {
    key: "prefer-anthropic",
    label: "Prefer Messages for Claude models",
    description: "Send Claude models on Anthropic's Messages API when the site offers it, keeping thinking and cache control.",
    default: true,
  },
];

/** 生成供应商选项的当前文案和 Magpie 多语言字段。 */
function optionList() {
  return OPTION_SPECS.map(({ label, description, confirm, ...option }) => ({
    ...option,
    ...words("label", label),
    ...words("description", description),
    ...(confirm ? words("confirm", confirm) : {}),
  }));
}

/**
 * 登录时先查询站点，再为缺少 key 的分组生成问题。
 * keyless 表示 authorize 已提供凭据，Magpie 无需另问 API key。
 */
function methodsOf(directory) {
  return [
    {
      type: "api",
      ...words("label", "New API access token"),
      placeholder: t("Enter the site's access token (not an sk- API key)"),
      keyless: true,
      async ask(inputs) {
        return nextQuestion(inputs ?? {}, { directory });
      },
      async authorize(inputs) {
        return signIn(inputs, { directory });
      },
    },
  ];
}

/** 每次调用都读取选项；缺少的值使用声明的默认值。 */
function optionsOf(input) {
  const read = typeof input?.magpie?.options === "function" ? input.magpie.options(PROVIDER) : {};

  const on = (key) => (typeof read?.[key] === "boolean" ? read[key] : OPTION_SPECS.find((o) => o.key === key)?.default === true);
  return {
    autoCreateKeys: on("auto-create-keys"),
    exposeAllProtocols: on("expose-all-protocols"),
    preferResponses: on("prefer-responses"),
    preferAnthropic: on("prefer-anthropic"),
  };
}

/** 读取站点模型信息并生成 Magpie 模型条目。 */
async function listingOf(auth, options, hostModels) {
  const md = runtimeMd(auth);
  const groups = groupsOf(md);
  const usableGroups = Object.values(groups).filter((g) => g.key && !g.problem).length;
  if (!md.baseURL || !usableGroups) {
    return { md, groups: {}, pricing: null, built: { models: {}, perGroup: {} } };
  }
  const discovered = await discover({ md });
  const built = buildModels({
    md,
    groups: discovered.groups,
    pricing: discovered.pricing,
    options: { ...options, hostModels },
  });
  return { md, ...discovered, built };
}

/**
 * 所有分组都读取失败时，用 magpie.fellBack 让 Magpie 保留旧模型列表。
 * 直接抛错会让宿主将列表记为 nil，并将该账号当作支持全部模型。
 * 成功读取但没有聊天模型时，返回普通空列表。
 */
async function modelsFor(provider, auth, options) {
  if (!auth) return {};
  const { md, groups, built } = await listingOf(auth, options, provider?.models ?? {});
  const haveKeys = Object.values(groupsOf(md)).some((g) => g.key && !g.problem);
  if (haveKeys && !Object.keys(groups).length) {
    // Magpie 将这条警告显示为模型列表的读取错误。
    console.warn(
      t("New API: no models listed for {site}. Check the group keys and that the site's /v1/models answers.", {
        site: md.siteLabel ?? md.baseURL,
      }),
    );
    const empty = {};
    Object.defineProperty(empty, Symbol.for("magpie.fellBack"), { value: true, enumerable: false });
    return empty;
  }
  return built.models;
}

/** Magpie 加载的插件函数。 */
export const NewAPI = async (input) => {
  const directory = typeof input?.directory === "string" ? input.directory : "";
  return withLanguage(directory, () => pluginFor(input, directory));
};

function pluginFor(input, directory) {
  const localized = (fn) => (...args) => withLanguage(directory, () => fn(...args));
  const options = () => optionsOf(input);

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= { ...pkg };
    },

    auth: {
      provider: PROVIDER,
      methods: methodsOf(directory),
      options: optionList(),

      loader: (getAuth) => {
        const fetch = makeFetch(getAuth);
        return {
          // 占位符防止宿主把访问令牌用于推理；实际请求由 fetch 设置分组 key。
          apiKey: "magpie-newapi",
          fetch: localized(fetch),
        };
      },

      usage: localized(async (getAuth) => {
        const auth = await getAuth();
        const { base, token } = accountOf(auth);
        if (!base || !token) return { error: t("not signed in"), windows: [] };
        // 读取用量时也同步分组，处理登录后发生的变更。
        const fresh = await refreshAccount(input, auth, { autoCreate: options().autoCreateKeys });
        try {
          return await buildUsage(runtimeMd(fresh ?? auth));
        } catch (e) {
          // 管理接口读取失败时保留登录状态，已有分组 key 仍可能可用。
          return { error: t("could not read the account: {why}", { why: describe(e) }), windows: [], signIn: "kept" };
        }
      }),

      checkin: localized(async (getAuth) => {
        const auth = await getAuth();
        const { base, token } = accountOf(auth);
        if (!base || !token) return { outcome: "failed", message: t("not signed in") };

        // 每次调用签到钩子都强制同步分组，即使随后无法签到。
        const fresh = await refreshAccount(input, auth, {
          autoCreate: options().autoCreateKeys,
          force: true,
        });
        const current = fresh ?? auth;
        const cur = accountOf(current).md;

        // Magpie 控制是否调用签到钩子；已记录的 Cloudflare 拦截直接返回验证码提示。
        if (cur.checkinBlocked) return blockedResult(cur.checkinBlocked);

        let result;
        try {
          result = await pressCheckin(runtimeMd(current));
        } catch (e) {
          if (e instanceof ChallengeError) {
            await markCheckinBlocked(input, auth, e.code);
            return blockedResult(e.code);
          }
          if (isAuthError(e)) {
            return { outcome: "failed", message: t("The site refused the access token: {why}", { why: describe(e) }) };
          }
          return { outcome: "failed", message: t("check-in failed: {why}", { why: describe(e) }) };
        }
        if (result.blocked) {
          await markCheckinBlocked(input, current, result.blocked);
          return { outcome: "captcha", message: result.message };
        }
        return result;
      }),
    },

    provider: {
      id: PROVIDER,
      models: localized(async (provider, { auth } = {}) => {
        return modelsFor(provider, auth, options());
      }),
    },
  };
}

// 对象形式的入口让 Magpie 只加载 server，避免将其他导出函数识别为插件。
export default { id: PROVIDER, server: NewAPI };

/**
 * 同步分组和 key 状态，有变化时写回账号。
 * 返回更新后的账号；无变化或同步失败时返回 null。写回失败仍返回本次更新。
 */
async function refreshAccount(input, auth, { autoCreate = false, force = false, budgetMs } = {}) {
  const { md } = accountOf(auth);
  let synced;
  try {
    synced = await syncAccount({ ...runtimeMd(auth) }, { autoCreate, force, budgetMs });
  } catch {
    return null; // 同步失败时继续使用已有账号状态。
  }
  if (!synced.changed) return null;
  const next = { ...auth, metadata: { ...md, groups: synced.groups } };
  try {
    await input?.client?.auth?.set?.({ path: { id: PROVIDER }, body: next });
    // 分组已变化，清除依赖旧分组的模型和用量缓存。
    caches.modelList.clear();
    caches.userModels.clear();
    caches.usage.clear();
  } catch {
    // 写回失败仍使用本次结果，后续同步再尝试保存。
  }
  return next;
}

/** 保存签到拦截类型，供后续签到直接返回提示。 */
async function markCheckinBlocked(input, auth, kind) {
  const md = auth?.metadata ?? {};
  if (!kind || md.checkinBlocked === kind) return;
  const next = {
    ...auth,
    metadata: {
      ...md,
      checkinBlocked: kind,
      checkinBlockedAt: new Date().toISOString(),
    },
  };
  try {
    await input?.client?.auth?.set?.({ path: { id: PROVIDER }, body: next });
    caches.usage.clear();
  } catch {
    // 保存失败不影响本次提示，后续签到会重新检测。
  }
}

function describe(e) {
  const message = errorText(e);
  return message.length > 300 ? `${message.slice(0, 300)}…` : message || t("unknown error");
}
