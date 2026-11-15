# 功能与实现

本插件把 New API 的站点账号、分组 key 和模型接入 Magpie。本文描述当前代码的行为；安装步骤见 [README](../README.md)。

插件使用 OpenCode v1 的导出形式，并使用 Magpie 提供的动态登录提问、插件选项、用量和签到钩子。实现以 Magpie 为运行环境，开发脚本使用 Node.js 内置模块。

## 阅读导航

- [运行流程](#运行流程)
- [账号与凭据](#账号与凭据)
- [登录和分组 key](#登录和分组-key)
- [后续同步](#后续同步)
- [模型发现和协议选择](#模型发现和协议选择)
- [推理请求转发](#推理请求转发)
- [余额与货币换算](#余额与货币换算)
- [签到与验证](#签到与验证)
- [站点适配](#站点适配)
- [缓存超时和错误处理](#缓存超时和错误处理)
- [语言与插件选项](#语言与插件选项)
- [源码和接口索引](#源码和接口索引)
- [开发与验证](#开发与验证)
- [当前限制](#当前限制)

## 运行流程

[index.mjs](../index.mjs) 导出 `{ id: "newapi", server: NewAPI }`。供应商 ID 固定为 `newapi`，站点和用户通过账号区分。

| 入口 | 功能 | 主要调用 |
| --- | --- | --- |
| `config` | 在尚未配置时声明 `newapi` 供应商 | 保留用户已有配置 |
| `auth.methods[].ask` | 一次生成一个登录问题 | `nextQuestion` |
| `auth.methods[].authorize` | 完成登录并返回账号信息 | `signIn` |
| `provider.models` | 发现模型并生成协议条目 | `discover`、`buildModels` |
| `auth.loader` | 提供请求拦截器和占位 API key | `makeFetch` |
| `auth.usage` | 同步账号并读取钱包 | `syncAccount`、`buildUsage` |
| `auth.checkin` | 强制同步账号，再执行签到 | `syncAccount`、`pressCheckin` |

```mermaid
flowchart TD
    A[访问令牌登录] --> B[读取用户、分组和 token]
    B --> C[读取、创建或手填分组 key]
    C --> D[Magpie 保存账号]
    D --> E[发现模型和协议]
    E --> F[Magpie 构造协议请求]
    F --> G[插件选择分组 key 并还原模型名]
    G --> H[当前账号的 New API 站点]
    D --> I[读用量或调用签到]
    I --> J[同步分组与 key]
    J --> D
```

模型发现会联网读取端点信息和模型列表，但不会执行账号同步或创建 token。账号同步安排在用量和签到入口中。

## 账号与凭据

一个账号由站点地址、管理访问令牌和分组表组成。账号名为 `siteLabel (username)`；拿不到用户名时依次使用用户 ID 或 `user`。`email` 字段也写入这个账号名，供宿主识别账号，它不是用户邮箱。

两类凭据承担不同职责：

| 凭据 | 用途 | 保存位置 |
| --- | --- | --- |
| 站点访问令牌 | 读取用户、分组、token、余额和签到 | Magpie 账号的 `auth.key` |
| 分组推理 key | 调用模型列表和推理接口 | `metadata.groups.<group>.key` |

账号的主要结构如下，尖括号内为说明性占位值：

```json
{
  "type": "api",
  "key": "<站点访问令牌>",
  "metadata": {
    "accountId": "example.com (alice)",
    "email": "example.com (alice)",
    "baseURL": "https://newapi.example.com",
    "userId": 1,
    "username": "alice",
    "siteLabel": "example.com",
    "groups": {
      "default": { "ratio": 1, "key": "<default 的推理 key>" },
      "vip": { "ratio": 0.8, "key": "<vip 的推理 key>", "problem": "refused" }
    },
    "checkinBlocked": "",
    "status": {
      "quotaPerUnit": 500000,
      "currency": true,
      "quotaDisplayType": "USD",
      "usdExchangeRate": 1,
      "turnstile": false
    }
  }
}
```

`groups` 中的 `ratio`、`desc` 表示倍率和描述；`problem: "refused"` 表示 key 被判为不可用，`problem: "gone"` 表示站点不再提供该组。同步尝试创建后未取得 key 时记录 `tried: true`，避免后续同步反复创建。

插件通过宿主的 `client.auth.set` 写回账号。重新登录时，[account/state.mjs](../src/account/state.mjs) 从 Magpie 配置目录的 `plugin-auth.json` 读取已有账号，以复用凭据和手填 key。登录返回时会清除 `accessToken`、`pick`、`autoCreate` 和 `groupkey:<group>` 等问答字段，避免宿主把它们再次合入 metadata。

## 登录和分组 key

[auth/signin.mjs](../src/auth/signin.mjs) 把登录分成动态提问和最终授权两部分。

1. 已有账号时先显示账号选择器；选择已有账号复用地址、令牌、User id 和站点标识。选择新站点则依次询问这些字段。
2. 地址只接受 HTTP/HTTPS，未写协议时补 HTTPS；去掉查询串、片段和末尾接口前缀，保留部署子路径。站点标识去掉空格和斜杠，最多 64 个字符。
3. 用管理访问令牌请求 `/api/user/self`。HTTP 401/403 会要求修正令牌或 User id；部分辅助接口不可用时仍可继续发现其他信息。
4. 读取站点分组、端点信息和 token 列表。通用站点按 token 的分组归类，过滤禁用、过期或额度耗尽的 token，登录时为每组选 ID 最大的可用 token。
5. 列表已返回完整 key 时直接使用；掩码或空值通过 reveal 接口获取。仍缺 key 时先询问是否创建，再逐个显示输入框。

普通登录的 key 合并优先级从低到高是：站点读取结果、已有账号中未标记问题的 key、本轮创建结果、用户手填值。AgentRouter 还会按用户组规则收敛分组，当前组的手填值仍优先。

动态提问在继续询问其他分组前，会通过 `/v1/models` 检查已填写的 key；站点拒绝时可以重新填写，临时网络错误不会直接判它无效。后续同步会检查账号持有的 key。

### 完整 key 的读取

[api/version.mjs](../src/api/version.mjs) 集中保存接口的版本边界，[api/tokens.mjs](../src/api/tokens.mjs) 按 `/api/status` 返回的版本直接选择读取方式：

| 版本 | 完整 key 的来源 |
| --- | --- |
| `v0.11.4-alpha.4` 之前 | token 列表返回明文，不调用新增的 key 接口 |
| `v0.11.4-alpha.4` 起，`v0.12.3` 之前 | `POST /api/token/:id/key` |
| `v0.12.3` 起 | `POST /api/token/batch/keys`，每批最多 100 个 ID |
| 版本缺失、开发占位值 `v0.0.0`、nightly 或自定义字符串 | 先使用单个 POST；只有 404/405 时才兼容定制站点的 GET，方法按账号缓存 10 分钟 |

边界对照 New API 的本地 Git 历史和发布标签确认：`d67f446b6` 引入掩码及单个 POST，首次包含它的标签为 `v0.11.4-alpha.4`；`12a48c620` 引入批量接口，首次发布标签为 `v0.12.3`。原版没有 `GET /api/token/:id/key`，GET 仅用于版本不明的定制站点。预发布版本按已确认的边界处理，例如 `v0.11.4-alpha.3` 仍读列表明文，`v0.12.3-rc.1` 保守使用单个 POST。

列表已有明文时始终直接使用。掩码不算成功，已知版本的批量缺项、权限拒绝或接口失败不会触发逐个接口探测。取得的 key 保留，其余分组可以手填。通用分组接口同样按版本选择：`v0.3.0.1` 起使用带认证的 `/api/user/self/groups`，旧版使用 `/api/user/groups`；版本不明时只在新地址返回 404 后使用旧地址，空结果和连接失败不会触发换地址。

### 自动创建

首次登录是否创建由登录提问中的 `autoCreate` 决定；插件选项 `auto-create-keys` 控制后续同步，两者不是同一个开关。

[account/keys.mjs](../src/account/keys.mjs) 统一处理登录和同步的 key 选择、获取与创建。普通站点每组选 ID 最大的可用 token；AgentRouter 的第一条规则由适配器先处理。已有 token 只是无法读取明文时不会创建第二个，无法确认 token 列表时也不会创建。

确实缺 token 时，逐组 `POST /api/token/`，全部创建结束后只重新读取一次列表。按新 ID、分组和本次提交的名称查找结果；已是明文则直接使用，否则按版本读取。名称以 `magpie-` 开头，最多 50 个字符。创建参数使用无限 token 额度、无过期时间、无 IP 限制和无模型限制；实际请求仍受站点钱包及权限控制。

[auth/session.mjs](../src/auth/session.mjs) 用内存记录保存本轮已尝试的分组和创建结果，避免动态提问与 `authorize` 重复创建。记录按登录身份区分，闲置 10 分钟后过期，登录完成后清除。

## 后续同步

[account/sync.mjs](../src/account/sync.mjs) 在读取用量时按 10 分钟间隔运行；签到入口通过 `force: true` 跳过这个间隔。同步按站点、令牌、User id 和创建选项区分，记录有容量上限，重启后重新建立。同一账号的并发同步共用进行中的请求，`force` 不会重复启动这一轮同步。

同步从已保存的分组表出发：

1. 读取站点当前分组，更新倍率和描述。读取不到时保留已有表；站点明确给出分组表时，原来存在而现在缺失的组标为 `gone`。
2. 对缺 key、未标 `tried` 且未消失的组，从已有 token 中寻找 key。
3. 开启自动创建且确认缺 token 时集中创建；已发起创建但未取得 key 的组记为 `tried`，预算耗尽前未处理的组不标记。
4. 以最多 6 个并发检查现有 key。有效结果可清除 `refused`；只有明确的 401/403 认证拒绝标为 `refused`，连接错误、限流、服务故障和质询保留旧判断。
5. 分组表发生变化时返回更新结果，由入口写回账号并清除相关模型和用量缓存。

默认同步预算为 8 秒，各步骤共用取消信号。预算耗尽后不启动新请求，并取消进行中的请求；异步步骤只返回数据，同步函数在步骤结束后统一应用状态，因此迟到的结果不会修改已返回的分组。适配器需要用户信息时本轮只读取一次，分组和 token 查询共用它。

HTTP 重试只位于 [api/transport.mjs](../src/api/transport.mjs)：GET 的连接失败或超时最多重试一次，取消和 HTTP 业务错误不重试；POST 不自动重试，避免创建请求重复执行。HTTP 超时覆盖响应正文读取。PoW 提交被站点拒绝后获取新题再提交属于业务流程，独立于 HTTP 重试。

`refused` 的组不会用于正常模型发现和推理。`gone` 的组保留原 key，站点重新提供该组时可恢复。已有组的 key 被拒后，通常需要重新登录替换；通用同步不会自动为它轮换到另一条 key。

## 模型发现和协议选择

[provider/models.mjs](../src/provider/models.mjs) 从已保存分组中的可用 key 出发，读取 `/api/pricing` 和各分组的 `/v1/models`，不再读取未使用的站点状态。部分分组读不到模型时尝试账号级 `/api/user/models`。不带分组参数的账号列表可能是多个分组的并集，无法精确证明某个 key 的模型权限，最终请求仍以站点响应为准。

公开端点信息用于过滤非对话模型，不决定默认协议。只提供 embeddings、图片、视频或 rerank 等端点的模型不会进入对话列表；端点信息不可读时仍按模型名前缀选择默认协议。

### 模型身份

展示 ID 为 `newapi/<siteLabel>/<group>/<model>`，例如 `newapi/example.com/vip/gpt-5`。同一模型在不同分组中是不同条目；同站点同组的多个账号可以共享条目。不同站点应使用不同 `siteLabel`。

请求使用的 `api.id` 是 `encodeURIComponent(JSON.stringify([group, model]))`。插件在发送前解码这个值，因此模型名中的斜杠、冒号等字符可以被保留；解码也容忍再次 URL 编码。

### 协议规则

[provider/protocols.mjs](../src/provider/protocols.mjs) 按模型名前缀选择一个默认对话协议：

| 协议 | SDK 声明 | 站点 API 前缀 |
| --- | --- | --- |
| Chat Completions | `@ai-sdk/openai-compatible` | `/v1` |
| OpenAI Responses | `@ai-sdk/openai` | `/v1` |
| Anthropic Messages | `@ai-sdk/anthropic` | `/v1` |
| Gemini | `@ai-sdk/google` | `/v1beta` |

`gpt-5`、`gpt-6` 开头默认 Responses，`claude` 开头默认 Anthropic Messages，`gemini` 开头默认 Gemini，其余默认 Chat。匹配不区分大小写，使用上游模型名，不移除站点自定义前缀。Codex、o 系及其他 GPT 名称按其余模型处理。

每个模型保留一个无协议后缀的 ID，通过现有的 `api.npm` 字段声明默认协议。手动切换依赖上游 Magpie 已提供的入口：它按供应商登记的接口显示选项，而插件的 Google SDK 在宿主中映射为内部 Code Assist，当前面板没有把它作为 Gemini 切换选项显示。因此仅靠插件无法实现同一条目下四种协议都能切换。插件不声明 `also`，以免 Auto 保留客户端协议而改变默认行为，也不添加宿主未支持的字段。

模型名称包括站点、分组和倍率；协议变化不修改模型名称或 ID。上下文长度、能力、价格等元数据优先沿用宿主已知条目；没有时使用占位默认值。插件未把站点价格换算成完整的 SDK 计费元数据，默认价格为 0 不表示站点免费。

### 列表失败

没有可用 key 时，供应商入口返回空列表。有 key 但所有分组都无法列出模型时，返回带 `Symbol.for("magpie.fellBack")` 的空列表，并给出诊断消息，供 Magpie 在可用时保留旧列表。它不会把一次读取失败解释成账号服务所有模型。

## 推理请求转发

[provider/fetch.mjs](../src/provider/fetch.mjs) 接收 Magpie 已按模型协议构造的请求，负责站点地址、分组 key 和模型名的还原。

1. 每次调用 `getAuth()` 读取当前账号，取出分组表。
2. 从 JSON 的 `model` 或 Gemini URL 的模型段解析组名与裸模型名。
3. 用 `ownURL` 把目标固定到当前账号的 `baseURL`。切换协议时按实际接口修正前缀：Gemini 操作使用 `/v1beta`，Chat、Responses 和 Messages 使用 `/v1`；保留部署子路径及查询参数。
4. 已知分组缺 key 时返回 503；不改用其他组。未指定组或模型来自账号不认识的组时，使用该账号的可用默认组。
5. 清除已有认证头、`Content-Length` 和 `Content-Encoding`，为目标协议设置分组 key。
6. 只替换模型字段或 Gemini 模型路径，再调用底层 `fetch`，返回站点响应。

| 目标接口 | 认证头 |
| --- | --- |
| Chat / Responses | `Authorization: Bearer <分组 key>` |
| Messages | `x-api-key: <分组 key>` |
| Gemini | `x-goog-api-key: <分组 key>` |

loader 的 `apiKey` 是占位值 `magpie-newapi`。管理访问令牌不会被用作推理 key。每组只保存一条 key，当前没有同组 key 轮换；账号之间的路由及失败切换由 Magpie 负责。

401/403 响应附加 `X-Magpie-Sign-In: kept`，表示分组推理 key 的失败不应直接使整个站点账号失效。无可用 key 返回 503，连接失败返回 502；成功响应及流式正文直接交给宿主继续处理。

## 余额与货币换算

[usage/wallet.mjs](../src/usage/wallet.mjs) 读取 `/api/user/self` 的 `quota` 和 `used_quota`，分别视为剩余与已用。钱包窗口使用：

```text
总额 = 剩余 + 已用
已用百分比 = 已用 / 总额 × 100
窗口 = { used: 已用百分比, amount: 已用, limit: 总额, unit: 显示单位 }
```

普通钱包窗口参与 Magpie 的额度路由。总额小于 0.01 个显示单位时只显示剩余读数，并标为 `aside`，不提供比例。钱包没有重置时间，所以无法按订阅周期估算整窗额度。

[usage/quota.mjs](../src/usage/quota.mjs) 根据站点显示配置换算：

| 类型 | 换算 |
| --- | --- |
| USD | `quota / quota_per_unit` |
| CNY | `quota / quota_per_unit × usd_exchange_rate` |
| CUSTOM | `quota / quota_per_unit × custom_currency_exchange_rate`，使用自定义符号 |
| TOKENS 或关闭货币显示 | 原始 quota |

站点没给换算基数时使用 `quota_per_unit = 500000`。签到奖励使用同一套换算。

`Group keys` 是额外的纯文本提示，列出未标 `tried` 的缺 key 组、被拒组和消失组。用量结果的 `user` 使用账号标识，使不同站点的卡片和历史记录能区分。读取失败返回错误及 `signIn: "kept"`，保留账号供已有分组 key 继续使用。

## 签到与验证

[checkin/service.mjs](../src/checkin/service.mjs) 处理签到结果；调用频率和开关由 Magpie 管理。插件本身不建立定时任务，也没有额外的签到开关。

普通签到先调用 `GET /api/user/checkin`：未开启返回 `inactive`，当天已签返回 `done`；未签且账号状态表明需要 Turnstile 时返回 `captcha`，否则调用 `POST /api/user/checkin`。路径固定，404/405 直接报错。

| outcome | 含义 |
| --- | --- |
| `claimed` | 本次签到成功，可带数值奖励 `credit` |
| `done` | 今天已经签到 |
| `inactive` | 站点未开启签到 |
| `captcha` | 需要验证，提示到站点处理 |
| `failed` | 请求失败、业务拒绝或 PoW 求解失败 |

成功奖励兼容 `data.quota_awarded` 和 `data.reward`。New API 的业务错误可能使用 HTTP 200 加 `success: false`，插件同时检查正文。

### Cloudflare、Turnstile 与其他验证码

原版 New API 在签到 POST 上接入 Turnstile；Cloudflare 整页质询位于 CDN 层，可独立配置。需要输入文字、数字或算术答案的验证码属于站点额外实现，当前插件没有通用答题流程。

当前检测逻辑包括 `cf-mitigated: challenge`、CF HTML 标记、`403 + Server: cloudflare` 和包含 Turnstile/captcha 的业务错误。检测结果统一映射为 `captcha`。插件不执行浏览器验证，也不生成 `cf_clearance`。

CF 检测结果可保存为 `checkinBlocked: "cf"`，后续跳过签到状态和提交请求；进入签到钩子前的账号同步仍会运行。Turnstile 的普通预判和业务拒绝不持久标记。重新登录会清空 `checkinBlocked`，并重新读取站点状态。

分类目前有两个边界：`403 + Server: cloudflare` 也可能是直接封禁或应用权限错误；包含 `captcha` 的业务错误会被归为 Turnstile，无法据此认定是文字验证码。登录保存的 Turnstile 状态不会在普通同步中更新，站点设置变化后可通过重新登录刷新。

## 站点适配

通用分组和 token 读取由 [sites/registry.mjs](../src/sites/registry.mjs) 按主机名分派，PoW 签到由 [checkin/service.mjs](../src/checkin/service.mjs) 单独选择。主机名精确匹配；名单外的主机不会因为名称相似而启用适配。

### hyxware.com

[sites/hyxware.mjs](../src/sites/hyxware.mjs) 先读取 token 列表，再用 `GET /api/token/:id` 补齐分组、额度和过期信息。`group` 与 `groups` 数组合并去重，一个 token 按服务的每个分组展开成一条记录。token 认领但站点分组表未列出的组也可加入账号。

详情读取并发上限为 6，默认调度预算为 6 秒；详情缓存 10 分钟，最多 256 项。读不到详情的 token 本轮不参与分组认领。有效且返回掩码的 key 再走通用 reveal 流程。

### agentrouter.org / ps.air-outer.com

[sites/agentrouter.mjs](../src/sites/agentrouter.mjs) 使用 `/api/user/self` 的当前用户组，忽略 token 原来的分组。按列表返回顺序选择第一条可用 token，只读取这一条 key。

登录和同步把账号收敛成当前用户组；用户组改变时可携带已有可用 key，站点能读出当前 key 时使用站点结果。用户信息暂时不可读时保留已有组，不猜默认组。

创建前再次检查当前用户组和 token：已有可用 token 就尝试复用，没有时才创建一条。现有 token 的 key 无法读取时交给手填，token 列表读取失败时不会继续创建。

### runanytime.hxi.me

[checkin/runanytime.mjs](../src/checkin/runanytime.mjs) 实现站点要求的工作量证明：

```text
GET /api/user/pow/challenge?action=checkin
    → challenge_id、prefix、difficulty、expires_at
计算 SHA-256(prefix + nonce)
    → 摘要开头有 difficulty 个零比特
POST /api/user/checkin?pow_challenge=<id>&pow_nonce=<nonce>
```

nonce 是 8 位十六进制字符串，按 ASCII 字符拼接；难度按比特计算。求解默认最多 60 秒，并根据题目有效期调整预算，给提交留出时间。

该站点跳过签到状态预读和 Turnstile 预判，直接获取题目、求解和提交。题目接口返回 404/405 时按普通 POST 提交；站点拒绝 PoW 时重新取题并再提交一次，持续失败就返回失败。名单外站点不会请求 PoW 接口。

## 缓存超时和错误处理

[shared/cache.mjs](../src/shared/cache.mjs) 的通用缓存只保存在内存中，每个缓存默认最多 64 项；hyxware 详情缓存最多 256 项。站点状态按站点复用，账号数据按凭据及 User id 分区，模型与 key 判定按站点、分组和 key 区分。

| 内容 | 有效期 |
| --- | --- |
| 站点状态 | 10 分钟 |
| key 判定 | 5 分钟 |
| pricing、分组模型、账号模型 | 1 分钟 |
| 钱包用户数据 | 30 秒 |
| 登录调查结果 | 1 分钟 |
| 登录尝试记录 / hyxware 详情 | 10 分钟 |

通用 `getOr` 不缓存抛错、null、空数组和空字符串。key 检查与模型发现共享 `/v1/models` 的缓存，减少重复请求。

管理接口单次请求默认超时 8 秒，token 列表和分组模型为 10 秒，pricing 默认 15 秒，包含正文读取。GET 连接失败或超时最多在 HTTP 层重试一次，业务层不再叠加重试；取消及 POST 不自动重试。

所有管理和推理请求使用 [shared/util.mjs](../src/shared/util.mjs) 中固定的 Codex CLI User-Agent；知道 User id 时附加 `New-Api-User`。推理转发沿用宿主传入的请求选项和取消信号。

## 语言与插件选项

[i18n/translate.mjs](../src/i18n/translate.mjs) 提供英文、简体中文、繁体中文、日文和德文，通过英文文案键和 `{name}` 占位符生成提示。插件加载及每次问答、授权、模型读取、用量读取、签到和请求转发时，都会读取 Magpie 配置目录中 `settings.json` 的 `lang`，运行中修改语言无需重启插件。

登录方式通过 `labels`、问题通过 `messages`、选择项通过 `labels` 提供全部翻译。插件选项同时提供 `labels`、`descriptions` 和 `confirms`。这些都是 Magpie 支持的字段，界面按当前语言选择，因此 `system` 模式和界面语言切换也能正确显示这些文案。初始问题只保存原文，提问时才翻译，避免模块加载阶段将问题固定成英文；缓存的登录失败也保存文案键和参数，使用时重新翻译。

用量、签到结果、错误和输入占位符按读取到的语言设置生成。`system` 模式通过 [i18n/locale.mjs](../src/i18n/locale.mjs) 异步查询系统显示语言：Windows 读取 PowerShell 的 UI culture，macOS 读取 AppleLanguages，其他系统读取语言环境变量；查询失败时使用 Intl 的系统语言。系统语言缓存一分钟，未知语言或设置文件读取失败时使用英文。宿主进程与浏览器不在同一台机器，或浏览器通过 URL 单独覆盖语言时，单一字符串仍遵循宿主设置；多语言字段由浏览器选择。

每次操作通过 AsyncLocalStorage 保存语言，内部请求和回调共用同一份语言上下文。操作进行中修改设置时，旧操作保持原语言，下一次操作使用新设置，避免并发账号串用语言。问题返回后才执行的校验回调也保留该问题的语言。缓存的默认错误原因保存文案键和参数，各语言的提示分别生成对应原因。

数字和模型名中的倍率按所选语言格式化，原始额度单位提供翻译；转换后的金额数值和模型 ID 不变。已有用量卡片的动态文案在下一次读取后更新。

已识别的签到状态（已签到、未开启、验证码要求）使用插件翻译，GET 状态接口和 POST 提交接口的业务拒绝共用结果转换，兼容英文、简体及繁体中文返回值。无法识别的站点错误保留原始详情，附加本地化说明。连接失败、HTTP 错误、请求超时和取消也提供本地文案；超时与取消分别识别，取消后不重试。结构化错误没有消息时使用默认译文，不将整个 JSON 显示为错误。

[index.mjs](../index.mjs) 只声明 `auto-create-keys`，默认关闭。协议默认值按模型名前缀选择，旧的三个协议选项已移除，宿主中保存的旧值不再读取。相关钩子每次读取自动创建选项的当前值；含义见 [README](../README.md#插件选项)。

## 源码和接口索引

[index.mjs](../index.mjs) 是插件入口，负责选项声明、宿主钩子和账号写回。业务模块按功能放在 `src` 的九个目录中，目录内的模块通过具体文件路径导入。

| 目录 | 模块 | 职责 |
| --- | --- | --- |
| `src/api/` | [transport.mjs](../src/api/transport.mjs)、[version.mjs](../src/api/version.mjs)、[account.mjs](../src/api/account.mjs)、[tokens.mjs](../src/api/tokens.mjs)、[models.mjs](../src/api/models.mjs)、[checkin.mjs](../src/api/checkin.mjs) | 封装 HTTP 请求、响应解析、超时、取消、重试和验证错误，按版本选择具体接口。 |
| `src/auth/` | [signin.mjs](../src/auth/signin.mjs)、[survey.mjs](../src/auth/survey.mjs)、[session.mjs](../src/auth/session.mjs) | 收集登录信息、读取站点快照，记录问答期间的 token 创建结果。 |
| `src/account/` | [state.mjs](../src/account/state.mjs)、[keys.mjs](../src/account/keys.mjs)、[sync.mjs](../src/account/sync.mjs) | 读取已保存账号，选择、读取、创建和检查分组 key，同步账号分组状态。 |
| `src/provider/` | [models.mjs](../src/provider/models.mjs)、[protocols.mjs](../src/provider/protocols.mjs)、[fetch.mjs](../src/provider/fetch.mjs) | 发现模型、生成模型 ID、选择协议和 SDK，改写推理请求的站点地址、认证头和模型名。 |
| `src/checkin/` | [service.mjs](../src/checkin/service.mjs)、[runanytime.mjs](../src/checkin/runanytime.mjs) | 执行签到、处理验证要求和签到结果，计算 RunAnyTime 的 PoW 答案。 |
| `src/usage/` | [wallet.mjs](../src/usage/wallet.mjs)、[quota.mjs](../src/usage/quota.mjs) | 读取用量、生成钱包卡片，按站点设置换算和格式化额度。 |
| `src/sites/` | [registry.mjs](../src/sites/registry.mjs)、[info.mjs](../src/sites/info.mjs)、[hyxware.mjs](../src/sites/hyxware.mjs)、[agentrouter.mjs](../src/sites/agentrouter.mjs) | 按主机选择站点适配器，处理分组和 token 差异，缓存站点设置及定价。 |
| `src/i18n/` | [translate.mjs](../src/i18n/translate.mjs)、[locale.mjs](../src/i18n/locale.mjs) | 保存翻译文案、选择操作语言，异步读取和缓存系统显示语言。 |
| `src/shared/` | [cache.mjs](../src/shared/cache.mjs)、[async.mjs](../src/shared/async.mjs)、[util.mjs](../src/shared/util.mjs) | 提供各功能共用的缓存、并发控制、时间预算、URL 处理和凭据脱敏工具。 |

`api` 中的模块负责发送具体接口请求；登录、账号同步、模型发现和签到等流程由对应功能目录组织。站点分组及 token 的特殊规则放在 `sites`，仅影响签到的 RunAnyTime PoW 放在 `checkin`。开发脚本和回归测试分别位于 `scripts/` 和 `test/`。

[shared/cache.mjs](../src/shared/cache.mjs) 会合并同一缓存项的进行中读取，失效前启动的旧请求不会重新写回缓存。站点设置跨账号复用；定价、账号模型列表、用量和 token 详情按凭据与用户 ID 分区。缓存键和登录会话标识使用 SHA-256，字段采用结构化编码，避免分隔符碰撞及保留原始凭据。

| 接口 | 使用场景 |
| --- | --- |
| `GET /api/status` | 显示配置、版本、签到和 Turnstile 开关 |
| `GET /api/user/self` | 用户身份、用户组、钱包 |
| `GET /api/user/self/groups` | 通用可选分组读取 |
| `GET /api/user/groups` | 分组读取的后备路径 |
| `GET /api/pricing` | 模型端点、倍率和价格原始信息 |
| `GET /api/token/` | token 列表；每页 100 条，最多 10 页 |
| `POST /api/token/batch/keys`、`POST /api/token/:id/key` | 按版本选择的完整 key 读取 |
| `GET /api/token/:id/key` | 版本不明的定制站点兼容，原版没有此接口 |
| `POST /api/token/` | 创建推理 token |
| `GET /api/token/:id` | hyxware token 详情 |
| `GET /v1/models` | 分组模型发现与 key 检查 |
| `GET /api/user/models` | 账号模型列表，可带 group 参数 |
| `GET/POST /api/user/checkin` | 签到状态和提交 |
| `GET /api/user/pow/challenge?action=checkin` | runanytime 的 PoW 题目 |

## 开发与验证

### 本地检查

CI 使用 Node.js 20，开发脚本没有第三方依赖。在插件目录执行：

```sh
npm test
npm run check
npm run scan
```

测试使用 Node 内置 test runner 和本地模拟站点，覆盖登录提问、key reveal、创建、同步、模型协议、请求改写、账号区分、钱包换算、签到、验证错误和站点适配。`npm run check` 检查插件导出与钩子形状；`npm run scan` 扫描源码和文档中的凭据模式，并在存在本地 `.env` 时比对其中的站点及凭据值。

### 真实站点联调

复制 [.env.example](../.env.example) 为 `.env`，填入站点和管理访问令牌后执行：

```powershell
Copy-Item .env.example .env
# 编辑 .env 后运行
npm run live
```

| 环境变量 | 用途 |
| --- | --- |
| `NEWAPI_BASE` | 站点地址，必填 |
| `NEWAPI_TOKEN` | 管理访问令牌，必填 |
| `NEWAPI_UID` | 可选用户 ID |
| `NEWAPI_DIR` | 联调配置目录，默认 `./.live` |
| `NEWAPI_PRESS_CHECKIN` | 值为 `1` 时提交签到；否则只读签到状态 |

脚本依次登录、列模型、读用量、读签到，并通过 loader 发送一次真实 Chat Completions 请求，因此可能产生费用。它优先选 `deepseek-v4.1-flash`，没有时选列表第一项；这个请求只能验证 Chat 路径，不是全部协议的联调。脚本的账号写回是空实现，结果主要保存在本次进程中，不能代替 Magpie 内的持久化验证。

`.env`、`.live/` 和 `plugin-auth.json` 已被 Git 忽略。正常插件运行不读取 `.env`，它只供联调脚本使用。示例和测试应使用假站点及假凭据。

## 当前限制

- 每组只有一条 key。自动创建不能解决站点不允许读取 key 的问题；通用创建流程也没有保证所有魔改站点都能避免重复 token。
- 模型名带站点自定义前缀时，默认协议规则可能无法匹配。手动切换选项受上游面板限制，不能保证四种协议都可选；实际接口是否可用也取决于站点实现。
- 模型能力和费用元数据可能只是占位值，不能据此判断上下文上限、视觉能力或实际价格。
- 通用同步没有自动替换已拒绝 key，也没有为 `tried` 的组无限重试创建；需要时重新登录补 key。
- CF/Turnstile 检测是启发式分类，`captcha` 不等于文字验证码。持久 CF 签到标记需要重新登录清除；Turnstile 状态也可能需要重新登录刷新。
- token 列表最多读取 1000 条；缓存及同步节流保存在进程内，部分公开信息按站点共享。
- 站点适配仅覆盖上述主机。新分支改变接口、权限或验证码流程时，需要对应适配和测试。
