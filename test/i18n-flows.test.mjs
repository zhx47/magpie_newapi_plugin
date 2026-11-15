import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NewAPI } from "../index.mjs";
import { newapiFetch } from "../src/api/transport.mjs";
import { blockedResult, pressCheckin } from "../src/checkin/service.mjs";
import { makeFetch } from "../src/provider/fetch.mjs";
import { errorText, LANGS, locale, setLocale, stringsOf, stringKeys, t, withLanguage } from "../src/i18n/translate.mjs";
import { formatQuota, quotaInfo, quotaUnit } from "../src/usage/quota.mjs";
import { readAccount, walletWindow } from "../src/usage/wallet.mjs";
import { nextQuestion } from "../src/auth/signin.mjs";
import { catalogId, displayName } from "../src/provider/models.mjs";
import { ACCESS_TOKEN, DEFAULT_KEY } from "./mock-newapi.mjs";

function fixture(ctx) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "newapi-i18n-flows-"));
  ctx.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  ctx.after(() => setLocale("en"));
  const lang = (value) => fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify({ lang: value }));
  const md = { baseURL: "https://example.com", accessToken: ACCESS_TOKEN, groups: { default: { key: DEFAULT_KEY } } };
  return { directory, lang, md };
}

test("跟随系统用于动态文案和数字，支持系统地区语言代码", async (ctx) => {
  const { directory, lang } = fixture(ctx);
  lang("system");
  for (const [system, expected] of [["en-US", "en"], ["zh_CN.UTF-8", "zh"], ["zh_Hant_TW", "zh-TW"], ["ja-JP", "ja"], ["de_DE.UTF-8", "de"], ["fr-FR", "en"]]) {
    await withLanguage(directory, () => {
      assert.equal(locale(), expected);
      assert.equal(t("Balance"), stringsOf(expected).Balance);
      assert.equal(quotaUnit({ currency: false }), stringsOf(expected).quota);
      assert.ok(!/quota/.test(quotaUnit({ currency: false })) || expected === "en");
    }, { readSystem: async () => system });
  }
  await withLanguage(directory, () => assert.equal(locale(), "en"), { readSystem: async () => { throw new Error("unavailable"); } });
});

test("请求进行中改语言，旧请求和新请求使用各自的语言", async (ctx) => {
  const { directory, lang } = fixture(ctx);
  lang("zh");
  const plugin = await NewAPI({ directory });
  let entered, release;
  const started = new Promise((resolve) => { entered = resolve; });
  const first = plugin.auth.usage(() => {
    entered();
    return new Promise((resolve) => { release = () => resolve(null); });
  });
  await started;
  lang("de");
  const second = await plugin.auth.usage(async () => null);
  release();
  assert.equal((await first).error, "未登录");
  assert.equal(second.error, "Nicht angemeldet");
});

test("原始额度、金额和空钱包提示全部使用当前语言", async (ctx) => {
  const { directory, lang } = fixture(ctx);
  const expected = { en: "1,234 quota", zh: "1,234 额度", "zh-TW": "1,234 額度", ja: "1,234 クォータ", de: "1.234 Kontingent" };
  const raw = quotaInfo({ quota_display_type: "TOKENS" });
  const money = quotaInfo({ quota_per_unit: 1, quota_display_type: "USD" });
  for (const language of LANGS) {
    lang(language);
    await withLanguage(directory, () => {
      assert.equal(formatQuota(1234, raw), expected[language]);
      assert.equal(formatQuota(1234.5, money), language === "de" ? "$1.234,50" : "$1,234.50");
      assert.equal(displayName("example", "gpt-4o", "vip", 0.8, "chat"), language === "de"
        ? "gpt-4o · example · vip · ×0,8" : "gpt-4o · example · vip · ×0.8");
      assert.equal(catalogId({ siteLabel: "example" }, "vip", "gpt-4o"), "example/vip/gpt-4o");
      assert.equal(walletWindow({ quota: 1234, usedQuota: 1 }, raw).unit, stringsOf(language).quota);
      const empty = walletWindow({ quota: 0, usedQuota: 0 }, raw);
      assert.equal(empty.display, t("{left} left", { left: `0 ${stringsOf(language).quota}` }));
    });
  }
});

