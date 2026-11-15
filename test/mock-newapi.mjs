// 本地 New API 模拟站点，覆盖插件使用的管理、推理和签到接口。
// 可模拟 success: false 业务失败、掩码 key、质询和站点接口差异。

import http from "node:http";
import { createHash } from "node:crypto";

import { digestMatches } from "../src/checkin/runanytime.mjs";

let mockSeq = 0;

// 同一测试进程共享监听器，每个模拟站点使用独立路径。
// 减少临时端口和 Windows TIME_WAIT 占用，避免测试间连接不稳定。
const sites = new Map();
let listening = null;
let listenerRef = null;

function listener() {
  if (listening) return listening;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const m = url.pathname.match(/^\/s\d+-[a-z0-9]+/);
    const site = m ? sites.get(m[0]) : undefined;
    if (!site) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, message: "no such mock site" }));
      return;
    }
    site.handle(req, res);
  });
  // 监听器不阻止测试进程退出。
  server.unref();
  listenerRef = server;
  listening = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve(`127.0.0.1:${port}`);
    });
  });
  return listening;
}

/** 关闭共享监听器，供常驻进程主动释放资源。 */
export function shutdownMock() {
  sites.clear();
  if (listenerRef) {
    listenerRef.closeAllConnections?.();
    listenerRef.close();
    listenerRef = null;
    listening = null;
  }
}

export const ACCESS_TOKEN = "test-access-token-1234567890";
export const DEFAULT_KEY = "sk-default-key-0001";
export const VIP_KEY = "sk-vip-key-0002";
export const SVIP_KEY = "sk-svip-key-0003";
export const MASKED_VIP = "sk-v***0002";

const PRICING = [
  {
    model_name: "gpt-4o",
    enable_groups: ["default", "vip"],
    supported_endpoint_types: ["openai"],
    model_ratio: 1,
    completion_ratio: 4,
  },
  {
    model_name: "gpt-5",
    enable_groups: ["vip"],
    supported_endpoint_types: ["openai", "openai_response"],
    model_ratio: 2,
    completion_ratio: 4,
  },
  {
    model_name: "claude-sonnet-4.5",
    enable_groups: ["vip"],
    supported_endpoint_types: ["anthropic", "openai"],
    model_ratio: 3,
    completion_ratio: 5,
  },
  {
    model_name: "gemini-2.5-pro",
    enable_groups: ["vip"],
    supported_endpoint_types: ["gemini", "openai"],
    model_ratio: 1.1,
    completion_ratio: 4,
  },
  {
    model_name: "text-embedding-3-small",
    enable_groups: ["default"],
    supported_endpoint_types: ["embeddings"],
  },
  {
    model_name: "deepseek-chat",
    enable_groups: ["default"],
    supported_endpoint_types: ["openai"],
  },
];

const GROUP_MODELS = {
  default: ["gpt-4o", "deepseek-chat"],
  vip: ["gpt-4o", "gpt-5", "claude-sonnet-4.5", "gemini-2.5-pro"],
  svip: ["gpt-5"],
};

const GROUPS = {
  default: { ratio: 1, desc: "" },
  vip: { ratio: 0.8, desc: "VIP" },
  svip: { ratio: 0.6, desc: "SVIP" },
};

/**
 * 创建独立模拟站点。选项可控制 reveal、质询、定价权限、签到和余额。
 * leanList / multiGroup 模拟聚合 token 接口；modelsDown 模拟模型读取失败。
 */
