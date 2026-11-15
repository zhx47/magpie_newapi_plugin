import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildModels, discover } from "../src/provider/models.mjs";
import { keysSoFar, nextQuestion, signIn } from "../src/auth/signin.mjs";
import { siteFor } from "../src/sites/registry.mjs";
import { syncAccount } from "../src/account/sync.mjs";
import { ACCESS_TOKEN, DEFAULT_KEY, VIP_KEY } from "./mock-newapi.mjs";

let sequence = 0;

function token(id, key, group = "default", extra = {}) {
  return { id, key, group, status: 1, unlimited_quota: true, expired_time: -1, ...extra };
}

// fetchImpl 接管所有请求，不访问真实站点。
function agentRouter(host = "agentrouter.org") {
  const prefix = `/test-${++sequence}`;
  const base = `https://${host}${prefix}`;
  const state = {
    group: "vip",
    tokens: [token(3, DEFAULT_KEY), token(99, VIP_KEY, "ignored")],
    requests: [],
    created: [],
    reveal: true,
    plain: false,
    selfDown: false,
    selfFailures: 0,
    tokensDown: false,
  };
  const reply = (data, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    assert.equal(url.host, host);
    const route = url.pathname.slice(prefix.length);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.requests.push({ route, method, body });
    if (route === "/api/status") return reply({ success: true, data: {} });
    if (route === "/api/user/self") {
      if (state.selfDown || state.selfFailures > 0) {
        if (state.selfFailures > 0) state.selfFailures--;
        return reply({ success: false, message: "unavailable" }, 503);
      }
      return reply({ success: true, data: { id: 1, username: "alice", group: state.group } });
    }
    if (route === "/api/user/self/groups") {
      // 可选 token 分组表故意返回多个组，账号仍应使用当前用户组。
      return reply({ success: true, data: { default: 1, vip: 0.8, svip: 0.6 } });
    }
    if (route === "/api/pricing") return reply({ success: true, data: [] });
    if (route === "/api/token/" && method === "GET") {
      if (state.tokensDown) return reply({ success: false, message: "unavailable" }, 503);
      const items = state.tokens.map((t) => ({ ...t, key: state.plain ? t.key : "sk-***" }));
      return reply({ success: true, data: { items, total: items.length } });
    }
    if (route === "/api/token/" && method === "POST") {
      state.created.push(body);
      // 服务端忽略创建时的 group，返回 default；适配器仍应归入当前用户组。
      state.tokens.unshift(token(100, "sk-created-agentrouter", "default"));
      return reply({ success: true });
    }
    if (route === "/api/token/batch/keys") {
      if (!state.reveal) return reply({ success: false, message: "forbidden" }, 403);
      const keys = Object.fromEntries(state.tokens.filter((t) => body.ids.includes(t.id)).map((t) => [t.id, t.key]));
      return reply({ success: true, data: { keys } });
    }
    if (/^\/api\/token\/\d+\/key$/.test(route)) {
      if (!state.reveal) return reply({ success: false, message: "forbidden" }, 403);
      const id = Number(route.split("/")[3]);
      return reply({ success: true, data: { key: state.tokens.find((t) => t.id === id)?.key } });
    }
    if (route === "/v1/models") {
      const key = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "");
      if (!state.tokens.some((t) => t.key === key)) return reply({ error: { message: "invalid key" } }, 401);
      return reply({ data: [{ id: "gpt-5" }] });
    }
    return reply({ success: false, message: "not found" }, 404);
  };
  const inputs = { baseURL: base, accessToken: ACCESS_TOKEN, userId: "", siteLabel: "example" };
  return { base, state, inputs, fetchImpl };
}

function runtime(signed) {
  assert.equal(signed.type, "success");
  return { ...signed.metadata, accessToken: signed.key };
}

function revealedIds(state) {
  return state.requests.flatMap((r) => r.route === "/api/token/batch/keys"
    ? r.body.ids
    : /^\/api\/token\/\d+\/key$/.test(r.route) ? [Number(r.route.split("/")[3])] : []);
}

