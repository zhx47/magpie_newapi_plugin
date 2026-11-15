import assert from "node:assert/strict";
import { test } from "node:test";

import { makeFetch, readTarget, rewriteBodyModel, rewriteGeminiPath } from "../src/provider/fetch.mjs";
import { wireId } from "../src/provider/protocols.mjs";

test("readTarget reads the body's encoded model", () => {
  const body = JSON.stringify({ model: wireId("vip", "gpt-5"), messages: [] });
  assert.deepEqual(readTarget("/v1/chat/completions", body), { group: "vip", model: "gpt-5" });
});

test("readTarget reads a Gemini path segment", () => {
  const path = `/v1beta/models/${wireId("vip", "gemini-2.5-pro")}:streamGenerateContent`;
  assert.deepEqual(readTarget(path, ""), { group: "vip", model: "gemini-2.5-pro" });
});

test("readTarget falls back to a bare model", () => {
  assert.deepEqual(readTarget("/v1/responses", JSON.stringify({ model: "gpt-4o" })), { group: "", model: "gpt-4o" });
  assert.equal(readTarget("/v1/models", ""), null);
  assert.equal(readTarget("/v1/chat/completions", "not json"), null);
});

test("rewriteBodyModel puts the bare model in and keeps the rest", () => {
  const body = JSON.stringify({ model: wireId("vip", "gpt-5"), stream: true, messages: [{ role: "user", content: "hi" }] });
  const out = JSON.parse(rewriteBodyModel(body, "gpt-5"));
  assert.equal(out.model, "gpt-5");
  assert.equal(out.stream, true);
  assert.deepEqual(out.messages, [{ role: "user", content: "hi" }]);
});

test("rewriteBodyModel leaves a body that has no model", () => {
  const body = JSON.stringify({ prompt: "hi" });
  assert.equal(rewriteBodyModel(body, "x"), body);
});

test("rewriteGeminiPath replaces only the model segment", () => {
  const id = wireId("vip", "gemini-2.5-pro");
  const href = `https://x/v1beta/models/${id}:streamGenerateContent?alt=sse`;
  assert.equal(rewriteGeminiPath(href, "gemini-2.5-pro"), "https://x/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
});

test("wireId stays safe in a Gemini path", () => {
  const id = wireId("vip", "vendor/model:beta");
  const href = `https://x/v1beta/models/${id}:generateContent`;
  const seg = href.split("/models/")[1].split(":")[0];
  assert.deepEqual(readTarget(`/v1beta/models/${seg}:generateContent`, ""), { group: "vip", model: "vendor/model:beta" });
});

// 始终向当前账号的站点转发

import { ownURL } from "../src/provider/fetch.mjs";

test("a URL at the account's own site is left exactly as Magpie built it", () => {
  const md = { baseURL: "https://a.example.com" };
  const href = "https://a.example.com/v1/chat/completions";
  const got = ownURL(href, md);
  assert.equal(got.sameSite, true);
  assert.equal(got.href, href);
});

test("a URL at another site is rebuilt on the account's own base", () => {
  // 模型地址来自 A，但当前账号为 B；应改为 B 的地址并使用 B 的 key。
  const md = { baseURL: "https://b.example.com" };
  const got = ownURL("https://a.example.com/v1/chat/completions", md);
  assert.equal(got.sameSite, false);
  assert.equal(got.href, "https://b.example.com/v1/chat/completions");
});

test("a rebuilt Gemini URL keeps its model and action", () => {
  const md = { baseURL: "https://b.example.com" };
  const id = encodeURIComponent(JSON.stringify(["vip", "gemini-2.5-pro"]));
  const got = ownURL(`https://a.example.com/v1beta/models/${id}:streamGenerateContent?alt=sse`, md);
  assert.equal(got.href, `https://b.example.com/v1beta/models/${id}:streamGenerateContent?alt=sse`);
});

test("a base with a path prefix is respected", () => {
  const md = { baseURL: "https://proxy.example.com/newapi" };
  const got = ownURL("https://a.example.com/v1/messages", md);
  assert.equal(got.href, "https://proxy.example.com/newapi/v1/messages");
  // 已属于当前账号站点的路径保持不变。
  assert.equal(ownURL("https://proxy.example.com/newapi/v1/messages", md).sameSite, true);
});

test("switching between Gemini and the other protocols fixes the base and signs the actual interface", async () => {
  const base = "https://example.com/relay";
  const model = "gpt-6-astra";
  const id = wireId("vip", model);
  const requests = [];
  const fetch = makeFetch(async () => ({ metadata: { baseURL: base, groups: { vip: { key: "sk-group" } } } }), {
    fetchImpl: async (href, init) => { requests.push({ href, init }); return new Response("ok"); },
  });
  for (const [input, expected, header, value] of [
    [`${base}/v1/models/${id}:streamGenerateContent?alt=sse`, `${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`, "x-goog-api-key", "sk-group"],
    [`${base}/v1beta/chat/completions`, `${base}/v1/chat/completions`, "authorization", "Bearer sk-group"],
    [`${base}/v1beta/responses`, `${base}/v1/responses`, "authorization", "Bearer sk-group"],
    [`${base}/v1beta/messages`, `${base}/v1/messages`, "x-api-key", "sk-group"],
  ]) {
    const response = await fetch(input, { method: "POST", body: JSON.stringify({ model: id, content: "unchanged" }) });
    assert.equal(response.status, 200);
    const sent = requests.at(-1);
    assert.equal(sent.href, expected);
    assert.equal(sent.init.headers.get(header), value);
    assert.equal(JSON.parse(sent.init.body).content, "unchanged");
    if (header !== "x-goog-api-key") assert.equal(JSON.parse(sent.init.body).model, model);
  }
});

test("已拒绝、已移除或没有 key 的分组不发送推理请求", async () => {
  for (const entry of [{ key: "sk-a", problem: "refused" }, { key: "sk-a", problem: "gone" }, { tried: true }, {}]) {
    let calls = 0;
    const fetch = makeFetch(async () => ({ metadata: { baseURL: "https://example.com", groups: { vip: entry } } }), {
      fetchImpl: async () => { calls++; return new Response("ok"); },
    });
    assert.equal((await fetch("https://example.com/v1/chat/completions", { body: JSON.stringify({ model: wireId("vip", "gpt-4o") }) })).status, 503);
    assert.equal(calls, 0);
  }
});
