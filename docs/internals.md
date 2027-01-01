# 实现细节（给要改这份代码的人）

> 这是插件 README 的技术附录。**装机用户看 [README](../README.md) 就够了。**
>
> 这里放的是：协议事实、为什么这么上报、怎么验证、哪些地方故意不做。
> 每条都尽量带「实测判据」—— 不是推测。
>
> 独立分支的非官方插件，与华为云 / OfficeAce / CodeArts 没有隶属或合作关系。

OfficeAce（华为云 AgentArts / MaaS）做成 magpie 供应商插件：华为云 OAuth（PKCE + DPoP）
登录、实时模型目录与消费倍率、订阅积分分桶、每日签到，以及 Bearer → Basic 的请求接管。

```
github:MYCF711/magpie-officeace (OfficeAce 0.1.7)  on
  officeace (OfficeAce, 7 models)  signed in as <账号>
```

---

## 对话转发做什么

OfficeAce 的 `/v2` 端点要 `Authorization: Basic base64(appKey:appSecret)`，
而 magpie 底下的 AI SDK 只会发 `Bearer` ——

插件把 `Bearer` 改写成 `Basic`，把 `officeace/<id>` 还原成厂商 id；成功响应里的
`model` 统一回显为请求的公开模型 id（JSON / SSE，缺 `content-type` 时按内容嗅探
SSE/JSON，纯文本原样透传且不追加 `[DONE]`）。**上游本来就是 OpenAI 协议，
没有协议转换。**

---

## 九项清单（一项不缺）

| # | 钩子 | 干什么 |
|---|---|---|
| ① | `config(cfg)` | 声明 provider + 静态模型表（未登录时也必须有内容，否则 magpie 显示 `0 models`）|
| ② | `auth.methods[].authorize()` | 华为云 OAuth（PKCE + DPoP）；**两个入口**共用同一条流程 —— 主入口先复用凭据，第二入口「添加其他华为云账号」开一次性隔离窗口 |
| ③ | `auth.refresh(auth, provider)` | STS 续期，带并发去重闸 |
| ④ | `auth.loader(getAuth, provider)` | 请求接管（Bearer → Basic）|
| ⑤ | `auth.usage(getAuth, provider)` | 订阅积分分桶 |
| ⑥ | `auth.checkin(getAuth, provider)` | 每日签到（**开关与按钮由宿主提供**；插件只做一次领取，不写定时器）|
| ⑦ | `provider.models(provider, {auth})` | 每账号目录（无倍率/零交集回退当前账号原目录，剔除不可用；原目录也空才回退静态表）|
| ⑧ | `"chat.headers"(input, output)` | 会话保持 |
| ⑨ | `accountId` / `uid` / `icon` / `maxConcurrency` | 卡片显示名（手机号，IAM 读一次，打码 `138****8000`）/ 身份（华为云 domain id）/ 图标 / 并发 3。取不到手机号才回落到 domain id |

---

## 登录

浏览器完成华为云登录，**没有密码输入框** —— 插件只负责轮询结果。

```
1. POST {CLAW}/v1/claw/auth/state                云端登记 state
2. 打开 auth.huaweicloud.com（PKCE + DPoP）      用户在页面里登录
3. 轮询 GET {CLAW}/v1/claw/auth/code?state=…      拿授权码
4. POST sts.cn-north-4/v1/oauth2/tokens           换 STS 凭据
5. GET {CLAW}/v1/claw/client-permission-validate  拿 MaaS 的 appKey/appSecret
```

⚠ `authorize()` **必须立刻返回**，不能在里面等用户完成登录 —— 真正等的是 `callback()`。
死等会让双方互等（magpie 要拿到 url 才会去开浏览器）。

### 两个登录入口（`auth.methods`）

`auth.methods` 是两条，但**共用同一条 OAuth 流程** `startOAuthAuthorization`：

| 入口 | `authorize` | 复用凭据？ | 窗口 |
|---|---|---|---|
| `华为云账号`（主入口） | `probeClientLogin` → 已保存凭据 → MaaS 探测；都不行才 `startOAuthAuthorization()` | 是 | 宿主系统浏览器 / 受控控制台窗口 |
| `添加其他华为云账号`（第二入口） | `() => startOAuthAuthorization({ isolated: true })`，**直接**走 OAuth | 否（跳过 `probeClientLogin` / `probeMaasAccess`） | 插件自己开的一次性隔离 Chromium |

第二入口的隔离实现是 `src/isolated-login.mjs` 的 `launchIsolatedLogin`：

- `mkdtemp(join(os.tmpdir(), "officeace-isolated-login-"))` —— 每次点击一份全新 `--user-data-dir`；
- 参数只有 `--user-data-dir=…` + 四个干净启动开关（`--no-first-run` / `--no-default-browser-check` / `--disable-extensions` / `--disable-background-networking`），**不开** `--remote-debugging-port`、**不指定** `--profile-directory`；
- 只等 `spawn`（毫秒级），**不等用户登录** —— 等用户是 `callback`；
- 返回 `{url, opened: true, method: "auto", instructions, callback}`：`opened: true` 告诉 magpie「窗口已经由插件打开」，不要再开系统浏览器；
- `callback` 的 `finally` 里 `await close()`：`SIGTERM` → 有界等待 3s → 补 `SIGKILL`，然后删本次临时目录；`close` 幂等，只杀自己 spawn 的 child，绝不按进程名 / 端口批量清理；
- 启动失败（没浏览器 / spawn 抛错 / ENOENT / 5s 超时 / 取消）一律返回 `ok:false` 的**同形句柄**，`callback` 直接 `{type:"failed"}`，**不回退**日常浏览器；同时 `beginLogin.close()` 取消授权码轮询，不留 10 分钟后台循环；
- `isDailyProfilePath()` 兜底：临时目录如果指向日常 Chrome / Edge / Brave / Vivaldi / 360 / QQ 的 `User Data`、`~/.config/google-chrome`、macOS `Application Support/...`，或 officeace 自己的持久控制台 profile（`~/.cache/magpie/officeace-huawei-<account>/profile`，可用 `MAGPIE_CACHE_DIR` 覆盖），**拒绝启动且绝不删除**那个目录；
- 启动/关闭所 await 的定时器必须 **ref**：Linux 在没有其它活动句柄时，`unref` 会让事件循环提前结束（CI 曾因此 `cancelledByParent`）；settle/close 一定清掉，最终 `_internal.activeTimers()` 归零，不留常驻定时器。

与 `src/console-browser.mjs` 的分工（别混）：console-browser 是登录**之后**打开 MaaS 控制台，用**持久** profile + `--remote-debugging-port` + CDP 抓 Cookie；本模块是登录**之前**打开 OAuth 授权页，用**一次性** profile、不开调试端口。两者唯一共用 `findBrowser`。

测试：`tests/isolated-login.test.mjs`（18 条，假 spawn / 假 fs / 假 browser + 独立 Node 空事件循环回归）、`tests/add-account.test.mjs`
（3 条：第二入口跳过复用、隔离失败并取消轮询、OAuth 结束后关闭窗口）与 `tests/login-cancel.test.mjs`。

### 凭据存在哪

`~/.config/magpie/plugin-auth.json` 的 `officeace` 键（第二个账号起为 `officeace#xxxxxx`）。

