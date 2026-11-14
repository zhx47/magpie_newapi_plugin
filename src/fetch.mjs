// 将 Magpie 已转换协议的请求转发到当前账号的站点。
// 解码分组和模型，恢复上游模型名，并使用分组 key 设置协议所需的认证头。

import { ChallengeError, isAuthError } from "./api.mjs";
import { authStyleOf, geminiModelSegment, parseWireId } from "./protocols.mjs";
import { groupsOf, keysToTry } from "./state.mjs";
import { USER_AGENT } from "./util.mjs";
import { errorText, t } from "./i18n.mjs";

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

    const keys = keysToTry(groups, group);
    if (!keys.length) {
      return jsonError(503, t("New API: no usable key for group \"{group}\". Sign in again to add or replace it.", { group }));
    }

    const style = authStyleOf(ownPath);
    let lastResponse = null;
    let lastError = null;

    for (const key of keys) {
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

      let res;
      try {
        res = await fetchImpl(nextHref, { ...init, headers, body: nextBody });
      } catch (e) {
        lastError = e;
        continue;
      }

      if (res.status === 401 || res.status === 403) {
        // 分组 key 被拒时保留账号登录状态，交由 Magpie 处理后续路由。
        lastResponse = await keepBody(res);
        continue;
      }
      if (res.status === 429) {
        lastResponse = await keepBody(res);
        continue;
      }
      return res;
    }

    if (lastResponse) {
      if (lastResponse.status === 401 || lastResponse.status === 403) return kept(lastResponse);
      return lastResponse;
    }
    return jsonError(502, lastError
      ? t("New API: could not reach the site ({why})", { why: errorText(lastError) })
      : t("New API: the request failed"));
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

async function keepBody(res) {
  try {
    const copy = res.clone();
    await copy.arrayBuffer();
  } catch {
    // 响应无法克隆或读取时仍返回原响应。
  }
  return res;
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

export { ChallengeError, isAuthError };
