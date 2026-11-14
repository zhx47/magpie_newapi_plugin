// 界面文案与语言选择。input.directory 是 Magpie 的配置目录。
// 登录和选项提供多语言字段，由界面选择；用量、签到和错误按 settings.json 的 lang 翻译。
// 每次操作单独保存语言，避免并发请求串用文案；system 使用操作系统显示语言。

import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { systemLanguage } from "./locale.mjs";

/** 插件支持的语言，与 Magpie 一致。 */
export const LANGS = ["en", "zh", "zh-TW", "ja", "de"];

/** 英文原文作为键，其他语言按语言代码保存；英文直接使用键本身。 */
const STRINGS = {
  "quota": {
    zh: "额度",
    "zh-TW": "額度",
    ja: "クォータ",
    de: "Kontingent",
  },
  "the request timed out after {ms} ms": {
    zh: "请求在 {ms} 毫秒后超时",
    "zh-TW": "請求在 {ms} 毫秒後逾時",
    ja: "リクエストは {ms} ミリ秒でタイムアウトしました",
    de: "Die Anfrage ist nach {ms} ms abgelaufen",
  },
  "the request timed out": {
    zh: "请求超时",
    "zh-TW": "請求逾時",
    ja: "リクエストがタイムアウトしました",
    de: "Die Anfrage ist abgelaufen",
  },
  "the network request failed": {
    zh: "网络请求失败",
    "zh-TW": "網路請求失敗",
    ja: "ネットワークリクエストに失敗しました",
    de: "Die Netzwerkanfrage ist fehlgeschlagen",
  },
  "the site returned HTTP {status}": {
    zh: "站点返回 HTTP {status}",
    "zh-TW": "站點傳回 HTTP {status}",
    ja: "サイトが HTTP {status} を返しました",
    de: "Die Seite hat HTTP {status} zurückgegeben",
  },
  "New API: could not reach the site ({why})": {
    zh: "New API：无法连接站点（{why}）",
    "zh-TW": "New API：無法連線站點（{why}）",
    ja: "New API: サイトに接続できません（{why}）",
    de: "New API: Die Seite ist nicht erreichbar ({why})",
  },
  "check-in failed: {why}": {
    zh: "签到失败：{why}",
    "zh-TW": "簽到失敗：{why}",
    ja: "チェックインに失敗しました: {why}",
    de: "Check-in fehlgeschlagen: {why}",
  },
  "could not read the account: {why}": {
    zh: "无法读取账号信息：{why}",
    "zh-TW": "無法讀取帳號資訊：{why}",
    ja: "アカウント情報を読み取れません: {why}",
    de: "Die Kontoinformationen konnten nicht gelesen werden: {why}",
  },
  "the site asks for a Turnstile token": {
    zh: "站点要求 Turnstile 验证令牌",
    "zh-TW": "站點要求 Turnstile 驗證權杖",
    ja: "サイトが Turnstile トークンを要求しています",
    de: "Die Seite verlangt ein Turnstile-Token",
  },
  "the site asks for a Cloudflare challenge": {
    zh: "站点要求完成 Cloudflare 质询",
    "zh-TW": "站點要求完成 Cloudflare 質詢",
    ja: "サイトが Cloudflare チャレンジを要求しています",
    de: "Die Seite verlangt eine Cloudflare-Prüfung",
  },
  "New API access token": {
    zh: "New API 访问令牌",
    "zh-TW": "New API 存取權杖",
    ja: "New API アクセストークン",
    de: "New API Zugriffstoken",
  },
  "The site refused the access token: {why}": {
    zh: "站点拒绝了访问令牌：{why}",
    "zh-TW": "站點拒絕了存取權杖：{why}",
    ja: "サイトがアクセストークンを拒否しました: {why}",
    de: "Die Seite hat das Zugriffstoken abgelehnt: {why}",
  },
  "unknown error": {
    zh: "未知错误",
    "zh-TW": "未知錯誤",
    ja: "不明なエラー",
    de: "Unbekannter Fehler",
  },
  "no reason given": {
    zh: "未提供原因",
    "zh-TW": "未提供原因",
    ja: "理由が示されていません",
    de: "Kein Grund angegeben",
  },
  "the site answered no check-in state": {
    zh: "站点未返回签到状态",
    "zh-TW": "站點未傳回簽到狀態",
    ja: "サイトからチェックイン状態が返されませんでした",
    de: "Die Seite hat keinen Check-in-Status zurückgegeben",
  },
  // 登录提问
  "Which account? Picking one reuses the access token Magpie already has.": {
    zh: "哪个账号？选中一个会复用 Magpie 已保存的访问令牌。",
    "zh-TW": "哪個帳號？選中一個會沿用 Magpie 已儲存的存取權杖。",
    ja: "どのアカウントですか？選ぶと Magpie が保存しているアクセストークンを使います。",
    de: "Welches Konto? Eine Auswahl nutzt das Zugriffstoken, das Magpie bereits hat.",
  },
  "Another site (paste its access token)": {
    zh: "另一个站点（粘贴它的访问令牌）",
    "zh-TW": "另一個站點（貼上它的存取權杖）",
    ja: "別のサイト（アクセストークンを貼り付け）",
    de: "Andere Seite (Zugriffstoken einfügen)",
  },
  "New API base URL": {
    zh: "New API 站点地址",
    "zh-TW": "New API 站點位址",
    ja: "New API のベース URL",
    de: "New API Basis-URL",
  },
  "Access token": {
    zh: "访问令牌",
    "zh-TW": "存取權杖",
    ja: "アクセストークン",
    de: "Zugriffstoken",
  },
  "User id (old New API only; leave empty)": {
    zh: "用户 ID（仅旧版 New API 需要，可留空）",
    "zh-TW": "使用者 ID（僅舊版 New API 需要，可留空）",
    ja: "ユーザー ID（旧 New API のみ。空欄可）",
    de: "Benutzer-ID (nur altes New API; leer lassen)",
  },
  "Site label (the model prefix; empty uses the host)": {
    zh: "站点标识（模型前缀，留空则用域名）",
    "zh-TW": "站點標識（模型前綴，留空則用網域）",
    ja: "サイト名（モデルの接頭辞。空欄ならホスト名）",
    de: "Seitenname (Präfix der Modelle; leer = Hostname)",
  },
  "{n} group without a key ({names}). Let the site create one for each?": {
    zh: "{n} 个分组没有 key（{names}）。让站点为每个分组各创建一个吗？",
    "zh-TW": "{n} 個分組沒有 key（{names}）。讓站點為每個分組各建立一個嗎？",
    ja: "key のないグループが {n} 個あります（{names}）。サイトにそれぞれ作成させますか？",
    de: "{n} Gruppe ohne Schlüssel ({names}). Soll die Seite für jede einen erstellen?",
  },
  "{n} groups without a key ({names}). Let the site create one for each?": {
    zh: "{n} 个分组没有 key（{names}）。让站点为每个分组各创建一个吗？",
    "zh-TW": "{n} 個分組沒有 key（{names}）。讓站點為每個分組各建立一個嗎？",
    ja: "key のないグループが {n} 個あります（{names}）。サイトにそれぞれ作成させますか？",
    de: "{n} Gruppen ohne Schlüssel ({names}). Soll die Seite für jede einen erstellen?",
  },
  "Yes, create a token for each": {
    zh: "是，每组各建一个",
    "zh-TW": "是，每組各建一個",
    ja: "はい、それぞれ作成する",
    de: "Ja, für jede einen erstellen",
  },
  "No, I will paste them": {
    zh: "不，我自己填",
    "zh-TW": "不，我自己填",
    ja: "いいえ、自分で入力します",
    de: "Nein, ich füge sie selbst ein",
  },
  'API key for group "{group}"': {
    zh: "分组「{group}」的 API key",
    "zh-TW": "分組「{group}」的 API key",
    ja: "グループ「{group}」の API key",
    de: "API-Schlüssel für Gruppe „{group}“",
  },
  'API key for group "{group}" — the site refused it': {
    zh: "分组「{group}」的 API key —— 站点拒绝了它",
    "zh-TW": "分組「{group}」的 API key —— 站點拒絕了它",
    ja: "グループ「{group}」の API key — サイトが拒否しました",
    de: "API-Schlüssel für Gruppe „{group}“ – die Seite hat ihn abgelehnt",
  },
  "sk-... (leave empty to skip this group)": {
    zh: "sk-...（留空则跳过这个分组）",
    "zh-TW": "sk-...（留空則跳過這個分組）",
    ja: "sk-...（空欄ならこのグループを飛ばす）",
    de: "sk-... (leer lassen, um die Gruppe zu überspringen)",
  },
  "paste another key, or leave empty to skip this group": {
    zh: "换一个 key，或留空跳过这个分组",
    "zh-TW": "換一個 key，或留空跳過這個分組",
    ja: "別の key を入力、または空欄でこのグループを飛ばす",
    de: "Anderen Schlüssel einfügen oder leer lassen, um die Gruppe zu überspringen",
  },

  // 登录校验
  "Enter an http(s) URL, e.g. https://newapi.example.com": {
    zh: "请输入 http(s) 地址，例如 https://newapi.example.com",
    "zh-TW": "請輸入 http(s) 位址，例如 https://newapi.example.com",
    ja: "http(s) の URL を入力してください（例: https://newapi.example.com）",
    de: "Eine http(s)-URL eingeben, z. B. https://newapi.example.com",
  },
  "Enter the site's access token (not an sk- API key)": {
    zh: "请输入站点的访问令牌（不是 sk- 开头的推理 key）",
    "zh-TW": "請輸入站點的存取權杖（不是 sk- 開頭的推理 key）",
    ja: "サイトのアクセストークンを入力してください（sk- で始まる key ではありません）",
    de: "Zugriffstoken der Seite eingeben (kein sk--API-Schlüssel)",
  },
  "That is a relay API key. Use the access token from the site's account settings.": {
    zh: "这是推理用的 API key。请使用站点账号设置里的访问令牌。",
    "zh-TW": "這是推理用的 API key。請使用站點帳號設定裡的存取權杖。",
    ja: "これは推論用の API key です。サイトのアカウント設定にあるアクセストークンを使ってください。",
    de: "Das ist ein Relay-API-Schlüssel. Bitte das Zugriffstoken aus den Kontoeinstellungen der Seite verwenden.",
  },
  "The site refused the access token ({why}). Check the token, and the user id.": {
    zh: "站点拒绝了访问令牌（{why}）。请检查令牌和用户 ID。",
    "zh-TW": "站點拒絕了存取權杖（{why}）。請檢查權杖和使用者 ID。",
    ja: "サイトがアクセストークンを拒否しました（{why}）。トークンとユーザー ID を確認してください。",
    de: "Die Seite hat das Zugriffstoken abgelehnt ({why}). Token und Benutzer-ID prüfen.",
  },
  "The site refused the access token ({why}). Older New API needs your user id — fill the User id field.": {
    zh: "站点拒绝了访问令牌（{why}）。旧版 New API 需要用户 ID —— 请填写 User id。",
    "zh-TW": "站點拒絕了存取權杖（{why}）。舊版 New API 需要使用者 ID —— 請填寫 User id。",
    ja: "サイトがアクセストークンを拒否しました（{why}）。旧 New API はユーザー ID が必要です — User id を入力してください。",
    de: "Die Seite hat das Zugriffstoken abgelehnt ({why}). Altes New API braucht die Benutzer-ID – das Feld User id ausfüllen.",
  },
  "Could not reach {base}. Check the URL and the network, then sign in again.": {
    zh: "无法连接 {base}。请检查地址和网络后重新登录。",
    "zh-TW": "無法連線 {base}。請檢查位址和網路後重新登入。",
    ja: "{base} に接続できません。URL とネットワークを確認して、もう一度サインインしてください。",
    de: "{base} ist nicht erreichbar. URL und Netzwerk prüfen und erneut anmelden.",
  },

  // 用量卡片
  "Balance": {
    zh: "余额",
    "zh-TW": "餘額",
    ja: "残高",
    de: "Guthaben",
  },
  "Group keys": {
    zh: "分组 key",
    "zh-TW": "分組 key",
    ja: "グループの key",
    de: "Gruppenschlüssel",
  },
  "{left} left": {
    zh: "剩余 {left}",
    "zh-TW": "剩餘 {left}",
    ja: "残り {left}",
    de: "{left} übrig",
  },
  "no key: {groups}": {
    zh: "没有 key：{groups}",
    "zh-TW": "沒有 key：{groups}",
    ja: "key なし: {groups}",
    de: "kein Schlüssel: {groups}",
  },
  "refused: {groups}": {
    zh: "被拒绝：{groups}",
    "zh-TW": "被拒絕：{groups}",
    ja: "拒否: {groups}",
    de: "abgelehnt: {groups}",
  },
  "gone: {groups}": {
    zh: "已移除：{groups}",
    "zh-TW": "已移除：{groups}",
    ja: "提供終了: {groups}",
    de: "entfernt: {groups}",
  },
  "— sign in again to fix": {
    zh: "—— 重新登录以修复",
    "zh-TW": "—— 重新登入以修復",
    ja: "— サインインし直して修正",
    de: "– erneut anmelden, um es zu beheben",
  },

  // 签到
  "The site's proof of work did not finish in time. Check in on its website.": {
    zh: "站点的计算题没能在限定时间内算完。请到它的网站签到。",
    "zh-TW": "站點的計算題沒能在限定時間內算完。請到它的網站簽到。",
    ja: "サイトの計算問題が制限時間内に解けませんでした。サイト上でチェックインしてください。",
    de: "Die Rechenaufgabe der Seite war nicht rechtzeitig zu lösen. Bitte auf ihrer Website einchecken.",
  },
  "The site's proof of work could not be solved. Check in on its website.": {
    zh: "站点的计算题算不出来。请到它的网站签到。",
    "zh-TW": "站點的計算題算不出來。請到它的網站簽到。",
    ja: "サイトの計算問題を解けませんでした。サイト上でチェックインしてください。",
    de: "Die Rechenaufgabe der Seite war nicht zu lösen. Bitte auf ihrer Website einchecken.",
  },
  "This site asks for a Cloudflare challenge. Check in on its website.": {
    zh: "这个站点有 Cloudflare 质询。请到它的网站签到。",
    "zh-TW": "這個站點有 Cloudflare 質詢。請到它的網站簽到。",
    ja: "このサイトは Cloudflare のチャレンジを要求します。サイト上でチェックインしてください。",
    de: "Diese Seite verlangt eine Cloudflare-Prüfung. Bitte auf ihrer Website einchecken.",
  },
  "This site asks for a captcha. Check in on its website.": {
    zh: "这个站点要求验证码。请到它的网站签到。",
    "zh-TW": "這個站點要求驗證碼。請到它的網站簽到。",
    ja: "このサイトはキャプチャを要求します。サイト上でチェックインしてください。",
    de: "Diese Seite verlangt ein Captcha. Bitte auf ihrer Website einchecken.",
  },
  "Check-in is not enabled on this site": {
    zh: "这个站点没有开启签到",
    "zh-TW": "這個站點沒有開啟簽到",
    ja: "このサイトではチェックインが有効になっていません",
    de: "Check-in ist auf dieser Seite nicht aktiviert",
  },
  "Already checked in today": {
    zh: "今天已经签到过了",
    "zh-TW": "今天已經簽到過了",
    ja: "本日はチェックイン済みです",
    de: "Heute wurde bereits eingecheckt",
  },
  "Already checked in today · +{credit}": {
    zh: "今天已经签到过了 · +{credit}",
    "zh-TW": "今天已經簽到過了 · +{credit}",
    ja: "本日はチェックイン済みです · +{credit}",
    de: "Heute bereits eingecheckt · +{credit}",
  },
  "Checked in · +{credit}": {
    zh: "已签到 · +{credit}",
    "zh-TW": "已簽到 · +{credit}",
    ja: "チェックインしました · +{credit}",
    de: "Eingecheckt · +{credit}",
  },
  "Checked in": {
    zh: "已签到",
    "zh-TW": "已簽到",
    ja: "チェックインしました",
    de: "Eingecheckt",
  },
  "check-in failed": {
    zh: "签到失败",
    "zh-TW": "簽到失敗",
    ja: "チェックインに失敗しました",
    de: "Check-in fehlgeschlagen",
  },
  "not signed in": {
    zh: "未登录",
    "zh-TW": "未登入",
    ja: "サインインしていません",
    de: "Nicht angemeldet",
  },

  // 供应商选项
  "Create missing group keys": {
    zh: "为缺失的分组自动创建 key",
    "zh-TW": "為缺失的分組自動建立 key",
    ja: "不足しているグループの key を自動作成",
    de: "Fehlende Gruppenschlüssel erstellen",
  },
  "Ask the site to create an API token for each group Magpie has no key for.": {
    zh: "让站点为 Magpie 没有 key 的分组各创建一个 API 令牌。",
    "zh-TW": "讓站點為 Magpie 沒有 key 的分組各建立一個 API 權杖。",
    ja: "Magpie が key を持っていないグループごとに、サイトに API トークンを作らせます。",
    de: "Die Seite bitten, für jede Gruppe ohne Schlüssel ein API-Token zu erstellen.",
  },
  "This creates API tokens named magpie-... on your New API site.": {
    zh: "这会在你的 New API 站点上创建名为 magpie-... 的 API 令牌。",
    "zh-TW": "這會在您的 New API 站點上建立名為 magpie-... 的 API 權杖。",
    ja: "New API サイトに magpie-... という名前の API トークンを作成します。",
    de: "Dies erstellt API-Token namens magpie-... auf Ihrer New API-Seite.",
  },
  "List every protocol a model supports": {
    zh: "列出模型支持的每种协议",
    "zh-TW": "列出模型支援的每種協定",
    ja: "モデルが対応するすべてのプロトコルを一覧表示",
    de: "Jedes unterstützte Protokoll eines Modells auflisten",
  },
  "Show a separate model for chat, Responses, Messages and Gemini when the site supports more than one.": {
    zh: "站点支持多种协议时，为 chat、Responses、Messages、Gemini 各列一个模型。",
    "zh-TW": "站點支援多種協定時，為 chat、Responses、Messages、Gemini 各列一個模型。",
    ja: "サイトが複数のプロトコルに対応しているとき、chat・Responses・Messages・Gemini をそれぞれ別のモデルとして表示します。",
    de: "Für Chat, Responses, Messages und Gemini je ein eigenes Modell anzeigen, wenn die Seite mehr als eines unterstützt.",
  },
  "Prefer Responses for GPT-5 and Codex models": {
    zh: "GPT-5 与 Codex 类模型优先用 Responses",
    "zh-TW": "GPT-5 與 Codex 類模型優先使用 Responses",
    ja: "GPT-5 と Codex 系モデルは Responses を優先",
    de: "Für GPT-5- und Codex-Modelle Responses bevorzugen",
  },
  "Send GPT-5 class models on OpenAI's Responses API when the site offers it.": {
    zh: "站点提供 Responses 时，GPT-5 类模型走 OpenAI Responses API。",
    "zh-TW": "站點提供 Responses 時，GPT-5 類模型走 OpenAI Responses API。",
    ja: "サイトが提供していれば、GPT-5 系モデルを OpenAI の Responses API で送ります。",
    de: "GPT-5-Klasse über OpenAIs Responses-API senden, wenn die Seite sie anbietet.",
  },
  "Prefer Messages for Claude models": {
    zh: "Claude 类模型优先用 Messages",
    "zh-TW": "Claude 類模型優先使用 Messages",
    ja: "Claude 系モデルは Messages を優先",
    de: "Für Claude-Modelle Messages bevorzugen",
  },
  "Send Claude models on Anthropic's Messages API when the site offers it, keeping thinking and cache control.": {
    zh: "站点提供 Anthropic Messages 时，Claude 类模型走它，保留 thinking 与 cache_control。",
    "zh-TW": "站點提供 Anthropic Messages 時，Claude 類模型走它，保留 thinking 與 cache_control。",
    ja: "サイトが提供していれば、Claude 系モデルを Anthropic の Messages API で送り、thinking と cache_control を保ちます。",
    de: "Claude-Modelle über Anthropics Messages-API senden, wenn die Seite sie anbietet – Thinking und Cache-Control bleiben erhalten.",
  },

  "the request was cancelled": {
    zh: "请求已取消",
    "zh-TW": "請求已取消",
    ja: "リクエストは取り消されました",
    de: "Die Anfrage wurde abgebrochen",
  },
  "could not reach {url}: {why}": {
    zh: "无法连接 {url}：{why}",
    "zh-TW": "無法連線 {url}：{why}",
    ja: "{url} に接続できません: {why}",
    de: "{url} ist nicht erreichbar: {why}",
  },
  "New API refused the request": {
    zh: "New API 拒绝了请求",
    "zh-TW": "New API 拒絕了請求",
    ja: "New API がリクエストを拒否しました",
    de: "New API hat die Anfrage abgelehnt",
  },
  "the site has no check-in endpoint": {
    zh: "站点没有签到接口",
    "zh-TW": "站點沒有簽到介面",
    ja: "サイトにチェックインのエンドポイントがありません",
    de: "Die Seite hat keinen Check-in-Endpunkt",
  },
  "the site's groups could not be read": {
    zh: "读不到站点的分组",
    "zh-TW": "讀不到站點的分組",
    ja: "サイトのグループを読み取れません",
    de: "Die Gruppen der Seite konnten nicht gelesen werden",
  },

  // 请求转发
  "New API: the request URL is not valid": {
    zh: "New API：请求地址无效",
    "zh-TW": "New API：請求位址無效",
    ja: "New API: リクエスト URL が無効です",
    de: "New API: Die Anforderungs-URL ist ungültig",
  },
  "New API: no usable key for group \"{group}\". Sign in again to add or replace it.": {
    zh: "New API：分组「{group}」没有可用的 key。请重新登录以补上或替换。",
    "zh-TW": "New API：分組「{group}」沒有可用的 key。請重新登入以補上或替換。",
    ja: "New API: グループ「{group}」に有効な key がありません。サインインし直して追加または入れ替えてください。",
    de: "New API: Kein verwendbarer Schlüssel für Gruppe „{group}“. Erneut anmelden, um ihn zu ergänzen oder zu ersetzen.",
  },
  "New API: the request failed": {
    zh: "New API：请求失败",
    "zh-TW": "New API：請求失敗",
    ja: "New API: リクエストに失敗しました",
    de: "New API: Die Anfrage ist fehlgeschlagen",
  },
  "New API: no models listed for {site}. Check the group keys and that the site's /v1/models answers.": {
    zh: "New API：{site} 没有列出任何模型。请检查分组 key，以及站点的 /v1/models 是否正常。",
    "zh-TW": "New API：{site} 沒有列出任何模型。請檢查分組 key，以及站點的 /v1/models 是否正常。",
    ja: "New API: {site} にモデルがありません。グループの key と、サイトの /v1/models が応答するかを確認してください。",
    de: "New API: Für {site} sind keine Modelle gelistet. Gruppenschlüssel prüfen und ob /v1/models der Seite antwortet.",
  },
};