记录里 `access` 字段是一份 **JSON 字符串**，含：

| 字段 | 是什么 |
|---|---|
| `access` / `secret` / `securityToken` | STS 三元组（V11 签名用）|
| `modelAppKey` / `modelAppSecret` | MaaS 的 Basic 凭据 |
| `dpopPrivateJwk` | DPoP 私钥 —— **续期要用同一把钥匙，不能丢** |
| `maasBaseUrl` | 推理域，可能为空（→ 回退官方直连）|
| `refreshToken` | 华为云 STS refresh |

⚠ 这个形状是**前版插件留下的**，保持不变 ⇒ 老用户登录态直接复用，不用重新登录。
**改形状 = 让所有人的登录态失效。**

⚠ `maasBaseUrl` 可能是**不带协议的裸域名**，直接拼路径会 `Failed to parse URL`，
必须补 `https://`；也可能是空串（实测当前凭据就是空的）→ 回退
`https://api.modelarts-maas.com`。

token 到期前 **10 分钟**（`EXPIRY_LEAD_MS`）自动续期。

续期错误分级（`src/login.mjs` 的 `isDeadRefreshToken()`）：只有服务端明确 `STS5.1806` / `invalid refresh token` / `refresh code has expired` / `refresh token has been used` / `invalid_grant` 才抛 `signIn: "expired"`（账号标记为需要重新登录）；网络错误、超时、5xx、`STS5.1804` 的 DPoP proof 过期、响应异常都保留登录态，由宿主按退避稍后重试。`index.mjs` 的 `auth.refresh` 不再用 catch-all 覆盖错误类型。

对话侧 `APIG.1009` 是模型网关的 Basic AppKey/AppSecret 被拒，与 OAuth/STS 登录态无关：`chatFetch` 不触发 `renew()`（避免白耗一次性 refresh token），错误响应带 `x-magpie-sign-in: kept`，避免宿主把续期后的 401 误标成登录失效；普通 401 仍续期一次重试。

---

## 三个域，不能混

| 域 | 用途 |
|---|---|
| `agentarts.cn-southwest-2.myhuaweicloud.com` | 登录 / auth / 权限校验 |
| `sts.cn-north-4.myhuaweicloud.com` | STS token 交换 |
| `api.modelarts-maas.com` | 推理域（模型目录 + 对话）|
| `officeace.cn-southwest-2.huaweicloud-agentarts.com` | 订阅面（额度 + 签到 + 倍率）|

⚠ **真机教训**：额度与签到挂在**订阅面**，不是 CLAW 域。打 CLAW 域回
`404 APIGW.0101 API 不存在` —— 签名是对的（签名错是 `401`），纯粹主机不对。

---

## 出站 UA：只有一条，两个 provider 共用

**为什么必须显式给**：链路是 DSH → magpie → 插件 host → 上游。magpie 给插件宿主的 UA
固定是 `magpie/<version>`；插件不覆盖就原样透传，而上游网关按 `<产品名>/<版本>` 形态
识别「第三方客户端」，命中即回

```
403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}
```

codearts 的 snap-access 网关（`snap-access.cn-north-4.myhuaweicloud.com`）就是这套
腾讯式错误码；officeace 的 CLAW / 订阅面 / MaaS 三域同属一套边缘网关，同样按这个判。

**取值**：`src/constants.mjs` 的 `UA`（完整 Chrome UA）。证据等级说明：

| 候选 | 有没有证据 | 结论 |
|---|---|---|
| 仓库里抓到的官方客户端 UA | **没有**。docs / 测试夹具 / 常量里都没有 UA 形态 | 用不了 |
| 华为云 SDK 名当 token（`SDK-HMAC-SHA256` 之类） | 那是**签名算法名**，不是客户端 UA | 不适用 |
| 完整 Chrome UA | 官方网页控制台（OfficeAce / CodeArts 控制台）就是网页客户端，规则里「官方是网页就用完整 Chrome UA」 | **采用**（等级 B：形态推理 + 真机 200） |

**签名与 UA 的关系（改这块前必看）**：UA **不参与签名**。
`signHuaweiRequest` / `signRequestHuawei` 只签它们自己那几项
（`host;x-sdk-date;…`），`signV11Request` 只签 `x-subscription-type` /
`x-sdk-date` / `x-security-token` / `host`（+`content-type` / `x-project-id`）。
UA 一律在签名算完之后 `set` 进去 —— 这样 `SignedHeaders` 与线上已跑通的形态逐字节一致，
只是多带一个不参与校验的头。判据：`node --test tests/ua.test.mjs`
（断言 `SignedHeaders` 里没有 `user-agent`）。

**出站点清单（全部引用同一条常量）**：

| 文件 | 位置 | 用途 |
|---|---|---|
| `src/crypto.mjs` | `signHuaweiRequest` 返回值 | CLAW 权限校验 / 组织 / 订阅（maas.mjs、login.mjs 都吃它）|
| `src/crypto.mjs` | `signV11Request` 的 fetch | 额度 / 签到 / 倍率 |
| `src/login.mjs` | `registerState` / `pollCode` / `exchangeToken` / `doRefresh` | OAuth 与 STS 换 token |
| `src/api.mjs` | `fetchCatalog` | MaaS 模型目录 |
| `src/chat.mjs` | `chatFetch` | MaaS 对话（真正跑模型那条）|
| `src/codearts/index.mjs` | `signFor`（唯一签名出口）| snap-access / opengw / queue 轮询 |

`src/console-browser.mjs` 里打 `127.0.0.1` 的 CDP（`/json/list` 与 WebSocket）是本机
浏览器，不出网，不需要 UA。

---

## 模型：26 / 9 / 7（2026-10-26）；28 / 12 / 8（2026-12-24 实发）；28 / 12 / 8（2026-12-27 实发，含 1 个无倍率例外）

三个数字，别混：

| 来源 | 含义 | 实测（2026-10-26） | 实测（2026-12-24） |
|---|---|---|---|
| `GET {maas}/v2/models` | **注册表** —— 连测试版和没开通的一起列 | 26 条（2 条 disabled） | 28 条（2 条 disabled） |
| `GET {SUB}/v1/model-token-rates` | **计费清单** —— 真会扣积分的 | 9 条 | 12 条 |
| magpie 实际显示 | 交集，再剔掉已知调不通的；2026-12-27 起外加无倍率例外 `glm-5.4` | **7 条** | **7 条**交集（`kimi-k3.1-pro-highspeed`、`kimi-k3`、`glm-5.2`、`glm-5.3`、`deepseek-v4.1-flash-1017`、`openpangu-2.1-pro`、`glm-5.3-flash`）；2026-12-27 加 `glm-5.4`（实发 200、计费清单未收录）→ **8 条**（其中 `kimi-k3.1-pro-highspeed` 是上游 raw id，公开 id 按现场指纹为 `kimi-k3.1-pro`） |

⚠ 直接拿注册表会给出 26/28 个，其中 19/20 个选不了 —— **比少给更糟**：
失败发生在对话时，而不是在选择时。OfficeAce 桌面端自己也只显示计费清单里的。

