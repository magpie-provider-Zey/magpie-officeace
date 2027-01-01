# CHANGELOG

## 0.3.9-local.20270101-r19 — 2027-01-01 码道正文工具调用 JSON 引号未转义的修复（会话停在文本工具调用）

- 现象：Claude Desktop 的 magpie-baizhi 会话在码道 `deepseek-v4.1-flash-1017` 上停在一段正文 `<tool_call>\n{"name":"PowerShell","arguments":{…}}\n</tool_call>`（还多带一个 `</tool_call>`），工具没被执行，要点「继续」才往下走。
- 实测/根因：码道 deepseek 把工具调用写成正文文本 `<tool_call>{json}</tool_call>`（Hermes 式），magpie 的文本工具调用救援会把它转成真调用（当天该会话成功 41 次，id `call_text_N`）。这次 JSON 里 `-WorkingDirectory "E:\\…"` 的引号没转义，`JSON.parse` 失败（position 371），救援读不出调用，正文原样回到桌面端。
- `src/codearts/index.mjs`：新增 `escapeRawQuotesInJson` 与 `toolCallJsonToValid`，接进 `fixDsmlCompletion` / `fixDsmlInStream` 的修复链（`toolCallFnToDsml` 之后、`xmlCallToDsml` 之前）；`<tool_call>{…}</tool_call>` 的 JSON 解析失败时把字符串里未转义的引号补成 `\"` 再解析；解析成功且名称不变时原样不动；名称能用 `fix` 解析到 offered 工具时按工具名重写；仍解析不了的原样保留。
- 测试：`tests/dsml-recovery.test.mjs` 新增 7 条（坏引号修复与内容核对、合法块不动、修不了 / 未提供工具名不动、别名改名、整链 `fixDsmlCompletion`、`escapeRawQuotesInJson`、流式快照 `fixDsmlInStream`）；全量 493 项通过，`scripts/doctor.mjs` 通过 77 失败 0。
- 文档：`docs/internals.md` 补正文工具调用的实测。

## 0.3.9-local.20261230-r18 — 2026-12-30 码道非 GLM 模型的工具历史折成文本（修带工具的会话连续 400）

- 现象：Claude Desktop 的长会话经 `group/auto-deepseek-v4-1-flash` 落到 `codearts/deepseek-v4.1-flash-1017` 后每轮 400 `InferHub.ModelArts.81001.400`：`Invalid messages at index 5. Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`；请求是 `/v1/messages` 转 `/v1/chat/completions`，历史里有并行的工具调用（assistant `tool_calls` + role `tool` 回复）。
- 实测（2026-12-30，经 3426 小体请求，逐模型）：同一段成对工具历史上 `glm-5.3`、`glm-5.4` 回 200；`deepseek-v4.1-flash-1017` 回上述 400（单对也 400），`kimi-k3.1-pro` 回 400 `Invalid request: tool_call_id is not found`；officeace 的 `deepseek-v4.1-flash-1017` / `kimi-k3.1-pro` / `glm-5.4` 全部 200。把工具调用写进 assistant 正文（`<tool_call>{"name":…,"arguments":…}</tool_call>`，模型自己输出的形状）、去掉 `tool_calls` 字段后，若 tool 回复还留 role `tool`，网关仍回同一句 400（role `tool` 只认紧跟在带原生 `tool_calls` 的 assistant 之后）；tool 回复转成 user 文本（与后一条 user 合并）后 deepseek 与 kimi 都 200，且模型能从结果里答出内容（单调用与并行两调用都测）。
- `src/codearts/index.mjs`：新增 `textualizeToolCallsForModel`，在 `prepareChatBody` 的 `dropEmptyAssistantMessages` 之后、`mergeConsecutiveTurns` 之前执行；非 GLM 模型（模型 id 不以 `glm` 开头）把 assistant 的 `tool_calls` 折成文本块并删字段（参数能解析就写对象、不能就保留字符串），把 role `tool` 回复改成 role `user`（内容原样保留，去掉 `tool_call_id` / `name`）；GLM 模型保持原生 `tool_calls` 与 role `tool`。调用方消息不被修改。
- 测试：`tests/codearts.test.mjs` 新增三条（非 GLM 折叠与 tool 回复转 user、多个调用与不可解析参数、GLM 保留原生）；全量 486 项通过，`scripts/doctor.mjs` 通过 77 失败 0。
- 文档：`docs/internals.md` 补轮次形状一节的码道工具历史实测。

## 0.3.9-local.20261227-r17 — 2026-12-27 撤回 kimi-k3.2-flash 钉入；kimi-k3.1-pro 按现场指纹改名

- 撤回 r16 的 `kimi-k3.2-flash` 钉入：华为云上游注册表没有这个模型（2026-12-27 实发 404 `ModelArts.81009`），上游没有就不编。删除 `PINNED_MODEL_IDS`、`PUBLIC_MODEL_IDS` / `FALLBACK_MODELS` 里的 `kimi-k3.2-flash`、`index.mjs` 的放行与零交集排除分支；未登录静态表回到 8 条（2026-12-27 实发可用）。
- 改名（模型命名标准）：模型实验室 1.1.5 现场指纹（run `aa37b105-5c75-461d-8b39-2af143209c9e`，2026-12-27 00:44，3/3 样本有效，决定 scored）判 `officeace/kimi-k3.1-pro-highspeed` 为 `kimi-k3.1-pro` 52.2%（第二名 `swe-2.1` 34.3%；12-23 旧指纹 `swe-2.1` 79% 不作依据）。`src/constants.mjs`：`PUBLIC_MODEL_IDS["kimi-k3.1-pro-highspeed"]` → 公开 id `kimi-k3.1-pro`、显示名 `Kimi K3.1 Pro`；`FALLBACK_MODELS` 同名键显示名同步。`api.id` 保留上游 raw id `kimi-k3.1-pro-highspeed`；旧 id 就是 raw id，继续可请求，转发前都映射到 raw id，2xx 回显归一 `officeace/kimi-k3.1-pro`。
- 配置迁移：`providers.json` 的 officeace `pickedFrom` 里旧 id `kimi-k3.1-pro-highspeed` 迁为 `kimi-k3.1-pro`；officeace 的 `models` 勾选未含该模型，未改。
- 指纹跑法：模型实验室只列 magpie 网关目录里勾选的模型（`providers.json` → provider 的 `models`），跑指纹时临时把 `kimi-k3.1-pro-highspeed` 加进 officeace 的 `models`，跑完还原（备份在 `.code/backups/magpie-config/`）。
- 测试：`tests/model-rules.test.mjs` 静态表 8 条、`kimi-k3.1-pro` 显示名 / `api.id` / 上下文、旧 id 别名转发与回显归一、`kimi-k3.2-flash` 不列（静态表与 liveModels）；全量 483 项通过。`scripts/doctor.mjs` 静态 8 条、改名断言、`kimi-k3.2-flash` 不在表，通过 77 失败 0；`check-ua` 失败 0 警告 2。
- 文档：README / docs/internals.md / NOTICE / AGENTS 坑表同步。只改插件侧与 `providers.json` 的 `pickedFrom` 迁移，不改 Desktop 模型勾选与凭据。

## 0.3.9-local.20261227-r16 — 2026-12-27 OfficeAce 模型表补全与额度查询网络错误写成人话

- 模型表（2026-12-27 同一账号目录 28 条逐条实发）：
  - 新增实发 200 的 `glm-5.4` / `GLM-5.4`（两行都 200，公开 id 统一 `glm-5.4`，`api.id` `glm-5.4`，显示名 `GLM-5.4`，1M 上下文）；华为云 MaaS 模型列表（2026-12-23）写图像理解、深度思考不可关闭 → 声明 `image: true`；计费清单未收录 → `VERIFIED_NO_RATE_IDS` 例外列出、不写倍率。
  - `kimi-k3.1-pro-highspeed` 补 1M 上下文（1,048,576 归一为 1,000,000），此前缺上下文被宿主模型库补成 1,048,576 导致前端显示 `1.0M`；显示名 `Kimi K3.1 Pro Highspeed`。
  - `openpangu-2.1-pro` 显示名规整为 `OpenPangu-2.1-Pro`（与码道同名模型一致），524,288 带 `524K` tag。
  - `deepseek-v4.1-flash-1214` 加公开 id 与 `LIVE_ONLY_MODEL_SPECS`（官方：1M 上下文 / 最大输出 384K / 深度思考可开关 none·low·high·max 默认 high / 图像理解）：不进未登录静态表；账号目录启用即列出（`CATALOG_ENABLED_NO_RATE_IDS` 免计费清单白名单，不按本账号未开通一刀切；本账号目录 `status=disabled`、调用 403 `ModelArts.81004`，列不出）。华为云 MaaS 模型列表与发布公告（2026-12-23）已收录该模型（西南-贵阳一，预置服务）。
  - 指定钉入 `kimi-k3.2-flash`（`PINNED_MODEL_IDS`）：按 Kimi 官方规格（1M 上下文、图像输入、思考不可关 low/medium/high/xhigh/max 默认 high）写进 `FALLBACK_MODELS` 与 `PUBLIC_MODEL_IDS`，未登录静态表与登录后列表都列出，不受账号目录 / 计费清单 / 禁用名单拦截、不写倍率；华为云注册表没有该模型，调用回 404 `ModelArts.81009`（等上游上架即通）。`index.mjs` 同步：`filterOfficeAceModels` 放行钉入模型，`provider.models` 零交集判定排除钉入模型（否则永不触发原目录回退）。
  - 复测：`kimi-k3.2-flash` 不在华为云注册表（404 `ModelArts.81009`），华为云官方文档模型列表里也没有（是月之暗面 Kimi 的模型，只在 Kimi 官方与第三方聚合平台出现）；码道侧 `deepseek-v4.1-flash-1214` / `kimi-k3.2-flash` 与瞎编 id 都回 502 `TM.000010051`，无法据此判断。