/** 没有绑定语言上下文时使用的默认语言。 */
let current = "en";
const languages = new AsyncLocalStorage();

/** 读取 Magpie 的语言设置。每次调用都会重读，以支持运行中修改语言。 */
export async function languageOf(directory, { readSystem = systemLanguage } = {}) {
  if (!directory) return locale();
  let selected;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(directory, "settings.json"), "utf8"));
    selected = s?.lang ?? "system";
  } catch {
    selected = "en";
  }
  const system = String(selected).trim().toLowerCase() === "system";
  current = normalizeLang(system ? await Promise.resolve().then(readSystem).catch(() => "en") : selected);
  return current;
}

/** 将语言绑定到本次异步操作，内部查询和回调都使用同一语言。 */
export async function withLanguage(directory, operation, options) {
  const lang = await languageOf(directory, options);
  return languages.run(lang, operation);
}

/** 提问返回后才执行的校验回调，也保留生成问题时的语言。 */
export function bindLanguage(operation) {
  const lang = locale();
  return (...args) => languages.run(lang, () => operation(...args));
}

/** 将地区或系统语言代码映射到支持的语言，无法识别时返回英文。 */
export function normalizeLang(lang) {
  const l = String(lang ?? "").trim().split(/[.:@]/)[0].replaceAll("_", "-").toLowerCase();
  if (!l || l === "system") return "en";
  if (l === "en") return l;
  if (/^zh-(tw|hk|mo|hant)/i.test(l)) return "zh-TW";
  if (/^zh/i.test(l)) return "zh";
  if (/^ja/i.test(l)) return "ja";
  if (/^de/i.test(l)) return "de";
  return "en";
}