倍率表里另有 2 个 id（`glm-5`、`deepseek-v3.2`）不在注册表里，故不进交集（2026-12-27 实发均 404 `ModelArts.81009`）。
2026-12-24 实测的交集里 `deepseek-v4-flash-0731` 与 `glm-5.1` 已调不通（401/404），`UNAVAILABLE_IDS` 会拦掉。
2026-12-27：`glm-5.4` / `GLM-5.4` 实发 200（12-16 时还是 403 `ModelArts.81004`），但计费清单还没收录 —— 走 `VERIFIED_NO_RATE_IDS` 例外列出、不写倍率；`deepseek-v4.1-flash-0930` 也 200 但回显旧裸 id `deepseek-v4.1-flash`（1017 系旧别名），仍不进列表。

### 能力字段：只写有真实来源的值

上游目录**通常只有 id 和 name，没有能力元数据**（`src/api.mjs` 的注释）。
OfficeAce 的 8 个已知模型（2026-12-27 实发可用）在 `src/constants.mjs` 的 `FALLBACK_MODELS` 里带公开上下文规格
（与 magpie 模型库同源）：`deepseek-v4.1-flash-1017` / `kimi-k3` / `kimi-k3.1-pro-highspeed` 1,048,576（归一为 1,000,000），
`openpangu-2.1-pro` 524,288（带 `524K` tag），其余 1,000,000；`deepseek-v4.1-flash-1214` 的规格在 `LIVE_ONLY_MODEL_SPECS`（1,048,576 归一为 1,000,000，账号目录启用时用）；目录条目带真实 `context_length` / `max_input_tokens` / `max_tokens` 时以目录为准。
2026-12-24 实发核对把 `glm-5.1`（404 `ModelArts.81009`）与 `deepseek-v4-flash-0731`（401 `ModelArts.81003`）移出静态表并列入 `UNAVAILABLE_IDS`。
2026-12-27 补 `kimi-k3.1-pro-highspeed`（此前没写上下文，被宿主模型库补成 1,048,576 导致前端显示 1.0M）与 `openpangu-2.1-pro`（显示名从小写原始 id 规整为 `OpenPangu-2.1-Pro`），并加入 `glm-5.4`（目录两行 `glm-5.4` / `GLM-5.4` 都 200，公开 id 统一 `glm-5.4`）。
2026-12-27 现场改名：模型实验室 1.1.5 指纹（run `aa37b105-5c75-461d-8b39-2af143209c9e`，3/3 样本有效，scored）判 `kimi-k3.1-pro` 52.2%（第二名 `swe-2.1` 34.3%；12-23 的旧指纹 `swe-2.1` 79% 不再作为依据）→ 公开 id `kimi-k3.1-pro`、显示名 `Kimi K3.1 Pro`、`api.id` 保留上游 raw id `kimi-k3.1-pro-highspeed`，旧 id 继续可请求、回显归一 `kimi-k3.1-pro`。`kimi-k3.2-flash` 上游注册表没有（404 `ModelArts.81009`）→ 不进表（r16 钉入撤回）。
`src/model-limits.mjs` 统一归一后写 `limit`：>= 1,000,000 写 1,000,000，< 1,000,000 保留真实值并带 K tag；
未知模型不写 limit/tag；输出上限不写，不猜 128K。版本对齐（红线五件套）：公开 id `deepseek-v4.1-flash-1017`
带真实日期版本（2026-12-15 模型实验室指纹判定 1017，概率 87.9%）；`api.id` 直接是上游真 id `deepseek-v4.1-flash-1017`
（旧裸 id `deepseek-v4.1-flash` 上游回 429 `ModelArts.81101`，只作请求别名，转发前映射到 1017）；2xx JSON/SSE 的 `model` 归一到请求公开 id；
显示名不带厂商前缀，`PUBLIC_MODEL_IDS` 覆盖全部 9 个公开 id 的显示名（`DeepSeek V4.1 Flash 1017`、`Kimi K3.1 Pro`、`Kimi K3`、`GLM-5.4`、`GLM-5.2`、`GLM-5.3`、`GLM-5.3-Flash`、`OpenPangu-2.1-Pro`、`DeepSeek V4.1 Flash 1214`）。映射表在
`src/constants.mjs` 的 `PUBLIC_MODEL_IDS` / `API_MODEL_IDS`，函数在 `src/models.mjs` 的 `publicModelIdOf` /
`apiModelIdOf`。工具调用与推理链是实测支撑的声明，仍按 `toolcall: true` / `reasoning: true` 写。

### 输入模态与思考档（2026-12-18 r10）

OfficeAce 每个模型条目同时写顶层 `tool_call` / `toolcall` / `attachment` / `reasoning` / `modalities` 与
`capabilities.{temperature,reasoning,attachment,toolcall,efforts,input,output,interleaved}`；有档位的模型才写
`variants.<level> = { reasoningEffort: level }`，没有档位不写空 `variants`（避免宿主落客户端默认档位）。
`reasoningLevelsOf` / `variantsOfEfforts` 在 `src/model-limits.mjs`，只接受宿主词表
`none|min|minimal|low|medium|high|xhigh|max|fast|priority`。

| 模型 | 输入 | 思考档 | 依据 |
|---|---|---|---|
| `glm-5.3-flash` | 文本、图片 | `low` / `high` / `max`（不可关） | 智谱 GLM-5.3-Flash 官方文档（OfficeAce 网关未逐项实测） |
| `deepseek-v4.1-flash-1017` | 文本、图片 | `none` / `low` / `high` / `max`（默认 `high`） | 华为云 MaaS 模型列表 + OpenAI 兼容接口（2026-12-15） |
| `glm-5.2` | 文本 | `none` / `high` / `max`（默认 `max`） | 华为云 MaaS 接口文档；`low`/`medium`→`high`、`xhigh`→`max`，不重复列别名 |
| `glm-5.3` | 文本 | `low` / `high` / `max`（不可关） | 华为云 MaaS 接口文档 |
| `kimi-k3` | 文本、图片 | `low` / `high` / `max`（不可关） | 月之暗面 Kimi K3 官方参数（OfficeAce 网关未逐项实测） |
| `kimi-k3.1-pro`（raw `kimi-k3.1-pro-highspeed`） | 文本 | 未声明（不编档位） | 2026-12-27 实发 200（非流式+流式）；模型实验室 1.1.5 现场指纹判 `kimi-k3.1-pro`（52.2%，scored）；没有官方档位证据 |
| `openpangu-2.1-pro` | 文本 | 未声明（不编档位） | 2026-12-27 实发 200（非流式+流式）；华为云 MaaS 模型列表（2026-12-23）写深度思考（可开关），没给 API 档位值 |
| `glm-5.4` | 文本、图片 | 未声明（不编档位） | 2026-12-27 实发 200（非流式+流式）；华为云 MaaS 模型列表（2026-12-23）写图像理解、深度思考（不可关闭），没给 API 档位值 |
| `deepseek-v4.1-flash-1214` | 文本、图片 | `none` / `low` / `high` / `max`（默认 `high`） | 华为云 MaaS 模型列表 + OpenAI 兼容接口（2026-12-23，同 1017）；账号目录启用时列出（`LIVE_ONLY_MODEL_SPECS` + `CATALOG_ENABLED_NO_RATE_IDS`），本账号 `status=disabled` 列不出 |