test("管理接口的连接、超时、取消和空 HTTP 错误都有译文", async (ctx) => {
  const { directory, lang } = fixture(ctx);
  for (const language of LANGS) {
    lang(language);
    await withLanguage(directory, async () => {
      const url = "https://example.com/api/user/self";
      const failed = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      await assert.rejects(newapiFetch("https://example.com", "/api/user/self", {
        retry: false, fetchImpl: async () => { throw failed; },
      }), (e) => {
        assert.equal(e.message, t("could not reach {url}: {why}", { url, why: `${t("the network request failed")} (ECONNREFUSED)` }));
        return true;
      });
      await assert.rejects(newapiFetch("https://example.com", "/api/user/self", {
        retry: false, fetchImpl: async () => new Response(null, { status: 403 }),
      }), (e) => e.message === t("the site returned HTTP {status}", { status: 403 }));
      await assert.rejects(newapiFetch("https://example.com", "/api/user/self", {
        retry: false, fetchImpl: async () => new Response(JSON.stringify({ success: false, message: "" })),
      }), (e) => e.message === t("New API refused the request"));
      await assert.rejects(newapiFetch("https://example.com", "/api/user/self", {
        retry: false, timeout: 5,
        fetchImpl: async (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      }), (e) => e.code === "timeout" && e.message === t("the request timed out after {ms} ms", { ms: 5 }));
      let calls = 0;
      await assert.rejects(newapiFetch("https://example.com", "/api/user/self", {
        fetchImpl: async () => { calls++; throw new DOMException("Aborted", "AbortError"); },
      }), (e) => e.code === "cancelled" && e.message === t("the request was cancelled"));
      assert.equal(calls, 1);
      assert.equal(errorText(Object.assign(new Error("timeout"), { name: "TimeoutError" })), t("the request timed out"));
    });
  }
});

test("推理连接失败使用本地说明，保留诊断详情", async (ctx) => {
  const { directory, lang, md } = fixture(ctx);
  const getAuth = async () => ({ type: "api", key: ACCESS_TOKEN, metadata: md });
  for (const language of LANGS) {
    lang(language);
    await withLanguage(directory, async () => {
      for (const message of ["fetch failed", "ECONNRESET"]) {
        const fetch = makeFetch(getAuth, { fetchImpl: async () => { throw new Error(message); } });
        const result = await fetch(`${md.baseURL}/v1/chat/completions`, { body: JSON.stringify({ model: "gpt-4o" }) });
        assert.equal((await result.json()).error.message, t("New API: could not reach the site ({why})", { why: errorText(new Error(message)) }));
      }
    });
  }
});

test("用量和签到的外层重试不会重复取消的请求", async (ctx) => {
  const { directory, lang, md } = fixture(ctx);
  for (const language of LANGS) {
    lang(language);
    await withLanguage(directory, async () => {
      for (const request of [readAccount, pressCheckin]) {
        let calls = 0;
        const fetchImpl = async () => { calls++; throw new DOMException("Aborted", "AbortError"); };
        await assert.rejects(request(md, { fetchImpl }), (e) =>
          e.code === "cancelled" && e.message === t("the request was cancelled"));
        assert.equal(calls, 1);
      }
    });
  }
});

test("用量和签到钩子在认证失败时也使用所选语言", async (ctx) => {
  const { directory, lang, md } = fixture(ctx);
  ctx.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  const getAuth = async () => ({ type: "api", key: ACCESS_TOKEN, metadata: md });
  for (const language of LANGS) {
    lang(language);
    const plugin = await NewAPI({ directory });
    const usage = await plugin.auth.usage(getAuth);
    const checkin = await plugin.auth.checkin(getAuth);
    await withLanguage(directory, () => {
      const why = t("the site returned HTTP {status}", { status: 401 });
      assert.equal(usage.error, t("could not read the account: {why}", { why }));
      assert.equal(usage.signIn, "kept");
      assert.equal(checkin.message, t("The site refused the access token: {why}", { why }));
    });
  }
});

test("登录失败缓存中的默认错误原因也会重新翻译", async (ctx) => {
  const { directory, lang, md } = fixture(ctx);
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(null, { status: 403 }); };
  const inputs = { baseURL: "https://example.invalid", accessToken: md.accessToken, userId: "1", siteLabel: "example" };
  lang("zh");
  const chinese = await nextQuestion(inputs, { directory, fetchImpl });
  assert.match(chinese.message, /站点返回 HTTP 403/);
  const firstCalls = calls;
  lang("de");
  const german = await nextQuestion(inputs, { directory, fetchImpl });
  assert.match(german.message, /Die Seite hat HTTP 403 zurückgegeben/);
  assert.doesNotMatch(german.message, /站点/);
  assert.equal(chinese.messages.de, german.message);
  assert.equal(german.messages.zh, chinese.message);
  assert.equal(calls, firstCalls);
});

