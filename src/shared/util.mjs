// 地址、key、缓存标识与日志脱敏。

import { createHash } from "node:crypto";

/** 管理和推理请求统一使用 Codex CLI 格式的 User-Agent，兼容按 UA 过滤请求的站点。 */
export const USER_AGENT = "codex_cli_rs/0.146.1 (Ubuntu 22.4.0; x86_64) WindowsTerminal";

/** 归一化站点地址，保留可选代理子路径，去掉末尾斜杠。 */
export function normalizeBase(input) {
  let s = String(input ?? "").trim();
  if (!s) return "";
  // 没有协议时补 https；显式指定的其他协议不接受。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (!/^https?:\/\//i.test(s)) return "";
  } else {
    s = "https://" + s;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  if (!u.host) return ""; 
  // 去掉末尾的接口前缀，统一站点根地址。
  let path = u.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(v1beta|v1|api)$/i, "");
  u.hash = "";
  u.search = "";
  return `${u.protocol}//${u.host}${path}`;
}

/** 使用主机名作为默认站点标识。 */
export function hostOf(base) {
  try {
    return new URL(base).host;
  } catch {
    return "";
  }
}

/** 清理站点标识中的空格和斜杠，使其可用于模型 ID。 */
export function cleanLabel(input, fallback = "") {
  const s = String(input ?? "").trim();
  if (!s) return fallback;
  return s.replace(/[\s/\\]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || fallback;
}

/** 拼接 base 与路径，不会出现重复斜杠。 */
export function joinURL(base, path) {
  const b = String(base ?? "").replace(/\/+$/, "");
  const p = String(path ?? "").replace(/^\/+/, "");
  return p ? `${b}/${p}` : b;
}

/** 缓存和会话标识使用完整 SHA-256，避免凭据或拼接字段碰撞。 */
export function hashKey(s) {
  return createHash("sha256").update(String(s ?? "")).digest("hex");
}

/** 密钥显示时只保留前四位和后四位。 */
export function maskSecret(s) {
  const str = String(s ?? "");
  if (!str) return "";
  if (str.length <= 8) return "*".repeat(str.length);
  return `${str.slice(0, 4)}${"*".repeat(10)}${str.slice(-4)}`;
}

/** 将文本中已知的密钥替换为掩码。 */
export function scrubSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets ?? []) {
    const secret = String(s ?? "").trim();
    if (secret.length >= 8 && out.includes(secret)) out = out.split(secret).join(maskSecret(secret));
  }
  return out;
}

/** 清理 API key 两端空白，保留站点或用户提供的格式。 */
export function normalizeApiKey(input) {
  return String(input ?? "").trim();
}

/** 识别列表接口返回的掩码 key，避免将其用于认证。 */
export function isMaskedKey(value) {
  const s = String(value ?? "");
  if (!s) return false;
  return s.includes("*") || s.includes("•");
}

/** 分组名按稳定顺序：default 在前，其余按字母。 */
export function sortGroups(names) {
  return [...new Set(names.filter(Boolean))].sort((a, b) => {
    if (a === "default") return -1;
    if (b === "default") return 1;
    return a.localeCompare(b);
  });
}