`src/models.mjs` 的 `officeAceModelCapabilitiesOf` 按 raw id 查 `FALLBACK_MODELS`（已知但不在静态表的 `deepseek-v4.1-flash-1214` 查 `LIVE_ONLY_MODEL_SPECS`），live/static 共用。
`src/chat.mjs` 的 `stripPrefix` 把请求体 `reasoning_effort` / `reasoningEffort` / `reasoning.effort` 与
`X-Magpie-Effort` / `X-Magpie-Reasoning-Effort` 头统一成顶层 `reasoning_effort`；已知无档位模型清掉该字段；
未知模型原样透传。官方规格未在 OfficeAce 网关逐个请求验证，错误或拒绝按现有脱敏链路返回。

CodeArts 全部非 `-vl` 模型按纯文本声明（`attachment:false`、`modalities.input:["text"]`）；实测非视觉模型带图返回
`InferHub.001001020.406 "The request model is not multimodal"`，`-vl` 不列出。思考档在登录后由
`POST {SNAP_HOST}/v1/model/thinking-variants`（`Agent-Type: PromptCenter`、`X-Language: zh-cn`，签名请求体
`{"model_names":[...]}`）返回的 `variants.<id>.strengths` 动态读取；只保留宿主词表内档位写入 `capabilities.efforts`
与 `variants`；接口失败或空列表不伪造档位。第三方公开记录（2026-11-25）显示不同账号返回集合不同（有的只给
`GLM-5.2` 的 `high`/`max`，有的给 `deepseek-v4.1-flash*` / `glm-5.3*` / `kimi-k3*` 的 `low`/`high`/`max`），所以不写死。
`glm-5.3` 系列插件固定 `thinking:{type:"disabled"}`（避免工具调用空转），不暴露档位，并在 `prepareChatBody` 清掉
`reasoning_effort`。CodeArts loader 同样把 `X-Magpie-Effort` 归一为 `reasoning_effort`；上游 400 点名该字段时去掉后
重试一次。静态目录（未登录）只声明 `reasoning` 布尔值，不写 `variants`。

上下文与 tag 规则（与 magpie 前端 `app.js` 对齐）：

- 真实上下文 >= 1,000,000：`limit.context = 1,000,000`，前端 `ctxShort` 显示 `1M`（不写
  1,048,576，否则会显示成 `1.0M`）；不保留上下文 tag。
- 0 < 真实上下文 < 1,000,000：保留真实 `limit.context`，写模型 tag
  `Math.round(context/1000)+"K"`（如 `203K`、`259K`）；前端只给 >= 1e6 画上下文徽章，
  这里用 tag 补显示。
- 已有其它 tag：合并为 `203K · 原tag`（或紧凑 `203K·原tag`），总长 <= 16 字；放不下才截断
  原 tag 并保留上下文 K 值。CodeArts `modelOf` 会合并 live 与 base 两边的 tag 并去掉其中的
  上下文 K/M 标记，不会用 live tag 覆盖 base tag。
- 没有真实上下文：不写 `limit.context`，不猜；旧的上下文 tag 在重算时移除。

### 实测调不通的注册表占位 id

判据是 `POST /v2/chat/completions` 的**状态码**，不是「名字看着像测试版」：

| id | 注册表 | 计费清单 | chat 实测 |
|---|---|---|---|
| `deepseek-v4.1-flash-1017` | ✅ | ✅ | **200**（2026-12-24 实发；上游真 id，正常计费） |
| `deepseek-v4.1-flash-bnt` | ✅ | ❌ | **404 `ModelArts.81009`** |
| `deepseek-v4-pro` | ✅ | ❌ | **404 `ModelArts.81009`** |
| `deepseek-v4-flash-0731` | ✅ | ✅ | **401 `ModelArts.81003`**（模型不存在或账号无权） |
| `glm-5.1` | ❌ | ✅ | **404 `ModelArts.81009`** |
| `glm-5.2-router` / `glm-5.3-router` / `glm-5.2-a3` / `glm-5.2-harmony` | ✅ | ❌ | 404 `ModelArts.81009` |
| `kimi-k3-test-1009` / `kimi-k3.1-pro` / `kimi-k3-1019` | ✅ | ❌ | 404 `ModelArts.81009` |
| `qwen3-32b` / `deepseek-v4.1-flash-qianfan` / `deepseek-v4.1-flash-1017-host` / `deepseek-v4-flash` / `glm-5.3-test` | ✅ | ❌ | 404 `ModelArts.81009` |
| `deepseek-v4.1-flash-0930` | ✅ | ❌ | 200，但回显 `model="deepseek-v4.1-flash"`（别名）|
| `glm-5.4` / `GLM-5.4` | ✅ | ❌ | **200**（2026-12-27 实发；走 `VERIFIED_NO_RATE_IDS` 例外列出，不写倍率） |
| `deepseek-v4.1-flash-1214` | ✅（disabled） | ❌ | **403 `ModelArts.81004`**（模型服务未开通） |
| `glm.5.2-arkts-spark` | ✅（disabled） | ❌ | **403 `ModelArts.81004`**（模型服务未开通） |

名单见 `src/models.mjs` 的 `UNAVAILABLE_IDS`，**任何情况下都不列出**（2026-12-24 逐个实发核对）。2026-12-27 复测结果一致；
另测 `kimi-k3.2-flash`（及 `kimi-k3.2` / `kimi-k3.2-pro` / `kimi-k3.1-flash` / `kimi-k3-flash`）：不在注册表，404 `ModelArts.81009` → 不进表（r16 的 `PINNED_MODEL_IDS` 钉入已在 r17 撤回）。
`deepseek-v4.1-flash-1214` 在注册表里但 `status=disabled`，调用回 403 81004「模型服务未开通」（`isExplicitlyDisabledModel` 已先把它过滤掉）。
公开资料对照（2026-12-27）：华为云 MaaS 模型列表与发布公告（2026-12-23）已收录 `deepseek-v4.1-flash-1214`（西南-贵阳一，预置服务，1M/384K/深度思考可开关/图像理解），规格写进 `LIVE_ONLY_MODEL_SPECS`，账号目录启用即列出（`CATALOG_ENABLED_NO_RATE_IDS`，免倍率白名单，不按本账号未开通一刀切）；华为云官方文档没有 `kimi-k3.2-flash`（月之暗面 Kimi 的模型，只在 Kimi 官方与第三方聚合平台出现），上游没有就不列（2026-12-27 实发 404 `ModelArts.81009`）。

⚠ 旧裸 id `deepseek-v4.1-flash` 2026-12-24 实发一律回 429 `ModelArts.81101`（`The rate limit 1 per minute has been exceeded`），
上游真 id `deepseek-v4.1-flash-1017` 才正常 200（plain/流式/带 tools/思考档连发均 200）。旧注释「1017 必 404」是 12-15 的探测结论，已过时；
插件请求侧用 `API_MODEL_IDS` 把旧裸 id 映射到 1017。
⚠ 换官方直连 `api.modelarts-maas.com` 也救不了：那台要 AK/SK 签名，
Basic 凭据回 `400 ModelArts.81002`。

### 倍率缓存的失败语义（真实缺陷，2026-10-26）

`fetchTokenRates` 失败时**返回上一份成功缓存，而不是空表**：

> 空表在下游会被当成「没有任何模型有倍率」⇒ 白名单失效 ⇒ 注册表 26 条
> （含 3 个必 404 的占位 id）全部吐给用户。
> 实测复现：`liveModels(rows, base, new Map())` → 26 条，其中 4 条调不通。

