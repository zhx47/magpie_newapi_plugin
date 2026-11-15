import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NewAPI } from "../index.mjs";
import { languageOf, LANGS, locale, normalizeLang, setLocale, stringKeys, stringsOf, t } from "../src/i18n/translate.mjs";
import { nextQuestion, signIn } from "../src/auth/signin.mjs";
import { ACCESS_TOKEN, startNewAPI } from "./mock-newapi.mjs";

function settingsDir(ctx) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "newapi-i18n-"));
  ctx.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeLang(directory, lang) {
  fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify({ lang }));
}

test("插件加载后，五种语言都用于登录、选项、余额和签到", async (ctx) => {
  const directory = settingsDir(ctx);
  const site = await startNewAPI();
  ctx.after(() => site.close());
  ctx.after(() => setLocale("en"));
  for (const lang of LANGS) {
    setLocale("en");
    writeLang(directory, lang);
    const plugin = await NewAPI({ directory });
    const method = plugin.auth.methods[0];
    const table = stringsOf(lang);
    assert.equal(method.label, table["New API access token"]);
    assert.equal(method.placeholder, table["Enter the site's access token (not an sk- API key)"]);
    for (const option of plugin.auth.options) {
      assert.equal(option.label, option.labels[lang]);
      assert.equal(option.description, option.descriptions[lang]);
      if (option.confirm) assert.equal(option.confirm, option.confirms[lang]);
    }

    const inputs = {};
    for (const [key, value, message] of [
      ["baseURL", site.base, "New API base URL"],
      ["accessToken", ACCESS_TOKEN, "Access token"],
      ["userId", "", "User id (old New API only; leave empty)"],
      ["siteLabel", "example", "Site label (the model prefix; empty uses the host)"],
    ]) {
      const prompt = await method.ask(inputs);
      assert.equal(prompt.key, key);
      assert.equal(prompt.message, table[message]);
      if (key === "accessToken") assert.equal(prompt.placeholder, table["Enter the site's access token (not an sk- API key)"]);
      for (const uiLang of LANGS) assert.equal(prompt.messages[uiLang], stringsOf(uiLang)[message]);
      inputs[key] = value;
    }
    const signed = await method.authorize(inputs);
    assert.equal(signed.type, "success", signed.error);
    const getAuth = async () => ({ type: "api", key: signed.key, metadata: signed.metadata });
    assert.equal((await plugin.auth.usage(getAuth)).windows[0].name, table.Balance);
    const checkin = await plugin.auth.checkin(getAuth);
    const expected = table[checkin.outcome === "claimed" ? "Checked in · +{credit}" : "Already checked in today · +{credit}"];
    assert.ok(checkin.message.startsWith(expected.split("{credit}")[0]), checkin.message);
  }
});

test("修改语言设置后，原插件实例的问答和错误随之更新", async (ctx) => {
  const directory = settingsDir(ctx);
  ctx.after(() => setLocale("en"));
  writeLang(directory, "zh");
  const plugin = await NewAPI({ directory });
  assert.equal((await plugin.auth.methods[0].ask({})).message, "New API 站点地址");
  writeLang(directory, "de");
  assert.equal((await plugin.auth.methods[0].ask({})).message, "New API Basis-URL");
  assert.equal((await plugin.auth.usage(async () => null)).error, stringsOf("de")["not signed in"]);
  assert.equal((await plugin.auth.checkin(async () => null)).message, stringsOf("de")["not signed in"]);
  const res = await plugin.auth.loader(async () => null).fetch("invalid-url");
  assert.equal((await res.json()).error.message, stringsOf("de")["New API: the request URL is not valid"]);
  assert.equal(plugin.auth.methods[0].labels.de, "New API Zugriffstoken");
});

