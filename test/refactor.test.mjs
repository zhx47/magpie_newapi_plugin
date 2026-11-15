import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { apiForVersion } from "../src/api/version.mjs";
import { revealTokenKeys, tokenUsable } from "../src/api/tokens.mjs";
import { getUserGroups } from "../src/api/account.mjs";
import { newapiFetch } from "../src/api/transport.mjs";
import { TtlCache, cacheKey, caches } from "../src/shared/cache.mjs";
import { createKeys, keysFromTokens, checkKey } from "../src/account/keys.mjs";
import { readAccount } from "../src/usage/wallet.mjs";
import { readPricing } from "../src/sites/info.mjs";
import { syncAccount } from "../src/account/sync.mjs";
import { readTokens as readHyxwareTokens } from "../src/sites/hyxware.mjs";
import { ACCESS_TOKEN, DEFAULT_KEY, startNewAPI } from "./mock-newapi.mjs";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

test("接口选择覆盖掩码、批量和旧分组接口的发布边界", () => {
  for (const [version, mode] of [
    ["v0.11.3", "plain"], ["v0.11.4-alpha", "plain"], ["v0.11.4-alpha.3", "plain"], ["v0.11.4-alpha.4", "single"],
    ["v0.11.4", "single"], ["v0.11.4-patch.1", "single"], ["v0.12.2", "single"],
    ["v0.12.3-rc.1", "single"], ["v0.12.3", "batch"], ["v1.0.0-rc.51", "batch"],
    ["0.12.3+build.4", "batch"], ["", "unknown"], ["v0.0.0", "unknown"], ["v0.12.3-dev", "unknown"], ["nightly-20260409", "unknown"], ["custom-get", "unknown"],
  ]) assert.equal(apiForVersion(version).keys, mode, version);
  assert.equal(apiForVersion("v0.3.0.0").groups, "/api/user/groups");
  assert.equal(apiForVersion("v0.3.0.1-alpha.1").groups, "/api/user/self/groups");
});

test("已知版本只请求所选 key 接口，不依次探测其他接口", async () => {
  for (const [version, expected] of [
    ["v0.11.3", []],
    ["v0.11.4-alpha.4", ["POST /api/token/1/key", "POST /api/token/2/key"]],
    ["v0.12.3", ["POST /api/token/batch/keys"]],
  ]) {
    const requests = [];
    const fetchImpl = async (url, options) => {
      const path = new URL(url).pathname;
      requests.push(`${options.method} ${path}`);
      return json({ success: true, data: path.includes("batch") ? { keys: { 1: "sk-one", 2: "sk-two" } } : { key: path.includes("/1/") ? "sk-one" : "sk-two" } });
    };
    const keys = await revealTokenKeys("https://version.example", ACCESS_TOKEN, "1", [1, 2, 1], { version, fetchImpl });
    assert.deepEqual(requests, expected);
    assert.equal(keys.size, version === "v0.11.3" ? 0 : 2);
  }
});

test("批量读取的缺项、掩码和权限拒绝不会触发单个接口探测", async () => {
  for (const status of [200, 403, 404]) {
    const requests = [];
    const fetchImpl = async (url) => {
      requests.push(new URL(url).pathname);
      return json(status === 200 ? { success: true, data: { keys: { 1: "sk-one", 2: "sk-****" } } } : { success: false, message: "denied" }, status);
    };
    const keys = await revealTokenKeys("https://batch.example", ACCESS_TOKEN, "1", [1, 2, 3], { version: "v0.12.3", fetchImpl });
    assert.deepEqual(requests, ["/api/token/batch/keys"]);
    assert.deepEqual([...keys], status === 200 ? [[1, "sk-one"]] : []);
  }
});

test("未知定制站点只探测一次 GET 差异，后续 ID 复用结果", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push(`${options.method} ${new URL(url).pathname}`);
    return options.method === "POST" ? json({ message: "not found" }, 404) : json({ data: { key: "sk-custom" } });
  };
  const base = "https://unknown-method.example";
  assert.equal((await revealTokenKeys(base, ACCESS_TOKEN, "1", [1, 2], { fetchImpl })).size, 2);
  await revealTokenKeys(base, ACCESS_TOKEN, "1", [3], { fetchImpl });
  assert.deepEqual(requests, ["POST /api/token/1/key", "GET /api/token/1/key", "GET /api/token/2/key", "GET /api/token/3/key"]);
});

test("旧版和新版分组接口直接选择，空结果不换地址", async () => {
  for (const [version, path] of [["v0.2.0", "/api/user/groups"], ["v0.12.3", "/api/user/self/groups"]]) {
    const requests = [];
    const fetchImpl = async (url) => { requests.push(new URL(url).pathname); return json({ success: true, data: {} }); };
    assert.deepEqual(await getUserGroups("https://group-version.example", ACCESS_TOKEN, "1", { version, fetchImpl }), {});
    assert.deepEqual(requests, [path]);
  }
});