⇒ 语义约定：返回**非空**表 = 拿到了权威清单；返回**空**表 = 从来没拿到过。
失败也不清空该账号的缓存，且重置计时（20 分钟内不重复打失败的上游）。

缓存按账号分区：key 由账号身份（`accountId` / `refreshToken` / `modelAppKey`）与推理域组成。
A 账号的计费清单、`keepStale` 旧表都不会被 B 账号复用；失败且没有旧表时返回空表，
由调用方回退当前账号原目录（仍剔除已知必 404 的 id）。

其它实测形状：

- 上游 `model_name` 带**尾部换行**（`"kimi-k3\n"`），必须 `trim`
- 响应是 snake_case（`model_name` / `cost_coefficient`），兼容 camelCase
- 倍率写进 `model.rate`，不再拼进显示名；静态无倍率时不猜倍率
- 无倍率表 / 零交集：回退当前账号原目录（`liveModels(rows, base, null)`），不退回静态表

### 聊天参数：/api/v1 的生成前三族校验（2026-11-13 实测）

`/api/v1/chat/completions` 在**开始生成之前**做参数校验，违规一律回同一个泛化错误
（约 0.15–0.65 s，body 可以只有 ~130 B、无 tools、无 system）：

```
400 InferHub.001001005.400  The request param is invalid, Please check it
```

三族参数各自独立触发（同一账号、同一 STS 签名、逐项只叠加一个变量）：

| 参数族 | 放行 | 违规 → 400 |
|---|---|---|
| `max_tokens` | ≤ **32000** | 32001、32768、65536、131072 …（deepseek-v4.1-flash / kimi-k3.1-pro / glm-5.3 / openpangu-2.0-pro 四个模型同一条线） |
| `seed` | `0` / `1` | `2`…`2048`、`-1`、`2^31-1`、`"42"`、`42.0`、`true` / `false`（29/29 次 400） |
| `stop` | 单个字符串 | 数组（`["\n"]`、`["x"]`、`["x","y"]`、甚至 `[]`，11/11 次 400） |

两条容易踩的补充：

- **实际致命的是宿主写入的 `max_tokens`，不要把两个键混为一谈**：本机当前 `deepseek-v4.1-flash`
  配对复测为 `max_tokens=32000` → 200、`32001/65536` → 400；但
  `max_completion_tokens=32001/65536` → 200，`128000` 经插件夹取后也为 200。
  真实归档里 DSH 原本只写 `max_completion_tokens=128000`，宿主再按旧的目录值 65536 写入
  `max_tokens` 才触发 400。插件仍对两个键都夹 32000，避免不同请求形状的兼容差异。
- **`stream: false` 的折叠路径会把 `seed` 丢掉**：同一 `seed=42` 非流式 3/3 次 200，
  流式 3/3 次 400 —— 因此用非流式探针测不出 `seed` 这一族；`stop` 数组在非流式仍然 400。
- **不要用单次 200 当作「参数合法」**：边界值偶发会走上一条慢速回退路径（14–39 s 后
  200，SSE 不收尾）。判边界要用「32000 过 / 32001 拒」这样的成对复测。

⇒ 代码侧对应：`MAX_OUTPUT_TOKENS = 32_000`（夹 `max_tokens` / `max_completion_tokens`），
`prepareChatBody` 里再由 `sanitizeUnsupportedParams` 删掉违规 `seed`、把单元素 `stop`
数组转字符串。模型目录 `GET /v1/model/builtin` 自报的 `max_tokens: 65536` 是 `/api/v2`
的预算，**不能**直接当聊天端的 `max_tokens` 上报给宿主或下游客户端。

**适配后的故障转移**：`InferHub.001001005.400` 只凭错误码不能判断具体是哪一族，但真实泛化文案
`The request param is invalid, Please check it` 在完成 32000 夹取、seed/stop 清洗后仍出现时，
按 scaffold 的「上游明确错误体」返回 **502**，让 magpie 换号/换模型；`RANGE_VALIDATOR` 等
能明确指出客户端参数问题的响应仍为 400。该规则同时覆盖 HTTP 400 JSON 与 HTTP 200 SSE 内
`error.message` 只把 code 写在括号里的形状，避免流式透传错误或非流式折叠成空回答。

### 聊天轮次：连续两条 user 消息回同一个泛化 400（2026-11-15 实测）

第四族 —— 与参数无关，是**轮次形状**：`/api/v1` 只收严格 `user` / `assistant` 交替的对话，
**两条 user 消息相邻**就回同一个 `InferHub.001001005.400`（生成前校验，~0.3 s）。

实测（同一账号、同一模型，body ≈ 120 B，逐项只改形状）：

| 形状 | 结果 |
|---|---|
| `[user: "hi"]` | 200 |
| `[user: "hi", user: "hello"]` | 400（3/3） |
| `[user: "hi\n\nhello"]` | 200 |
| `[user, assistant, user]` | 200 |
| `[developer, user, user]`、`[system, user, user]` | 400 |
| `[developer, user+user 合并]` | 200 |

不是长度、不是内容、也不是角色名：`[user,user]` 换成中性长文（2×300 字符到 3×10000 字符）
一样 400，单条 30000 字符中性文本反而 200。归档里那条真实 117 KB 请求（7 条消息、57 个 tools、
`max_completion_tokens=128000`）把连续 user 合并成一条后，带全套 tools 与原始字段重放，**200**。

⇒ 代码侧：`prepareChatBody` 在签名前调 `mergeConsecutiveTurns`（`src/codearts/index.mjs`）：
相邻同 role 的消息用 `\n\n` 拼接（内容是多模态 parts 时拼 parts），`tool` 消息与带
`tool_calls` / `function_call` 的 assistant **永不合并** —— 它们靠 `tool_call_id` 配对，
拆开就成孤儿。合并是**无损**的：调用方说的每个字都还在，变的只是它被读成几个轮次。

### 工具历史：非 GLM 模型不认原生 `tool_calls`（2026-12-30 实测）

码道 `/api/v1` 上同一段成对历史（assistant `tool_calls` + role `tool` 回复）按模型不同：
`glm-5.3` / `glm-5.4` 回 200；`deepseek-v4.1-flash-1017` 回 400 `InferHub.ModelArts.81001.400`
`Invalid messages at index N. Messages with role 'tool' must be a response to a preceding
message with 'tool_calls'`（单对也 400）；`kimi-k3.1-pro` 回 400 `Invalid request: tool_call_id
is not found`。把调用写进 assistant 正文（`<tool_call>{"name":…,"arguments":…}</tool_call>`，
模型自己输出的形状）、去掉 `tool_calls` 字段后，tool 回复若还留 role `tool`，网关仍回同一句
400（role `tool` 只认紧跟在带原生 `tool_calls` 的 assistant 之后）；tool 回复转成 user 文本
（与后一条 user 消息合并）后 deepseek 与 kimi 都 200，且模型读得到结果（单调用、并行两调用
都测）。⇒ `textualizeToolCallsForModel`：非 GLM 模型把 assistant 的 `tool_calls` 折成文本、
把 role `tool` 回复改成 role `user`（去掉 `tool_call_id` / `name`），GLM 保持原生。
officeace 网关三款模型都收原生形状，不折。

### 正文工具调用：`<tool_call>{json}</tool_call>` 的坏引号（2027-01-01 实测）

