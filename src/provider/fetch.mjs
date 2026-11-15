// 将 Magpie 已转换协议的请求转发到当前账号的站点。
// 解码分组和模型，恢复上游模型名，并使用分组 key 设置协议所需的认证头。

import { authStyleOf, geminiModelSegment, parseWireId } from "./protocols.mjs";
import { groupsOf } from "../account/state.mjs";
import { USER_AGENT } from "../shared/util.mjs";
import { errorText, t } from "../i18n/translate.mjs";

/** 从 Gemini 路径或 JSON 正文读取分组与模型，未找到时返回 null。 */
export function readTarget(pathname, bodyText) {
  const segment = geminiModelSegment(pathname);
  if (segment) {
    const parsed = parseWireId(segment);
    if (parsed) return parsed;
    // 未编码的路径段按上游模型名处理。
    try {
      return { group: "", model: decodeURIComponent(segment) };
    } catch {
      return { group: "", model: segment };
    }
  }
  if (typeof bodyText === "string" && bodyText.trim()) {
    try {
      const json = JSON.parse(bodyText);
      const model = typeof json?.model === "string" ? json.model : "";
      if (model) {
        const parsed = parseWireId(model);
        return parsed ?? { group: "", model };
      }
    } catch {
      // 正文不是 JSON，无法从中提取模型。
    }
  }
  return null;
}

/**
 * 用当前账号的 base URL 转发请求。
 * Magpie 按模型 ID 合并账号列表，传入地址可能属于另一个账号。
 * 同站点保留路径；跨站点保留 /v1/ 或 /v1beta/ 后的接口部分并重建地址。
 */
export function ownURL(href, md) {
  const base = String(md?.baseURL ?? "").replace(/\/+$/, "");
  let url;
  try {
    url = new URL(href);
  } catch {
    return { href, sameSite: true };
  }
  const mine = base ? new URL(base) : null;
  const sameSite = !!mine && url.origin === mine.origin && url.pathname.startsWith(`${mine.pathname.replace(/\/+$/, "")}/`);
  // 宿主切换协议后可能仍使用模型默认协议的 base；按请求接口修正前缀。
  if (base) {
    const gemini = url.pathname.match(/\/models\/[^/]+:(?:streamGenerateContent|generateContent|countTokens)$/);
    const conversation = url.pathname.match(/\/(chat\/completions|responses(?:\/compact)?|messages(?:\/count_tokens)?)$/);
    if (gemini || conversation) {
      const path = gemini ? `/v1beta${gemini[0]}` : `/v1/${conversation[1]}`;
      return { href: `${base}${path}${url.search}`, sameSite };
    }
  }
  if (sameSite || !base) return { href, sameSite: true };

  // 只保留推理接口路径，去掉其他站点的代理前缀。
  const at = url.pathname.search(/\/(v1beta|v1)\//);
  const path = at >= 0 ? url.pathname.slice(at) : url.pathname;
  const qs = url.search || "";
  return { href: `${base}${path}${qs}`, sameSite: false };
}

/** 把请求体里的 model 换成裸模型名，其他字段原样保留。 */
export function rewriteBodyModel(bodyText, model) {
  if (!model || typeof bodyText !== "string") return bodyText;
  let json;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
  if (!json || typeof json !== "object" || !("model" in json)) return bodyText;
  if (json.model === model) return bodyText;
  json.model = model;
  return JSON.stringify(json);
}

/** 把 Gemini 路径里的模型段换成裸模型名。 */
export function rewriteGeminiPath(href, model) {
  if (!model) return href;
  const segment = geminiModelSegment(new URL(href).pathname);
  if (!segment) return href;
  return href.replace(segment, encodeURIComponent(model));
}

/** 返回 loader 使用的 fetch；每次请求通过 getAuth 读取当前账号。 */
export function makeFetch(getAuth, { fetchImpl = globalThis.fetch } = {}) {
  return async function newapiFetch(input, init = {}) {
    const auth = await getAuth();
    const md = auth?.metadata ?? {};
    const groups = groupsOf(md);

    const href = typeof input === "string" ? input : input?.url ?? String(input);
    let url;
    try {
      url = new URL(href);
    } catch {
      return jsonError(400, t("New API: the request URL is not valid"));
    }

    const bodyText = typeof init.body === "string" ? init.body : init.body ? String(init.body) : "";
    const target = readTarget(url.pathname, bodyText);

    // 先将地址改为当前账号的站点。
    const own = ownURL(href, md);
    const ownPath = new URL(own.href).pathname;
    const fallbackGroup = defaultGroup(md, groups);
    const named = target?.group ?? "";
    // 未知分组使用本账号默认分组；已知但没有可用 key 的分组直接报错，避免换组消耗额度。
    const known = Object.prototype.hasOwnProperty.call(md.groups ?? {}, named);
    const group = !named || groups[named]?.key ? named || fallbackGroup : known ? named : fallbackGroup;
    const model = target?.model ?? "";

    const key = groups[group]?.problem ? "" : groups[group]?.key;
    if (!key) {
      return jsonError(503, t("New API: no usable key for group \"{group}\". Sign in again to add or replace it.", { group }));
    }

    const style = authStyleOf(ownPath);
    const headers = new Headers(init.headers ?? {});
    // 清除宿主设置的凭据及与请求体相关的长度、编码头，随后使用分组 key。
    headers.delete("authorization");
    headers.delete("x-api-key");
    headers.delete("x-goog-api-key");
    headers.delete("content-length");
    headers.delete("content-encoding");
    // 管理请求和推理请求使用一致的 User-Agent。
    headers.set("user-agent", USER_AGENT);
    if (md.userId) headers.set("New-Api-User", String(md.userId));
    if (style === "anthropic") headers.set("x-api-key", key);
    else if (style === "gemini") headers.set("x-goog-api-key", key);
    else headers.set("authorization", `Bearer ${key}`);

    let nextHref = own.href;
    let nextBody = init.body;
    if (target) {
      if (style === "gemini") nextHref = rewriteGeminiPath(own.href, model);
      else if (typeof bodyText === "string" && bodyText) nextBody = rewriteBodyModel(bodyText, model);
    }

    try {
      const response = await fetchImpl(nextHref, { ...init, headers, body: nextBody });
      // 一个分组只持有一个 key。认证拒绝直接交给宿主，不在这里循环尝试。
      return response.status === 401 || response.status === 403 ? kept(response) : response;
    } catch (error) {
      return jsonError(502, t("New API: could not reach the site ({why})", { why: errorText(error) }));
    }
  };
}

/** 默认使用指定的可用分组，否则依次选择 default 或第一个可用分组。 */
export function defaultGroup(md, groups = groupsOf(md)) {
  const names = Object.keys(groups).filter((g) => groups[g]?.key && !groups[g]?.problem);
  const wanted = String(md?.defaultGroup ?? "").trim();
  if (wanted && names.includes(wanted)) return wanted;
  if (names.includes("default")) return "default";
  return names[0] ?? wanted ?? "default";
}

/** 推理 key 认证失败时，通知 Magpie 保留账号的管理登录状态。 */
function kept(res) {
  const headers = new Headers(res.headers);
  headers.set("X-Magpie-Sign-In", "kept");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function jsonError(status, message) {
  const body = JSON.stringify({ error: { message, type: "newapi_plugin" } });
  return new Response(body, {
    status,
    headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" },
  });
}