test("AgentRouter dispatch matches exactly its two hosts", () => {
  const agent = siteFor("https://agentrouter.org");
  assert.ok(agent?.createKey);
  assert.equal(siteFor("https://PS.AIR-OUTER.COM/v1/"), agent);
  for (const base of ["https://agentrouter.org.example.com", "https://other.agentrouter.org", "https://air-outer.com", "invalid"]) {
    assert.equal(siteFor(base), null);
  }
  assert.notEqual(siteFor("https://hyxware.com"), agent);
});

for (const host of ["agentrouter.org", "ps.air-outer.com"]) {
  test(`${host}: login and models use only the user group and first key`, async () => {
    const site = agentRouter(host);
    const signed = await signIn(site.inputs, site);
    const md = runtime(signed);
    assert.deepEqual(md.groups, { vip: { key: DEFAULT_KEY } });
    assert.deepEqual(revealedIds(site.state), [3], "按返回顺序选择第一条，不按 id 选最新一条");
    assert.equal(site.state.requests.some((r) => r.route === "/api/user/self/groups"), false);
    const found = await discover({ md, fetchImpl: site.fetchImpl });
    assert.deepEqual(Object.keys(found.groups), ["vip"]);
    const built = buildModels({ md, groups: found.groups, pricing: found.pricing, options: {} });
    assert.ok(Object.keys(built.models).every((id) => id.startsWith("example/vip/")));
    assert.ok(Object.keys(built.models).length > 0);
  });
}

test("AgentRouter skips disabled, expired and exhausted tokens before choosing the first usable key", async () => {
  const site = agentRouter();
  site.state.tokens = [
    token(1, "sk-bad-key-disabled", "default", { status: 2 }),
    token(2, "sk-bad-key-expired", "default", { expired_time: 1 }),
    token(4, "sk-bad-key-exhausted", "default", { unlimited_quota: false, remain_quota: 0 }),
    ...site.state.tokens,
  ];
  const md = runtime(await signIn(site.inputs, site));
  assert.equal(md.groups.vip.key, DEFAULT_KEY);
  assert.deepEqual(revealedIds(site.state), [3]);
});

test("AgentRouter uses a plaintext first key without revealing other keys", async () => {
  const site = agentRouter();
  site.state.plain = true;
  const md = runtime(await signIn(site.inputs, site));
  assert.equal(md.groups.vip.key, DEFAULT_KEY);
  assert.deepEqual(revealedIds(site.state), []);
});

test("AgentRouter interview creates once and authorize keeps the created key in the user group", async () => {
  const site = agentRouter();
  site.state.tokens = [];
  assert.equal((await nextQuestion(site.inputs, site)).key, "autoCreate");
  const inputs = { ...site.inputs, autoCreate: "yes" };
  assert.equal(await nextQuestion(inputs, site), null);
  assert.equal(await nextQuestion(inputs, site), null);
  const md = runtime(await signIn(inputs, site));
  assert.deepEqual(md.groups, { vip: { key: "sk-created-agentrouter" } });
  assert.equal(site.state.created.length, 1);
  assert.equal(site.state.created[0].group, "vip");
});

test("AgentRouter direct sign-in creates only one token even when its saved group is default", async () => {
  const site = agentRouter("ps.air-outer.com");
  site.state.tokens = [];
  const md = runtime(await signIn({ ...site.inputs, autoCreate: "yes" }, site));
  assert.deepEqual(md.groups, { vip: { key: "sk-created-agentrouter" } });
  assert.equal(site.state.created.length, 1);
});

test("AgentRouter cannot reveal the first key: it asks only for the user group and creates no duplicate", async () => {
  const site = agentRouter();
  site.state.reveal = false;
  const inputs = { ...site.inputs, autoCreate: "yes" };
  assert.equal((await nextQuestion(inputs, site)).key, "groupkey:vip");
  const signed = await signIn(inputs, site);
  assert.deepEqual(signed.metadata.groups, { vip: {} });
  assert.equal(site.state.created.length, 0);
  assert.ok(revealedIds(site.state).every((id) => id === 3));
});