- 额度错误文案：`src/api.mjs` 新增 `subscriptionErrorText`，网络失败（status 0，如 DNS 解析失败）写「订阅查询失败：网络连不上（没收到响应）：…」，不再把 `HTTP 0` 顶到卡片上；HTTP 错误仍写「订阅查询失败：HTTP <状态>：…」（脱敏、截 200 字）。
- 测试：`tests/model-rules.test.mjs` 静态表 9 条（8 实发 + 钉入 kimi-k3.2-flash；glm-5.4 / highspeed / openpangu 名称与上下文、glm-5.4 图像声明）、liveModels 1214 按账号目录列出 / disabled 不进 / 免倍率白名单 / 目录没有不列、kimi-k3.2-flash 钉入、`fetchUsage` / `readSubscription` 网络失败与 503 文案；全量 482 项通过。`scripts/doctor.mjs` 静态 9 条与 4 条新检查，通过 77 失败 0；`check-ua` 失败 0 警告 2。
- 文档：README / docs/internals.md / NOTICE / AGENTS 坑表同步。只改插件侧，不改宿主路由配置与账号设置。

## 0.3.9-local.20261224-r15 — 2026-12-24 OfficeAce id 全量审计：过时模型移出、报错带出模型 id

- 审计（2026-12-24 实发逐个核对，当前账号）：目录 28 条、计费清单 12 条；静态表原 7 条逐个 `POST /v2/chat/completions`（plain + stream）：`glm-5.3-flash`、`deepseek-v4.1-flash-1017`、`glm-5.2`、`glm-5.3`、`kimi-k3` 200；`deepseek-v4-flash-0731` 401 `ModelArts.81003`（模型不存在或账号无权，带/不带 `maas_type: benefit` 都 401）；`glm-5.1` 404 `ModelArts.81009`（模型名不存在，不在目录里）。目录里其余 id（`glm-5.2-router`、`glm-5.3-router`、`glm-5.2-a3`、`glm-5.2-harmony`、`kimi-k3-test-1009`、`kimi-k3.1-pro`、`kimi-k3-1019`、`qwen3-32b`、`deepseek-v4.1-flash-qianfan`、`deepseek-v4.1-flash-1017-host`、`deepseek-v4-flash`、`glm-5.3-test`）全部 404 `ModelArts.81009`；可用的新 id `glm-5.4` / `GLM-5.4`、`openpangu-2.1-pro`、`kimi-k3.1-pro-highspeed` 200（后三个在计费清单/目录里正常列出，`glm-5.4` 无倍率不进白名单）。
- `src/constants.mjs`：`FALLBACK_MODELS` 从 7 条改为 5 条（移除 `glm-5.1`、`deepseek-v4-flash-0731`）；`glm-5.1` 的 202,752（203K）context 随之消失，其余公开 id 与上游 id 逐条一致（`api.id === 公开 id`）。
- `src/models.mjs`：`UNAVAILABLE_IDS` 扩为 16 条（补 `deepseek-v4-flash-0731`、`glm-5.1` 与目录里 12 个 404 的 id），注释表按 2026-12-24 实发结果重写。
- `src/chat.mjs`：新增模型级错误码判定 `ModelArts.81003` / `ModelArts.81009` → 分类 `model_unavailable`；401 的 81003 不再触发续期、不算 `credential_rejected`、带 `x-magpie-sign-in: kept`（不标登录失效）；非 2xx 错误文案与响应头带出实际发往上游的模型 id（`返回 HTTP <状态>（模型 <id>）…`、`x-magpie-error-model`、`error.model`）。
- 测试：`tests/model-rules.test.mjs` 静态表 5 条、过时 id 不进静态表、`liveModels` 无倍率表时剔除目录里 404 的 id；`tests/r3-hardening.test.mjs` 新增 81003/81009 用例（不续期、不标登录失效、文案与头带模型 id）；全量 478 项通过；`scripts/doctor.mjs` 静态表 5 条与过时模型断言同步，通过 72 失败 0。
- 文档：README / docs/internals.md / NOTICE / AGENTS 坑表同步。只改插件侧，不改宿主路由配置与账号设置。

## 0.3.9-local.20261224-r14 — 2026-12-24 修 429 根因：旧裸 id 映射错了；429 文案精简与窗口冷却

- 根因：重做 c761185 把公开 id `deepseek-v4.1-flash-1017` 映射回旧裸 id `deepseek-v4.1-flash` 再发上游；2026-12-24 实发核对，旧裸 id 一律回 429 `ModelArts.81101`（`The rate limit 1 per minute has been exceeded`，连续多次/间隔 60 秒/流式/带 tools/思考档都 429），上游真 id `deepseek-v4.1-flash-1017` 回 200（plain/流式/带 tools/思考档连发均 200）。重做前的 `chatFetch` 请求头、UA、鉴权、请求体逐字一致，差异只在这个 id 映射。
- `src/constants.mjs`：`PUBLIC_MODEL_IDS` 改为 `deepseek-v4.1-flash-1017 → deepseek-v4.1-flash-1017`；`API_MODEL_IDS` 改为别名 `deepseek-v4.1-flash → deepseek-v4.1-flash-1017`；`FALLBACK_MODELS` key 改 `deepseek-v4.1-flash-1017`。
- `src/models.mjs`：`UNAVAILABLE_IDS` 移除 `deepseek-v4.1-flash-1017`；`publicModelIdOf` 支持旧别名映射到公开 id；`apiModelIdOf` 支持别名到真 id；`liveModels` 用 `apiModelIdOf(id)` 作为 `api.id`（目录里旧裸 id 与 1017 都归到同一公开条目）。
- `src/chat.mjs`：新增 `rateLimitWindowMsOf`：上游报文 `1 per minute` → 60 秒、`N per second` → `1000/N` 毫秒，作为没有 `Retry-After` 时的冷却时长（优先级：`Retry-After` > 报文窗口 > 60 秒）；新增 `errorExcerptOf`：非 2xx 文案取 JSON `code: message` 单行摘要，脱敏、截断 200 字、按词边界；`error.message` 只带一条中文提示（有分类 hint 用 hint，否则 `diagnose`），不再重复拼「被限流，稍后重试或换账号」+ hint 两句；429 hint 精简为「已限流并暂停该账号约 N 秒，冷却期内请求不再发往上游；稍后会自动恢复，也可以先切换到其他模型。」
- 不做插件内等待重试、不做排队/节流/多账号轮换（根因修复后上游不再限流；串行限流兜底走冷却，宿主 gateway 对 `retry-after` 自带一次自动重试）。
- 测试：`tests/model-rules.test.mjs` 同步真 id 1017 断言（静态表 api.id、stripPrefix、provider.models 交集/回退/零交集、公开 id 与旧别名都发 1017、回显归一）；`tests/r3-hardening.test.mjs` 新增 81101 无 Retry-After 按窗口冷却 60 秒、文案简短不重复测试；`scripts/doctor.mjs` api.id 断言同步；全量 367 项通过。
- 文档：README / docs/internals.md / NOTICE / AGENTS 坑表同步。只改插件侧，不改宿主路由配置与账号设置。

## 0.3.9-local.20261223-r13 — 2026-12-23 流式中 InferHub.ModelArts.81011.403 按 content_filter 收尾

- `src/codearts/index.mjs`：新增内容拒绝码判定 `isContentFilterCode`（匹配 `InferHub.ModelArts.81011.403`、`ModelArts.81011.403` 与短码 `81011`）；SSE 读流在 `normalizeSseStream` 后经过新增的 `stopOnContentRefusalStream`，推理开始后遇到 81011 事件时发出明确的 `content_filter` 错误帧（type/code/status/category/hint）、`finish_reason: "content_filter"` 的 stop 帧与 `data: [DONE]` 后取消上游 reader，不透传原始 `error_code` 事件，也不再输出拒绝后的事件。
- `src/codearts/index.mjs`：非流式折叠（`foldAnswer`）遇到 81011 不再折叠成正常回答或空回复，返回 400 JSON（`error.type: "content_filter"`，带 `x-magpie-error-category: content_filtered` 与中文 hint）；首包 81011 经 `embeddedErrorStatus` 走同一 400 路径；非 2xx 的 81011 同样按内容拒绝返回，不标登录失效。`errorResponse` 在 `content_filtered` 分类下写 `error.type: "content_filter"`（对齐 magpie 的 content_filter 约定）。
- `src/chat.mjs`：OfficeAce `rewriteSseModel` 同步监听流中的 81011 事件，按同一形状的 `content_filter` 错误帧 + stop 帧 + `[DONE]` 收尾并停读上游（无回显目标时也不写 `model: null`）；非 2xx 的 81011 归入 `content_filtered` 分类并返回 400 `content_filter` 错误体；`officeAceHintOf` 优先识别内容拒绝码；导出 `isContentFilterCode`。
- 测试：新增 `tests/codearts-stream.test.mjs` 14 条（CodeArts 流中 81011 收尾、跨 chunk 切分、短码/嵌套 error、非流式折叠首包与非首包、正常流不受影响、回答文字提到 81011 不误判；OfficeAce 流式收尾、停读、id/CRLF 保留、未知模型不回写 `model:null`、非 2xx 81011、码判定），全量 475 项。
- 文档：CHANGELOG 同步；只改插件侧对话转发与测试，不改宿主路由配置与账号设置。

## 0.3.9-local.20261221-r12 — 2026-12-21 CodeArts 丢弃空 assistant 消息

- `src/codearts/index.mjs`：`prepareChatBody` 在合并相邻同角色消息前调用新增的 `dropEmptyAssistantMessages`，丢掉没有 `content`（缺失、`null`、空串、纯空白、空数组或只含空白文本片段）且没有 `tool_calls` / `function_call` 的 assistant 消息；避免上游回 `InferHub.ModelArts.81001.400`（`message[N] as 'assistant' must have 'content' or 'tool_calls'`）后宿主把该成员短暂列入失败。带工具调用或非空内容的 assistant 消息保留，调用方数组不被修改。
- 测试：`tests/codearts.test.mjs` 新增 2 条（空 assistant 丢弃并合并后续同角色消息、带工具调用的空内容 assistant 保留），全量 461 项。
- 文档：CHANGELOG 同步；只改插件请求体整形，不改宿主路由配置与账号设置。