test("用量连接失败只由 HTTP 层重试一次，POST 创建失败不重试", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("fetch failed"); };
  await assert.rejects(readAccount({ baseURL: "https://retry.example", accessToken: ACCESS_TOKEN }, { fetchImpl }));
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(newapiFetch("https://retry.example", "/api/token/", { method: "POST", fetchImpl }));
  assert.equal(calls, 1);
});

test("多组 token 创建后只重新读取一次列表，旧版明文不调用 reveal", async (ctx) => {
  const site = await startNewAPI({ version: "v0.11.3", maskKeys: true, revealMethod: "none" });
  ctx.after(() => site.close());
  site.state.tokens = [];
  const result = await createKeys({ base: site.base, token: ACCESS_TOKEN, userId: "1", label: "example", groups: ["default", "vip", "svip"], tokens: [], version: "v0.11.3" });
  assert.deepEqual(result.attempted, ["default", "vip", "svip"]);
  assert.equal(Object.keys(result.keys).length, 3);
  assert.equal(site.state.requests.filter((request) => request.method === "GET" && request.path === "/api/token/").length, 1);
  assert.equal(site.state.requests.some((request) => request.path.endsWith("/key") || request.path.endsWith("/keys")), false);
});

test("已有 token 的 key 无法读取时不重复创建", async (ctx) => {
  const site = await startNewAPI({ reveal: "deny" });
  ctx.after(() => site.close());
  const tokens = [{ id: 1, key: "sk-****", group: "default", status: 1, unlimitedQuota: true }];
  const result = await createKeys({ base: site.base, token: ACCESS_TOKEN, groups: ["default"], tokens, version: "v0.12.3" });
  assert.deepEqual(result.attempted, []);
  assert.deepEqual(result.keys, {});
  assert.equal(site.state.created.length, 0);
});

test("登录和同步的 token 选择不依赖列表顺序，只读取所选 ID", async () => {
  const tokens = [9, 2, 12].map((id) => ({ id, group: "vip", key: "sk-****", status: 1, unlimitedQuota: true }));
  const ids = [];
  const fetchImpl = async (url) => { ids.push(new URL(url).pathname); return json({ data: { key: "sk-newest" } }); };
  assert.deepEqual(await keysFromTokens({ base: "https://select.example", token: ACCESS_TOKEN, tokens, version: "v0.12.2", fetchImpl }), { vip: "sk-newest" });
  assert.deepEqual(ids, ["/api/token/12/key"]);
  assert.equal(tokenUsable({ status: 4, unlimitedQuota: true }), false);
});

test("同一缓存项的并发读取只查询一次，失败后可再次查询", async () => {
  const cache = new TtlCache();
  const wait = deferred();
  let calls = 0;
  const load = () => { calls++; return wait.promise; };
  const reads = [cache.getOr("one", 1000, load), cache.getOr("one", 1000, load)];
  wait.resolve({ answer: 1 });
  assert.deepEqual(await Promise.all(reads), [{ answer: 1 }, { answer: 1 }]);
  assert.equal(calls, 1);
  await assert.rejects(cache.getOr("failed", 1000, () => Promise.reject(new Error("failed"))));
  assert.equal(await cache.getOr("failed", 1000, () => "recovered"), "recovered");
});

test("缓存失效后，旧的进行中请求不能覆盖新结果", async () => {
  for (const invalidate of ["clear", "set"]) {
    const cache = new TtlCache();
    const wait = deferred();
    const old = cache.getOr("one", 1000, () => wait.promise);
    if (invalidate === "clear") cache.clear();
    else cache.set("one", "new");
    assert.equal(await cache.getOr("one", 1000, () => "new"), "new");
    wait.resolve("old");
    assert.equal(await old, "old");
    assert.equal(cache.get("one"), "new");
  }
});

test("账号定价缓存包含令牌和用户 ID，分区字段不会因分隔符碰撞", async () => {
  const fetchImpl = async (_, options) => json({ data: [], pricing_version: `${options.headers.authorization}/${options.headers["New-Api-User"]}` });
  const base = "https://pricing-partition.example";
  const a = await readPricing(base, "first", "1", { fetchImpl });
  const b = await readPricing(base, "second", "1", { fetchImpl });
  const c = await readPricing(base, "first", "2", { fetchImpl });
  assert.notEqual(a.pricingVersion, b.pricingVersion);
  assert.notEqual(a.pricingVersion, c.pricingVersion);
  assert.notEqual(cacheKey(base, "a|b", "c"), cacheKey(base, "a", "b|c"));
  assert.ok(!cacheKey(base, "short-secret").includes("short-secret"));
});

