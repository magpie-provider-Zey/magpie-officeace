# NOTICE

## Local maintenance notice

本仓库基于 **MYCF711/magpie-officeace** 0.3.9（提交 `b27dda4`）在本地副本上做双 provider 整理、第三轮本地加固与 OfficeAce 上下文归一：主目标为码道 `codearts`，同包保留果办 `officeace`。本仓库不是华为云 / OfficeAce / CodeArts 官方包，与它们没有隶属或合作关系；是基于上游 0.3.9 的独立分支，来源与本地修改见下。

## 上游与本地修改

上游：`github:MYCF711/magpie-officeace`（包名 `magpie-officeace`，版本 0.3.9，MIT License）。本地副本保留原有两个 provider 的登录、目录、转发、额度与签到逻辑，并新增或调整：

- `src/redact.mjs`：新增（Bearer / Basic / JWT / SDK-HMAC 签名串 / 华为云 AK、SK、`security_token`、`refresh_token`、`modelAppKey` / DPoP 私钥 / 手机号脱敏），应用到错误文案、上游正文摘要、登录失败原因、日志与响应头。
- `src/codearts/index.mjs`：模型回声规则（仅改写已知 / 等价回声）、SSE 逐行规范化与 `[DONE]` 停读、`reasoning_content` / `reasoning` 双写、首包 60 秒与空闲 120 秒超时、429 `Retry-After` 解析与账号冷却、402 / 403 / 404 / 5xx / Timeout / Abort 中文 hint、captcha 如实上报不代解、模型目录 TTL 5 分钟 + single-flight + last-good 缓存、自动邀请默认关闭。
- `src/redact.mjs` / `src/chat.mjs` / `src/api.mjs` / `src/login.mjs` / `index.mjs`：OfficeAce 错误脱敏、chat 429 冷却、自动更新默认关闭、自动领取个人体验版默认关闭。
- `src/constants.mjs` / `src/models.mjs` / `src/model-limits.mjs` / `src/api.mjs` / `src/chat.mjs`：OfficeAce 8 个实发可用已知模型公开上下文规格与统一归一（>=1M 写 1,000,000，<1M 带 K tag，未知不猜）；`glm-5.4` 无倍率走 `VERIFIED_NO_RATE_IDS` 例外列出、不写倍率；`deepseek-v4.1-flash-1214` 的官方规格写在 `LIVE_ONLY_MODEL_SPECS`，账号目录启用即列出（`CATALOG_ENABLED_NO_RATE_IDS`）；`kimi-k3.1-pro-highspeed` 按 2026-12-27 模型实验室 1.1.5 现场指纹（判 `kimi-k3.1-pro` 52.2%，scored）改名：公开 id `kimi-k3.1-pro`、显示名 `Kimi K3.1 Pro`、`api.id` 保留上游 raw id，旧 id 照旧可请求、回显归一 `kimi-k3.1-pro`；华为云上游没有的 `kimi-k3.2-flash` 不进表（r16 钉入已在 r17 撤回，实发 404 `ModelArts.81009`）；`deepseek-v4.1-flash-1017` 版本对齐为公开 id 与 `api.id` 都是上游真 id 1017（旧裸 id `deepseek-v4.1-flash` 只作请求别名，转发前映射到 1017）、2xx 回显归一公开 id；过时模型 `glm-5.1` / `deepseek-v4-flash-0731` 与目录里 404 的 id 列入 `UNAVAILABLE_IDS`；模型级错误码 81003/81009 归 `model_unavailable` 并在报错文案与响应头带出上游模型 id；模型条目补 `attachment` / `reasoning` / `modalities` / `capabilities.efforts` 与 `variants`（仅真实档位），请求体思考档字段归一为 `reasoning_effort`；额度查询网络失败文案写成「订阅查询失败：网络连不上（没收到响应）」，不再显示 `HTTP 0`。
- `src/codearts/index.mjs`：补 `POST /v1/model/thinking-variants` 按账号动态读取思考档并写入模型 `variants`；全部非 `-vl` 模型按文本声明；`glm-5.3` 系列固定关闭 thinking；loader 归一 `X-Magpie-Effort`，400 点名 `reasoning_effort` 时回退一次。
- `src/auto-maintenance.mjs`：默认 `disabled`，仅 `options.autoUpdate=true` 或 `MAGPIE_OFFICEACE_AUTO_UPDATE=1` 时排期。
- `src/auto-renew.mjs`：默认关闭；Magpie 供应商设置页开关 `auto_renew`（「自动续费保活」，开启前确认；运行时读取 `magpie.option("officeace", "auto_renew")`）、`options.autoRenew=true` 或 `MAGPIE_OFFICEACE_AUTO_RENEW=1` 时，通过华为云 BSS 官方接口给使用中的 OfficeAce 主资源打开自动续费开关（不立即下单/扣款）。
- `scripts/doctor.mjs`、`scripts/probe-live.mjs`、`scripts/check-ua.mjs`：只读离线自检、经 3426 的只读探活（拒绝直连 3425）与出站 UA 静态检查。
- `tests/`：既有 21 个测试文件保留，新增 `redact` / `r3-hardening` / `safe-defaults` / `doctor-probe` / `auto-renew` 五个测试文件，共 459 项离线测试。
- `README.md`、`NOTICE.md`、`CHANGELOG.md`、`docs/internals.md`、`package.json` 元数据、`assets/`、`.github/`、`.gitattributes`、`.gitignore`：仓库文档与元数据整理为本组织仓库风格；不改插件协议与测试语义。

原型与设计参考：本地 `magpie-marvis` 与 `magpie-bohr` 的实现模式。第三轮本地加固未引入新的第三方代码。

## 第三方许可与参考源

Portions derived from the following MIT-licensed projects:

  theseaiying/magpie-officeace-plugin
    Copyright (c) 2026 magpie-officeace-plugin contributors
    The V11-HMAC-SHA256 derived-key formula (src/crypto.mjs signV11Request)
    and the "apic" credential-scope service name (src/constants.mjs).

  Gyl1219/magpie-providers-hub
    Copyright (c) 2026 magpie-providers-hub contributors
    The separation of the CLAW and subscription hosts (src/constants.mjs).

  yetone/magpie
    Copyright (c) 2026 yetone
    The plugin hook contract this package implements (index.mjs).

参考来源（只参考协议或行为，未复制代码）：

- `theseaiying/magpie-officeace-plugin`（MIT）：V11 签名（`signV11Request`）的派生密钥公式、credential scope 里的服务名 `apic`
- `Gyl1219/magpie-providers-hub`（MIT）：登录域与订阅面**不是同一个主机**这条结论
- `yetone/magpie`（MIT）：插件钩子契约（含文档未列的 `auth.checkin`）

`CHANGELOG.md` 中的真实账号名、uid、手机号、邀请码与余额已替换为占位。协议与安全边界说明来自对官方客户端和接口的静态分析与离线验证；上游变更可能导致失效。
