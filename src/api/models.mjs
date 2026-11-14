// 推理 key 和账号可用的模型列表。
import { newapiFetch } from "./transport.mjs";
const LIST_TIMEOUT = 10000;

/** 用推理 key 调用 GET /v1/models，读取该 key 可使用的模型。 */
export async function listModelsForKey(base, key, opts = {}) {
  const { payload } = await newapiFetch(base, "/v1/models", {
    ...opts,
    apiKey: key,
    timeout: opts.timeout ?? LIST_TIMEOUT,
  });
  const data = payload?.data ?? payload?.models ?? [];
  const out = [];
  if (Array.isArray(data)) {
    for (const item of data) {
      const id = typeof item === "string" ? item : String(item?.id ?? "");
      if (id) out.push(id);
    }
  } else if (data && typeof data === "object") {
    // Gemini 风格：{ models: [ { name: "models/x" } ] }
    for (const item of data.models ?? []) {
      const raw = String(item?.name ?? item?.id ?? "");
      if (raw) out.push(raw.replace(/^models\//, ""));
    }
  }
  return [...new Set(out)];
}

/** GET /api/user/models?group=：模型广场不可用时的后备列表。 */
export async function listUserModels(base, token, userId, group, opts = {}) {
  const { payload } = await newapiFetch(base, "/api/user/models", {
    ...opts,
    token,
    userId,
    query: group ? { group } : undefined,
  });
  const data = payload?.data ?? [];
  if (Array.isArray(data)) return data.map(String).filter(Boolean);
  if (data && typeof data === "object") return Object.keys(data).filter(Boolean);
  return [];
}