test("同步预算取消进行中的请求，迟到的结果不会修改已返回的分组", async () => {
  const wait = deferred();
  let cancelled = false;
  const fetchImpl = async (url, { signal }) => {
    const path = new URL(url).pathname;
    if (path === "/api/status") return json({ data: { version: "v0.12.3" } });
    if (path.endsWith("/groups")) return json({ data: { default: { ratio: 1 } } });
    signal.addEventListener("abort", () => { cancelled = true; }, { once: true });
    await wait.promise; // 故意模拟忽略取消的实现，检查迟到结果不会写回状态。
    return json({ message: "refused" }, 401);
  };
  const md = { baseURL: "https://budget.example", accessToken: ACCESS_TOKEN, groups: { default: { key: DEFAULT_KEY } } };
  const result = await syncAccount(md, { fetchImpl, force: true, budgetMs: 30 });
  const snapshot = JSON.stringify(result);
  assert.equal(cancelled, true);
  wait.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.stringify(result), snapshot);
  assert.equal(result.groups.default.problem, undefined);
  assert.equal(caches.keyCheck.get(cacheKey(md.baseURL, "default", DEFAULT_KEY)), undefined);
});

test("同时强制同步同一账号只读取一轮分组，不同令牌分别同步", async () => {
  const wait = deferred();
  let groups = 0;
  const fetchImpl = async (url) => {
    if (new URL(url).pathname.endsWith("/groups")) { groups++; await wait.promise; return json({ data: {} }); }
    return json({ data: { version: "v0.12.3" } });
  };
  const md = { baseURL: "https://sync-partition.example", accessToken: "first", userId: "1", groups: {} };
  const requests = [syncAccount(md, { fetchImpl, force: true }), syncAccount(md, { fetchImpl, force: true }), syncAccount({ ...md, accessToken: "second" }, { fetchImpl, force: true })];
  wait.resolve();
  await Promise.all(requests);
  assert.equal(groups, 2);
});

test("hyxware 详情缓存按凭据隔离，同一个 token ID 不会串用其他账号的详情", async () => {
  const fetchImpl = async (url, options) => {
    const owner = options.headers.authorization === "Bearer first" ? "vip" : "default";
    return json({ data: new URL(url).pathname.endsWith("/1")
      ? { id: 1, group: owner, key: "sk-plain", unlimited_quota: true, status: 1 }
      : { items: [{ id: 1, key: "sk-plain", status: 1 }], total: 1 } });
  };
  const base = "https://details-partition.example";
  assert.equal((await readHyxwareTokens({ base, token: "first", version: "v0.12.3", fetchImpl }))[0].group, "vip");
  assert.equal((await readHyxwareTokens({ base, token: "second", version: "v0.12.3", fetchImpl }))[0].group, "default");
});

test("模型检查遇到限流和 Cloudflare 时保留已有 key 状态", async () => {
  for (const status of [429, 503]) {
    const verdict = await checkKey(`https://transient-${status}.example`, "default", DEFAULT_KEY, { fetchImpl: async () => json({ message: "busy" }, status) });
    assert.equal(verdict.transient, true);
  }
  const verdict = await checkKey("https://challenge-check.example", "default", DEFAULT_KEY, { fetchImpl: async () => new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }) });
  assert.equal(verdict.transient, true);
});

test("HTTP 超时覆盖正文读取，不只覆盖响应头", async () => {
  const fetchImpl = async (_, { signal }) => ({
    text: () => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  });
  await assert.rejects(newapiFetch("https://body-timeout.example", "/api/user/self", { fetchImpl, timeout: 5, retry: false }), (error) => error.code === "timeout");
});

test("无法确认 token 列表时不创建，分组读取失败时保留 gone 状态", async () => {
  assert.deepEqual(await createKeys({ base: "https://list-failed.example", token: ACCESS_TOKEN, groups: ["default"], tokens: null }), { keys: {}, attempted: [] });
  const md = { baseURL: "https://groups-failed.example", accessToken: ACCESS_TOKEN, groups: { old: { key: DEFAULT_KEY, problem: "gone" } } };
  const requests = [];
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    requests.push(pathname);
    return pathname === "/api/status" ? json({ data: { version: "v0.12.3" } }) : json({ message: "busy" }, 503);
  };
  const result = await syncAccount(md, { fetchImpl, force: true, autoCreate: true });
  assert.equal(result.groups.old.problem, "gone");
  assert.deepEqual(requests, ["/api/status", "/api/user/self/groups"]);
});

test("源码模块没有循环依赖", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const graph = new Map();
  const read = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) read(file);
      else if (entry.name.endsWith(".mjs")) {
        const source = fs.readFileSync(file, "utf8");
        graph.set(file, [...source.matchAll(/from\s+["'](\.[^"']+)["']/g)].map((match) => path.resolve(path.dirname(file), match[1])));
      }
    }
  };
  read(root);
  const visited = new Set();
  const active = new Set();
  const visit = (file) => {
    assert.ok(!active.has(file), `循环依赖：${path.relative(root, file)}`);
    if (visited.has(file)) return;
    active.add(file);
    for (const dependency of graph.get(file) ?? []) visit(dependency);
    active.delete(file);
    visited.add(file);
  };
  for (const file of graph.keys()) visit(file);
});
