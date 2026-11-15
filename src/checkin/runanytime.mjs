// runanytime 签到的工作量证明（PoW）求解器，由 checkin.mjs 选择调用。
// 寻找八位十六进制 nonce，使 SHA-256(prefix + nonce) 的前 difficulty 位为零。
// nonce 按 ASCII 字符串参与哈希，不能按四字节整数处理。

import { createHash } from "node:crypto";

/** nonce 是 32 位计数器的八位十六进制字符串。 */
export const NONCE_DIGITS = 8;

/** 需要 PoW 签到的主机名。 */
export const HOSTS = ["runanytime.hxi.me"];

/** 判断站点是否使用 PoW 签到；hosts 可在测试中替换为本地模拟站点。 */
export function isRunAnyTimeSite(base, hosts = HOSTS) {
  try {
    return hosts.includes(new URL(String(base)).hostname.toLowerCase());
  } catch {
    return false;
  }
}

// 单次求解的最长时间。
const MAX_SOLVE_MS = 60_000;
// 临近过期时保留的最短求解时间。
const MIN_SOLVE_MS = 3_000;
// 为提交请求预留的时间。
const EXPIRY_MARGIN_MS = 3_000;

/** 检查不足一个完整字节的前导零位时使用的掩码。 */
const LEADING_BIT_MASKS = [0x00, 0x80, 0xc0, 0xe0, 0xf0, 0xf8, 0xfc, 0xfe, 0xff];

/** 判断摘要是否满足前导零位数要求。 */
export function digestMatches(digest, difficulty) {
  if (difficulty <= 0) return true;
  const full = Math.floor(difficulty / 8);
  if (full > digest.length) return false;
  for (let i = 0; i < full; i++) {
    if (digest[i] !== 0) return false;
  }
  const rest = difficulty % 8;
  if (rest === 0) return true;
  if (full >= digest.length) return false;
  return (digest[full] & LEADING_BIT_MASKS[rest]) === 0;
}

/** 解析并校验题目，无效字段返回 null。 */
export function parseChallenge(payload) {
  const data = payload?.data;
  if (!data || typeof data !== "object") return null;
  const challengeId = String(data.challenge_id ?? "").trim();
  const prefix = typeof data.prefix === "string" ? data.prefix : "";
  const difficulty = Number(data.difficulty);
  if (!challengeId || !prefix) return null;
  if (!Number.isFinite(difficulty) || difficulty < 0 || difficulty > 256) return null;
  return {
    challengeId,
    prefix,
    difficulty: Math.floor(difficulty),
    // 将秒或毫秒时间戳统一为秒。
    expiresAt: normalizeExpiry(Number(data.expires_at) || 0),
  };
}

function normalizeExpiry(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
}

/** 用 reason 区分超时和搜索耗尽，调用方负责生成用户提示。 */
export class PowError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "PowError";
    this.reason = reason;
  }
}

/**
 * 返回满足难度的八位十六进制 nonce。
 * now 和 budgetMs 可用于测试时间预算。
 */
export function solveChallenge(challenge, { now = Date.now(), budgetMs = MAX_SOLVE_MS } = {}) {
  let budget = budgetMs;
  if (challenge.expiresAt > 0) {
    const left = challenge.expiresAt * 1000 - now - EXPIRY_MARGIN_MS;
    // 按到期时间缩短预算，但至少保留 MIN_SOLVE_MS。
    if (left < budget) budget = Math.max(left, MIN_SOLVE_MS);
  }

  const startedAt = now;
  const prefix = Buffer.from(challenge.prefix, "utf8");
  // 复用哈希输入缓冲区，每轮只替换末尾的 nonce。
  const work = Buffer.alloc(prefix.length + NONCE_DIGITS);
  prefix.copy(work);
  const at = prefix.length;

  for (let counter = 0; counter <= 0xffffffff; counter++) {
    // 每 1024 次哈希检查一次时间，减少计时开销。
    if ((counter & 0x3ff) === 0 && Date.now() - startedAt > budget) {
      throw new PowError("timeout", `the proof of work did not finish in ${Math.round(budget / 1000)}s`);
    }
    const nonce = counter.toString(16).padStart(NONCE_DIGITS, "0");
    work.write(nonce, at, NONCE_DIGITS, "ascii");
    if (digestMatches(createHash("sha256").update(work).digest(), challenge.difficulty)) {
      return nonce;
    }
  }
  throw new PowError("exhausted", "no nonce satisfied the difficulty");
}
