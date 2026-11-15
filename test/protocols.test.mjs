import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModels } from "../src/provider/models.mjs";

import {
  authStyleOf,
  chooseProtocols,
  geminiModelSegment,
  isChatEndpoint,
  parseWireId,
  protocolOf,
  wireId,
} from "../src/provider/protocols.mjs";

test("endpoint types map to Magpie protocols", () => {
  assert.equal(protocolOf("openai"), "chat");
  assert.equal(protocolOf("openai_response"), "responses");
  assert.equal(protocolOf("anthropic"), "anthropic");
  assert.equal(protocolOf("gemini"), "gemini");
  assert.equal(protocolOf("embeddings"), "");
  assert.equal(protocolOf("image_generation"), "");
});

test("only conversation endpoints are chat models", () => {
  assert.equal(isChatEndpoint("openai"), true);
  assert.equal(isChatEndpoint("openai_response"), true);
  assert.equal(isChatEndpoint("anthropic"), true);
  assert.equal(isChatEndpoint("gemini"), true);
  assert.equal(isChatEndpoint("embeddings"), false);
  assert.equal(isChatEndpoint("image_generation"), false);
  assert.equal(isChatEndpoint("openai_video"), false);
  assert.equal(isChatEndpoint("jina_rerank"), false);
});

test("model prefixes select the default protocol", () => {
  for (const [model, preferred] of [
    ["gpt-5", "responses"], ["gpt-5.1-codex", "responses"], ["GPT-6-astra", "responses"],
    ["claude-sonnet-4.5", "anthropic"], ["CLAUDE-opus", "anthropic"],
    ["gemini-2.5-pro", "gemini"], ["Gemini-3-pro", "gemini"],
    ["gpt-4o", "chat"], ["gpt-7", "chat"], ["codex-mini", "chat"], ["o3", "chat"],
    ["anthropic-model", "chat"], ["vendor/gpt-6", "chat"], ["deepseek-v4", "chat"],
    ["", "chat"], [undefined, "chat"],
  ]) {
    const protocols = chooseProtocols(model);
    assert.deepEqual(protocols, [preferred], String(model));
  }
});

test("incorrect Chat-only endpoint reports do not restrict prefix defaults", () => {
  const names = ["gpt-5.1", "gpt-6-astra", "claude-opus", "gemini-3-pro", "codex-mini"];
  const pricing = { models: new Map(names.map((model) => [model, { endpoints: ["openai"] }])) };
  for (const info of [pricing, null]) {
    const { models } = buildModels({ md: { siteLabel: "example", baseURL: "https://example.com/relay" }, groups: { vip: names }, pricing: info });
    assert.equal(Object.keys(models).length, names.length);
    for (const [i, npm] of ["@ai-sdk/openai", "@ai-sdk/openai", "@ai-sdk/anthropic", "@ai-sdk/google", "@ai-sdk/openai-compatible"].entries()) {
      const entry = models[`example/vip/${names[i]}`];
      assert.equal(entry.api.npm, npm);
      assert.equal(entry.apiChoices, undefined, "only fields supported by the upstream host");
      assert.equal(entry.api.url, `https://example.com/relay/${i === 3 ? "v1beta" : "v1"}`);
    }
  }
});

test("wireId round-trips groups and models with punctuation", () => {
  for (const [group, model] of [
    ["default", "gpt-4o"],
    ["vip", "vendor/model:beta"],
    ["a b", "x/y z"],
    ["组", "模型"],
  ]) {
    const id = wireId(group, model);
    assert.deepEqual(parseWireId(id), { group, model });
    // 编码值用于 Gemini 路径段，不能包含未转义的斜杠或冒号。
    assert.ok(!id.includes("/"));
    assert.ok(!id.includes(":"));
  }
});

test("parseWireId tolerates double encoding and refuses junk", () => {
  const id = wireId("vip", "gpt-5");
  assert.deepEqual(parseWireId(encodeURIComponent(id)), { group: "vip", model: "gpt-5" });
  assert.equal(parseWireId("gpt-4o"), null);
  assert.equal(parseWireId(""), null);
  assert.equal(parseWireId("%E0%A4%A"), null);
});

test("gemini path segment and auth styles", () => {
  assert.equal(geminiModelSegment("/v1beta/models/abc%2Fdef:streamGenerateContent"), "abc%2Fdef");
  assert.equal(geminiModelSegment("/v1/chat/completions"), "");
  assert.equal(authStyleOf("/v1/messages"), "anthropic");
  assert.equal(authStyleOf("/v1/messages/count_tokens"), "anthropic");
  assert.equal(authStyleOf("/v1beta/models/x:generateContent"), "gemini");
  assert.equal(authStyleOf("/v1/chat/completions"), "bearer");
  assert.equal(authStyleOf("/v1/responses"), "bearer");
});