test("分组创建、手填和已有账号选择都提供多语言文案", async (ctx) => {
  const directory = settingsDir(ctx);
  const site = await startNewAPI({ reveal: "deny" });
  ctx.after(() => site.close());
  ctx.after(() => setLocale("en"));
  const inputs = { baseURL: site.base, accessToken: ACCESS_TOKEN, userId: "1", siteLabel: "example" };
  for (const lang of LANGS) {
    writeLang(directory, lang);
    const plugin = await NewAPI({ directory });
    const method = plugin.auth.methods[0];
    const offer = await method.ask(inputs);
    assert.equal(offer.key, "autoCreate");
    assert.equal(offer.message, offer.messages[lang]);
    assert.ok(!/\{(?:n|names)\}/.test(offer.message));
    for (const choice of offer.options) {
      assert.equal(choice.label, choice.labels[lang]);
      for (const uiLang of LANGS) assert.ok(choice.labels[uiLang]);
    }
    const prompt = await method.ask({ ...inputs, autoCreate: "no" });
    assert.equal(prompt.key, "groupkey:default");
    assert.equal(prompt.message, prompt.messages[lang]);
    assert.ok(prompt.message.includes("default"));
    assert.equal(prompt.placeholder, stringsOf(lang)["sk-... (leave empty to skip this group)"]);
    const refused = await method.ask({ ...inputs, autoCreate: "no", "groupkey:default": "sk-bad-key-0000" });
    assert.equal(refused.key, "groupkey:default");
    assert.equal(refused.message, refused.messages[lang]);
    assert.equal(refused.placeholder, stringsOf(lang)["paste another key, or leave empty to skip this group"]);
  }

  const signed = await signIn(inputs, { directory });
  fs.writeFileSync(path.join(directory, "plugin-auth.json"), JSON.stringify({ newapi: { type: "api", key: signed.key, metadata: signed.metadata } }));
  writeLang(directory, "system");
  const plugin = await NewAPI({ directory });
  const pick = await plugin.auth.methods[0].ask({});
  assert.equal(pick.key, "pick");
  assert.equal(pick.messages.zh, stringsOf("zh")["Which account? Picking one reuses the access token Magpie already has."]);
  assert.equal(pick.options.find((o) => o.value === "__new__").labels.ja, stringsOf("ja")["Another site (paste its access token)"]);
  assert.equal(plugin.auth.options[0].confirms.zh, stringsOf("zh")["This creates API tokens named magpie-... on your New API site."]);
});

test("缓存登录失败原因时，保留站点原话并重新翻译提示", async (ctx) => {
  const directory = settingsDir(ctx);
  ctx.after(() => setLocale("en"));
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response(JSON.stringify({ success: false, message: "TOKEN_EXPIRED" }), { status: 401 });
  };
  const inputs = { baseURL: "https://example.com", accessToken: ACCESS_TOKEN, userId: "1", siteLabel: "example" };
  writeLang(directory, "zh");
  const chinese = await nextQuestion(inputs, { directory, fetchImpl });
  assert.match(chinese.message, /站点拒绝了访问令牌（TOKEN_EXPIRED）/);
  const readCalls = calls;
  writeLang(directory, "ja");
  const japanese = await nextQuestion(inputs, { directory, fetchImpl });
  assert.match(japanese.message, /サイトがアクセストークンを拒否しました（TOKEN_EXPIRED）/);
  assert.equal(japanese.messages.zh, chinese.message);
  const signed = await signIn(inputs, { directory, fetchImpl });
  assert.equal(signed.type, "failed");
  assert.match(signed.error, /サイトがアクセストークンを拒否しました/);
  assert.equal(calls, readCalls);
});

