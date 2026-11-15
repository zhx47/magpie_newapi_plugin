import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { NONCE_DIGITS, digestMatches, isRunAnyTimeSite, parseChallenge, solveChallenge, PowError } from "../src/checkin/runanytime.mjs";

test("digestMatches 数的是开头的 0 比特", () => {
  const zeros = (n) => Buffer.from([...Array(32)].map((_, i) => (i < n ? 0 : 0xff)));
  assert.equal(digestMatches(zeros(0), 0), true, "难度 0 什么都行");
  assert.equal(digestMatches(Buffer.from([0x7f]), 1), true);
  assert.equal(digestMatches(Buffer.from([0x80]), 1), false);
  assert.equal(digestMatches(Buffer.from([0x00, 0x00, 0x10]), 16), true);
  assert.equal(digestMatches(Buffer.from([0x00, 0x01]), 16), false);
  // 0x1f 的前三位为零，用于检查不足一个字节的难度。
  assert.equal(digestMatches(Buffer.from([0x00, 0x1f]), 11), true);
  assert.equal(digestMatches(Buffer.from([0x00, 0x20]), 11), false);
  // SHA-256 摘要只有 256 位，无法满足更高的难度。
  assert.equal(digestMatches(Buffer.alloc(32), 300), false);
});

test("handle 参考解：octopus 记下的那个 nonce 仍然满足难度 14", () => {
  // 固定已知有效的题目与 nonce，验证 ASCII 拼接和前导零算法。
  const digest = createHash("sha256").update("checkin:1792565712:6573:57c20d569dc58d08:00004851").digest();
  assert.equal(digestMatches(digest, 14), true);
});

test("solveChallenge 找得到满足难度的 nonce", () => {
  const challenge = { challengeId: "c1", prefix: "checkin:1792565712:6573:57c20d569dc58d08:", difficulty: 12, expiresAt: 0 };
  const nonce = solveChallenge(challenge);
  assert.equal(nonce.length, NONCE_DIGITS);
  assert.match(nonce, /^[0-9a-f]{8}$/, "nonce 是十六进制");
  const digest = createHash("sha256").update(challenge.prefix + nonce).digest();
  assert.equal(digestMatches(digest, challenge.difficulty), true);
});

test("solveChallenge 难度 0 立刻返回", () => {
  const nonce = solveChallenge({ challengeId: "c", prefix: "p:", difficulty: 0, expiresAt: 0 });
  assert.equal(nonce, "00000000");
});

test("solveChallenge 算不完就报 timeout，而不是一直转", () => {
  // 难度 256 在测试预算内无法求解，用于验证超时。
  assert.throws(
    () => solveChallenge({ challengeId: "c", prefix: "p:", difficulty: 256, expiresAt: 0 }, { budgetMs: 30 }),
    (e) => e instanceof PowError && e.reason === "timeout",
  );
});

test("parseChallenge 只收完整的题目", () => {
  const ok = parseChallenge({ success: true, data: { challenge_id: "abc", prefix: "checkin:1:", difficulty: 14, expires_at: 1792565732 } });
  assert.deepEqual(ok, { challengeId: "abc", prefix: "checkin:1:", difficulty: 14, expiresAt: 1792565732 });
  // 毫秒时间戳应转换为秒。
  assert.equal(parseChallenge({ data: { challenge_id: "a", prefix: "p:", difficulty: 1, expires_at: 1792565732000 } }).expiresAt, 1792565732);
  // 缺少 ID 或 prefix 的题目无效。
  assert.equal(parseChallenge({ data: { challenge_id: "", prefix: "p:", difficulty: 1 } }), null);
  assert.equal(parseChallenge({ data: { challenge_id: "a", prefix: "", difficulty: 1 } }), null);
  assert.equal(parseChallenge({ data: { challenge_id: "a", prefix: "p:", difficulty: -1 } }), null);
  assert.equal(parseChallenge({ data: { challenge_id: "a", prefix: "p:", difficulty: 999 } }), null);
  assert.equal(parseChallenge({}), null);
  assert.equal(parseChallenge(null), null);
});

test("isRunAnyTimeSite 只认名单里的站点", () => {
  assert.equal(isRunAnyTimeSite("https://runanytime.hxi.me"), true);
  assert.equal(isRunAnyTimeSite("https://RUNANYTIME.HXI.ME/"), true);
  assert.equal(isRunAnyTimeSite("https://runanytime.hxi.me:8443"), true);
  assert.equal(isRunAnyTimeSite("https://other.example.com"), false);
  assert.equal(isRunAnyTimeSite("not a url"), false);
  assert.equal(isRunAnyTimeSite(""), false);
});
