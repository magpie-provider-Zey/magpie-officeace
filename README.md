<div align="center">

<img src="assets/icon.png" width="112" alt="华为云 HUAWEI">

# 华为云 HUAWEI for magpie

### 一个包，两个 provider：码道 CodeArts 与果办 OfficeAce；华为云 OAuth 登录、实时模型目录、积分额度与每日签到。

[![version](https://img.shields.io/badge/version-0.3.9-111111)](CHANGELOG.md)
[![providers](https://img.shields.io/badge/providers-2-2f81f7)](#通道)
[![models](https://img.shields.io/badge/models-9%20%2B%207-6ea8fe)](#模型目录)
[![license](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

<sub>私人仓库 · 仅限受邀成员使用 · 基于 <code>MYCF711/magpie-officeace</code> 0.3.9 · 维护 <a href="https://github.com/Zey0829">Zey0829</a></sub>

</div>

---

> 非官方插件，与华为云、OfficeAce、CodeArts 没有隶属或合作关系。
> 私人仓库，请勿外传或公开分发。

把 [magpie](https://usemagpie.ai) 接到华为云。主通道是码道 `codearts`（华为云 CodeArts 代码智能体），同一包保留果办 `officeace`（华为云 OfficeAce）。两个 provider 共用一条出站 UA（`src/constants.mjs`）和一套脱敏模块（`src/redact.mjs`）。

## 通道

### 码道 CodeArts（`codearts`）

- 登录：华为云 OAuth（PKCE + DPoP），浏览器里完成，没有密码框；令牌交换走 STS，拿到临时 AK/SK 与 `security_token`。账号显示名与手机号来自华为云 IAM，手机号读一次后打码成 `138****8000`。
- 推理与签名：CodeArts 的 snap-access / opengw 请求统一由 `signFor` 做 SDK-HMAC 签名；UA 不参与签名，签名算完再写入请求头。
- 模型目录：静态表 8 个模型（见下），登录后由账号实时目录合并覆盖，实时目录还包含免费额度模型、内置模型与主 Agent 列表里的条目，常见 9 个左右。视觉模型（`-vl`）不列出；主 Agent 列表里标记为 `own` / `hidden` 的条目与显式禁用的模型会从最终列表移除（过滤为空也不回退放回，只放宽账号/套餐门槛）。目录按账号缓存：TTL 默认 5 分钟、并发 single-flight、TTL 过期后上游失败返回 last-good（失败不写缓存，下次继续重试）；没有 last-good 时退回静态表。
- 上下文与 tag：真实上下文 >= 1,000,000 统一写 `limit.context = 1,000,000`（前端显示 `1M`，不写 1,048,576 变成 `1.0M`）；< 1,000,000 保留真实值并写 K tag（`Math.round(context/1000)+"K"`，如 `203K`）。已有其它 tag 时合并为 `203K · 原tag`，总长 <= 16 字；无真实来源时不写 `limit.context`，不猜。
- 回显：流式与非流式成功响应里的 `model` 统一改写为请求的公开模型 id（含大小写不同、日期别名、未知 raw id；流式缺 model 的 choices 事件也补齐），不泄漏上游 raw id。reasoning 与 usage 原样保留。
- 输出上限：`MAX_OUTPUT_TOKENS = 32000`，与 `/api/v1` 实测一致；聊天基址固定为 `/api/v1`（`/api/v2` 回 400 `InferHub.APIG.0101.404`）。
- SSE 与 reasoning：`normalizeSseStream` 跨 chunk 逐行解析，未改动事件保留 LF/CRLF/空行；多行 `data:` 用 `\n` 拼接后解析并重发单行，改写 model 或折叠多行 data 时只重写 data 行，保留同块的 `event:` / `id:` / `retry:` / 注释行；`[DONE]` 完整即停读并取消上游 reader；上游未发 `[DONE]` 时补齐。非流式与流式都把 `reasoning_content` 与 `reasoning` 双写。
- 超时：首包超时默认 60 秒、SSE 空闲超时默认 120 秒，替代整请求硬墙钟。输出前超时返回 504（`first_byte_timeout` / `stream_idle_timeout`）；流一旦交给调用方就不再自动重试，超时以 TimeoutError 结束流。
- 错误与冷却：429 解析并透传 `Retry-After`（秒数或 HTTP 日期），同时记账号冷却（默认 30 秒、上限 30 分钟；冷却期直接返回 429 `account_cooldown`，不再发上游）。402 / 403（风控 / 内容过滤 / 权限）/ 404 / 5xx / Timeout / Abort 带中文 hint，走 `x-magpie-error-category` 与 UTF-8 percent-encode 的 `x-magpie-error-hint` 响应头；403/404/5xx 保留上游正文原样。
- 验证码：遇到 `captcha` / 验证码 / 人机验证 / 滑块时如实上报为 `captcha_required`，hint 明写不代为识别或绕过；请在官方页面手动完成后重试。
- 脱敏：错误文案、上游正文摘要、登录失败原因与日志都经 `src/redact.mjs` 脱敏，覆盖 Authorization / Bearer / Basic / JWT / SDK-HMAC 签名串 / 华为云 AK、SK、`security_token`、`refresh_token`、`modelAppKey` / DPoP 私钥 / 手机号。
- 并发：每账号最多 3 个并发会话（`maxInflight` 只能下调）；会话上限 `TM.00001041` 按 budget 重试，排队等待有上限，超时转 429。

### 果办 OfficeAce（`officeace`）

- 登录：两条入口共用同一条华为云 OAuth（PKCE + DPoP）流程 —— 「华为云账号」先复用 OfficeAce 客户端登录态与已保存凭据，都不行才弹 OAuth；「添加其他华为云账号」每次开一次性隔离 Chromium profile，不碰日常浏览器，不回退旧账号会话。
- 登录后可自动补 `model_info`（`POST {CLAW_BASE}/v1/claw/client-subscription`），把 `model_app_key` / `model_app_secret` 写回账号，不用打开客户端 UI。
- 续期：STS 凭据到期前 10 分钟自动续期，并发续期合并；`persistCredential` 按宿主契约 `{ path: { id }, body }` 写回。
- 转发：公开 id（`officeace/deepseek-v4.1-flash-1017`）与旧 id（`officeace/deepseek-v4.1-flash`）在转发前映射回上游 raw id `deepseek-v4.1-flash`；`Authorization` 由 `Bearer` 改写为 `Basic base64(appKey:appSecret)`，上游本身就是 OpenAI 协议。
- 模型目录：平台注册表 → 计费清单 → 交集并剔除已知必 404 的占位 id；倍率写进 `model.rate`（不再拼进显示名）。倍率缓存按账号身份分区，A 账号的清单与失败旧表不会被 B 账号复用。无倍率表或零交集时回退当前账号原目录（仍剔除已知不可用），保持非空，不退回未经验证的静态表。
- 上下文与 tag：7 个已知模型的公开上下文规格写在 `FALLBACK_MODELS`（`glm-5.1` 202,752；`deepseek-v4.1-flash` / `kimi-k3` 1,048,576；其余 1,000,000）；上游目录若返回真实 `context_length` / `max_input_tokens` / `max_tokens` 则以目录为准。统一经 `src/model-limits.mjs` 归一：>= 1,000,000 写 `1,000,000`（前端显示 `1M`，不出现 `1.0M`），< 1,000,000 保留真实值并带 K tag（`glm-5.1` → `203K`）；未知模型不写 limit/tag。上游目录不返回输出上限，不写 `output`，不猜 128K。
- 回显：成功响应（JSON 与 SSE 逐事件）里的 `model` 统一改写为请求的公开模型 id（旧 id / raw id 归一到 `deepseek-v4.1-flash-1017`），流式缺 model 的 choices 事件补齐，不泄漏上游 raw id；错误响应保持原样。
- 聊天错误：429 解析 `Retry-After` 并按凭据哈希记冷却（上限 30 分钟）；402 / 403 / 404 / 5xx / captcha 带中文 hint 与分类头；错误文案与上游摘要经 `src/redact.mjs` 脱敏。
- 未接入 MaaS：凭据缺 `modelAppKey` 时卡片 plan 显示「未接入 MaaS」，不误报登录失效；`usage()` / `loader()` / `models()` 会在缓存期内自动补拉 `model_info`，补到即可用模型。
- 受控浏览器：打开 MaaS 控制台时用按账号复用的持久 profile + CDP 注入已保存的华为云 Cookie；拿不到浏览器时回退系统浏览器。

## 模型目录

### CodeArts 静态目录（未登录与 last-good 缺失时）

| 模型 id | 上下文（tokens） | tag | 说明 |
|---|---|---|---|
| `GLM-5.2` | 202752 | `203K` | 静态目录 |
| `GLM-5.1` | 后端默认 | — | 静态目录 |
| `glm-5.3-flash` | 1000000 | — | 静态目录 / 免费额度常见 |
| `openpangu-2.0-flash` | 后端默认 | — | 静态目录 |
| `openpangu-2.0-pro` | 后端默认 | — | 静态目录 |
| `deepseek-v4-flash-0731` | 1000000 | — | 注册的免费模型 id（日期不可省） |
| `deepseek-v4-pro-0813` | 1000000 | — | 注册的免费模型 id（日期不可省） |
| `deepseek-v4.1-flash` | 1000000 | — | 静态目录 / 免费额度常见 |

- 登录后实时目录常见 9 个，本表是保底；输出上限声明为 `MAX_OUTPUT_TOKENS`（32000）；`-vl` 不列出；全部按纯文本声明。
- 上下文有真实值才写：>= 1,000,000 归一为 1,000,000；< 1,000,000 保留真实值并带 K tag。8 个静态模型里 `GLM-5.1`、`openpangu-2.0-flash`、`openpangu-2.0-pro` 没有来源，不写上下文。
- `glm-5.3` 系列默认不开启 thinking，避免工具调用空转。

### OfficeAce 可计费目录（登录后按账号实时交集）

| 模型 | 上下文 / 输出 | 倍率 |
|---|---|---|
| `glm-5.3-flash` | 1,000,000 / 上游未提供 | x0.08 |
| `deepseek-v4.1-flash-1017`（显示名 `DeepSeek V4.1 Flash 1017`，`api.id` `deepseek-v4.1-flash`） | 1,000,000（源 1,048,576 归一） / 上游未提供 | x0.18 |
| `deepseek-v4-flash-0731` | 1,000,000 / 上游未提供 | x0.27 |
| `glm-5.1` | 202,752（`203K`） / 上游未提供 | x0.67 |
| `glm-5.2` | 1,000,000 / 上游未提供 | x0.70 |
| `glm-5.3` | 1,000,000 / 上游未提供 | x0.79 |
| `kimi-k3` | 1,000,000（源 1,048,576 归一） / 上游未提供 | x2.38 |

- 上下文来源：`FALLBACK_MODELS` 的公开规格与 magpie 模型库同源；账号目录若带真实 `context_length` / `max_input_tokens` / `max_tokens`，以目录为准。上游目录不返回输出上限，不写 `output`。
- 版本对齐（红线五件套）：公开 id `deepseek-v4.1-flash-1017` 带真实日期版本（2026-12-15 模型实验室指纹判定 1017，概率 87.9%）；`api.id` 保留上游 raw id `deepseek-v4.1-flash`；旧 id `deepseek-v4.1-flash` 继续作请求别名；转发前映射回 raw id；2xx JSON/SSE 的 `model` 归一到请求公开 id；显示名 `DeepSeek V4.1 Flash 1017` 不带厂商前缀，不靠宿主 `modelNames` 覆盖。`deepseek-v4-flash-0731` 显示名 `DeepSeek-V4-Flash-0731`。
- 支持工具调用与推理链，不支持图片输入；倍率写入 `model.rate`，不再拼进显示名。
- 未登录时静态声明 7 个已知可计费模型（带上述上下文归一）；登录后按账号计费清单与目录交集过滤，无倍率或零交集时回退当前账号原目录（剔除已知不可用）并保证非空；目录条目缺上下文时已知模型用公开规格补全，未知模型不写 limit/tag。
- 平台注册表里含测试版与未开通计费的 id；上游 raw id `deepseek-v4.1-flash-1017`、`deepseek-v4.1-flash-bnt`、`deepseek-v4-pro` 实测必 404，任何情况下都不列出（公开 id 同名 1017 只映射自 raw `deepseek-v4.1-flash`，不受影响）。跨账号倍率缓存已按账号身份分区。

## 登录与续期

- `magpie plugin login codearts`：浏览器完成华为云 OAuth。凭据（临时 AK/SK、`security_token`、`refresh_token`、`model_app_key` / `model_app_secret`）存在 magpie 自己的 `plugin-auth.json`；CodeArts 侧沿用既有刷新逻辑，未改协议。
- `magpie plugin login officeace`：提供「华为云账号」与「添加其他华为云账号」两个入口；第二入口每次新开一次性隔离窗口，避免日常浏览器的登录态把加号带回旧账号。
- OfficeAce 的 STS 凭据到期前 10 分钟自动续期；`auth.refresh` 并发请求合并。
- 登录态形状与前版插件保持一致，老用户换插件不用重登。
- 插件不提供账号或凭据导出功能；`authFile` 只读，仅用于复用已有登录态。删除 magpie 账号不会删除华为云侧数据，也不会删除本地已有备份。

## 额度

- CodeArts：读取账号的积分批次（套餐 / 按需 / 赠送），显示最早到期的批次并上报 `runsOutAt` / `runsOut`；每日「每日领取」积分有效 30 天。免费额度模型要求当天已领福利：新北京日首次调用会在聊天前按 IDE 同款流程领取 `benefit`，未领取前只把免费池模型看作不可用。
- OfficeAce：把订阅面返回的套餐桶（`officeace_points`）与活动桶（`bonus_skus`）转成 magpie 的额度窗口；已过期或剩余为 0 的桶在有活桶时收进折叠区；每个未到期活动桶各自携带 `runsOutAt` / `runsOut`，按先到期先消耗展示。
- 额度查询失败如实带原因抛出，不吞错；重复签到按幂等处理（今天已领返回 `claimed`，`credit: 0`）。

## 签到与插件选项

两个 provider 都只实现 `auth.checkin`：开关（设置 → 用量 → 每日自动签到）与每个账号行的「立即签到」按钮都由 magpie 提供；插件不写定时器、不新增重复开关，调度按北京时间每账号每天一次。

CodeArts 每日签到走 `POST /v1/ops/claim` → `/confirm`（IDE 的「限时福利 → 每日领取」）；OfficeAce 走 `POST /v1/subscription/bonus/claim`。签到失败不影响额度显示与对话。

**所有风险动作默认关闭**：

| 选项 | 作用 | 默认 |
|---|---|---|
| `invite_mode`（CodeArts 账号页插件选项）/ `invite` | 自动邀请：登录时取码、新注册账号确认邀请关系（只认新账号，旧账号重登跳过） | 关 |
| `autoUpdate`（OfficeAce） | 自更新兜底（`src/auto-maintenance.mjs`）；也可用 `MAGPIE_OFFICEACE_AUTO_UPDATE=1` 开启 | 关 |
| `autoTrialClaim`（OfficeAce） | 自动领取「个人体验版」0 元 trial 订单；也可用 `MAGPIE_OFFICEACE_TRIAL_CLAIM=1` 开启 | 关 |

- 邀请缓存只写 `~/.cache/magpie/codearts-invite.json`（不含凭据），不修改 magpie 的 `plugin-auth.json` / `logins.json`；取码只在登录问答 `ask()` 中执行，每个账号 24 小时最多尝试生成一次。OfficeAce 订阅面没有邀请端点，不伪造同名开关。
- CodeArts 可调选项：`maxInflight`（上限 3）、`retryBudgetMs`、`retryDelays`、`queueBudgetMs`、`firstByteTimeoutMs`（默认 60000）、`idleTimeoutMs`（默认 120000）、`modelsCacheTtlMs`（默认 300000）、`thinking`、`ledgerPath`。
- OfficeAce 可调选项：`maasProbeMs`、`maasWatchMs`、`maasWatchIntervalMs`、`authFile`。
- 环境变量：`MAGPIE_OFFICEACE_AUTO_UPDATE=1`、`MAGPIE_OFFICEACE_NO_AUTO_UPDATE=1`、`MAGPIE_OFFICEACE_TRIAL_CLAIM=1`、`MAGPIE_OFFICEACE_NO_TRIAL_CLAIM=1`、`MAGPIE_CODEARTS_LEDGER`、`MAGPIE_CODEARTS_RECORDS`。

## 安装与测试

```bash
magpie plugin add github:magpie-provider-Zey/magpie-officeace
magpie plugin login codearts
magpie plugin login officeace
```

仓库是私有的，本机 git 需要具备对应 GitHub 授权，例如先执行 `gh auth login`。

```bash
node --test "tests/*.test.mjs"     # 全部离线测试，428 项通过
node scripts/check-ua.mjs .        # 出站 UA 静态检查
node scripts/doctor.mjs            # 只读离线自检（不联网、不打印凭据）
npm run check                      # doctor + check-ua
node scripts/probe-live.mjs --run  # 经 3426 的只读 GET /v1/models（手工执行，默认不联网）
node --check index.mjs src/*.mjs src/codearts/*.mjs scripts/*.mjs
```

- `scripts/probe-live.mjs` 拒绝直连 3425，只走本机 3426 shim；默认只打印计划不联网。
- `scripts/doctor.mjs` 不输出任何凭据，只读统计账号库里两个渠道的账号数。
- CI 在 `.github/workflows/` 中运行语法检查、离线测试与 `npm pack --dry-run`。

## 目录结构

```text
index.mjs                    OfficeAce（果办）provider：OAuth、续期、目录、转发、额度、签到、登录入口
src/codearts/index.mjs       CodeArts（码道）provider：OAuth + DPoP、SDK-HMAC 签名、会话闸门、SSE 折叠/改写、模型目录、额度、签到、邀请
src/codearts/invite.mjs      CodeArts 邀请码缓存/生成/确认（默认关闭）
src/redact.mjs               统一脱敏：redactText / redactSummary / redactHeaders
src/chat.mjs                 OfficeAce 转发、错误诊断、429 冷却
src/api.mjs                  OfficeAce 目录 / 订阅 / 额度 / 签到 / trial
src/login.mjs                OfficeAce 登录、token 交换、STS 续期、凭据持久化
src/maas.mjs                 MaaS 权限校验、目录
src/auto-maintenance.mjs     自更新兜底（默认关闭）
src/console-browser.mjs      受控浏览器与 MaaS 控制台
src/isolated-login.mjs       「添加其他华为云账号」一次性隔离窗口
src/models.mjs               OfficeAce 目录过滤、倍率与模型条目
src/model-limits.mjs         共享 limit/tag/显示名归一（1M 归一、<1M K tag、16 字合并）
src/crypto.mjs               V11 与华为云签名
src/constants.mjs            域名、出站 UA、静态模型
src/accounts.mjs / src/login-method.mjs / src/officeace-client.mjs / src/phone.mjs / src/credential.mjs
scripts/doctor.mjs           只读离线自检（不联网、不打印凭据）
scripts/probe-live.mjs       经 3426 的只读探活（禁止直连 3425）
scripts/check-ua.mjs         出站 UA 静态检查
docs/internals.md            协议事实、实测判据与技术附录
tests/*.test.mjs             离线 mock 测试（26 个文件，428 项）
```

## 已知限制

- SSE 超时、429 冷却阈值与 `Retry-After` 解析只在假 fetch / 假时钟下验证，未对真实上游压测；流式输出后不会透明重试（由调用方 / 宿主决定）。
- 回显改写与 SSE 逐事件处理只在假 fetch / 假流下验证；真实上游的 raw id 变体与宿主 served 判定未做真机会话回归。
- OfficeAce 上游目录不返回上下文与输出上限；插件用公开规格补全 7 个已知模型的上下文并归一，目录真实值优先；输出上限不写。上游若上架新模型且未带上下文，新模型不显示上下文，等目录带真实值。
- 临时 AK/SK / `security_token` 续期与 IAM 手机号读取沿用原实现，未改协议，也未做真机续期回归。
- OfficeAce 与 CodeArts 共用一套华为云凭据来源；OfficeAce 的 `model_info` 后台补拉按账号缓存 6 小时。
- 「未接入 MaaS」时开通预置服务只能在华为云控制台手动完成，插件只做「检测 + 把你送到对的地方」；控制台是浏览器 Cookie 会话，不能用 OAuth 凭据换。
- 多账号时 `authorize()` 拿到的是 provider 级账号，探测用最近一次见过的凭据；要开通另一个账号请在控制台右上角切换。
- 受控浏览器保存的是会话 Cookie（`J_SESSION_ID`），服务端判失效时窗口会回到登录页，再登一次即可。
- 验证码 / 滑块不代解，只如实上报 `captcha_required`；请在官方页面手动完成后重试。
- 平台协议来自桌面端静态分析与真机验证，上游变更可能导致失效。

## 许可与来源

MIT，见 [LICENSE](LICENSE)；修改与参考来源见 [NOTICE.md](NOTICE.md)。变更记录见 [CHANGELOG.md](CHANGELOG.md)。技术细节见 [docs/internals.md](docs/internals.md)。

本插件的协议实现参考了这几处，按各自许可在此声明（完整版权声明见 [`NOTICE.md`](NOTICE.md)）：

| 来源 | 用在哪 |
|---|---|
| [theseaiying/magpie-officeace-plugin](https://github.com/theseaiying/magpie-officeace-plugin)（MIT） | V11 签名（`signV11Request`）的派生密钥公式、credential scope 里的服务名 `apic` |
| [Gyl1219/magpie-providers-hub](https://github.com/Gyl1219/magpie-providers-hub)（MIT） | 登录域与订阅面**不是同一个主机**这条结论 |
| [yetone/magpie](https://github.com/yetone/magpie)（MIT） | 插件钩子契约（含文档未列的 `auth.checkin`） |
