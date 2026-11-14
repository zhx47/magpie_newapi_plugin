// 将 New API 端点类型映射为 Magpie 的模型协议，并编码转发所需的分组信息。

const CHAT_ENDPOINTS = new Set(["openai", "chat", "openai_chat"]);
const RESPONSES_ENDPOINTS = new Set(["openai_response", "responses", "response", "openai_response_compact"]);
const ANTHROPIC_ENDPOINTS = new Set(["anthropic", "messages", "claude"]);
const GEMINI_ENDPOINTS = new Set(["gemini", "generatecontent", "streamgeneratecontent", "counttokens"]);

const NON_CHAT = new Set([
  "embeddings",
  "embedding",
  "openai_embedding",
  "image_generation",
  "images",
  "openai_video",
  "video",
  "jina_rerank",
  "rerank",
  "openai_alpha_search",
  "deepseek_tools_search",
  "deepseek_tools_fetch",
]);

/** 判断端点类型是否支持对话。 */
export function isChatEndpoint(type) {
  const t = String(type ?? "").toLowerCase().trim();
  if (!t) return false;
  if (NON_CHAT.has(t)) return false;
  if (CHAT_ENDPOINTS.has(t) || RESPONSES_ENDPOINTS.has(t) || ANTHROPIC_ENDPOINTS.has(t) || GEMINI_ENDPOINTS.has(t)) return true;
  // 兼容分支新增的、包含已知对话路由的端点类型。
  if (t.includes("embedding") || t.includes("image") || t.includes("video") || t.includes("rerank")) return false;
  return t.includes("chat") || t.includes("completion") || t.includes("response") || t.includes("message") || t.includes("gemini");
}

/** 端点类型对应的协议，未知类型返回空字符串。 */
export function protocolOf(type) {
  const t = String(type ?? "").toLowerCase().trim();
  if (GEMINI_ENDPOINTS.has(t)) return "gemini";
  if (ANTHROPIC_ENDPOINTS.has(t)) return "anthropic";
  if (RESPONSES_ENDPOINTS.has(t)) return "responses";
  if (CHAT_ENDPOINTS.has(t)) return "chat";
  return "";
}

function claudeLike(model) {
  return /^(claude|anthropic)[-_. ]?/i.test(String(model ?? ""));
}

function gpt5Like(model) {
  return /^(gpt-5|codex|o[1-9](\b|[-_.]))/i.test(String(model ?? ""));
}

function geminiLike(model) {
  return /^gemini[-_. ]?/i.test(String(model ?? ""));
}

/**
 * 按模型类型和用户选项排列协议，首项是默认协议。
 * 缺少可识别的端点信息时尝试 Chat；exposeAllProtocols 决定是否返回全部协议。
 */
export function chooseProtocols(endpoints, model, options = {}) {
  const list = Array.isArray(endpoints) ? endpoints : [];
  const protos = [];
  const push = (p) => {
    if (p && !protos.includes(p)) protos.push(p);
  };

  const mapped = list.map(protocolOf);
  const has = (p) => mapped.includes(p);

  const preferAnthropic = options.preferAnthropic !== false;
  const preferResponses = options.preferResponses !== false;

  // 支持 Messages 时按选项优先用于 Claude，以保留 thinking 和 cache_control。
  if (preferAnthropic && has("anthropic") && (claudeLike(model) || !has("chat"))) push("anthropic");
  // 支持 Responses 时按选项优先用于 GPT-5 类模型。
  if (preferResponses && has("responses") && (gpt5Like(model) || !has("chat"))) push("responses");
  // 未触发上述偏好时，优先使用 Chat。
  if (has("chat")) push("chat");
  if (has("responses")) push("responses");
  if (has("anthropic")) push("anthropic");
  // Gemini 排在其他协议之后，保留 Chat 等协议作为默认。
  if (has("gemini")) push("gemini");

  if (!protos.length) push("chat"); // 无可识别的端点信息时尝试 Chat。

  // 列出全部协议时，Gemini 类模型将原生 Gemini 协议移到首项。
  if (!options.exposeAllProtocols) return protos.slice(0, 1);
  if (geminiLike(model) && has("gemini")) {
    const i = protos.indexOf("gemini");
    if (i > 0) {
      protos.splice(i, 1);
      protos.unshift("gemini");
    }
  }
  return protos;
}

/** 首选协议无后缀，其余协议使用独立的 catalog ID 后缀。 */
export function protocolSuffix(proto) {
  return proto ? `@${proto}` : "";
}

/** 协议的短标签，显示在模型名里。 */
export function labelOf(proto) {
  switch (proto) {
    case "chat":
      return "";
    case "responses":
      return "Responses";
    case "anthropic":
      return "Messages";
    case "gemini":
      return "Gemini";
    default:
      return "";
  }
}

/** 将分组和上游模型名编码为 api.id，避免名称中的斜杠等字符破坏 URL 路径。 */
export function wireId(group, model) {
  return encodeURIComponent(JSON.stringify([String(group), String(model)]));
}

/** 将 api.id 解码为 { group, model }，兼容客户端对路径再次编码的情况。 */
export function parseWireId(id) {
  let s = String(id ?? "");
  if (!s) return null;
  for (let i = 0; i < 3; i++) {
    try {
      const v = JSON.parse(s);
      if (Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string") {
        return { group: v[0], model: v[1] };
      }
    } catch {
      // 继续解码，最多尝试三轮。
    }
    try {
      const next = decodeURIComponent(s);
      if (next === s) return null;
      s = next;
    } catch {
      return null;
    }
  }
  return null;
}

/** 从 Gemini generateContent 路径提取模型段。 */
export function geminiModelSegment(pathname) {
  const m = String(pathname ?? "").match(/\/models\/([^/:]+):(?:streamGenerateContent|generateContent|countTokens)/);
  return m ? m[1] : "";
}

/** 根据接口路径选择认证头格式。 */
export function authStyleOf(pathname) {
  const p = String(pathname ?? "");
  if (p.includes("/messages")) return "anthropic";
  if (p.includes("/v1beta/") || p.includes(":streamGenerateContent") || p.includes(":generateContent") || p.includes(":countTokens")) {
    return "gemini";
  }
  return "bearer";
}