码道 deepseek 把工具调用写成正文文本 `<tool_call>{"name":…,"arguments":…}</tool_call>`
（Hermes 式），magpie 自己的文本工具调用救援会把它转成真调用（id `call_text_N`；2027-01-01
magpie-baizhi 会话当天成功 41 次）。这次 JSON 里 `-WorkingDirectory "E:\…"` 的引号没转义，
`JSON.parse` 在 position 371 失败，救援读不出调用，正文原样回到桌面端，会话停在文本上。
⇒ 插件响应侧修复链加 `toolCallJsonToValid`（`escapeRawQuotesInJson` 把字符串里未转义的
引号补成 `\"` 再解析；解析成功且名称不变时原样不动；名称能经 `fix` 解析到 offered 工具时
按工具名重写；仍解析不了的原样保留），接在 `fixDsmlCompletion` / `fixDsmlInStream` 里
`toolCallFnToDsml` 之后、`xmlCallToDsml` 之前。

为什么容易踩：每轮重注入上下文的 agent（DSH 就是）第一轮之后就是
`developer + user(系统提醒) + user(用户输入)` 的形状，第二条 user 必然相邻。
0.3.1 修的是「快照折叠成空回答导致下一轮多出一条 user」，那是**症状**；0.3.2 修的是轮次本身。

### 流式响应：`choices[].text` 是累积快照（PR #35）

上游当前会发 `object: "chat.completion"` 的 chunk，`choices[].text` 每次都是**截至目前的全文**，
而不是本块新增内容。直接拼接会重复全文；旧代码只读 `delta`，会把正常回答折成 `content:""`。
因此 `completionFromChunks` 对每个 choice 只取相对上一快照的新增后缀，非前缀时整体替换；
流式转发则由 `snapshotToDeltaStream` 改成标准 `delta.content` 增量。已有 `delta` 的旧形状保留内容字段；`model` 统一回显为请求公开 id（缺失时按 choices 事件补齐）。
这里只接入 PR #35 的快照部分，**不采用**其旧版 `normalizeMessages` / tool 结果改 user 的改动。

---

## 额度分桶

订阅面返回两类桶，都转成 magpie 的 `windows`：

| 来源 | 名称 |
|---|---|
| `skus[].quotas[]`，`sku_attr_code === 'officeace_points'` | 套餐桶 |
| `bonus_skus[]` | 活动桶 |

实测三桶：

```
个人体验版 · 剩 500          500 / 500
新用户专属福利 · 剩 2220.41   2220.41 / 4000
每日签到有礼 · 剩 0           0 / 100
```

⚠ `.trial` 后缀的套餐桶**不带到期时间**（试用不过期语义）—— 不猜，照实显示。
⚠ 已过期的桶标 `aside: true`，magpie 收进折叠区，主环位留给活着的桶。
⚠ 剩余为 0 的桶：**只要还有活桶**（未过期、还有剩余；`.trial` 这种不过期桶也算）就标 `aside`，
否则 `used: 100` 会把账号 pace 拉到 0、掉进「已用完」层；全都用完时不标，空号仍读作已用尽。
⚠ 「最快作废那桶」挂到**有到期时刻里最晚的那个窗口**的 `runsOutAt` / `runsOut`，magpie 才按它算
Use before expiry 的 pace；`.trial` 桶没有到期时刻，不参与挑选。`runsOut` 要夹到该窗口自己
的剩余（`Math.min(最早桶剩余, 主窗口剩余)`），与 codearts 同构 —— 不夹就会报出超过窗口余量的失效量。
⚠ 主窗口一次只能承载一个 `runsOutAt`：**每个还有剩余、没到期的活动桶都给自己带一份**
`runsOutAt` / `runsOut`（= 自己的到期时刻与自己那批的剩余）。不这样的话，「签到 50 分（今天）」
和「周末加码 300 分（明天）」同时存在时第二批会丢；最早那批烧完后，主窗口改承载下一批。
⚠ 查询失败**不吞**：带原因抛出，由调用方显示。

### 签到

`POST {SUB}/v1/subscription/bonus/claim` → magpie 六种 outcome 之一。

⚠ **重复领取是幂等的** —— 服务端 2xx 但 `bonus_skus` 为空表示今天已领取，按 scaffold 0.3.13
契约返回 `claimed`（宿主据此盖当天时间戳），**不是 `failed`**，也不重复记账；重复调用 `credit:0`，
表示本次没有新领取。2xx 但响应无法解析仍归 `done`（无法确认今天的入账，不能冒充 `claimed`）。

### 签到开关与按钮由宿主提供

插件**只实现 `auth.checkin`**，其余全部是 magpie 的：

- **「每日自动签到」开关**：magpie 的**设置 → 用量**；插件不声明自己的选项，也不新增重复开关。
- **「立即签到」按钮**：宿主在**每个账号**那一行画（`auth.checkin` 存在即出现）；插件不自己画按钮 / 不加页面入口。
- **调度**：宿主按**北京时间**每账号每天调一次，当天失败后还会再调；记账写宿主的
  `~/.config/magpie/plugin-checkin.json`（插件不写这个文件）。
- **插件不写定时器**：判据是 `grep -n "setInterval\|cron" index.mjs src/*.mjs` 没有调度器
  （`src` 里的 `setTimeout` 全是单次请求超时）。自己写定时器会：重启即失效、和宿主撞车重复签、
  用户关掉开关后仍在跑。
- **插件只做一次领取**：临期先续期（续不动就用旧凭据试一次），再 `POST /v1/subscription/bonus/claim`；
  返回 `claimed` / `done` / `failed` 等，失败也不影响额度与对话。

### CodeArts 自动邀请

协议证据来自官方 `CodeArtsWorkWeb/126.10.10.20261110214624` 打包产物，不是从其它供应商猜的：

1. `GET /v1/ops/delivery?channel=IDE` 里取 `type === "INVITE_USER" / "invite_user"` 的活动；
2. `POST /v1/ops/invite/generate`，body 是 `{campaignId, channel:"WEB"}`，响应读
   `data.inviteUrl`（从 `?invitecode=` 提码）或 `data.inviteCode`；
3. 新账号 OAuth 成功后，`POST /v1/ops/invite/confirm-by-code?inviteCode=<code>`（无 body）确认邀请关系。
   `authorize()` 登录前记下 `knownUids`；身份已在其中的旧账号重登直接跳过第 3 步，只有新账号才确认。
   拿不到身份时仍尝试一次并由服务端判定，失败只记 warning，不让 OAuth 失败。

`auth.options[].invite_mode` 是 provider 级布尔开关，`default:false`、`placement:"top"`，每次经
`_ctx.magpie.option("codearts", "invite_mode")` 现读，不在工厂构造时缓存。`prompts` 与 `ask()` 同时保留；
联网取码只在 `ask()`，`authorize()` 只做纯本地源解析。

- **off**：最新注册账号有码直接用；没码则用该账号凭据生成，失败回退上一个有码账号，再回退预留码。
- **on**：`logins.json` 的 `first:true` → 最小正 `order` → 第一行决定首选，`home` 映射到
  `plugin-auth.json` 的 `uid || accountId`；首选没码/失败只回预留，`home` 映射失效（含账号已删）也直接回预留，绝不顺移换号。
