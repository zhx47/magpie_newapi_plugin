// 读取站点模型，并生成包含站点、分组和协议信息的 Magpie 模型条目。

import { chooseProtocols, isChatEndpoint, labelOf, protocolSuffix, wireId } from "./protocols.mjs";
import { cacheKey, caches } from "../shared/cache.mjs";
import { groupsOf } from "../account/state.mjs";
import { readPricing } from "../sites/info.mjs";
import { listModelsForKey, listUserModels } from "../api/models.mjs";
import { sortGroups } from "../shared/util.mjs";
import { numberText } from "../i18n/translate.mjs";
import { mapLimited } from "../shared/async.mjs";

const NPM = {
  chat: "@ai-sdk/openai-compatible",
  responses: "@ai-sdk/openai",
  anthropic: "@ai-sdk/anthropic",
  gemini: "@ai-sdk/google",
};

/** 协议对应的站点 base URL。 */
function baseForProtocol(base, proto) {
  return proto === "gemini" ? `${base}/v1beta` : `${base}/v1`;
}

/**
 * 模型 ID 为 <siteLabel>/<group>/<model>。
 * 同一站点的账号共用 ID，由 Magpie 合并并选择账号；不同站点由 siteLabel 区分。
 */
export function catalogId(md, group, model, suffix = "") {
  return `${md.siteLabel}/${group}/${model}${suffix}`;
}

/** 显示模型、站点、分组、倍率及协议，例如 gpt-4o · acme · vip · ×0.8。 */
export function displayName(siteLabel, model, group, ratio, proto) {
  const bits = [model];
  if (siteLabel) bits.push(siteLabel);
  if (group) bits.push(group);
  if (ratio && Number(ratio) > 0) bits.push(`×${numberText(Number(ratio), { maximumFractionDigits: 20 })}`);
  const label = labelOf(proto);
  if (label) bits.push(label);
  return bits.join(" · ");
}

/** 生成 Magpie 模型条目。baseModel 提供宿主已有的上下文长度和能力默认值。 */
function modelEntry({ catalogId: id, md, group, model, proto, ratio, baseModel }) {
  const apiId = wireId(group, model);
  const npm = NPM[proto] ?? NPM.chat;
  const url = baseForProtocol(md.baseURL, proto);
  const entry = {
    id: id ?? catalogId(md, group, model),
    name: displayName(md.siteLabel, model, group, ratio, proto),
    api: { id: apiId, url, npm },
    limit: baseModel?.limit ?? { context: 0, output: 0 },
    capabilities: baseModel?.capabilities ?? {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true },
      output: { text: true },
    },
    cost: baseModel?.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    variants: baseModel?.variants ?? {},
    release_date: baseModel?.release_date ?? "",
  };
  if (baseModel?.options) entry.options = baseModel.options;
  if (baseModel?.headers) entry.headers = baseModel.headers;
  return entry;
}

/**
 * 读取并缓存定价及各分组的模型列表。
 * 单个分组失败时尝试后备接口，不中断其他分组。
 */
export async function discover({ md, fetchImpl, signal }) {
  const base = md.baseURL;
  const token = String(md.accessToken ?? md.token ?? "");
  const pricing = await readPricing(base, token, md.userId, { fetchImpl, signal });

  const groups = {};
  const groupsMap = groupsOf(md);
  // 先用没有问题标记的分组 key 查询模型。
  const names = Object.keys(groupsMap).filter((g) => groupsMap[g].key && !groupsMap[g].problem);

  await mapLimited(names, 6, async (group) => {
    const key = groupsMap[group].key;
    try {
      const models = await caches.modelList.getOr(cacheKey(base, group, key), 60_000, () =>
        listModelsForKey(base, key, { fetchImpl, signal }),
      );
      if (models.length) groups[group] = sortGroups([...(groups[group] ?? []), ...models]);
    } catch {
      // 本次读取失败，后面尝试账号级列表；此处不判定 key 是否失效。
    }
  }, signal);

  // 没有可用 key 时尝试按分组读取账号级模型列表。
  const siteGroups = Object.keys(md.groups ?? {});
  const noKeys = names.length === 0 && siteGroups.length > 0;
  if (noKeys && !signal?.aborted) {
    for (const group of siteGroups) {
      try {
        const models = await caches.userModels.getOr(cacheKey(base, "user-models", token, md.userId, group), 60_000, () =>
          listUserModels(base, token, md.userId, group, { fetchImpl, signal }),
        );
        if (models.length) groups[group] = sortGroups(models);
      } catch {
        // 该分组读取失败，继续处理其他分组。
      }
    }
  }

  // 对 key 查询未返回模型的分组，尝试账号级列表。
  const missing = names.filter((g) => !groups[g]);
  if (missing.length && !signal?.aborted) {
    try {
      const all = await caches.userModels.getOr(cacheKey(base, "user-models", token, md.userId), 60_000, () =>
        listUserModels(base, token, md.userId, "", { fetchImpl, signal }),
      );
      if (all.length) {
        for (const group of missing) {
          // 不带 group 的列表是可用模型的并集，无法确认所属分组，仅补全本次读取失败的已有 key 分组。
          groups[group] = sortGroups(all);
        }
      }
    } catch {
      // 后备列表也读取失败，保留其他分组的结果。
    }
  }

  return { pricing, groups };
}
/** 从模型广场读取端点类型，未知时返回空数组。 */
function endpointsOf(pricing, model) {
  return pricing?.models?.get(String(model).toLowerCase())?.endpoints ?? [];
}

/** 将各分组模型转成以 catalog ID 为键的 Magpie 条目。 */
export function buildModels({ md, groups, pricing, options = {} }) {
  const out = {};
  const perGroup = {};
  const groupRatio = pricing?.groupRatio ?? {};
  const ratioByGroup = {};
  for (const [name, info] of Object.entries(md.groups ?? {})) {
    if (info && Number(info.ratio) > 0) ratioByGroup[name] = Number(info.ratio);
  }

  for (const [group, models] of Object.entries(groups)) {
    if (!Array.isArray(models) || !models.length) continue;
    perGroup[group] = models.length;
    const ratio = groupRatio[group] ?? ratioByGroup[group] ?? 0;
    for (const model of models) {
      const endpoints = endpointsOf(pricing, model);
      // 排除仅支持嵌入、图片、视频或 rerank 的非对话模型。
      if (endpoints.length && !endpoints.some(isChatEndpoint)) continue;

      const protos = chooseProtocols(endpoints, model, options);
      for (let i = 0; i < protos.length; i++) {
        const proto = protos[i];
        // 首选协议保留原 ID，其他协议增加后缀，减少切换选项对已有模型选择的影响。
        const suffix = i === 0 ? "" : protocolSuffix(proto);
        const id = catalogId(md, group, model, suffix);
        const baseModel = options.hostModels?.[catalogId(md, group, model)];
        out[id] = modelEntry({ catalogId: id, md, group, model, proto, ratio, baseModel });
      }
    }
  }

  return { models: out, perGroup, ratioByGroup, groupRatio };
}
