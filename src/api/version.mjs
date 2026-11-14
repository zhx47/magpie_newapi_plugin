// 接口边界来自 New API 的发布标签，不按站点名称猜版本。

/** 接受发布版本及其 alpha/rc 标签；自定义字符串和 nightly 返回 null。 */
function parseVersion(value) {
  const match = String(value ?? "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([\w.-]+))?(?:\+[\w.-]+)?$/);
  if (!match) return null;
  const parts = match.slice(1, 5).map((n) => Number(n || 0));
  const pre = match[5] || "";
  if (parts.every((n) => n === 0) || (pre && !/^(alpha|beta|rc|patch)(?:\.\d+)?$/.test(pre))) return null;
  return { parts, pre };
}

function compare(a, b) {
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** 已知版本直接选择接口。未知版本由调用方使用有限的兼容流程。 */
export function apiForVersion(value) {
  const version = parseVersion(value);
  if (!version) return { keys: "unknown", groups: "/api/user/self/groups" };
  const masked = compare(version.parts, [0, 11, 4, 0]);
  const batch = compare(version.parts, [0, 12, 3, 0]);
  // v0.11.4-alpha.4 首次包含掩码和 POST /:id/key；v0.12.3 引入批量读取。
  const alpha = version.pre.match(/^alpha(?:\.(\d+))?$/);
  const hasMasked = masked > 0 || (masked === 0 && (!alpha || Number(alpha[1] || 0) >= 4));
  const hasBatch = batch > 0 || (batch === 0 && !version.pre);
  return {
    keys: hasBatch ? "batch" : hasMasked ? "single" : "plain",
    groups: compare(version.parts, [0, 3, 0, 1]) >= 0 ? "/api/user/self/groups" : "/api/user/groups",
  };
}