## 0.3.9-local.20261219-r11 — 2026-12-19 OfficeAce 限流冷却体验改造

- `src/chat.mjs`：429 冷却表改为 `{ until, strikes, lastAt }`；无 `Retry-After` 时默认冷却 60 秒；10 分钟内连续收到 429 时冷却翻倍（60→120→240…，上限 30 分钟）；成功响应不再删除尚未到期的冷却，避免并发在途请求把刚写入的冷却清掉。
- `src/chat.mjs`：429 提示改为带等待秒数的中文说明（明确「冷却期内不再发往上游」「可先切换到其他模型」），本地冷却与上游 429 共用；`chatFetch` 新增可注入 `now` 供测试假时钟使用，并导出 `clearChatCooldowns`。
- 测试：`tests/r3-hardening.test.mjs` 新增 2 条（并发成功不清冷却；缺 Retry-After 默认 60 秒且连续 429 翻倍、提示可切换模型），全量 459 项。
- 文档：README / docs/internals.md 同步冷却策略与未验证边界；只改插件侧，不改宿主路由配置与账号设置。证据档：仓库离线测试；安装目录同步与重载见 STATE.md。

## 0.3.9-local.20261218-r10 — 2026-12-18 模型能力目录补全（输入模态 / 思考档）

- `src/model-limits.mjs`：新增宿主推理档词表 `HOST_REASONING_LEVELS`、`reasoningLevelsOf()`、`variantsOfEfforts()`，过滤未知档位并生成 OpenCode `variants`。
- `src/constants.mjs`：OfficeAce `FALLBACK_MODELS` 补 `image` / `reasoning` / `efforts`；`glm-5.3-flash`、`deepseek-v4.1-flash-1017`、`kimi-k3` 声明图片输入；`deepseek-v4.1-flash-1017` 为 `none/low/high/max`，`glm-5.3` / `glm-5.3-flash` / `kimi-k3` 为 `low/high/max`，`glm-5.2` 为 `none/high/max`，`glm-5.1` / `deepseek-v4-flash-0731` 只声明思考开、不列强度档。
- `src/models.mjs`：新增 `officeAceModelCapabilitiesOf()`；模型条目写顶层 `tool_call`/`toolcall`/`attachment`/`reasoning`/`modalities` 与 `capabilities.{efforts,attachment,input}`；有档位才写 `variants`（无档位不再写空对象）。
- `src/chat.mjs`：`stripPrefix` 将 `reasoning_effort` / `reasoningEffort` / `reasoning.effort` / `X-Magpie-Effort` 归一为顶层小写 `reasoning_effort`；已知无档位模型清掉该字段；未知模型原样透传。
- `src/codearts/index.mjs`：新增 `fetchThinkingVariants()` 调用网关 `POST /v1/model/thinking-variants`，按账号动态读取档位并写入 `provider.models`；`configModel` / `modelOf` 补 `toolcall`、`reasoning`、`modalities`，`glm-5.3` 系列强制 `reasoning:false`；`prepareChatBody` 归一思考档、GLM-5.3 清理字段；loader 读取 `X-Magpie-Effort`，400 点名 `reasoning_effort` 时去掉重试一次，并新增 `_internal` 导出。
- 测试与文档：`tests/model-rules.test.mjs` +4、`tests/codearts.test.mjs` +4（共 457 项）；`scripts/doctor.mjs` +4 → 71 项；README / docs/internals.md / NOTICE.md / STATE.md 同步官方规格来源与未实测边界。证据档：静态 + 离线 mock；OfficeAce 网关逐模型输入/档位未实测，CodeArts 动态档位接口按公开协议实现、未对真实账号重新请求。

## 0.3.9-local.20261218-r9 — 2026-12-18 OfficeAce 自动续费界面开关

- `index.mjs` 的 `auth.options` 新增开关 `auto_renew`（显示名「自动续费保活」，`default: false`，`placement: "top"`，带 `confirm`/`confirms` 扣款确认文案）；Magpie 供应商设置页可直接看到并切换。
- 运行时每次 `usage()` / 每日签到检查都实时读取 `magpie.option("officeace", "auto_renew")`，切换开关不用重启宿主；`autoRenewEnabled(options, env, switchOn)` 支持界面开关、`options.autoRenew===true`、`MAGPIE_OFFICEACE_AUTO_RENEW=1` 任一开启，`MAGPIE_OFFICEACE_NO_AUTO_RENEW=1` 永远优先关闭。
- 仅声明与接通界面开关；开启后仍只调用华为云 BSS 官方接口设置自动续费开关，不立即下单/扣款，不取消已有自动续费。默认关闭，未改动当前账号计费设置。
- 测试：`tests/auto-renew.test.mjs` 新增 2 条（开关声明格式/默认关/确认文案/置顶；运行时读取开关关闭不发请求、打开触发 BSS），共 15 条；`scripts/doctor.mjs` 新增 2 项开关键与 kill switch 检查（67 项）。仓库测试 449 pass / 0 fail。

## 0.3.9-local.20261218-r8 — 2026-12-18 OfficeAce 可选自动续费保活

- 新增 `src/auto-renew.mjs`：用华为云费用中心官方 BSS 接口查询账号包年包月主资源（`POST /v2/orders/suscriptions/resources/query`），只挑 `service_type_code=hws.service.type.agentarts` 且 `resource_spec_code` 含 `officeace` 的主资源；对使用中（`status=2`）资源调用 `POST /v2/orders/subscriptions/resources/autorenew/{resource_id}` 打开自动续费（`expire_policy=3`），只设置开关、不立即下单扣款、不取消已有自动续费；不传 `period_type` 时沿用资源原订购周期。
- 安全默认：`options.autoRenew===true` 或 `MAGPIE_OFFICEACE_AUTO_RENEW=1` 才启用；`MAGPIE_OFFICEACE_NO_AUTO_RENEW=1` 强制关闭。已开启、资源过期/冻结、没有 OfficeAce 资源、缺少凭据时不发写请求；6 小时 TTL 缓存，失败 15 分钟重试；错误脱敏且不抛异常；`usage()` 与每日 `checkin` 顺带检查。
- 测试：新增 `tests/auto-renew.test.mjs` 13 条；`scripts/doctor.mjs` 新增 3 项默认关闭/显式开启/kill switch 断言；仓库测试 447 pass / 0 fail、doctor 65 pass / 0 fail、语法检查通过。
- 验证档：BSS 只读资源列表在本机真实凭据上实测 200（AgentArts/OfficeAce 主资源 `status=2`、`expire_policy=0`）；`AutoRenewalResources` 写接口按官方文档实现并做离线 mock，**未在真实账号上执行写操作**。

## 0.3.9-local.20261218-r7 — 2026-12-18 OfficeAce 续期 / 401 掉登录误判修复

- `src/login.mjs`：新增 `isDeadRefreshToken()`；只有服务端明确 `STS5.1806` / `invalid refresh token` / `refresh code has expired` / `refresh token has been used` / `invalid_grant` 才抛 `signIn: "expired"`。网络错误、超时、5xx、`STS5.1804` DPoP proof 过期、响应异常等保留登录态，交给宿主按退避重试。
- `index.mjs` 的 `auth.refresh`：移除 catch-all，不再把任意续期异常统一包成「需要重新登录」；永久失效只由 `refreshOnce` 明确抛出。
- `src/chat.mjs` 的 `chatFetch`：`APIG.1009` 是模型网关 Basic AppKey/AppSecret 被拒，不触发 `renew()`（避免白耗一次性 refresh token），并在错误响应带 `x-magpie-sign-in: kept`，避免宿主把续期后的 401 标记为登录失效；普通 401 仍续期一次重试。
- 测试：新增 6 条（`refresh-client` 3、`model-rules` 2、`maas` 1）；仓库 `node --test` 434 pass / 0 fail。
- 背景：`STATE.md` 2026-12-18 的调查确认 12/17 掉登录是 catch-all 误判、12/18 掉登录是 `APIG.1009` 的 401 触发续期后被宿主标成掉线。

## 0.3.9-local.20261218-r6 — 2026-12-18 OfficeAce DeepSeek-V4.1-Flash 版本对齐（公开 id + 映射 + 回显）

- 红线五件套：`deepseek-v4.1-flash` 对齐为公开 id `deepseek-v4.1-flash-1017`（2026-12-15 模型实验室指纹判定 1017，概率 87.9%）；`api.id` 保留上游 raw id `deepseek-v4.1-flash`；旧 id `deepseek-v4.1-flash` 继续作请求别名；`staticModels` / `liveModels` / `fetchCatalogDetailed` / loader 拦截 / 回显全链路支持公开 id 与 raw id 解耦（`PUBLIC_MODEL_IDS` / `API_MODEL_IDS`、`publicModelIdOf` / `apiModelIdOf`）。
- 转发与回显：请求体里的公开 id、旧别名、`officeace/` 前缀值都在转发前映射回 raw id；2xx JSON / SSE 的 `model` 归一为请求的公开 id（旧别名请求也回显 `officeace/deepseek-v4.1-flash-1017`）；上游 raw `deepseek-v4.1-flash-1017` 仍按 `UNAVAILABLE_IDS` 排除，不影响公开 id 同名条目。
- 显示名：`DeepSeek V4.1 Flash 1017`（无厂商前缀，含公开 id 字母数字）；rate 仍按 raw id 从计费清单读取。
- 测试与文档：`tests/model-rules.test.mjs` 新增公开 id / api.id / 旧别名 / 回显映射测试；`scripts/doctor.mjs` 断言公开 id 与 `api.id`；README / docs/internals.md / NOTICE.md 同步；测试 428 pass / 0 fail。
- 验收：`node --test` 428 pass / 0 fail，`node scripts/doctor.mjs` 62 pass / 0 fail（mock / 静态档）；3426 实测与 GUI 截图待重载后补。

## 0.3.9-local.20261218-r5 — 2026-12-18 OfficeAce DeepSeek-V4.1-Flash 显示名日期版本