export async function startNewAPI(options = {}) {
  const state = {
    reveal: options.reveal ?? "allow",
    version: options.version ?? "v0.12.3",
    // 模拟精简 token 列表和多分组 token。
    leanList: options.leanList ?? false,
    multiGroup: options.multiGroup ?? false,
    modelsDown: options.modelsDown ?? false,
    detailsRead: 0,
    challenge: options.challenge ?? "",
    pricingClosed: options.pricingClosed ?? false,
    checkinEnabled: options.checkinEnabled ?? true,
    turnstileCheck: options.turnstileCheck ?? false,
    // 仅状态设置要求 Turnstile，签到仍允许带访问令牌提交，模拟 runanytime。
    statusTurnstile: options.statusTurnstile ?? false,
    quotaPerUnit: options.quotaPerUnit ?? 500000,
    displayInCurrency: options.displayInCurrency ?? true,
    quotaDisplayType: options.quotaDisplayType ?? "USD",
    quota: options.quota ?? 5_000_000,
    usedQuota: options.usedQuota ?? 1_000_000,
    checkedInToday: options.checkedInToday ?? false,
    checkinQuota: options.checkinQuota ?? 5000,
    checkinRewardField: options.checkinRewardField ?? "quota_awarded",
    // 可在测试中增删分组和模型，模拟管理员变更。
    groups: { ...GROUPS },
    models: { ...GROUP_MODELS },
    // 模拟签到前需要 PoW 的站点。
    pow: options.pow ?? null,
    // 前 N 次提交拒绝 PoW，用于验证重新获取题目。
    powRejectFirst: options.powRejectFirst ?? 0,
    powRejected: 0,
    // 默认返回掩码，选项可改为明文 key。
    maskKeys: options.maskKeys ?? false,
    // 指定 reveal 接口接受的方法；空字符串接受两种，none 表示都不接受。
    revealMethod: options.revealMethod ?? "",
    usdExchangeRate: options.usdExchangeRate ?? 7.3,
    checkedIn: [],
    powChallenges: [],
    created: [],
    requests: [],
    tokens: [
      { id: 1, name: "default", key: DEFAULT_KEY, group: "default", status: 1, expired_time: -1, remain_quota: 0, unlimited_quota: true },
      { id: 2, name: "vip", key: VIP_KEY, group: "vip", status: 1, expired_time: -1, remain_quota: 0, unlimited_quota: true },
      // svip 初始没有 token，用于测试手填和自动创建。
    ],
  };

  // 路径前缀区分各模拟站点，避免共享端口时命中其他站点的缓存。
  const prefix = `/s${++mockSeq}-${Date.now().toString(36)}`;

  const handle = async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith(prefix)) url.pathname = url.pathname.slice(prefix.length) || "/";
    const auth = req.headers.authorization ?? "";
    const bearer = auth.replace(/^Bearer\s+/i, "");
    const apiKey = bearer || req.headers["x-api-key"] || req.headers["x-goog-api-key"] || url.searchParams.get("key") || "";
    const body = await readBody(req);
    const entry = { method: req.method, path: url.pathname, search: url.search, body, headers: req.headers, status: 0 };
    state.requests.push(entry);
    res.on("finish", () => {
      entry.status = res.statusCode;
    });

    if (state.challenge === "cf" && req.headers["x-test-cf"] !== "off") {
      // 模拟 Cloudflare 在签到路由前返回拦截页。
      if (url.pathname.includes("/checkin")) {
        res.writeHead(403, { "content-type": "text/html", server: "cloudflare" });
        res.end("<!doctype html><title>Just a moment...</title><div id='cf-challenge'></div>");
        return;
      }
    }

    const json = (payload, status = 200, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(payload));
    };

    // 模型读取失败与成功返回空列表是不同场景。
    if (state.modelsDown && (url.pathname === "/v1/models" || url.pathname === "/v1beta/models" || url.pathname === "/api/user/models")) {
      return json({ success: false, message: "the site is having a moment" }, 500);
    }

    // 公开接口
    if (url.pathname === "/api/status") {
      json({
        success: true,
        data: {
          version: state.version,
          system_name: "Test New API",
          quota_per_unit: state.quotaPerUnit,
          display_in_currency: state.displayInCurrency,
          quota_display_type: state.quotaDisplayType,
          custom_currency_symbol: "$",
          custom_currency_exchange_rate: 1,
          usd_exchange_rate: state.usdExchangeRate,
          price: state.usdExchangeRate,
          checkin_enabled: state.checkinEnabled,
          turnstile_check: state.turnstileCheck || state.statusTurnstile,
        },
      });
      return;
    }

    if (url.pathname === "/api/pricing") {
      if (state.pricingClosed) {
        json({ success: false, message: "unauthorized" }, 403);
        return;
      }
      json({
        success: true,
        data: PRICING,
        group_ratio: { default: 1, vip: 0.8, svip: 0.6 },
        usable_group: state.groups,
        auto_groups: ["vip"],
        pricing_version: "test",
      });
      return;
    }

    // 用户接口
    if (url.pathname === "/api/user/self") {
      if (bearer !== ACCESS_TOKEN) {
        json({ success: false, message: "无权进行此操作，未登录且未提供 access token" }, 401);
        return;
      }
      json({
        success: true,
        data: {
          id: 1,
          username: "alice",
          display_name: "Alice",
          group: "default",
          quota: state.quota,
          used_quota: state.usedQuota,
          request_count: 1234,
        },
      });
      return;
    }

    if (url.pathname === "/api/user/self/groups" || url.pathname === "/api/user/groups") {
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      json({ success: true, data: state.groups });
      return;
    }

    if (url.pathname === "/api/user/models") {
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      const group = url.searchParams.get("group") || "";
      const models = group ? state.models[group] ?? [] : [...new Set(Object.values(state.models).flat())];
      json({ success: true, data: models });
      return;
    }

    // Token 接口
    if (url.pathname === "/api/token/" && req.method === "GET") {
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      // maskKeys 控制是否返回掩码；leanList 将分组和额度字段留在详情接口。
      const items = state.tokens.map((t) => {
        const key = state.maskKeys ? t.key : maskKey(t.key);
        if (!state.leanList) return { ...t, key };
        return { id: t.id, name: t.name, key, status: t.status, created_time: 1, accessed_time: 0 };
      });
      json({ success: true, data: { page: 1, page_size: 100, total: items.length, items } });
      return;
    }

    const detail = url.pathname.match(/^\/api\/token\/(\d+)$/);
    if (detail && req.method === "GET") {
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      const t = state.tokens.find((x) => x.id === Number(detail[1]));
      if (!t) return json({ success: false, message: "token not found" }, 404);
      state.detailsRead += 1;
      // multiGroup 使用 groups 数组保存多个分组。
      const groups = Array.isArray(t.groups) && t.groups.length ? t.groups : [t.group ?? "default"];
      json({
        success: true,
        data: { ...t, key: maskKey(t.key), groups, group: groups[0], auto_groups: null },
      });
      return;
    }

    const batch = url.pathname.match(/^\/api\/token\/batch\/keys$/);
    if (batch && req.method === "POST") {
      // 模拟没有批量获取接口的版本。
      if (state.revealMethod === "none" || state.revealMethod === "GET") {
        return json({ success: false, message: "not found" }, 404);
      }
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      if (state.reveal === "deny") return json({ success: false, message: "无权进行此操作，没有权限" }, 403);
      const ids = JSON.parse(body || "{}").ids ?? [];
      const keys = {};
      for (const id of ids) {
        const t = state.tokens.find((x) => x.id === id);
        if (!t) continue;
        keys[id] = state.reveal === "masked" ? maskKey(t.key) : t.key;
      }
      json({ success: true, data: { keys } });
      return;
    }

    const one = url.pathname.match(/^\/api\/token\/(\d+)\/key$/);
    if (one) {
      if (state.revealMethod === "none") return json({ success: false, message: "not found" }, 404);
      // 不支持的方法返回 405，验证插件切换 POST / GET。
      if (state.revealMethod && state.revealMethod !== req.method) {
        return json({ success: false, message: "method not allowed" }, 405);
      }
      if (!["GET", "POST"].includes(req.method)) return json({ success: false, message: "method not allowed" }, 405);
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      if (state.reveal === "deny") return json({ success: false, message: "无权进行此操作，没有权限" }, 403);
      const t = state.tokens.find((x) => x.id === Number(one[1]));
      if (!t) return json({ success: false, message: "token not found" }, 404);
      json({ success: true, data: { key: state.reveal === "masked" ? maskKey(t.key) : t.key } });
      return;
    }

    if (url.pathname === "/api/token/" && req.method === "POST") {
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      const payload = JSON.parse(body || "{}");
      const id = 100 + state.tokens.length;
      const created = {
        id,
        name: payload.name,
        key: `sk-created-${id}-${payload.group}`,
        group: payload.group,
        status: 1,
        expired_time: payload.expired_time ?? -1,
        remain_quota: 0,
        unlimited_quota: true,
      };
      state.tokens.push(created);
      state.created.push(created);
      // 模拟创建 token 后仅返回成功标记，不返回 ID 和 key。
      json({ success: true, message: "" });
      return;
    }

    // 推理接口
    if (url.pathname === "/v1/models" || url.pathname === "/v1beta/models") {
      const t = state.tokens.find((x) => x.key === apiKey);
      if (!t) return json({ error: { message: "invalid token", type: "invalid_request_error" } }, 401);
      const models = state.models[t.group] ?? [];
      if (url.pathname === "/v1beta/models") {
        json({ models: models.map((m) => ({ name: `models/${m}` })) });
      } else {
        json({ object: "list", data: models.map((id) => ({ id, object: "model" })) });
      }
      return;
    }

    if (url.pathname === "/v1/chat/completions" || url.pathname === "/v1/responses" || url.pathname === "/v1/messages") {
      const t = state.tokens.find((x) => x.key === apiKey);
      if (!t) return json({ error: { message: "invalid token", type: "invalid_request_error" } }, 401);
      const payload = JSON.parse(body || "{}");
      json({
        seen: { path: url.pathname, model: payload.model, auth: apiKey, group: t.group, token: t.name },
      });
      return;
    }

    const gem = url.pathname.match(/^\/v1beta\/models\/([^/:]+):(streamGenerateContent|generateContent)$/);
    if (gem) {
      const t = state.tokens.find((x) => x.key === apiKey);
      if (!t) return json({ error: { message: "invalid token" } }, 401);
      json({ seen: { path: url.pathname, model: decodeURIComponent(gem[1]), group: t.group, token: t.name } });
      return;
    }

    // PoW 接口
    if (url.pathname === "/api/user/pow/challenge" && req.method === "GET") {
      if (!state.pow) return json({ success: false, message: "not found" }, 404);
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      if ((url.searchParams.get("action") ?? "") !== "checkin") {
        return json({ success: false, message: "invalid action" }, 400);
      }
      const challenge = {
        challenge_id: `challenge-${state.powChallenges.length + 1}`,
        prefix: state.pow.prefix,
        difficulty: state.pow.difficulty,
        expires_at: Math.floor(Date.now() / 1000) + 60,
      };
      state.powChallenges.push(challenge);
      json({ success: true, data: challenge });
      return;
    }

    // 签到接口
    if (url.pathname === "/api/user/checkin" && req.method === "GET") {
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      json({
        success: true,
        data: {
          enabled: state.checkinEnabled,
          min_quota: 1000,
          max_quota: 10000,
          stats: {
            checked_in_today: state.checkedInToday,
            records: state.checkedInToday ? [{ checkin_date: today(), quota_awarded: state.checkinQuota }] : [],
            total_checkins: state.checkedInToday ? 1 : 0,
            total_quota: state.checkedInToday ? state.checkinQuota : 0,
            checkin_count: state.checkedInToday ? 1 : 0,
          },
        },
      });
      return;
    }

    if (url.pathname === "/api/user/checkin" && req.method === "POST") {
      if (bearer !== ACCESS_TOKEN) return json({ success: false, message: "unauthorized" }, 401);
      if (state.pow) {
        if (state.powRejected < state.powRejectFirst) {
          state.powRejected++;
          return json({ success: false, message: "pow challenge expired" }, 400);
        }
        const pow = checkPow(state, url);
        if (pow !== true) return json({ success: false, message: pow }, 400);
      }
      if (state.challenge === "turnstile" || state.turnstileCheck) {
        json({ success: false, message: "Turnstile token is empty" });
        return;
      }
      if (!state.checkinEnabled) {
        json({ success: false, message: "Check-in feature is not enabled" });
        return;
      }
      if (state.checkedInToday) {
        json({ success: false, message: "Already checked in today" });
        return;
      }
      state.checkedInToday = true;
      state.quota += state.checkinQuota;
      state.checkedIn.push(today());
      json({ success: true, message: "Check-in successful", data: { [state.checkinRewardField]: state.checkinQuota, checkin_date: today() } });
      return;
    }

    json({ success: false, message: `no such route: ${url.pathname}` }, 404);
  };

  sites.set(prefix, { handle });
  const host = await listener();
  const base = `http://${host}${prefix}`;
  return {
    base,
    state,
    close: async () => {
      sites.delete(prefix);
    },
    set(update) {
      Object.assign(state, update);
    },
  };
}

/** 验证 pow_challenge 和 pow_nonce。通过返回 true，否则返回业务错误文案。 */
function checkPow(state, url) {
  const challengeId = url.searchParams.get("pow_challenge") ?? "";
  const nonce = url.searchParams.get("pow_nonce") ?? "";
  if (!challengeId || !nonce) return "pow challenge required";
  const challenge = state.powChallenges.find((c) => c.challenge_id === challengeId);
  if (!challenge) return "unknown pow challenge";
  const digest = createHash("sha256").update(challenge.prefix + nonce).digest();
  if (!digestMatches(digest, challenge.difficulty)) return "invalid pow";
  return true;
}

function maskKey(key) {
  if (key.length <= 8) return `${key.slice(0, 2)}****${key.slice(-2)}`;
  return `${key.slice(0, 4)}**********${key.slice(-4)}`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(data));
  });
}
