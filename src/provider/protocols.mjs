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

/**
 * 只按上游模型名前缀选择默认协议，不受站点上报的端点限制。
 * 模型只保留一个条目；可手动切换哪些协议由 Magpie 宿主决定。
 */
export function chooseProtocols(model) {
  const name = String(model ?? "").toLowerCase();
  const preferred = /^(gpt-5|gpt-6)/.test(name) ? "responses"
    : name.startsWith("claude") ? "anthropic"
    : name.startsWith("gemini") ? "gemini"
    : "chat";
  return [preferred];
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