- `firstSeenAt` 只写一次；首次同步多个旧账号时按 `plugin-auth.json` 的加入顺序赋先后，避免同毫秒排序反转。
- 每 uid 24 小时最多 generate 一次（失败也节流）；已删除账号不作源，账号文件读不到时不把全量账号误判删除。
- 状态只写 `~/.cache/magpie/codearts-invite.json`（账号时间、邀请码、预留码、尝试时间），原子替换；
  凭据仅在内存里传给 `snapRequest`，不落盘。`plugin-auth.json` / `logins.json` 只读。

OfficeAce 的订阅面没有这套邀请路由，不能把 CodeArts 的端点或签名搬过去。

---

## 图标

内嵌在 `package.json` 的 `magpie.icon` 和 `index.mjs` 的 `auth.icon` 里
（OfficeAce 官方 `.ico` 转 128×128 PNG，13.6 KB 的 data URI）。

**为什么不用 https URL：** magpie 只存不拉（契约原文 *"nothing is fetched here"*），
git 源下的外部图片不会渲染，卡片会显示默认拼图。

---

## 卡片标题与市场文案

两条互不依赖的路，各管一半：

| 来源 | 管什么 |
|---|---|
| 包内 `package.json` 的 `name` | **卡片标题** —— magpie 的依赖键就是它 |
| registry 条目（`registry-entry.json` → `registry.json`） | **「源码」按钮 + 中英文案 + `community: true` 标记** |

包不在 registry 里 ⇒ 卡片退回包名、没有源码按钮。所以条目的唯一去处是
`magpie-community/plugins` 的 `registry.json` —— 那是这个信息**受支持**的载体。

**插件不写 magpie 的缓存。** `~/.cache/magpie/plugin-market.json` 属于 magpie：
条目一旦由插件自己 merge 进去，每次加载都会把它那份写死的内容盖回来，
registry 这个「唯一真相」就被架空了。0.1.8 曾用 `src/self-register.mjs` 这么干，
0.1.9 删除（上游 review 里明确要求，见 CHANGELOG）。

⚠ 插件对 magpie 的目录**只有读的份**。想改卡片上看到的东西 → 改 registry 条目。

---

## 开发

```bash
# 沙箱里试，不碰你自己的 magpie
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache \
      MAGPIE_ADDR=127.0.0.1:3499 magpie "$@" ; }

m plugin add ./
m plugin --json
m plugin login officeace
m provider test officeace
m quota
```

只读探针（取注册表 / 计费清单 / 额度，不签到、不写状态）：`src/api.mjs` 的
`fetchCatalog` / `fetchTokenRates` / `fetchUsage` 直接用 `credentialOf()`
读 `~/.config/magpie/plugin-auth.json` 即可。

### 实测记录（2026-10-26）

```
注册表目录    ✅ 26 条
计费清单      ✅ 9 条
实际显示      ✅ 7 个（2026-12-24：注册表 28、计费 12、实际 8，其中 1 个已 401 被拦）
积分分桶      ✅ plan 个人体验版，3 个窗口
签到          ✅ claimed +100（重复调用返回 claimed +0 —— 今天已领取，不重复记账）
倍率          ✅ 9 条，与界面显示同源
凭据往返      ✅ toStored → credentialOf 一致
```

---

## 故意不做的事

- **不聚合**：一个供应商一个包。provider id 是 `officeace`，不与别的厂商混在一个插件里。
- **不伪造 `used`**：拿不到就是拿不到，不让这个号以「满额」的姿态排在队首。
- **不做协议转换**：上游是 OpenAI 协议，转一层只会多一个出错的地方。
- **不猜试用桶的到期时间**：`.trial` 不带到期字段就不显示到期。
- **不列选不了的模型**：见上「26 / 9 / 7」。
- **不做 OfficeAce 邀请**：OfficeAce 订阅面没有邀请路由，不伪造开关或端点。CodeArts 的
  `INVITE_USER` / generate / confirm-by-code 已实现并有离线协议与接线测试，见上「CodeArts 自动邀请」；
  第三轮起默认关闭，需插件选项 `invite: true` 才自动取码 / 确认。

---

## 第三轮本地加固（2026-12-17）

### 并发与节流配置（核对结果）

| 配置 | 默认 | 边界 / 说明 |
|---|---|---|
| `maxInflight`（CodeArts） | 3 | 只能下调，`Math.min(x, 3)`；供应商单账号最多 3 个并发会话 |
| `retryBudgetMs` / `retryDelays` | 150000 / [2,4,6,8,10]s 末项循环 | `TM.00001041` 会话上限时按 budget 重试，超预算转 429 |
| `queueBudgetMs` | 300000 | 网关排队（429 `queue-status: queued`）等待上限，超时离开队列转 429 |
| `firstByteTimeoutMs` | 60000 | 聊天等待响应头/首包的上限；超时 504 `first_byte_timeout` |
| `idleTimeoutMs` | 120000 | 响应体相邻 chunk 空闲超时上限；输出前 504 `stream_idle_timeout`，输出后流以 TimeoutError 结束，不重试 |
| `modelsCacheTtlMs` | 300000 | 账号模型目录 TTL；0 表示每次都问上游 |
| 429 冷却 | 按 `Retry-After`，无则 30000ms | 封顶 1800000ms（30 分钟）；冷却期内 429 `account_cooldown`，不发上游 |
| `options.invite` | `false` | CodeArts 自动邀请默认关闭，显式开启才取码/确认 |
| `options.autoUpdate` | `false` | OfficeAce 自动更新默认关闭，显式开启才排期 |
| `options.autoTrialClaim` | `false` | 自动领 0 元 trial 订单默认关闭，显式开启才尝试 |
| `options.autoRenew` / `auth.options.auto_renew` | `false` | OfficeAce 自动续费保活默认关闭；Magpie 供应商设置页开关「自动续费保活」（键 `auto_renew`，开启前确认）或 `options.autoRenew=true` / `MAGPIE_OFFICEACE_AUTO_RENEW=1` 开启；开启后用华为云 BSS 官方接口给使用中的 OfficeAce 主资源设置自动续费（只开不关，不立即扣款），`MAGPIE_OFFICEACE_NO_AUTO_RENEW=1` 强制关闭；支持 `autoRenewTimes` / `autoRenewPeriodType` / `autoRenewCheckTtlMs` |

### 自动续费保活（默认关闭）