test("每个实例使用自己的设置目录，缺失或损坏的设置退回英文", async (ctx) => {
  const chineseDir = settingsDir(ctx);
  const germanDir = settingsDir(ctx);
  ctx.after(() => setLocale("en"));
  writeLang(chineseDir, "zh");
  writeLang(germanDir, "de");
  const chinese = await NewAPI({ directory: chineseDir });
  const german = await NewAPI({ directory: germanDir });
  assert.equal((await chinese.auth.methods[0].ask({})).message, "New API 站点地址");
  assert.equal((await german.auth.methods[0].ask({})).message, "New API Basis-URL");
  fs.writeFileSync(path.join(chineseDir, "settings.json"), "{");
  assert.equal(await languageOf(chineseDir), "en");
  fs.unlinkSync(path.join(germanDir, "settings.json"));
  assert.equal(await languageOf(germanDir), "en");
  writeLang(chineseDir, "zh-TW");
  assert.equal(await languageOf(chineseDir), "zh-TW");
});

test("每种语言都有每一条文案", () => {
  const keys = stringKeys();
  assert.ok(keys.length > 50, `文案条数 ${keys.length}`);
  for (const lang of LANGS) {
    const table = stringsOf(lang);
    for (const key of keys) {
      assert.ok(table[key], `${lang} 缺少：${key}`);
      if (lang !== "en") {
        assert.notEqual(table[key], key, `${lang} 没有翻译：${key}`);
      }
    }
  }
});

test("五种语言就是 Magpie 的那五种", () => {
  assert.deepEqual(LANGS, ["en", "zh", "zh-TW", "ja", "de"]);
});

test("Magpie 的 lang 值都折到插件支持的语言", () => {
  assert.equal(normalizeLang("zh"), "zh");
  assert.equal(normalizeLang("zh-CN"), "zh");
  assert.equal(normalizeLang("zh-TW"), "zh-TW");
  assert.equal(normalizeLang("zh-HK"), "zh-TW");
  assert.equal(normalizeLang("zh-Hant"), "zh-TW");
  assert.equal(normalizeLang("ja"), "ja");
  assert.equal(normalizeLang("ja-JP"), "ja");
  assert.equal(normalizeLang("de"), "de");
  assert.equal(normalizeLang("de-DE"), "de");
  // normalizeLang 只做语言代码归一化；system 由 languageOf 查询操作系统后再转换。
  assert.equal(normalizeLang("system"), "en");
  assert.equal(normalizeLang(""), "en");
  assert.equal(normalizeLang("fr"), "en");
});

test("t() 按当前语言取文案，并填占位符", () => {
  setLocale("zh");
  assert.equal(locale(), "zh");
  assert.equal(t("Access token"), "访问令牌");
  assert.equal(t("{left} left", { left: "¥3.20" }), "剩余 ¥3.20");

  setLocale("ja");
  assert.equal(t("Access token"), "アクセストークン");

  setLocale("de");
  assert.equal(t("Access token"), "Zugriffstoken");

  setLocale("zh-TW");
  assert.equal(t("Access token"), "存取權杖");

  setLocale("en");
  assert.equal(t("Access token"), "Access token");
});

test("没有译文的句子原样返回，不返回 undefined", () => {
  setLocale("zh");
  assert.equal(t("一句谁都没写过的话"), "一句谁都没写过的话");
  assert.equal(t("一句谁都没写过的话 {x}", { x: 1 }), "一句谁都没写过的话 1");
});

test("中文与日文的译文真的是那种语言", () => {
  // 允许保留协议名等专有名词，仅检查中文和日文是否包含对应文字。
  // 德文与英文使用同类字符，翻译是否缺失由覆盖测试检查。
  for (const [lang, has] of [
    ["zh", /[一-鿿]{2,}/],
    ["zh-TW", /[一-鿿]{2,}/],
    ["ja", /[぀-ヿ一-鿿]{2,}/],
  ]) {
    const table = stringsOf(lang);
    for (const [en, value] of Object.entries(table)) {
      if (en === value) continue; // 翻译是否缺失由覆盖测试检查。
      assert.ok(has.test(value), `${lang} 的文案不像 ${lang}：${en} → ${value}`);
    }
  }
});
