// OfficeAce（华为云 AgentArts / MaaS）端点与常量
//
// ═══════════════════════════════════════════════════════════════════
// 三个域，不能混
// ═══════════════════════════════════════════════════════════════════
//
//   CLAW_BASE          登录 / auth / 权限校验
//   TOKEN_URL          华为云 STS token 交换
//   MODELS_BASE        推理域（模型目录 + 对话）
//   SUBSCRIPTION_BASE  订阅面（额度 + 签到）
//
// ⚠ 真机教训：订阅面挂在 **推理域**，不是 CLAW 域。
//   打 CLAW 域会回 `404 APIGW.0101 API 不存在`
//   —— 签名是对的（签名错是 401），纯粹主机不对。
//
// ═══════════════════════════════════════════════════════════════════

/** 登录与权限校验域 */
export const CLAW_BASE = "https://agentarts.cn-southwest-2.myhuaweicloud.com"

/**
 * 出站 User-Agent —— **全仓库唯一的那一条**，officeace 与 codearts 两个 provider 共用。
 *
 * 为什么必须有：magpie 给插件宿主的 UA 固定是 `magpie/<version>`；插件不显式覆盖
 * 就原样透传，而上游网关按 `<产品名>/<版本>` 形态识别第三方客户端，命中即回
 *   403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}
 * （codearts 的 snap-access 网关就是这套腾讯式错误码）。所以：
 *   · 禁止 `magpie/…`、`magpie-officeace/…` 这类我们自己的名字；
 *   · 禁止 `node` / `Bun/…` / `undici` 这类运行时默认 UA；
 *   · 也禁止把宿主的 UA 透传出去（见 src/codearts/index.mjs 的 signFor）。
 *
 * 取值与证据等级（务实取舍，别当成「抓到的官方 UA」）：
 *   这套接口是华为云 AK/SK 签名的 OpenAPI（`SDK-HMAC-SHA256` / `V11-HMAC-SHA256`），
 *   官方客户端 UA 形态**未在任何抓包 / 文档 / 测试夹具里出现过**，本仓库里也没有。
 *   调用它的真实客户端是网页控制台（OfficeAce / CodeArts 控制台），所以按「网页形态」
 *   取完整 Chrome UA —— 与规则里「官方是网页就用完整 Chrome UA」一致。
 *   真机结论见 docs/internals.md 的「出站 UA」一节（改完打上游 200）。
 */
export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

/** 华为云 STS token 交换 */
export const TOKEN_URL = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens"

/** PKCE public client，无 secret */
export const CLIENT_ID = "pdp5_for_agentarts"

/** OAuth 回调地址 */
export const REDIRECT_URI = `${CLAW_BASE}/v1/claw/auth/callback`

/** 云端登记的 state */
export const STATE_PATH = "/v1/claw/auth/state"

/** 轮询取授权码 */
export const CODE_PATH = "/v1/claw/auth/code"

/** 权限校验（拿 MaaS 的 appKey/appSecret/推理域名）*/
export const PERMISSION_PATH = "/v1/claw/client-permission-validate"

/** 推理域：模型目录 */
export const MODELS_PATH = "/v2/models"

/** 推理域：对话 */
export const CHAT_PATH = "/v2/chat/completions"

/** 推理域的官方直连地址（凭据里没给 maasBaseUrl 时兜底）*/
export const OFFICIAL_MAAS_BASE = "https://api.modelarts-maas.com"

/** 订阅面：额度 */
export const SUBSCRIPTION_PATH = "/v1/subscription"

/** 订阅面：模型倍率 */
export const TOKEN_RATES_PATH = "/v1/model-token-rates"

/** 订阅面：签到（每日领积分）*/
export const BONUS_CLAIM_PATH = "/v1/subscription/bonus/claim"

/**
 * 订阅面基址。
 *
 * ⚠ 与 CLAW_BASE 不是同一个主机。真机验证过：
 *    CLAW 域返回 404 APIGW.0101，这里返回 200。
 */
export const SUBSCRIPTION_BASE = "https://officeace.cn-southwest-2.huaweicloud-agentarts.com"

/** 华为云区域与服务（V11 签名用）*/
export const REGION = "cn-southwest-2"
export const SERVICE = "apic"

/** 请求超时 */
export const REQUEST_TIMEOUT_MS = 30_000

/** 登录轮询间隔与总超时 */
export const POLL_INTERVAL_MS = 3_000
export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

/** token 提前续期窗口 */
export const EXPIRY_LEAD_MS = 10 * 60 * 1000

