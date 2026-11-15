// 登录问答的临时记录，避免 ask 和 authorize 为同一分组重复创建 token。
// 按站点、令牌、用户 ID 和站点标识区分会话，只保存在内存中。

import { TtlCache } from "../shared/cache.mjs";
import { hashKey } from "../shared/util.mjs";

const TTL_MS = 10 * 60_000;

/** 生成本次登录的会话标识。 */
export function loginKey(inputs, base) {
  return hashKey(JSON.stringify([base || inputs?.baseURL || "", inputs?.accessToken || "", inputs?.userId ?? "", inputs?.siteLabel ?? ""]));
}

/** 会话记录使用十分钟滑动过期时间。 */
const ledger = new TtlCache(TTL_MS);

function entryOf(id) {
  const entry = ledger.get(id) ?? { created: new Map(), asked: new Set() };
  ledger.set(id, entry);
  return entry;
}

/** 判断本次登录是否已尝试为该分组创建 key。 */
export function wasAsked(id, group) {
  return entryOf(id).asked.has(group);
}

/** 记录创建尝试；成功保存 key，失败只保留已尝试标记。 */
export function markAsked(id, group, key) {
  const entry = entryOf(id);
  entry.asked.add(group);
  if (key) entry.created.set(group, key);
  else entry.created.delete(group);
}

/** 返回本次登录已经创建的分组 key。 */
export function createdIn(id) {
  return Object.fromEntries(entryOf(id).created);
}

/** 登录成功后清除临时记录。 */
export function forgetLogin(id) {
  ledger.delete(id);
}
