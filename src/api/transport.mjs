// New API 管理接口及模型列表的 HTTP 封装。
// 管理接口可能用 HTTP 200 返回 success: false，因此同时检查状态码和响应内容。

import { USER_AGENT, joinURL } from "../shared/util.mjs";
import { errorText, t } from "../i18n/translate.mjs";

// 宿主的模型读取有整体超时，单次请求需要预留其他分组的读取时间。
const DEFAULT_TIMEOUT = 8000;

/** 保留 HTTP 状态码、请求地址和站点原始消息的错误。 */
export class ApiError extends Error {
  constructor(message, { status = 0, code = "", url = "", body = "", messageKey = "", messageVars } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.url = url;
    this.body = body;
    this.messageKey = messageKey;
    this.messageVars = messageVars;
  }
}

/** 判断请求是否收到认证或权限拒绝。 */
export function isAuthError(err) {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

/** 从错误代码或响应文本识别 Cloudflare / Turnstile 质询。 */
export function challengeKind(err) {
  if (err?.code === "cf") return "cf";
  if (err?.code === "turnstile") return "turnstile";
  const text = `${err?.message ?? ""} ${err?.body ?? ""}`.toLowerCase();
  if (/turnstile|cf-challenge|__cf_chl_|just a moment|attention required|checking your browser/.test(text)) {
    return /turnstile/.test(text) ? "turnstile" : "cf";
  }
  return "";
}

/** 用统一的错误类型传递质询信息。 */
export class ChallengeError extends ApiError {
  constructor(kind, message, details = {}) {
    const key = kind === "turnstile" ? "the site asks for a Turnstile token" : "the site asks for a Cloudflare challenge";
    super(message || t(key), {
      ...details,
      code: kind,
      messageKey: message ? "" : key,
    });
    this.name = "ChallengeError";
  }
}

function looksLikeChallenge(res, text) {
  const mitigated = (res.headers.get("cf-mitigated") ?? "").toLowerCase();
  if (mitigated === "challenge") return "cf";
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("text/html")) {
    const lower = text.toLowerCase();
    if (lower.includes("just a moment") || lower.includes("cdn-cgi/challenge-platform") || lower.includes("__cf_chl_")) return "cf";
    if (lower.includes("cf-challenge") || lower.includes("attention required")) return "cf";
  }
  const server = (res.headers.get("server") ?? "").toLowerCase();
  if (res.status === 403 && server.includes("cloudflare")) return "cf";
  return "";
}

/** 读取结构化错误消息；非 JSON 响应才截取正文，避免把整个 JSON 显示成错误。 */
function envelopeMessage(payload, text) {
  if (payload && typeof payload === "object") {
    for (const m of [payload.message, payload.error?.message, payload.msg, payload.detail]) {
      if (typeof m === "string" && m.trim()) return m.trim();
    }
    if (payload.error && typeof payload.error === "object" && typeof payload.error.code === "string") return payload.error.code;
    return "";
  }
  const s = String(text ?? "").trim();
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/**
 * 发送站点请求：token 用于管理接口，apiKey 按推理协议设置认证头。
 * 已知 userId 时附带 New-Api-User，兼容要求该字段的站点。
 */
export async function newapiFetch(base, path, options = {}) {
  try {
    return await newapiFetchOnce(base, path, options);
  } catch (e) {
    // 连接失败且未禁用重试时再请求一次；收到 HTTP 响应后不在这里重试。
    const readOnly = (options.method ?? "GET") === "GET";
    if (readOnly && e instanceof ApiError && e.status === 0 && e.code !== "cancelled" && !options.signal?.aborted && options.retry !== false) {
      await new Promise((r) => setTimeout(r, 150));
      if (options.signal?.aborted) throw e;
      return newapiFetchOnce(base, path, { ...options, retry: false });
    }
    throw e;
  }
}

async function newapiFetchOnce(base, path, options = {}) {
  const {
    method = "GET",
    token = "",
    apiKey = "",
    authStyle = "bearer",
    userId = "",
    body,
    query,
    headers: extra,
    timeout = DEFAULT_TIMEOUT,
    fetchImpl = globalThis.fetch,
    signal,
  } = options;

  let url = joinURL(base, path);
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      qs.set(k, String(v));
    }
    const s = qs.toString();
    if (s) url += (url.includes("?") ? "&" : "?") + s;
  }

  const headers = { accept: "application/json", "user-agent": USER_AGENT };
  for (const [k, v] of Object.entries(extra ?? {})) headers[k] = String(v);
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  else if (apiKey) {
    if (authStyle === "anthropic") headers["x-api-key"] = apiKey;
    else if (authStyle === "gemini") headers["x-goog-api-key"] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  }
  if (userId) headers["New-Api-User"] = String(userId);

  let res, text;
  try {
    ({ res, text } = await requestResponse(
      fetchImpl,
      url,
      {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      },
      timeout,
    ));
  } catch (e) {
    if (signal?.aborted || e?.name === "AbortError") throw new ApiError(t("the request was cancelled"), {
      url, code: "cancelled", messageKey: "the request was cancelled",
    });
    if (e?.name === "TimeoutError") throw new ApiError(errorText(e), {
      url, code: "timeout", messageKey: Number.isFinite(e.timeoutMs) ? "the request timed out after {ms} ms" : "the request timed out",
      messageVars: { ms: e.timeoutMs },
    });
    // 保留 cause 中的 DNS、连接或证书错误，便于定位 fetch failed 的具体原因。
    const cause = e?.cause?.code ?? e?.cause?.errno ?? "";
    const why = cause ? `${errorText(e)} (${cause})` : errorText(e);
    throw new ApiError(t("could not reach {url}: {why}", { url, why }), { url });
  }

  const kind = looksLikeChallenge(res, text);
  if (kind) throw new ChallengeError(kind, "", { status: res.status, url, body: text.slice(0, 500) });

  let payload;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }

  if (!res.ok) {
    const message = envelopeMessage(payload, text);
    throw new ApiError(message || t("the site returned HTTP {status}", { status: res.status }), {
      status: res.status,
      url,
      body: text.slice(0, 500),
      messageKey: message ? "" : "the site returned HTTP {status}",
      messageVars: { status: res.status },
    });
  }

  if (payload && typeof payload === "object" && payload.success === false) {
    const message = envelopeMessage(payload, text);
    const turnstile = /turnstile/i.test(message) || /captcha/i.test(message);
    if (turnstile) throw new ChallengeError("turnstile", message, { status: res.status, url, body: text.slice(0, 500) });
    throw new ApiError(message || t("New API refused the request"), {
      status: res.status, url, body: text.slice(0, 500), messageKey: message ? "" : "New API refused the request",
    });
  }

  return { payload, status: res.status, url, text };
}


/** 超时覆盖响应正文读取；调用方取消后，迟到的响应也不会继续处理。 */
async function requestResponse(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => {
    const error = Object.assign(new Error("the request timed out"), { name: "TimeoutError", timeoutMs });
    controller.abort(error);
  }, Math.max(1, timeoutMs));
  try {
    signal.throwIfAborted();
    const res = await fetchImpl(url, { ...init, signal });
    signal.throwIfAborted();
    const text = await res.text();
    signal.throwIfAborted();
    return { res, text };
  } finally {
    clearTimeout(timer);
  }
}