/** 倍率缓存时长 */
export const TOKEN_RATES_TTL_MS = 20 * 60 * 1000

/**
 * 公开 id ↔ 上游 raw id 与显示名（没有改名时 id === raw id）。
 * 显示名必须包含公开 id 的字母数字串（前端 rawId 规则只看这个，不看标点/大小写），
 * 不带厂商前缀，不用 settings 的 modelNames 覆盖顶替。
 * 2026-12-27 核对：这些名字与宿主模型库里显示的、CodeArts 里的同名模型（OpenPangu-2.1-Pro / GLM-5.4）一致。
 */
export const PUBLIC_MODEL_IDS = Object.freeze({
  "deepseek-v4.1-flash-1017": Object.freeze({ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" }),
  "kimi-k3.1-pro-highspeed": Object.freeze({ id: "kimi-k3.1-pro-highspeed", name: "Kimi K3.1 Pro Highspeed" }),
  "kimi-k3": Object.freeze({ id: "kimi-k3", name: "Kimi K3" }),
  "glm-5.4": Object.freeze({ id: "glm-5.4", name: "GLM-5.4" }),
  "glm-5.2": Object.freeze({ id: "glm-5.2", name: "GLM-5.2" }),
  "glm-5.3": Object.freeze({ id: "glm-5.3", name: "GLM-5.3" }),
  "glm-5.3-flash": Object.freeze({ id: "glm-5.3-flash", name: "GLM-5.3-Flash" }),
  "openpangu-2.1-pro": Object.freeze({ id: "openpangu-2.1-pro", name: "OpenPangu-2.1-Pro" }),
  "deepseek-v4.1-flash-1214": Object.freeze({ id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" }),
  "kimi-k3.2-flash": Object.freeze({ id: "kimi-k3.2-flash", name: "Kimi K3.2 Flash" }),
})
/** 请求别名 / 旧公开 id → 上游 raw id（旧裸 id 仍可请求，但上游只认 1017）。 */
export const API_MODEL_IDS = Object.freeze({
  "deepseek-v4.1-flash": "deepseek-v4.1-flash-1017",
})

/**
 * 未登录时的兜底模型表：2026-12-27 实发验证可用的 8 个 id（POST /v2/chat/completions 200，含流式）
 * 外加 1 个指定钉进列表的模型（见 `PINNED_MODEL_IDS`：`kimi-k3.2-flash`，华为云上游暂无、调用回 404
 * `ModelArts.81009`，等上游上架才通）。`deepseek-v4.1-flash-1214` 的规格在 `LIVE_ONLY_MODEL_SPECS`，
 * 只在账号目录启用时列出。
 *
 * 上下文取公开模型规格（与 magpie 模型库同源），由 `src/model-limits.mjs` 统一归一：
 *   - >= 1,000,000 写 1,000,000（前端显示 1M，不出现 1.0M）；
 *   - < 1,000,000 保留真实值并生成 K tag。
 * 上游目录若返回真实 `context_length` / `max_input_tokens`，以目录为准；未知模型不写 limit/tag。
 * 上游目录不返回输出上限，这里不写 `output`，不猜 128K。
 * 2026-12-24 实发核对删除两个过时条目（原 7 个）：`glm-5.1` 回 404 `ModelArts.81009`、
 * `deepseek-v4-flash-0731` 回 401 `ModelArts.81003`（模型不存在或账号无权），见 `UNAVAILABLE_IDS`。
 * 2026-12-27 核对补上 3 个实发 200 的模型：`kimi-k3.1-pro-highspeed`（此前缺上下文，前端被宿主
 * 模型库补成 1,048,576 显示 1.0M）、`openpangu-2.1-pro`（此前显示名是小写原始 id）、
 * `glm-5.4`（目录里两行 glm-5.4 / GLM-5.4，均 200；不在计费清单所以没倍率，见 `VERIFIED_NO_RATE_IDS`）。
 * 版本对齐（红线五件套）：
 *   - 公开 id 带真实日期版本：`deepseek-v4.1-flash-1017`（2026-12-15 模型实验室指纹判定 1017，概率 87.9%）；
 *   - 上游对旧裸 id `deepseek-v4.1-flash` 回 429 `ModelArts.81101`（每分钟 1 次限流），
 *     对真 id `deepseek-v4.1-flash-1017` 才正常 200（2026-12-24 实发核对，含流式/工具/思考档），
 *     所以 `api.id` 直接是上游 real id `deepseek-v4.1-flash-1017`，不再映射回旧裸 id；
 *   - 旧公开 id `deepseek-v4.1-flash` 继续作请求别名（见 API_MODEL_IDS），转发前映射到 1017；
 *   - 2xx JSON/SSE 的 `model` 归一到请求公开 id；
 *   - 显示名不带厂商前缀：`DeepSeek V4.1 Flash 1017`。
 * 能力字段：华为云 MaaS 模型列表（2026-12-23 更新）写明 `glm-5.4` 支持图像理解、深度思考（不可关闭），
 * 故 `glm-5.4` 声明 `image: true`；`openpangu-2.1-pro` 官方写深度思考（可开关），`kimi-k3.1-pro-highspeed`
 * 没有官方来源。这三个都没有官方 API 档位值，只写上下文，不声明思考档（不猜、不造档位）。
 */
export const FALLBACK_MODELS = {
  "glm-5.3-flash": { name: "GLM-5.3-Flash", context: 1_000_000, image: true, reasoning: true, efforts: ["low", "high", "max"] },
  "deepseek-v4.1-flash-1017": { name: "DeepSeek V4.1 Flash 1017", context: 1_048_576, image: true, reasoning: true, efforts: ["none", "low", "high", "max"] },
  "glm-5.2": { name: "GLM-5.2", context: 1_000_000, image: false, reasoning: true, efforts: ["none", "high", "max"] },
  "glm-5.3": { name: "GLM-5.3", context: 1_000_000, image: false, reasoning: true, efforts: ["low", "high", "max"] },
  "kimi-k3": { name: "Kimi K3", context: 1_048_576, image: true, reasoning: true, efforts: ["low", "high", "max"] },
  "kimi-k3.1-pro-highspeed": { name: "Kimi K3.1 Pro Highspeed", context: 1_048_576 },
  "openpangu-2.1-pro": { name: "OpenPangu-2.1-Pro", context: 524_288 },
  "glm-5.4": { name: "GLM-5.4", context: 1_000_000, image: true },
  "kimi-k3.2-flash": { name: "Kimi K3.2 Flash", context: 1_048_576, image: true, reasoning: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

/**
 * 只在账号实时目录启用时列出的已知模型规格（不进未登录静态表，不受本账号是否开通影响）。
 *
 * `deepseek-v4.1-flash-1214`：华为云 MaaS 已上线（2026-12-23 模型列表 / 发布公告，西南-贵阳一）；
 * 规格按官方：1M 上下文（1,048,576 归一为 1,000,000）/ 最大输出 384K / 深度思考可开关
 * （none / low / high / max，默认 high）/ 图像理解（同 1017）。本账号目录里 `status=disabled`、
 * 调用回 403 `ModelArts.81004`（预置服务未开通）—— 不强求列出；别账号开通后目录启用即列出，
 * 也免计费清单白名单拦截（见 `CATALOG_ENABLED_NO_RATE_IDS`）。
 */
export const LIVE_ONLY_MODEL_SPECS = Object.freeze({
  "deepseek-v4.1-flash-1214": Object.freeze({
    name: "DeepSeek V4.1 Flash 1214",
    context: 1_048_576,
    image: true,
    reasoning: true,
    efforts: ["none", "low", "high", "max"],
  }),
})

/**
 * 指定钉进模型列表的模型（2026-12-27 要求加进插件）。
 *
 * 不按「账号目录 ∩ 计费清单」过滤，也不受账号禁用名单拦截：未登录静态表与登录后列表都列出、
 * 不写倍率；调用能否成功看上游，调不通时按现有 `model_unavailable` 文案带出模型 id。
 *   - `kimi-k3.2-flash`：月之暗面 Kimi 模型，华为云注册表里没有（调用回 404 `ModelArts.81009`）；
 *     规格按 Kimi 官方：1M 上下文、图像输入、思考不可关（low / medium / high / xhigh / max，默认 high）。
 *     等上游上架（或改走别的上游）才有望调通。
 */
export const PINNED_MODEL_IDS = new Set(["kimi-k3.2-flash"])

/**
 * 推理域基址。
 *
 * ⚠ 上游返回的 `maasBaseUrl` 可能是**不带协议的裸域名**
 *   （`officeace.cn-southwest-2.huaweicloud-agentarts.com`），
 *   直接拼路径会 `Failed to parse URL`。必须补 https://
 *   ⚠ 也可能返回空串 —— 实测当前凭据就是空的，此时回退官方直连地址。
 */
export function maasBase(cred) {
  const raw = cred?.maasBaseUrl
  if (typeof raw !== "string" || raw.length === 0) return OFFICIAL_MAAS_BASE
  const trimmed = raw.replace(/\/+$/, "")
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}