/** 返回当前语言，供测试和诊断使用。 */
export function locale() {
  return languages.getStore() ?? current;
}

/** 设置未绑定语言的调用方的默认语言，供测试和独立使用时调用。 */
export function setLocale(lang) {
  current = normalizeLang(lang);
}

/** 按当前语言翻译，并用 vars 替换 {name}；缺少翻译时返回原文。 */
export function t(s, vars) {
  return translate(s, locale(), vars);
}

/** 数字按界面语言格式化，简体中文使用 zh-CN。 */
export function numberText(value, options) {
  return new Intl.NumberFormat(locale() === "zh" ? "zh-CN" : locale(), options).format(value);
}

/** 翻译插件或运行时的通用错误，保留站点消息和诊断代码。 */
export function errorText(error, lang = locale()) {
  const say = (key, vars) => translate(key, lang, vars);
  if (error?.messageKey) return say(error.messageKey, error.messageVars);
  if (error?.name === "AbortError") return say("the request was cancelled");
  if (error?.name === "TimeoutError") {
    return Number.isFinite(error.timeoutMs)
      ? say("the request timed out after {ms} ms", { ms: error.timeoutMs })
      : say("the request timed out");
  }
  const message = String(error?.message ?? error ?? "").trim();
  if (message === "fetch failed" || message === "Failed to fetch") return say("the network request failed");
  return say(message || "unknown error");
}

function translate(s, lang, vars) {
  let out = STRINGS[s]?.[lang] ?? s;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v));
  }
  return out;
}

/** 同时生成当前文案和多语言字段。vars 可按语言生成，用于翻译错误原因等参数。 */
export function words(field, s, vars) {
  const parameters = (lang) => typeof vars === "function" ? vars(lang) : vars;
  return {
    [field]: translate(s, locale(), parameters(locale())),
    [`${field}s`]: Object.fromEntries(LANGS.map((lang) => [lang, translate(s, lang, parameters(lang))])),
  };
}

/** 返回文案键，供测试检查翻译覆盖情况。 */
export function stringKeys() {
  return Object.keys(STRINGS);
}

/** 返回指定语言的全部文案。 */
export function stringsOf(lang) {
  const l = normalizeLang(lang);
  const out = {};
  for (const [en, row] of Object.entries(STRINGS)) out[en] = row[l] ?? en;
  return out;
}