- Magpie 供应商设置页的开关由 `auth.options` 声明：键 `auto_renew`（宿主只允许小写字母、数字、`_`、`-`，最长 40 字符）、`default: false`、`placement: "top"`、`confirm`/`confirms` 说明会自动扣款续费。运行时每次检查都调用 `magpie.option("officeace", "auto_renew")`，切换后不用重启宿主；`autoRenewEnabled(options, env, switchOn)` 在界面开关、`options.autoRenew===true`、环境变量三者任一为真时开启，`MAGPIE_OFFICEACE_NO_AUTO_RENEW=1` 永远优先关闭。
- 华为云官方文档《续订包年/包月资源》/《设置包年/包月资源自动续费》要求账号 AK/SK 或 Token 且具备 `billing:subscription:renew` 权限。真机只读实测：OfficeAce 登录后的 STS 三元组可直接调用 `POST https://bss.myhuaweicloud.com/v2/orders/suscriptions/resources/query`（路径原文拼写就是 `suscriptions`），返回 `data[]` 含 `resource_id`、`service_type_code`、`resource_spec_code`、`status`（2 使用中）、`expire_policy`（0 到期进入宽限期、3 到期自动续费）、`expire_time`。
- `src/auto-renew.mjs` 只认 `hws.service.type.agentarts` 且 `resource_spec_code` 含 `officeace` 的主资源；当 `expire_policy !== 3` 且 `status === 2` 时调用 `POST /v2/orders/subscriptions/resources/autorenew/{resource_id}`（body 含 `auto_renew_times`，默认 0 不限次数；`period_type` 默认不传，沿用资源最后一个订单的订购周期）。接口成功返回 204；随后再读一次列表确认 `expire_policy=3`。
- 只设置自动续费开关，不发起单次续费订单或支付；不会取消已有自动续费；过期/冻结/没有资源/未开启选项时不发写请求；6 小时 TTL 缓存，失败 15 分钟后再试；日志只记状态与脱敏摘要。
- 写接口未在真实账号执行；BSS 只读列表与错误脱敏已在本机实测，写路径、开关声明与运行时读取由 `tests/auto-renew.test.mjs`（15 条）离线 mock 覆盖。

### SSE 回显、reasoning 与超时

- `echoedModelOf(upstreamModel, requestedModel)`：成功响应里的任何上游 model（未知值、大小写不同、
  日期别名如 `deepseek-v4-flash` vs `deepseek-v4-flash-0731`）一律改写为请求的公开模型 id，
  不泄漏 raw id；只有上游/请求值缺失时返回 `null`。流式每个事件、折叠 JSON 与
  `completionFromChunks` 共用该规则；流式事件缺 `model` 时，带 `choices` 的事件也补请求 id。
- OfficeAce `chatFetch` 在 `stripPrefix` 之前捕获请求的公开模型 id；`stripPrefix` 把公开 id / 旧别名 / 带前缀值映射为上游真 id（旧别名 `deepseek-v4.1-flash` → `deepseek-v4.1-flash-1017`）；`echoModelTargetOf` 把旧别名与 raw id 归一到请求的公开 id（`officeace/deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-1017` 都回显 `officeace/deepseek-v4.1-flash-1017`）。成功 JSON 与 SSE（逐事件、
  跨 chunk、多行 data、CRLF）统一改写为公开 id，并删除旧的 `content-length` / `content-encoding`；
  错误响应保持原样。
- `normalizeSseStream`：逐行跨 chunk 解析，未改动事件逐字节保留 LF/CRLF/空行；多行 `data:` 按 SSE 规范用 `\n`
  拼接后解析并重发单行；改写 model 或折叠多行 data 时只重写 data 行，同块的 `event:` / `id:` / `retry:` / 注释行按原顺序与行尾保留；`[DONE]` 完整后立即取消上游 reader，不再读取后续事件；上游 EOF 未发 `[DONE]` 且有数据时补齐。
- `doubleWriteReasoning`：非空 `reasoning_content` 与 `reasoning` 同时写；折叠 message 同样双写。
- `parseSseEvents` 同步支持多行 `data:`。
- 内容拒绝：流式转发在 `normalizeSseStream` 之后接 `stopOnContentRefusalStream`，遇到 `InferHub.ModelArts.81011.403`（或短码 `81011`）的非 choices 事件即改为发出 `content_filter` 错误帧 + `finish_reason: "content_filter"` stop 帧 + `[DONE]`，取消上游 reader 并关闭流；`foldAnswer`、首包 `classifyHead`、非 2xx 路径同码统一返回 400 `error.type: "content_filter"` 与 `x-magpie-error-category: content_filtered`。OfficeAce `rewriteSseModel` 行为相同。
- 首包用 `fetchWithFirstByteTimeout`（Promise.race + AbortController，调用方 abort 仍为 AbortError），响应体用
  `withIdleTimeoutResponse` 包一层空闲超时计时。重试只发生在响应交给调用方之前（`handedOver` 之后不再重试）。

### 错误、Retry-After 与脱敏

- `Retry-After`：`retryAfterMsOf` 支持 delta-seconds 与 HTTP-date；非队列 429 原样保留正文，响应头带
  `retry-after`（统一秒数）、`x-magpie-error-category: rate_limited` 与 percent-encode 的 `x-magpie-error-hint`，
  并按账号记冷却。OfficeAce `chatFetch` 冷却时长取 `Retry-After`，没有则取上游报文窗口（`rateLimitWindowMsOf`：`1 per minute` → 60 秒），都没有默认 60 秒；10 分钟内连续 429 按次数翻倍（60/120/240/…，上限 30 分钟），
  冷却表只由时间过期，并发的成功响应不会删除刚写入的冷却；`x-magpie-error-hint` 写明等待秒数与「可先切换到其他模型」。
  非 2xx 的 `error.message` = `返回 HTTP <状态>（模型 <上游模型 id>）：上游 code: message 单行摘要`（`errorExcerptOf`，脱敏、截断 200 字、按词边界）+ 一条中文提示（有分类 hint 用 hint，否则用 `diagnose`），响应头 `x-magpie-error-model` 与 `error.model` 带出实际发往上游的模型 id，不再把两条中文句子重复拼接。
- OfficeAce 模型级错误码：`ModelArts.81003`（HTTP 401，模型不存在或账号无权）与 `ModelArts.81009`（HTTP 404，模型名不存在）归 `model_unavailable`；不续期、不算 `credential_rejected`，401/403 时带 `x-magpie-sign-in: kept`（不标登录失效），文案 `模型不可用：这个模型 id 上游不存在或当前账号无权访问；请换一个模型，重新登录解决不了。`。
- 402 / 403（风控 / 内容过滤 / 权限）/ 404 / 5xx / Timeout / Abort：`hintForFailure` 给分类与中文 hint；
  403/404/5xx 保持上游正文原样（403 仍带 `X-Magpie-Sign-In: expired`），hint 走响应头；402/超时/冷却为构造的 JSON 错误。
- captcha / 验证码 / 人机验证 / 滑块命中时优先归 `captcha_required`，hint 明写「不代为识别或绕过」。
- `src/redact.mjs` 的 `redactText` / `redactSummary` / `redactHeaders` 应用到 `errorResponse`、`rebuildResponse`、
  `describeHttpFailure`、`snapRequest`、OfficeAce `chatFetch`/`api.mjs`/`login.mjs` 错误文案与 `index.mjs` 日志。

### 目录缓存 last-good

- `accountState` 增加 `modelsCache`、`modelsLastGood`、`modelsFlight`。
- TTL 内直接返回缓存；并发调用共享同一个 `modelsFlight` promise（single-flight）；拉取成功才写缓存与 last-good；
  失败或空列表不写缓存、不覆盖 last-good，有 last-good 时返回旧目录，否则退回静态表。

### 安全默认与凭据处理

- 自动更新、自动领 trial、CodeArts 自动邀请默认关闭（见上表）；签到只实现 `auth.checkin`，调度由宿主负责；
  遇到验证码/滑块如实上报不代解。
- 插件不提供账号/凭据导出；凭据只存在 magpie 的 `plugin-auth.json`，`authFile` 只读；邀请缓存、签到台账与
  doctor 输出不含凭据。删除账号不影响华为云侧数据。