- `src/constants.mjs`：`deepseek-v4.1-flash` 的静态显示名从 `DeepSeek-V4.1-Flash` 改为 `DeepSeek-V4.1-Flash-1017`；依据 2026-12-15 模型实验室指纹判定 `deepseek-v4.1-flash-1017`（概率 87.9%）。此前宿主 `settings.json` 的 `officeace/deepseek-v4.1-flash = DeepSeek V4.1 Flash 1017` 覆盖丢失。
- `tests/model-rules.test.mjs`：断言 `deepseek-v4.1-flash` 静态显示名带日期版本 1017。
- 宿主设置：用 `magpie model name 'officeace/deepseek-v4.1-flash' 'DeepSeek V4.1 Flash 1017'` 恢复 `settings.json → modelNames` 覆盖。
- 同步安装目录并重切补丁；验证：仓库与安装目录 `node --test` 426 pass / 0 fail，doctor 61 pass / 0 fail。

## 0.3.9-local.20261218-r4 — 2026-12-18 OfficeAce 上下文归一

- OfficeAce `FALLBACK_MODELS` 补 7 个已知模型公开上下文：`glm-5.1` 202,752（→ `203K` tag），`deepseek-v4.1-flash` / `kimi-k3` 1,048,576，其余 1,000,000；`liveModels` 在目录缺上下文时用已知规格补全，目录真实值优先；未知模型仍不写 limit/tag。
- 经 `model-limits` 统一归一：>=1,000,000 写 1,000,000（前端显示 `1M`，不再出现 `1.0M`），<1,000,000 保留真实值并带 K tag；不猜输出上限。
- `tests/model-rules.test.mjs` 与 `scripts/doctor.mjs` 同步断言：426 项测试、doctor 61 项通过。
- 注：magpie 设置里 `officeace/deepseek-v4-flash-0731` 的显示名覆盖不含公开 id，前端会追加 raw id 后缀；已用 `magpie model name ... --reset` 还原为插件自带名称。

## 0.3.9 — 2026-12-17 仓库文档整理

不改插件代码与测试语义，只按私人仓库模板统一文档与元数据：

- `README.md`：居中标题、徽章与私人仓库说明；重排为通道（codearts 为主、officeace 保留）→ 模型目录 → 登录与续期 → 额度 → 签到与插件选项 → 安装与测试 → 目录结构 → 已知限制 → 许可与来源；保留原参考源表格与既有检查关键字。
- `NOTICE.md`：改为上游基线、本地修改清单、第三方 MIT 声明、参考源与免责声明。
- `package.json`：仓库地址改为 `github:magpie-provider-Zey/magpie-officeace`，补 `homepage` / `author` / `bugs`，`files` 加入 `assets`；`version` 仍为 0.3.9，脚本不变。
- 新增 `assets/icon.png`（取自原 `magpie.icon`），`.gitattributes`（LF、PNG 二进制）；`.gitignore` 补常见临时目录；CI 改为自包含的语法检查 + `node --test tests/*.test.mjs` + `npm pack --dry-run`。
- 验收：`node --test "tests/*.test.mjs"` 401 项通过、0 失败；`node scripts/doctor.mjs` 通过；`node scripts/check-ua.mjs .` 失败 0；详见本次整理报告。

## 0.3.9-local.20261217-r3 — 2026-12-17 第三轮本地加固

主目标 `codearts`（华为云码道），同包 `officeace`（果办）同步补脱敏、安全默认与 chat 限流冷却，不改模型对外 id。

改了什么：
- **回显与 SSE（P0）**：`echoedModelOf` 只重写与请求等价/已知显示名的 `model` 回声为请求 id，未知或真实换模型原样透传（流式逐事件、折叠 JSON 同规则）。新增 `normalizeSseStream`：跨 chunk 逐行保留 LF/CRLF/空行，多行 `data:` 拼接后解析，`[DONE]` 完整即停读并取消上游，上游未发 `[DONE]` 时补齐。`parseSseEvents` 支持多行 data；JSON 与 SSE 双写 `reasoning_content` / `reasoning`。
- **错误与脱敏（P1）**：新增 `src/redact.mjs`（Bearer/Basic/JWT/签名串/华为云 AK/SK/security_token/refresh_token/modelAppKey/DPoP 私钥/手机号），应用到错误文案、上游正文摘要、登录失败原因与日志。429 解析并透传 `Retry-After`（秒/HTTP 日期）并记账号冷却（上限 30 分钟，冷却期不发上游）；402/403（风控/内容过滤/权限）/404/5xx/Timeout/Abort 中文 hint（`x-magpie-error-category` / percent-encode `x-magpie-error-hint`）；captcha 如实上报不代解。
- **请求韧性与目录（P1）**：CodeArts 模型目录加 TTL（默认 5 分钟）+ single-flight + last-good（失败不缓存、不覆盖旧目录）；SSE 首包 60 秒 / 空闲 120 秒超时（输出前 504；输出后以 TimeoutError 结束流且不自动重试）；`output handedOver` 后不再重试。OfficeAce `chatFetch` 同步 429 Retry-After、账号冷却与脱敏。
- **安全默认（P1）**：CodeArts 自动邀请默认关闭（需 `options.invite=true`）；OfficeAce 自动更新默认关闭（需 `options.autoUpdate=true` 或 `MAGPIE_OFFICEACE_AUTO_UPDATE=1`）；自动领取个人体验版默认关闭（需 `options.autoTrialClaim=true` 或 `MAGPIE_OFFICEACE_TRIAL_CLAIM=1`）；签到仍只由 magpie 调度。README/docs 文档化账号与凭据处理（不导出凭据、`authFile` 只读、缓存/台账不含凭据）。
- **工程**：新增 `scripts/doctor.mjs`（只读离线自检，不输出凭据）与 `scripts/probe-live.mjs`（经 3426 的只读 `GET /v1/models`，拒绝直连 3425）；`package.json` 增加 `check` / `doctor` / `probe` 脚本与 `files` 里的 `scripts`；README 补 CodeArts 模型表/文件对照/选项/已知限制/测试命令；NOTICE 更新；`docs/internals.md` 补并发节流核对、SSE/超时/错误/目录缓存/安全默认。

怎么验证：
- `node --test "tests/*.test.mjs"`：全部通过（含既有 361 项与新增 redact / r3-hardening / safe-defaults / doctor-probe 用例），0 失败，exit 0。
- `node scripts/doctor.mjs`：通过，0 失败；`node scripts/check-ua.mjs .`：失败 0（保留原有 2 条警告）。
- 改动与新增 `.mjs` 文件 `node --check` 全部通过。
- 补丁集 `plugin-patches/magpie-officeace/` 在 `_upstream/officeace-0.3.9` 临时副本上实测 `git apply --check`、apply 与 `reapply.ps1` 通过。
- 证据档位：单元/端到端 mock + 静态审查；未重载插件、未发真实上游请求。

未验证：
- 未执行 `magpie plugin off/on`、未重启网关；运行中的 3425 是否加载新代码未验证。
- 未对真实上游压测首包/空闲超时、429 冷却阈值与 `Retry-After` 解析、403 分类文案。
- `scripts/probe-live.mjs --run` 未执行；真实会话里的 `model` 透传后宿主 swapped 判定未测。
- 临时 AK/SK 续期与 IAM 手机号读取逻辑未改，但未做真机续期回归。

## 0.3.9 — 2026-12-05

**给带工具调用的请求默认加 `tool_stream: true`（#54）：GLM-5.x 会把 `delta.tool_calls` 憋到整段参数
生成完才发，生成超过约 60 s 就撞上网关空闲超时，连接被切断 —— 下游已收到字节，宿主无法透明重试，
agent 每次都在同一个地方再断一次。**

- **实测（本机 0.3.8 + `glm-5.3-flash`，走插件自己的 `loader.fetch`）**：600 行 `write_file`，
  不带该参数时**最大静默 43.3 s**、67 个 chunk，参数在最后一块一次到达；带上之后
  **最大静默 1.0 s**、3630 个 chunk，而且整轮更快（46.7 s → 41.5 s）。
- **五个模型都 200**：`glm-5.3-flash` / `GLM-5.2` / `kimi-k3` / `deepseek-v4.1-flash-1017` /
  `openpangu-2.1-pro`，带上这个参数无一被拒。
- **非流式（fold）路径不受影响**：同一请求带与不带都返回 `tool_calls=1`、`arguments` 3617 B、
  JSON 可解析且完整。
- **无 tools 时不加**（没有工具它没有意义），**调用方显式设了 `tool_stream: false` 就不覆盖**。

## 0.3.8 — 2026-12-03

**修复 0.3.6 起「续期成功却没落盘」：`persistCredential` 传的是扁平对象，而宿主只认 OpenCode SDK 的 `{ path: { id }, body }` —— 新凭据一个字节都没存，下一次 `auth.refresh` 照样 `STS5.1806`，用户只能重新登录。**

- **调用形状**：`client.auth.set({ path: { id: "officeace" }, body })`。`host.js` 的 `makeClient`
  用 `opts?.path?.id ?? opts?.id ?? opts?.providerID` 取 key、`opts?.body ?? opts?.auth` 取记录，
  **两个都拿不到就什么都不做，仍然回 `{ data: true }`** —— 所以 0.3.6/0.3.7 既不报错也没有日志，
  看上去像保存成功了。同包的 `src/codearts` 一直用的是正确形状。
- **异步失败要接住**：`auth.set` 返回 Promise，原来的 `try/catch` 只拦同步异常。
- **测试的假宿主改成照宿主规矩办事**：拿不到 `path.id`/`body` 就不记录。这条改动让 #58 的测试
  在错误实现下真的会红 —— 已验证回退成扁平形状时 `chat renew` 那条立刻失败。