test("AgentRouter sync migrates old token groups and follows changes to the user group", async () => {
  const site = agentRouter();
  const md = {
    baseURL: site.base, accessToken: ACCESS_TOKEN,
    groups: { default: { key: VIP_KEY }, vip: { key: VIP_KEY }, svip: { tried: true } },
  };
  const first = await syncAccount(md, { ...site, force: true, autoCreate: true });
  assert.equal(first.changed, true);
  assert.deepEqual(first.groups, { vip: { key: DEFAULT_KEY } });
  site.state.group = "premium";
  const second = await syncAccount({ ...md, groups: first.groups }, { ...site, force: true, autoCreate: true });
  assert.deepEqual(second.groups, { premium: { key: DEFAULT_KEY } });
  assert.equal(site.state.created.length, 0);
  assert.ok(revealedIds(site.state).every((id) => id === 3));
});

test("AgentRouter sync creates only the user-group key when there are no tokens", async () => {
  const site = agentRouter();
  site.state.tokens = [];
  const out = await syncAccount({ baseURL: site.base, accessToken: ACCESS_TOKEN, groups: {} }, {
    ...site, force: true, autoCreate: true,
  });
  assert.deepEqual(out.groups, { vip: { key: "sk-created-agentrouter" } });
  assert.equal(site.state.created.length, 1);
  assert.equal(site.state.created[0].group, "vip");
});

test("AgentRouter sync keeps saved keys when user information cannot be read", async () => {
  const site = agentRouter();
  site.state.selfDown = true;
  const groups = { vip: { key: DEFAULT_KEY } };
  const out = await syncAccount({ baseURL: site.base, accessToken: ACCESS_TOKEN, groups }, { ...site, force: true, autoCreate: true });
  assert.deepEqual(out.groups, groups);
  assert.equal(site.state.created.length, 0);
});

test("AgentRouter sync uses the user group read with tokens after the first user lookup failed", async () => {
  const site = agentRouter();
  site.state.selfFailures = 1;
  const out = await syncAccount({
    baseURL: site.base, accessToken: ACCESS_TOKEN,
    groups: { default: { key: VIP_KEY }, svip: { tried: true } },
  }, { ...site, force: true, autoCreate: true });
  assert.deepEqual(out.groups, { vip: { key: DEFAULT_KEY } });
  assert.equal(site.state.created.length, 0);
});

test("AgentRouter never invents a default user group when the site gives no user group", async () => {
  const site = agentRouter();
  site.state.group = "";
  const signed = await signIn({ ...site.inputs, autoCreate: "yes" }, site);
  assert.deepEqual(signed.metadata.groups, {});
  const out = await syncAccount(runtime(signed), { ...site, force: true, autoCreate: true });
  assert.deepEqual(out.groups, {});
  assert.equal(site.state.created.length, 0);
});

test("AgentRouter never creates a token when the existing token list cannot be read", async () => {
  const site = agentRouter();
  site.state.tokensDown = true;
  await signIn({ ...site.inputs, autoCreate: "yes" }, site);
  assert.equal(site.state.created.length, 0);
});

test("AgentRouter re-login removes old token groups and uses the first site key", async (t) => {
  const site = agentRouter();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agentrouter-test-"));
  const file = path.join(directory, "plugin-auth.json");
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(directory); });
  fs.writeFileSync(file, JSON.stringify({ newapi: {
    type: "api", key: ACCESS_TOKEN,
    metadata: { baseURL: site.base, groups: { default: { key: VIP_KEY }, vip: { key: VIP_KEY } } },
  } }));
  const md = runtime(await signIn(site.inputs, { ...site, directory }));
  assert.deepEqual(md.groups, { vip: { key: DEFAULT_KEY } });
});

test("AgentRouter preserves a manually pasted key for the current user group", () => {
  const found = {
    base: "https://agentrouter.org", groups: { vip: {} },
    fromTokens: { vip: DEFAULT_KEY }, tokens: [{ group: "vip", key: DEFAULT_KEY }],
  };
  assert.deepEqual(keysSoFar(found, { "groupkey:vip": "sk-pasted-agentrouter" }), { vip: "sk-pasted-agentrouter" });
});
