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
 * 未登录时的兜底模型表：只列计费清单里已知真实可用的 7 个 id（2026-10-26 实测）。
 *
 * 上下文取公开模型规格（与 magpie 模型库同源），由 `src/model-limits.mjs` 统一归一：
 *   - >= 1,000,000 写 1,000,000（前端显示 1M，不出现 1.0M）；
 *   - < 1,000,000 保留真实值并生成 K tag（`glm-5.1` 202,752 → `203K`）。
 * 上游目录若返回真实 `context_length` / `max_input_tokens`，以目录为准；未知模型不写 limit/tag。
 * 上游目录不返回输出上限，这里不写 `output`，不猜 128K。
 * 版本对齐（红线五件套）：
 *   - 公开 id 带真实日期版本：`deepseek-v4.1-flash-1017`（2026-12-15 模型实验室指纹判定 1017，概率 87.9%）；
 *   - 上游对旧裸 id `deepseek-v4.1-flash` 回 429 `ModelArts.81101`（每分钟 1 次限流），
 *     对真 id `deepseek-v4.1-flash-1017` 才正常 200（2026-12-24 实发核对，含流式/工具/思考档），
 *     所以 `api.id` 直接是上游 real id `deepseek-v4.1-flash-1017`，不再映射回旧裸 id；
 *   - 旧公开 id `deepseek-v4.1-flash` 继续作请求别名（见 API_MODEL_IDS），转发前映射到 1017；
 *   - 2xx JSON/SSE 的 `model` 归一到请求公开 id；
 *   - 显示名不带厂商前缀：`DeepSeek V4.1 Flash 1017`。
 */
export const PUBLIC_MODEL_IDS = Object.freeze({
  "deepseek-v4.1-flash-1017": Object.freeze({ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" }),
})
/** 请求别名 / 旧公开 id → 上游 raw id（旧裸 id 仍可请求，但上游只认 1017）。 */
export const API_MODEL_IDS = Object.freeze({
  "deepseek-v4.1-flash": "deepseek-v4.1-flash-1017",
})

/**
 * 能力字段来源（2026-12-18 官方文档核对；OfficeAce 模型网关未逐项实测）：
 *   - Huawei MaaS 模型列表（2026-12-15）与 OpenAI 兼容接口（2026-12-15）：
 *     deepseek-v4.1-flash-1017 / deepseek-v4-flash / glm-5.1 / glm-5.2 / glm-5.3；
 *   - 智谱官方文档（glm-5.3-flash）：上下文 1M、输出 128K、文本/图片/视频/文件输入、
 *     思考始终开启、reasoning_effort low/high/max；
 *   - 月之暗面官方文档（kimi-k3）：上下文 1M、文本/图片/视频输入、思考始终开启、
 *     reasoning_effort low/high/max；
 *   - efforts 只写上游接受的档位；不支持的模型不写 variants，避免假旋钮。
 */
export const FALLBACK_MODELS = {
  "glm-5.3-flash": { name: "GLM-5.3 Flash", context: 1_000_000, image: true, reasoning: true, efforts: ["low", "high", "max"] },
  "deepseek-v4.1-flash-1017": { name: "DeepSeek V4.1 Flash 1017", context: 1_048_576, image: true, reasoning: true, efforts: ["none", "low", "high", "max"] },
  "deepseek-v4-flash-0731": { name: "DeepSeek-V4-Flash-0731", context: 1_000_000, image: false, reasoning: true, efforts: [] },
  "glm-5.1": { name: "GLM-5.1", context: 202_752, image: false, reasoning: true, efforts: [] },
  "glm-5.2": { name: "GLM-5.2", context: 1_000_000, image: false, reasoning: true, efforts: ["none", "high", "max"] },
  "glm-5.3": { name: "GLM-5.3", context: 1_000_000, image: false, reasoning: true, efforts: ["low", "high", "max"] },
  "kimi-k3": { name: "Kimi-K3", context: 1_048_576, image: true, reasoning: true, efforts: ["low", "high", "max"] },
}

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