- 贡献者 [@cy078891](https://github.com/cy078891) 定位并提交（PR #63），附 magpie 宿主源码依据。

## 0.3.7 — 2026-12-01

**修复对象形式 `tool_choice` 一律 400（issue #61）：Responses API 的调用方在「必须调用某个工具」时下发的就是这个形状，而码道路由只接受字符串形式 —— 整轮被拒，还被映射成 502 交给 magpie 做 failover，一路重试到预算耗尽（报告人实测 28 次、每次 1m40s–3m）。**

- **`sanitizeUnsupportedParams()` 把对象形式的 `tool_choice` 折成 `"required"`**：这是上游唯一接受、
  且保住「必须调工具」语义的形式。实测（`speed`，用不需要工具的提示词）：`"auto"` 直接作答、
  **不调用**工具；`"required"` 强制调用、`tool_calls=1`；legacy `function_call: {name}` 回 200
  但被**静默忽略**。
- **同时丢弃对象形式的 legacy `function_call`**：它既然被忽略，留着只会让调用方以为工具被强制了。
- 位置在 `shortenToolNames()` 之后（`prepareChatBody` 原有顺序）：工具名截断先跑完，再把整个
  `tool_choice` 折成字符串，两条逻辑互不打架。
- 顺带修一条时间炸弹测试：`tests/trial-auto.test.mjs` 里写死的 `expired_time: 2026-11-30`
  到期后会让两条断言与代码无关地变红（本机 2026-12-01 起已经红了，`main` 上同样 2 fail）。
- 定位与取舍依据来自 [@ywolang000](https://github.com/ywolang000) 在 #61 里的实测矩阵
  （五模型同码、`"required"` 强制调用而 `"auto"` 不调、转换必须排在 `shortenToolNames` 之后）。

## 0.3.6 — 2026-11-29

**修复续期后凭据没写回（#58）与 `APIG.1009` 被当成登录失效（#59）。**

- **#58 续期后调用未定义的 `save()`**：`loader` 的 `renew` 与 `checkin` 的临期续期都调了 `save()`，
  而这个函数在文件里根本不存在 —— 续期一成功，旧 refresh_token 已在服务端作废，新的一份却没交给
  宿主，宿主手里留着作废的 token，下一次 `auth.refresh` 直接 `STS5.1806`，只能重新登录。
  现在两处都走 `persistCredential()`（`client.auth.set`），并在 `refreshOnce` 的 `persist` 回调里
  **STS 成功即刻**落盘，不等 modelInfo。签到的空 `catch` 也补上了日志。
- **#59 `APIG.1009` 不再报 `signIn: "expired"`**：`/v2/models` 走的是 `modelAppKey:modelAppSecret`
  Basic 认证，与 OAuth/STS 登录态无关。`fetchCatalog()` 现在保留响应正文与条目代码，`models()`
  遇到 `APIG.1009` 只退回静态表、不再把账号标成「需要重新登录」。对话侧 `diagnose()` 同步改成
  「模型密钥被拒，不是登录失效」。
- 回归：`tests/maas.test.mjs` 新增 3 条 —— 续期成功必须有 `client.auth.set` 且带新 refresh_token；
  `/v2/models` 401 `APIG.1009` 退回静态表且不抛 `signIn`。

## 0.3.5 — 2026-11-26

**修复自动更新的孤儿锁与失败静默（issue #55）：更新子进程挂住或插件宿主重启后，锁永久留存、
节流永不生效，于是每次插件重载都再起一个 `magpie plugin update` —— 实测单日吃掉 ~90GB 计费流量。**

- **锁改为按子进程 PID 判定存活**：`takeLock` 现在写 `{ pid, child, at }`；`lockHeld` 依次看
  `child`（`magpie plugin update` 子进程）→ `pid`（插件进程）的存活（`process.kill(pid, 0)`，
  `EPERM` 算活着），两者都没有才退回时间戳。持有者死了 = 孤儿锁，**立刻接管**，不再等 10 分钟
  「自愈」—— 旧逻辑在持有者死亡后的那 10 分钟里仍然会挡住更新，10 分钟后又会与还在跑的子进程
  并发。接管时新锁记 `tookOver`，排障能看出接的是谁的锁。
- **`spawn` 之后立刻写 `lastAttempt`**（这是风暴的直接放大器）：旧写法只在 `exit` 回调里写，
  子进程挂住时那回调永不触发，6 小时节流形同虚设 ⇒ 每次插件重载都再 spawn 一个全量
  `plugin update`。现在 spawn 完就写，`state.childPid` 一并记下。
- **看门狗**：父进程还活着时，`LOCK_MS`（10 分钟）超时就 `kill` 子进程、释放锁，记
  `reason: "timeout"`。
- **`writeAutoState` 不再完全静默**：返回布尔，写失败这件事本身要能查（写失败 = 节流失效）。
- 本机实测：`~/.cache/magpie/officeace-auto-update.lock` 里那把 `{"pid":60772,…}`（2026-11-20
  留下、进程已死 143 小时）在新判定下是 `lockHeld=false` —— **因为持有者死了**，而不是因为过期。

## 0.3.4 — 2026-11-20

**重新打包 0.3.3：同一个版本号不会让已装的 magpie 重拉代码，三处边界修复到不了用户手里。**

- **内容与 0.3.3 完全相同**：`runsOut` 夹到承载窗口自己的剩余；`.trial` 桶（不带到期时间）也算活桶；
  每个活动桶各自带自己的失效时刻。
- **为什么必须换版本号**：`github:` 安装按 `package.json` 的 `version` 判缓存，同版本号重装会命中
  bun 缓存 —— 本机装的就是 `@GH@MYCF711-magpie-officeace-34570bd`（只有 #48），`magpie plugin list`
  却显示 0.3.3。见 AGENTS.md 坑表第 13 条。

## 0.3.3 — 2026-11-20

**修复 OfficeAce 每日签到积分在「到期前用完 / Use before expiry」里被 30 天套餐桶压住。**

- **最长命窗口带上最快作废的桶**：OfficeAce 把套餐桶和签到桶做成两个独立窗口。50 分今天（约 4 小时后，实际是 5→4→3 的倒计时）作废，300 分 30 天后才到期；magpie 按每个窗口取最紧的 pace，30 天的 0.139 会压掉当天的 25。现在把签到桶的剩余量和到期时刻挂到**到期最晚**的窗口的 `runsOutAt` / `runsOut`，magpie 会把它折进这个窗口的 pace，50 分先被烧掉；各窗口自己的 `resetsAt` 不变，卡片显示不变。
- **用完的桶不把账号归零**：签到桶烧完后仍是一个 `used: 100` 的窗口，会把账号 pace 变成 0、掉进「已用完」层。现在只要有活着的桶，就把剩余为 0 的桶标 `aside` 收进折叠区；全部用完时仍保留已用尽的读数，不会把空号当成新号。
- **`runsOut` 夹到主窗口自己的剩余**：失效量取「最快作废那桶的剩余」与该窗口自身剩余的最小值，与 codearts 的 `Math.min(lapse.credit, left)` 同构 —— 否则主窗口只剩 5 分时会报「50 分即将失效」。
- **`.trial` 桶（不带到期时间）也算活桶**：它不进 `runsOutAt` 的挑选（没有到期时刻可挂），但能阻止「用完的签到桶把账号归零」—— 只有体验版 + 签到桶的账号同样受修。
- **每个活动桶各自带上自己的失效时刻**：主窗口一次只能承载一个 `runsOutAt`，同时有「签到 50 分（今天）」和「周末加码 300 分（明天）」时第二批会丢。现在每个还有剩余、没到期的活动桶都给自己带 `runsOutAt` / `runsOut`；主窗口仍承载最早那批，它烧完后改承载下一批（失效量跟着换）。
- 回归：`tests/maas.test.mjs` 新增用例 —— 月窗口记住签到桶的 50 分/到期时刻；签到桶用完变 `aside`，月窗口不再挂 `runsOut`；主窗口只剩 5 分时 `runsOut` 夹到 5；只有 `.trial` 桶时签到桶同样收进折叠区；双活动桶各自带失效时刻、最早那批烧完后主窗口改挂下一批。

## 0.3.2 — 2026-11-15

**修复码道 CodeArts 真实对话稳定 400 `InferHub.001001005.400`：连续两条 user 消息被拒。**

- **根因是轮次形状，不是参数**：`/api/v1` 只收严格 `user` / `assistant` 交替的对话。实测
  （同一账号、同一模型、body ≈ 120 B，逐项只改形状）：`[user:"hi"]` 200、
  `[user:"hi",user:"hello"]` **3/3 400**、`[user:"hi\n\nhello"]` 200、
  `[user,assistant,user]` 200、`[developer,user,user]` 与 `[system,user,user]` 400。
  换成中性长文（2×300 到 3×10000 字符）同样 400，单条 30000 字符反而 200 ——
  排除长度、内容与角色名，只剩「两条 user 相邻」。
- **签名前合并相邻同 role 消息**：`prepareChatBody` 新增 `mergeConsecutiveTurns`，把连续的
  `user` / `system` / `developer` / `assistant`（不带 `tool_calls` / `function_call`）用
  `\n\n` 拼成一条；多模态 `content` parts 直接拼接。`tool` 消息与带 `tool_calls` 的 assistant
  **永不合并** —— 它们靠 `tool_call_id` 配对。合并无损：调用方说的每个字都还在。
- **端到端复验**：归档里那条真实失败请求（117 KB、7 条消息、57 个 tools、
  `max_completion_tokens=128000`）经 `prepareChatBody` 处理后重放 → **200**；修复前是 400，
  智能路由在同一请求上 15 次全失败（5 个账号 × 3 轮）。
- 回归：`tests/codearts.test.mjs` 新增五个用例 ——「连续同 role 合并」「已交替不动」
  「tool_calls 不合并」「多模态 parts 拼接」「prepareChatBody 输出已合并」。

## 0.3.1 — 2026-11-14

**修复码道 CodeArts 聊天稳定 400 `InferHub.001001005.400`（The request param is invalid）。**

- **输出上限按 /api/v1 收紧到 32000**：`MAX_OUTPUT_TOKENS` 从 `65536`（/api/v2 的范围）改为 `32000`。
  实测（2026-11-13，同一账号、同一 STS 签名，deepseek-v4.1-flash / kimi-k3.1-pro / glm-5.3 /
  openpangu-2.0-pro 四个模型一致）：`max_tokens` 32000 回 200，32001–32768 回
  `InferHub.001001005.400`（约 0.3 s，生成前校验）。模型目录 `GET /v1/model/builtin` 自报的
  65536 不是聊天端的值，不能直接当 `max_tokens` 上报给宿主或下游客户端。
- **额外两族参数同样会被 /api/v1 拒（同一个错误码）**，现在在签名前就地清洗：
  `seed` 只放行 0 / 1（其它值 `42`、`"42"`、`42.0`、`-1`、`2048`… 都 400，实测 3/3），
  `stop` 只收单个字符串（数组形态 `["\n"]`、`["x","y"]`、甚至 `[]` 都 400，实测 3/3）。
  单元素数组按同义转成字符串；空数组 / 多元素数组无法表达则丢弃。注：`stream: false`
  的折叠路径会把 `seed` 丢掉，所以非流式调用掩盖了 `seed` 这一族，`stop` 数组则仍然 400。
- **`max_completion_tokens` 与 `max_tokens` 同样按 32000 夹**。本机配对复测进一步确认：
  `max_tokens=32000` 为 200、`32001/65536` 为 400；同一模型当前的 `max_completion_tokens=32001/65536`
  仍可为 200。真正让真实对话失败的是宿主按旧目录额外写入的 `max_tokens=65536`；两个键都夹可避免形状差异。
- **泛化 400 正确交给智能路由**：请求适配后仍出现 `InferHub.001001005.400` 且文案是
  `The request param is invalid, Please check it` 时，无论 HTTP 400 还是 200 SSE 内的错误事件，
  都按 scaffold 返回 **502** 让 magpie 换号/换模型；`RANGE_VALIDATOR` 等明确客户端错误仍为 400。
- **流式回答不再为空**：上游 `choices[].text` 是截至目前全文的累积快照，不是逐块增量；
  折流只取新增后缀（非前缀则整体替换），流式转发重写为标准 `delta.content`，旧 delta 形状继续兼容。
  这修复了参数 400 修好后仍可能出现的 `200 + content:""`。
- **贡献保留**：参数矩阵与修复来自 **@Muki182** 的 PR **#40**（原始提交 **a551bf2**）；
  快照适配来自 **@rwjxrj** 的 PR **#35**（原始提交 **298b200**）。发布提交以 `Co-authored-by`
  记录两位作者并保留原 PR / SHA 引用；只选取快照相关代码，不带入旧版 `normalizeMessages` / 版本号改动。
- 回归：`tests/codearts.test.mjs` 新增「上限钉死 32000」「seed / stop 清洗」及真实错误形状测试；钉住
  `MAX_OUTPUT_TOKENS === 32000`，防止以后又改回 65536。

## 0.3.0 — 2026-11-13

**CodeArts 自动邀请 + 签到契约；OfficeAce 第二登录入口 + 一次性隔离窗口。**

- **第二登录入口**：`auth.methods` 现在是两个入口 —— 主入口「华为云账号」保持原行为
  （先复用 OfficeAce 客户端登录态 / 已保存凭据，都不行才走华为云 OAuth）；第二入口
  「添加其他华为云账号」**跳过凭据复用探测**，直接走华为云 OAuth。
- **一次性隔离窗口**：第二入口每次点击都用 `mkdtemp` 在系统临时目录建一份全新的 Chromium
  `--user-data-dir`（`officeace-isolated-login-*`），不读、不复制、不删除日常浏览器的
  profile / Cookie / LocalStorage，也不开 CDP 调试端口；返回 `opened: true`（插件自己开窗，
  宿主不再用系统浏览器）；OAuth 完成 / 失败 / 取消都在 `callback` 的 `finally` 里关掉**本次**
  进程并删除**本次**临时目录；启动失败如实返回失败，不回退日常浏览器，并 `close()` 取消授权码轮询。
  实现见 `src/isolated-login.mjs`，回归见 `tests/isolated-login.test.mjs`（18 条，含 Linux 事件循环
  必须 ref 等待定时器的独立 Node 进程回归，以及 Windows/POSIX 浏览器路径名兼容）、`tests/add-account.test.mjs`（3 条）与 `tests/login-cancel.test.mjs`。
- **签到归属写清**：「每日自动签到」开关（magpie 设置 → 用量）与每账号行的「立即签到」按钮
  由 **magpie 宿主**在插件实现 `auth.checkin` 时提供；插件**不写定时器**、**不新增重复开关**，
  只实现 `auth.checkin` 的一次领取（临期先续期；今天已经领过也按最新契约返回 `claimed` + `credit:0`，不重复记账）。
- **贡献保留**：Issue #31 的根因（日常浏览器会话让「加号」静默换回旧账号）与第二入口建议
  来自 **@manjughosa**；基础修复与回归（两个入口的拆分、`tests/add-account.test.mjs`、
  `tests/maas.test.mjs` 的两入口断言）来自保留 PR **#37** 的 commit **12dc8ea**；本次在其上
  补齐一次性隔离窗口（`src/isolated-login.mjs` + `authorize({ isolated: true })` 接线）。
- **CodeArts 邀请模式**：新增 `auth.options[].invite_mode`（默认关、`placement:"top"`）。关闭时使用
  最新注册账号的邀请链接，没码则在 `ask()` 阶段通过官方 `INVITE_USER` 活动与
  `POST /v1/ops/invite/generate`（`channel:"WEB"`）取码，失败回退上一个可用账号再到预留码；
  开启时只使用 magpie「Make first」首选账号，失败只回预留。新账号 OAuth 成功后用
  `confirm-by-code` 建立邀请关系；登录前已存在的账号重登跳过确认，失败不影响登录。协议与接线回归见
  `tests/codearts-invite.test.mjs`（36 条）与 `tests/codearts-invite-wire.test.mjs`（5 条）。
- **边界**：邀请能力仅属于 CodeArts；OfficeAce 域没有对应协议，未伪造同名选项或端点。
- **贡献历史随本 PR 一起合并**：PR #37 的原始提交 `12dc8ea` 直接作为本分支基座，后续功能与
  隔离修复追加在其上，以 merge commit 合入，保留作者与提交历史，而不是只复制代码文本。

## 0.2.9 — 2026-11-10

- **修复码道 CodeArts 聊天返回 `400 InferHub.APIG.0101.404`**：聊天基址从 `/api/v2` 切换到已发布的 `/api/v1`。同一账号、同一模型、同一签名逻辑的隔离 A/B 中，v2 返回上述 400，v1 返回 200 并回显 `deepseek-v4.1-flash`；新增固定端点的防回归测试。
- **公开仓库与 npm 包脱敏**：真实凭据前缀、订单号、非示例手机尾号、IAM / 租户 / 网关标识统一替换为合成夹具；协议字段形状与平台功能常量保持不变。

## 0.2.8 — 2026-11-05

**图标里的 `HUAWEI` 文字提亮**

华为官方图是红色花瓣 + 黑色 `HUAWEI` 文字；深色主题下花瓣看得见、文字是黑的。现在把黑色部分提到 `#e5e7eb`（浅灰），红色保留，裁边后撑满 96×96。

## 0.2.7 — 2026-11-05

**卡片图标换成华为云官方图；`magpie.summary` 改成按语言的对象**

- 图标：原来是手工 PNG 的旧版，现用 `www.huaweicloud.com` 的官方 96×96 图，等比放到
  128×128 透明画布内嵌为 data URI（9.9 KB），在 magpie 的 36×36 圆角格子里不留底板边。
- `magpie.summary` 由字符串改成 `{"zh": …, "en": …}`。yetone/magpie#394 的 `ownSummary`
  读的是 `map[string]string`，字符串会被整个丢掉——所以 **0.2.6 之前即使写了 summary，
  卡片上也显示不出来**；改成对象后中英各一（153 B / 157 B，上限 300）。

## 0.2.6 — 2026-11-04

**出站 UA 全部换成官方客户端 UA（同步脚手架 0.3.10 的坑表第 38 条）**

- 上游网关按 `<product>/<version>` 形态识别「第三方客户端」，命中即回
  `403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}`；而 magpie 给插件宿主
  的 UA 固定是 `magpie/<version>`，插件不显式覆盖就原样透传，同样命中
- 本仓库所有打上游的出站点改为显式带**官方客户端** UA；不再出现 `<包名>/<版本号>`、
  `node`、`Bun/…` 或截断的 Mozilla
- 新增 `scripts/check-ua.mjs`（`npm run check:ua`，0 = 合规）、`AGENTS.md` 坑表第 15 条、
  `CHECKLIST.md` 的 UA 勾选项

## 0.2.5 — 2026-10-31

- **码道 CodeArts 图标四角透明**：源图是带黑色圆角底的方块，之前按方裁切把四角外的黑色带进了画布，放进 magpie 圆角格子后四角露黑。现在按 24 px 圆角 alpha 遮罩（对应源图 18/96）把圆角外全部置为 alpha=0，四角像素 `(0,0,0,0)`，内容 bbox 仍为 `(0,0,128,128)`。

## 0.2.4 — 2026-10-31

- **图标改为满格（无 margin）**：`华为云 HUAWEI` 卡片图标去掉四周 padding（花瓣按宽度铺满 128×128，上下按比例留透明）；`码道 CodeArts` 重新按圆角方块的真实边界裁切（x 40–136 / y 72–168），不再带上方的黑色条带；`果办 OfficeAce` 原本就是满格，未动。三者都是 128×128 透明 PNG data URI。

## 0.2.3 — 2026-10-31

- **显示名改用 `magpie.name`，包名回到 slug**：`package.json.name` = `magpie-officeace`（bun 依赖键不再含空格/中文，`magpie plugin update` 不再报 `unrecognised dependency format`）；显示名放在 `magpie.name` = **华为云 HUAWEI**，并由 `magpie.summary` 说明双 provider。`magpie plugin list`/GUI 卡片按 `magpie.name` 显示；provider 名保持 `码道 CodeArts` / `果办 OfficeAce`，图标保持 0.2.2 的三级设置。

## 0.2.2 — 2026-10-31

- **图标分三级**：插件卡片图标（`package.json` 的 `magpie.icon`）改为**华为云 HUAWEI** 的红色花瓣标志；`codearts` provider 用**码道 CodeArts** 的方形标志（客户端素材裁切，128×128）；`officeace` provider 保留原来的果办橙色图标。没有独立图标的 provider 会回退到插件级（华为云）。两处 data URI 都远小于 magpie 的 1 MB 上限。

## 0.2.1 — 2026-10-31

- **英文部分照抄官方品牌字样**：`华为云 HUAWEI`（HUAWEI 全大写）、`码道 CodeArts`、`果办 OfficeAce` —— 与华为云官网首屏/产品页一致。
- **显示名调整（只改显示，不改包名/provider id）**：卡片标题从 `OfficeAce` 改为 **`华为云 HUAWEI`**（`package.json.name`，git 安装时它就是卡片标题；npm 包名仍是 `officeace-auth`，已装用户不用重装）。provider 名称：`officeace` → **果办 OfficeAce**，`codearts` → **码道 CodeArts**。`registry-entry.json` 的 `name`/`providers`/摘要同步更新（现在列出两个 provider）。
- **模型别名去重**：CodeArts 的 agent 列表同时给出 `deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-1017`（同一模型、同名同倍率），以前两条都列。现在按 `normalizeModelId` 的基名去重：账号 benefit/注册 id 优先，否则保留裸 id —— 实测该账号 10 → 9 条。
- **可读的账号名**：`codearts` 的 `usage().user` 有手机号就显示打码手机号，否则显示 accountId 尾 6 位（`…543210`），不再出现完整 `iam::…`；`officeace` 同样加了尾 6 位兜底。
- **插件自动更新**：magpie 只自动更新 `@magpie-community/*`；本包复刻 `magicrew` 的 `src/auto-maintenance.mjs` —— 读 `plugin-updates.json` 的 `waiting`，调 `magpie plugin update`，成功后补 `updated[]`（「已自动更新」徽章读它）。找不到 magpie exe 时静默记 `no-magpie-exe`。
- **核实「officeace 模型 14 → 7」不是回退**：`src/models.mjs` 自 0.1.20 起未变；同一台机器、同一账号 138****8000，装 0.1.26 与 0.2.0 跑 `magpie plugin list` 都是 **7 models**。7 是设计值（`/v1/model-token-rates` 白名单 ∩ `/v2/models` 目录，README 与 internals 都写 7）。14 只可能是旧构建/旧缓存（静态表 10 ∪ 实时 7 去重后正好 14），不是本次合并引入的。

## 0.2.0 — 2026-10-31

- **合并双平台：一个包同时提供 `officeace` + `codearts` 两个 provider** —— 包名/目录仍是 `magpie-officeace`，两个 provider id 不变（现有 `plugin-auth.json` 记录无需重登）。`codearts`（华为云码道）提供 OAuth 登录、模型目录/额度/每日领取签到，代码在 `src/codearts/index.mjs`；`officeace` 保留 0.1.26 的全部能力（client-subscription 自动接模型、个人体验版自动领取、OfficeAce 客户端登录态复用、MaaS 标记语义）。登录入口统一走 `src/login-method.mjs`（当前浏览器实现，后续可接内置登录）。

## 0.1.26 — 2026-10-31

- **新增：缺「个人体验版」时自动免费开通** —— `usage()`（首次读额度）与 `authorize()`（登录后/复用客户端登录态时）会检查 `GET /v1/subscription` 的 `skus`：只有明确没有 `officeace.personal.package.trial`（或该条已过期）时，才调 `POST {CLAW_BASE}/v1/subscription/period` 下单（免费 0 元、MONTH×1、auto_pay:1）。每个账号每进程只尝试一次（失败不重试，结果缓存在内存）；下单前后各重读 skus 确认。真机实测（138****8000）：下单 200 `{status:"PAYING"}`，约 5 秒后 `subscribe_status=SUBSCRIBED`、`skus` 出现 `个人体验版`（500 分 + 200 次联网搜索/30 天），`usage()` 显示「个人体验版 · 剩 500 / 新用户福利 4000 / 签到 100」——与 4000 福利不冲突。`loader()`/chat 不触发写操作。

## 0.1.25 — 2026-10-31

- **新增：自动接入模型（登录即得 MaaS key）** —— 登录/加载账号时如果 `client-permission-validate` 没有 `model_info`，插件自动调 `POST {CLAW_BASE}/v1/claw/client-subscription`（`x-subscription-type: v2`、V11 签名、body `{}`，与 OfficeAce 客户端登录后「开通」按钮同一个端点）拿到 `model_info.model_auth_info`，写回账号 —— 不需要打开 OfficeAce 客户端 UI。真机实测：138****8000 / 138****8000 / 138****8000 三个原本「未接入 MaaS」的账号自动接入后，`client-permission-validate` 均返回 model_app_key，网关 `/v2/models` 均 200（25 个模型）；插件 `usage()` 不再标「未接入 MaaS」，`models` 含 deepseek-v4.1-flash。

## 0.1.24 — 2026-10-31

- **新增：复用 OfficeAce 客户端登录态** —— 点「重新登录」时先读 `~/.office-claw/session.cookie`（DPAPI，只读）拿 `oc_sid`，请求本地 `https://127.0.0.1:3003/api/islogin` 判断客户端当前登录的账号；若 magpie 里已有该 `account_id` 的凭据，就直接完成登录 —— **不打开任何登录页**。客户端没开/没登录/账号不匹配才回退华为云 OAuth。实测：客户端登录的是 138****8000，`authorize()` 约 2 秒返回 `opened:true`、`url:`、说明「已复用 OfficeAce 客户端的登录态（138****8000），无需再次登录」，callback 直接 success。另查：leveldb 的 `office-claw-sessionId` 是过期 Bearer（401），当前 `sessionId` 只能调本地 `/api/messages` 会话协议（非 OpenAI 兼容），聊天直连未采用。

## 0.1.23 — 2026-10-31

- **修复：缺 modelAppKey 时不再误标「已退出登录」** —— 以前 `usage()` 在 `maasMissing` 时返回 `signIn: "expired"`，magpie 于是显示「已退出登录 — 请在此账号上选择重新登录」，但这些账号的 STS 凭据是好的（额度、签到正常），只是云端没下发 model_info（例如 138****8000 / 138****8000 / 138****8000）。现在只标 `plan: "未接入 MaaS"`，并说明「用这个账号打开一次 OfficeAce 客户端接入模型」；只有 refresh_token 真失效才要求重新登录。另：旧记录补全现在会对四个号逐个验证（138****8000 云端有 model_info → 自动恢复可用；其余三个云端确实没有，如实显示）

## 0.1.22 — 2026-10-31

- **修复：老记录不再被误判「未接入 MaaS」** —— 旧版插件写的记录可能只有 STS、没有 `modelAppKey`（例如 138****8000），但云端 `GET /v1/claw/client-permission-validate` 其实已经返回了 `model_info.model_auth_info`（`modelgw-*.officeace...` 网关的 Basic 凭据）。现在 `usage()` / `loader()` / `models()` / chat 检测到缺字段会先向云端补一次（按账号缓存 6 小时），补到就直接用 —— **登录完就能用 deepseek-v4.1-flash 等模型，不需要去 MaaS 控制台创建 API Key**。实测：138****8000 的旧记录补全后 `usage → 个人体验版（3 个额度桶）`、`models → 7 个（含 deepseek-v4.1-flash）`

## 0.1.21 — 2026-10-31

- **新增：受控浏览器登录态（cookie）** —— 「重新登录」在没开通 MaaS 时不再把控制台链接丢给系统浏览器，而是插件自己起一个受控 Chromium（持久 profile，每账号一个）：第一次在这个窗口登录一次，插件用 CDP `Storage.getCookies` 抓 `.huaweicloud.com` 的 cookie 存到 `~/.cache/magpie/officeace-huawei-<account>.json`；以后打开控制台用同一个 profile 并先注入 cookie 再导航，直接进控制台、不再跳华为云登录页。拿不到浏览器（或 `MAGPIE_OFFICEACE_NO_BROWSER=1`）回退系统浏览器。另核实：官方「token 方式创建云服务登录地址」第②步对我们 STS 凭据回 401（security token 不是 IAM 的），OIDC id-token 交换回 IAM.0007（没有配置 IdP），所以只能走 cookie。

## 0.1.20 — 2026-10-31

- **修正：没开通 MaaS 时打开的是 MaaS（ModelArts）控制台，不是 AgentArts 授权页** —— 原来的说明让人去 AgentArts「授权管理 → 批量开通模型」，那是 AgentArts 自己的授权，**不开通 MaaS 的预置服务**。现在指向 MaaS 控制台（`model-studio`：在线推理 → 预置服务「开通服务」；管理与统计 → API Key 管理「创建 API Key」），并如实写明为什么插件不能替你开通（开通预置服务没有公开 OpenAPI；API Key 的 OpenAPI 要 IAM token，且把 Key 绑给 OfficeAce 也没有公开接口）

## 0.1.19 — 2026-10-31

- **修复：重启后不再要求重新登录** —— 「重新登录」以前只看**内存**里那份「刚读过额度、还没接 MaaS」的凭据；magpie 一重启（或这张卡的 `usage()` 还没跑过）内存就是空的，于是一律跳华为云登录，**磁盘上明明还存着凭据**。现在内存为空时从 `plugin-auth.json`（键 `officeace` / `officeace#…`，只读、不写、不加锁）读出已保存的账号来探测；凭据已过期且带 `refresh_token` 时先续一次再探；真的 401/403、或磁盘上确实一个 officeace 账号都没有，才走华为云登录

## 0.1.18 — 2026-10-31

- **改为单入口自动分流**：「重新登录」只有一个入口。进去先用**已保存的登录态**打一次 MaaS 侧接口（只读、短超时 1.2 秒）：已经开通就直接完成（不用做任何事）；没开通就打开 AgentArts 控制台并用同一份凭据每 5 秒检测（最长 3 分钟），检测到 `model_auth_info` 就合并进同一份记录回写；凭据被拒（401/403）或还没有登录态才走华为云登录。用户不再需要在两个登录方式之间选
- **文案如实**：控制台是浏览器 cookie 会话，插件没有「拿 OAuth 凭据换控制台会话」这条路（华为云无此公开接口）——说明里直接写「控制台如果要你登录，用同一个华为云账号登一下」，不假装能免登

## 0.1.17 — 2026-10-31

- **新增：「去 AgentArts 控制台开通 MaaS」登录方式** —— 以前卡片上只有一个「重新登录」（华为云 OAuth 登录），点了既不会跳到 MaaS、也不会替你开通，文案却容易让人以为它会。现在这张卡有两条登录方式：①**华为云账号（浏览器）**＝真正的登录（换账号/加账号/重登）；②**去 AgentArts 控制台开通 MaaS**＝打开控制台，插件用**已保存的登录态**每 5 秒只读检测一次 `client-permission-validate`（最长 3 分钟），检测到 `model_auth_info` 就合并进同一份记录回写并让 magpie 重读额度（不重登、不新增账号）；超时如实报「还没有检测到 MaaS 开通」。华为云登录那条的说明也改成如实描述：它是登录本身，不会替你开通 MaaS

## 0.1.16 — 2026-10-30

- **未接入 MaaS 的账号在卡片上可见**：`usage()` 给 `plan: "未接入 MaaS"` + `signIn: "expired"`，卡片显示标记与「Sign in again」按钮（点了不是重新登录，是去接 MaaS）；登录说明里给出 AgentArts 控制台的具体路径。不用 `error`（会顶掉额度条、让账号从额度表消失、路由还会把未知当没用过优先选）。

# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与发布流程见 [magpie-plugin-scaffold](https://github.com/MYCF711/magpie-plugin-scaffold) 的 [UPDATING.md](https://github.com/MYCF711/magpie-plugin-scaffold/blob/main/UPDATING.md)。

## 未发布

- **改进：未接入 MaaS 的账号在卡片上标「未接入 MaaS」并给出「Sign in again」按钮** —— `usage()` 在没有 `modelAppKey` 时返回 `plan: "未接入 MaaS"` + `signIn: "expired"`（不用 `error`：它会顶掉额度条、让账号从额度表消失，路由还会把「未知」当成「没用过」优先选它）；按钮本身走登录流程，登录说明里附 AgentArts 控制台「授权管理 → 批量开通模型 / 鉴权管理」的官方步骤。多账号时按钮只能按 provider 级判断、对不准具体卡片；「同浏览器 SSO 免登」未实测（README 已写明）

## 0.1.15 — 2026-10-30

- **改进：未接入 MaaS 的 400 文案给出两条可执行路径** —— 从只说「去 OfficeAce 客户端完成接入」改为逐步骤的两条路（① OfficeAce 客户端「模型 → 接入模型 → 接入华为云 MaaS 模型」；② AgentArts 控制台「授权管理 → 批量开通模型 / 鉴权管理」）并附官方步骤链接；`MaaSNotLinked` 的 `code` / `type` / `status` 一字未动

## 0.1.14 — 2026-10-29

- **修复：卡片上的账号名是一串 domain id（`0123456789abcdef0123456789abcdef`），不是手机号** —— 华为云 OAuth 的 `refresh_token` 里 `user_profile` 只有 IAM 自己的 id，**从来没有手机号**；`toStored()` 又把 `cred.accountId`（domain id）当卡片名。三个账号并排时是三串看不懂的 ID，用户以为是乱码
- **登录后读一次手机号**（`src/phone.mjs`）：`GET https://iam.cn-north-4.myhuaweicloud.com/v3.0/OS-USER/users/{principal_id}`，用同一套 STS 三元组走 SDK-HMAC-SHA256，返回 `user.phone`（实测 `0086-<PHONE>`；同路径 `/v3.1/` 是 `APIGW.0101`，只有 `/v3.0/` 通）。打码成 `138****8000` 存进凭据 `user_phone`，每个 IAM 用户每进程读一次
- **`accountId` = 手机号，`uid` = domain id** —— 名字给人看、身份给宿主去重；取不到手机号就回落到 domain id，**绝不编造、也不影响登录**
- 续期路径同样补取（老的已登录账号在下一次续期时改名），凭据形状只多一个可选字段 `user_phone`
- 新增 `tests/phone.test.mjs`（5 组 18 条断言，`npm test` 18 通过）：打码边界、JWT claim、IAM 读取与缓存、失败回落、名字/身份分离
- **修复：只有 STS、没接入 MaaS 的账号，模型测试报「400 · Failed to get the authorization header」**（issue #2）—— 凭据里没有 `modelAppKey` 时，请求会落到 magpie 的空 apiKey 上，上游回 `ModelArts.81002`，用户看不出「账号还没接入 MaaS」。现在 `loader()` 直接回一个写明原因的 400（`MaaSNotLinked`），提示去 OfficeAce 客户端完成「接入华为云 MaaS 模型」；不再把空 Basic 头发给上游。新增 2 条测试（STS-only 回 400、完全未登录仍不接管）

## 0.1.13 — 2026-10-29

- **修复：只有 STS、还没接入 MaaS 的账号被误判成「未登录」** —— `credentialOf()` 以前只认带 `modelAppKey` 的凭据。但额度（`/v1/subscription`）与签到（`/v1/subscription/bonus/claim`）走 V11-HMAC-SHA256，只用 STS 三元组；`modelAppKey` 只用于 MaaS 的 Basic 认证（模型目录 / 对话）。于是「登录成功、STS 有效、`client-permission-validate` 还没下发 `model_auth_info`」的账号：卡片显示未登录、额度看不到、每日签到固定失败，重新登录也修不好。现在只要 `access` + `securityToken` 齐全就认作已登录
- **对话与目录仍然要 `modelAppKey`** —— 没有就不接管请求、模型目录回退静态表；不会拿空 appKey 去打上游（那样只会得到一个 401）
- 凭据存储形状**一行未改**（`toStored` 不动），老用户不掉登录
- 新增 `tests/credential.test.mjs`（13 条，`npm test`）：完整凭据 / STS-only / 缺字段 / 存储形状 / `loader` 与 `models` 的守卫

## 0.1.12 — 2026-10-28

- **修正文档里的错误说法**：AGENTS 与 CHECKLIST 都写着「本仓库没有 .github/workflows ⇒ Release 手工建」，实际本仓库**有** `release.yml` —— 推 tag 后 workflow 自动建 Release。上一版发布时 `release.mjs` 打出「交给 release.yml」才暴露出来

## 0.1.11 — 2026-10-28

- **AGENTS 新增「零、magpie 升级时：只看稳定版」** —— magpie 有「更新渠道：每个版本 / 稳定版」，用户默认跑稳定版。两渠道实测差 **400 多个版本**（每版本 0.1.1763 / 稳定版 0.1.1327），但插件相关的契约字段**一条不差** ⇒ 追每版本几乎全是白跑。判断依据只有一条：**稳定版版本号变了**才需要重新同步

## 0.1.10 — 2026-10-28

- **新增 `AGENTS.md`** —— 给 AI 执行者的入口：按「你在哪一步」给阅读顺序，外加本仓库 14 条会静默出错的坑（症状 → 判据 → 出处）。坑全部来自 `docs/internals.md` 的实测：`dpopPrivateJwk` 续期不能重建、三个域不能混、26/9/7 三个模型口径、`model_name` 带尾部换行、额度三桶的 `.trial` 与 `aside` 语义
- **新增 `CHECKLIST.md`** —— A 表 13 项代码交付前，B 表发版前七步带命令与判据
- [README](./README.md) —— 顶部加三行指路：改代码 / 发版前先看这两份；发布是七步，`git push` 只是第 4 步
- [CHANGELOG](./CHANGELOG.md) 与 `publish-npm.mjs` 里的脚手架链接从旧名 `magpie-plugin-template` 更新为 `magpie-plugin-scaffold`（旧名靠 GitHub 的 301 还能打开，但不该依赖它）
- `package.json` 的 `files` 补上这两份，否则 npm 包里没有它们

## 0.1.9 — 2026-10-27

- **插件不再写 magpie 自己的缓存** —— 删掉 `src/self-register.mjs` 与 index 里的调用：`~/.cache/magpie/plugin-market.json` 属于 magpie，插件每次加载都去改它，等于把 registry 条目盖掉
- **卡片标题与文案改由 registry 条目承担** —— 提交到 `magpie-community/plugins` 的 `registry-entry.json` 是唯一受支持的做法
- 其余行为（登录、模型、额度、签到）**一行未动**，凭据形状不变，不用重新登录

## 0.1.8 — 2026-10-26

- **模型数纠错** —— README 与市场文案写「26 个」，实际界面只显示 7 个（26 是平台注册表，7 是计费清单过滤后的结果）
- **README 重写** —— 按 magpie-plugin-template 的九段结构：数字在前、功能一条一行、安装放最后
- **新增 `docs/internals.md`** —— 登录流程、凭据形状、三域分工、26/9/7 的过滤判据都挪到这里
- **市场卡片文案同步修正** —— 原文案写的 Qwen3 / openPangu，一个都不在可计费清单里
- **LICENSE 换成标准 MIT 正文** —— 归属说明移到 `NOTICE.md`，GitHub 才认得出许可
- **删掉「跟随代理」一条** —— 包内没有任何代理代码
- **新增 `CHANGELOG.md`**，并让推 tag 自动生成 GitHub Release
- **仓库里的 `name` 改成 `OfficeAce`** —— 卡片标题就是包名（`plugins/package.json` 的依赖键由包内 `name` 决定），改这里才永久生效：`add` / `update` 不会再把它重置回 `officeace-auth`
- **新增 `publish-npm.mjs`** —— npm 上的包名仍是 `officeace-auth`（registry 不接受含大写的新包名）；发布改用 `npm run publish:npm`，别再裸跑 `npm publish`

## 0.1.7 及更早

未留档 —— 同一天的连续迭代，`git log --oneline` 是唯一的记录。