test("延后执行输入校验时，保留对应问题的语言", async (ctx) => {
  const { directory, lang } = fixture(ctx);
  lang("zh");
  const chinese = await nextQuestion({ baseURL: "https://example.com" }, { directory });
  lang("de");
  const german = await nextQuestion({ baseURL: "https://example.com" }, { directory });
  assert.equal(chinese.validate(""), "请输入站点的访问令牌（不是 sk- 开头的推理 key）");
  assert.equal(german.validate(""), "Zugriffstoken der Seite eingeben (kein sk--API-Schlüssel)");
});

test("PoW 求解失败在五种语言下返回对应提示", async (ctx) => {
  const { directory, lang, md } = fixture(ctx);
  const clock = Date.now();
  let tick = 0;
  ctx.mock.method(Date, "now", () => clock + (++tick) * 61_000);
  const fetchImpl = async () => new Response(JSON.stringify({ success: true, data: {
    challenge_id: "test-challenge", prefix: "test-prefix", difficulty: 256, expires_at: Math.floor(clock / 1000) + 60,
  } }));
  for (const language of LANGS) {
    lang(language);
    await withLanguage(directory, async () => {
      const result = await pressCheckin(md, { fetchImpl, specialHosts: ["example.com"] });
      assert.equal(result.outcome, "failed");
      assert.equal(result.message, t("The site's proof of work did not finish in time. Check in on its website."));
    });
  }
});

test("签到的所有普通状态和质询提示使用本地文案", async (ctx) => {
  const { directory, lang, md } = fixture(ctx);
  const scenarios = [
    ["Already checked in today", "done", "Already checked in today"],
    ["今天已签到", "done", "Already checked in today"],
    ["今天已簽到", "done", "Already checked in today"],
    ["Check-in feature is not enabled", "inactive", "Check-in is not enabled on this site"],
    ["签到功能未启用", "inactive", "Check-in is not enabled on this site"],
    ["簽到功能未開啟", "inactive", "Check-in is not enabled on this site"],
    ["verification failed", "captcha", "This site asks for a captcha. Check in on its website."],
    ["驗證失敗", "captcha", "This site asks for a captcha. Check in on its website."],
    ["Turnstile token is empty", "captcha", "This site asks for a captcha. Check in on its website."],
    ["SITE_CODE_42", "failed", "check-in failed: {why}"],
    ["", "failed", "check-in failed"],
  ];
  for (const language of LANGS) {
    lang(language);
    await withLanguage(directory, async () => {
      for (const [message, outcome, key] of scenarios) {
        const fetchImpl = async (_, { method }) => new Response(JSON.stringify(method === "GET"
          ? { success: true, data: { enabled: true, stats: { checked_in_today: false } } }
          : message ? { success: false, message } : { data: {} }));
        const result = await pressCheckin(md, { fetchImpl });
        assert.equal(result.outcome, outcome);
        assert.equal(result.message, t(key, { why: message }));
      }
      for (const kind of ["cf", "turnstile"]) {
        const result = blockedResult(kind);
        assert.equal(result.message, t(kind === "cf" ? "This site asks for a Cloudflare challenge. Check in on its website." : "This site asks for a captcha. Check in on its website."));
      }
    });
  }
});

test("GET 签到状态返回业务拒绝时也正确翻译，且不提交签到", async (ctx) => {
  const { directory, lang, md } = fixture(ctx);
  const scenarios = [
    ["Check-in feature is not enabled", "inactive", "Check-in is not enabled on this site"],
    ["签到功能未开启", "inactive", "Check-in is not enabled on this site"],
    ["簽到功能未啟用", "inactive", "Check-in is not enabled on this site"],
    ["Already checked in today", "done", "Already checked in today"],
    ["verification failed", "captcha", "This site asks for a captcha. Check in on its website."],
    ["SITE_CODE_42", "failed", "check-in failed: {why}"],
  ];
  for (const language of LANGS) {
    lang(language);
    await withLanguage(directory, async () => {
      for (const [message, outcome, key] of scenarios) {
        const requests = [];
        const fetchImpl = async (_, { method }) => {
          requests.push(method);
          return new Response(JSON.stringify({ success: false, message }));
        };
        const result = await pressCheckin(md, { fetchImpl });
        assert.equal(result.outcome, outcome);
        assert.equal(result.message, t(key, { why: message }));
        assert.deepEqual(requests, ["GET"]);
      }
    });
  }
});

test("每条翻译保留相同的参数，避免未替换或遗漏的占位符", () => {
  const parameters = (text) => [...new Set([...text.matchAll(/\{([a-zA-Z]+)\}/g)].map((match) => match[1]))].sort();
  for (const language of LANGS) {
    const table = stringsOf(language);
    for (const key of stringKeys()) assert.deepEqual(parameters(table[key]), parameters(key), `${language}: ${key}`);
  }
});
