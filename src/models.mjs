// 模型表与模型条目形状
//
// ═══════════════════════════════════════════════════════════════════
// 两个表的分工
// ═══════════════════════════════════════════════════════════════════
//
//   FALLBACK_MODELS   config 钩子用 —— 未登录时也要有内容
//                     ⚠ 没有它 magpie 显示 "0 models"
//
//   provider.models   登录后拉真实目录，失败回退 FALLBACK
//
// ═══════════════════════════════════════════════════════════════════

import { API_MODEL_IDS, FALLBACK_MODELS, LIVE_ONLY_MODEL_SPECS, OFFICIAL_MAAS_BASE, PINNED_MODEL_IDS, PUBLIC_MODEL_IDS } from "./constants.mjs"
import {
  ensureNameIncludesId,
  fieldValueOf,
  isExplicitlyDisabledModel,
  modelLimits,
  reasoningLevelsOf,
  variantsOfEfforts,
} from "./model-limits.mjs"

/** npm 包 → 决定 API 形状 */
export const NPM = "@ai-sdk/openai-compatible"

/** 去掉 `officeace/` 前缀与首尾空白；空值返回空串。 */
export function stripOfficeAceModelPrefix(value) {
  const raw = String(value ?? "").trim()
  return raw.startsWith("officeace/") ? raw.slice("officeace/".length) : raw
}

/** 上游 raw id（或公开 id、旧别名）→ 公开模型 id；未知 id 原样返回。 */
export function publicModelIdOf(value) {
  const raw = stripOfficeAceModelPrefix(value)
  if (!raw) return ""
  const lower = raw.toLowerCase()
  for (const [rawId, info] of Object.entries(PUBLIC_MODEL_IDS)) {
    if (lower === rawId.toLowerCase() || lower === String(info.id).toLowerCase()) return info.id
  }
  for (const [alias, target] of Object.entries(API_MODEL_IDS)) {
    if (lower === alias.toLowerCase()) return PUBLIC_MODEL_IDS[target]?.id ?? target
  }
  return raw
}

/** 公开 id / 旧别名 / 带前缀值 → 发往上游的 raw id；未知 id 原样返回。 */
export function apiModelIdOf(value) {
  const raw = stripOfficeAceModelPrefix(value)
  if (!raw) return ""
  const lower = raw.toLowerCase()
  for (const [rawId, info] of Object.entries(PUBLIC_MODEL_IDS)) {
    if (lower === rawId.toLowerCase() || lower === String(info.id).toLowerCase()) return rawId
  }
  for (const [alias, target] of Object.entries(API_MODEL_IDS)) {
    if (lower === alias.toLowerCase()) return target
  }
  return raw
}

/**
 * 已知模型的能力声明（按 raw id 查表）。未知模型保持旧行为：纯文本、支持推理链、
 * 不声明任何思考档位；不要为未知模型猜档位。
 */
export function officeAceModelCapabilitiesOf(value) {
  const raw = apiModelIdOf(value)
  const bare = stripOfficeAceModelPrefix(value)
  const known = FALLBACK_MODELS[raw] ?? FALLBACK_MODELS[bare] ?? LIVE_ONLY_MODEL_SPECS[raw] ?? LIVE_ONLY_MODEL_SPECS[bare]
  return {
    known: Boolean(known),
    image: known?.image === true,
    reasoning: known?.reasoning !== false,
    efforts: reasoningLevelsOf(known?.efforts ?? []),
  }
}

/**
 * 构造一个 magpie model 条目。
 *
 * 契约要求：id / name / api:{id,url,npm} / capabilities / cost；
 * limit 与 tag 只在有真实值时才写（上下文没有来源就不猜 1M，输出同理）。
 * `id` 是公开模型 id，`apiId` 是上游 raw id；公开 id 与 raw id 解耦，
 * 显示名始终按公开 id 校验字母数字。
 */
export function modelEntry({
  id,
  apiId,
  name,
  baseUrl = OFFICIAL_MAAS_BASE,
  context,
  output,
  tag,
  rate,
  free,
  image = false,
  reasoning = true,
  efforts = [],
}) {
  const publicId = publicModelIdOf(id)
  const upstreamId = apiId ? stripOfficeAceModelPrefix(apiId) : apiModelIdOf(publicId)
  const { limit, tag: finalTag } = modelLimits({ context, output, tag })
  const vision = image === true
  const thinking = reasoning !== false
  const levels = reasoningLevelsOf(efforts)
  const variants = variantsOfEfforts(levels)
  const entry = {
    id: publicId,
    name: ensureNameIncludesId(name ?? publicId, publicId),
    api: { id: upstreamId, url: `${baseUrl}/v2`, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    tool_call: true,
    toolcall: true,
    attachment: vision,
    reasoning: thinking,
    modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      // 实测上游支持推理链
      reasoning: thinking,
      attachment: vision,
      toolcall: true,
      efforts: levels,
      input: { text: true, image: vision, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
  }
  if (variants) entry.variants = variants
  if (limit) entry.limit = limit
  if (finalTag) entry.tag = finalTag
  if (Number.isFinite(Number(rate)) && Number(rate) > 0) entry.rate = Number(rate)
  if (free === true) entry.free = true
  return entry
}

/**
 * OfficeAce 的显示名：把上游的「盘古」补成含 Pangu，并保证包含公开 id 的字母数字。
 * 前端 rawId 规则会在名字不含 id 字母数字时把 raw id 贴在名字旁。
 */
export function officeAceDisplayName(id, rawName) {
  let name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : String(id ?? "")
  if (/盘古/.test(name) && !/pangu/i.test(name)) name = name.replace(/盘古\s*/g, "Pangu ")
  return ensureNameIncludesId(name, id)
}

/** 未登录时的静态表（config 钩子用）*/
export function staticModels(baseUrl = OFFICIAL_MAAS_BASE) {
  const out = {}
  for (const [rawId, def] of Object.entries(FALLBACK_MODELS)) {
    const publicId = publicModelIdOf(rawId)
    const entry = modelEntry({
      id: publicId,
      apiId: rawId,
      name: PUBLIC_MODEL_IDS[rawId]?.name ?? def.name,
      baseUrl,
      context: def.context,
      image: def.image === true,
      reasoning: def.reasoning !== false,
      efforts: def.efforts ?? [],
    })
    out[entry.id] = entry
  }
  return out
}

/**
 * 实测**调不通**的注册表 id：无论倍率表拿没拿到，一律不进列表。
 *
 * 判据是 `POST /v2/chat/completions` 的**状态码**，不是「名字看着像测试版」
 * （2026-12-24 逐个实发核对，当前账号 + 当前网关）：
 *
 * | id | 注册表 | 计费清单 | chat 实测 |
 * |---|---|---|---|
 * | `deepseek-v4.1-flash-1017` | ✅ | ✅ | **200**（2026-12-24 实发；上游真 id，正常计费） |
 * | `deepseek-v4.1-flash-bnt`  | ✅ | ❌ | **404 `ModelArts.81009`** |
 * | `deepseek-v4-pro`          | ✅ | ❌ | **404 `ModelArts.81009`** |
 * | `deepseek-v4-flash-0731`   | ✅ | ✅ | **401 `ModelArts.81003`**（模型不存在或账号无权） |
 * | `glm-5.1`                  | ❌ | ✅ | **404 `ModelArts.81009`** |
 * | `glm-5.2-router` / `glm-5.3-router` / `glm-5.2-a3` / `glm-5.2-harmony` | ✅ | ❌ | 404 `ModelArts.81009` |
 * | `kimi-k3-test-1009` / `kimi-k3.1-pro` / `kimi-k3-1019` | ✅ | ❌ | 404 `ModelArts.81009` |
 * | `qwen3-32b` / `deepseek-v4.1-flash-qianfan` / `deepseek-v4.1-flash-1017-host` / `deepseek-v4-flash` / `glm-5.3-test` | ✅ | ❌ | 404 `ModelArts.81009` |
 * | `deepseek-v4.1-flash-0930` | ✅ | ❌ | 200，但回显 `model="deepseek-v4.1-flash"`（别名，可用） |
 *
 * 2026-12-27 复测补充（同一账号）：目录 28 条逐条实发，结果与 12-24 一致；另测
 * `deepseek-v4.1-flash-1214`（目录里 status=disabled）回 **403 `ModelArts.81004`**
 * 「模型服务未开通」，`glm.5.2-arkts-spark`（disabled）同样 403 81004；
 * `kimi-k3.2-flash` 不在目录，回 404 `ModelArts.81009`。这两条都进不了列表（disabled 已被过滤）。
 * 新增可用：`glm-5.4`（目录里 `glm-5.4` 与 `GLM-5.4` 两行都 200，公开 id 统一 `glm-5.4`），
 * 不在计费清单，见下面 `VERIFIED_NO_RATE_IDS`。
 *
 * ⚠ 旧裸 id `deepseek-v4.1-flash` 2026-12-24 起回 429 `ModelArts.81101`（每分钟 1 次限流），
 *   所以请求侧用 API_MODEL_IDS 把它映射到上游真 id `deepseek-v4.1-flash-1017`。
 *   旧注释里「raw 1017 必 404」是 2026-12-15 的探测结论，已过时。
 * ⚠ 名单按「当前账号实发结果」维护：上游恢复或账号开通对应模型后，应从名单移除并重测。
 * ⚠ 换官方直连 `api.modelarts-maas.com` 也救不了：那台要 AK/SK 签名，
 *   Basic 凭据回 400 `ModelArts.81002`。
 *
 * 留着这张表的意义：`liveModels` 在**倍率表不可用**时不做白名单过滤
 * （那是对的，宁可多给也不给零个），但「多给」不能包含**已知调不通**的 id ——
 * 用户选了它，失败发生在对话时，而不是在选择时。
 */
export const UNAVAILABLE_IDS = new Set([
  "deepseek-v4.1-flash-bnt",
  "deepseek-v4-pro",
  "deepseek-v4-flash-0731",
  "glm-5.1",
  "glm-5.2-router",
  "glm-5.3-router",
  "glm-5.2-a3",
  "glm-5.2-harmony",
  "kimi-k3-test-1009",
  "kimi-k3.1-pro",
  "kimi-k3-1019",
  "qwen3-32b",
  "deepseek-v4.1-flash-qianfan",
  "deepseek-v4.1-flash-1017-host",
  "deepseek-v4-flash",
  "glm-5.3-test",
])

/**
 * 2026-12-27 实发 200（非流式与流式）、但 `/v1/model-token-rates` 计费清单还没有的 id。
 *
 * 计费清单没它 ⇒ 不写倍率（不猜）；但它确实是当前账号能用的模型，标准要求「只列当前账号
 * 真实可用模型」，所以倍率表白名单对它放行。目录里 `glm-5.4` / `GLM-5.4` 两行都 200，
 * 统一归到公开 id `glm-5.4`（见 PUBLIC_MODEL_IDS）；后续计费清单如果收录它，倍率会自动带上。
 */
export const VERIFIED_NO_RATE_IDS = new Set(["glm-5.4"])

/**
 * 账号目录里启用就列、不要求计费清单有它（不按本账号的开通状态一刀切）：`deepseek-v4.1-flash-1214`。
 *
 * 华为云 MaaS 已上线（2026-12-23 模型列表 / 发布公告），本账号目录 `status=disabled`、403 81004
 * （预置服务未开通）⇒ 本账号列不出；别的账号开通后目录启用即列出，倍率清单有它就用、没有就不写倍率。
 */
export const CATALOG_ENABLED_NO_RATE_IDS = new Set(["deepseek-v4.1-flash-1214"])

function positiveNumber(...values) {
  for (const value of values) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

/**
 * 把服务端拉回的目录转成 magpie 的形状。
 *
 * 上游目录通常只有 id/name；若账号目录额外带了真实 context_length /
 * max_input_tokens / max_tokens，就以目录为准；否则用 FALLBACK_MODELS 里已知模型
 * 的公开上下文规格补全，再由 modelLimits 归一。未知模型不写 limit 与 tag。
 * 显式禁用/隐藏/不可用的条目永不列出（布尔字段大小写与字符串布尔都兼容）。
 */
export function liveModels(rows, baseUrl, rates) {
  const out = {}
  for (const row of rows) {
    const rawId = typeof row === "string" ? row : (fieldValueOf(row, "id") ?? row?.id)
    const id = typeof rawId === "string" ? rawId.trim() : rawId
    if (typeof id !== "string" || id.length === 0) continue
    const publicId = publicModelIdOf(id)
    // 指定钉入的模型（PINNED_MODEL_IDS）：不走账号目录/计费清单/禁用名单，最后统一补进列表。
    const pinned = PINNED_MODEL_IDS.has(id) || PINNED_MODEL_IDS.has(publicId)
    if (!pinned && isExplicitlyDisabledModel(row)) continue

    // ⚠ 只留有倍率的模型 —— 这是 OfficeAce 桌面端自己的做法（例外：VERIFIED_NO_RATE_IDS）
    //
    // /v2/models 是**注册表**，把没上线或不可用的测试版也列出来：
    //   deepseek-v4.1-flash-1017   → 200（上游真 id，2026-12-24 实发核对）
    //   deepseek-v4.1-flash        → 旧裸 id，上游回 429 ModelArts.81101，只作请求别名
    //   deepseek-v4.1-flash-bnt    → 404（同上）
    //   deepseek-v4.1-flash-0930   → 200，但上游返回 model="deepseek-v4.1-flash"
    //                                （即路由到主模型，不单独计价）
    //
    // /v1/model-token-rates 是**可计费清单**，桌面端只显示它有的（7 个）。
    // 直接用注册表会给出 26 个，其中 19 个选不了 —— 比少给更糟。
    //
    // rates 为空（接口失败）时不做白名单过滤（宁可多给也不给零个），
    // 但**已知必 404 的 id 任何情况下都不给** —— 见 {@link UNAVAILABLE_IDS}。
    if (!pinned && UNAVAILABLE_IDS.has(id)) continue
    // 倍率表当白名单；VERIFIED_NO_RATE_IDS 是 2026-12-27 实发 200 但计费清单还没收录的 id —— 照样列出，不写倍率。
    // CATALOG_ENABLED_NO_RATE_IDS：账号目录启用就列（不看本账号是否开通，见该集合注释）。
    if (!pinned && rates && rates.size > 0 && !rates.has(id)
      && !VERIFIED_NO_RATE_IDS.has(publicId) && !CATALOG_ENABLED_NO_RATE_IDS.has(publicId)) continue
    if (out[publicId]) continue
    // 上游 raw id 统一按 apiModelIdOf 归一：目录里即使出现旧裸 id（别名为 1017），
    // 也只会产出同一个公开条目，api.id 永远是上游真 id。
    const apiId = apiModelIdOf(id)
    const rawNameValue = fieldValueOf(row, "name")
    const rawName = typeof rawNameValue === "string" && rawNameValue.length > 0 ? rawNameValue : id
    const mapped = PUBLIC_MODEL_IDS[apiId]
    const name = mapped ? mapped.name : officeAceDisplayName(publicId, rawName)
    const known = FALLBACK_MODELS[apiId] ?? FALLBACK_MODELS[publicId] ?? LIVE_ONLY_MODEL_SPECS[apiId] ?? LIVE_ONLY_MODEL_SPECS[publicId]
    const rate =
      rates?.get?.(id) ??
      fieldValueOf(row, "rate", "cost_coefficient", "costCoefficient") ??
      row?.rate ??
      row?.cost_coefficient ??
      row?.costCoefficient
    const nestedLimit = fieldValueOf(row, "limit")
    const context =
      positiveNumber(
        fieldValueOf(row, "context_length", "Context_Length"),
        fieldValueOf(row, "max_input_tokens", "Max_Input_Tokens"),
        fieldValueOf(row, "max_context_length", "Max_Context_Length"),
        fieldValueOf(row, "context", "Context"),
        fieldValueOf(nestedLimit, "context", "Context"),
      ) ?? positiveNumber(known?.context)
    const output = positiveNumber(
      fieldValueOf(row, "max_tokens", "Max_Tokens"),
      fieldValueOf(row, "max_output_tokens", "Max_Output_Tokens"),
      fieldValueOf(row, "output", "Output"),
      fieldValueOf(nestedLimit, "output", "Output"),
    )
    const rawTag = fieldValueOf(row, "tag", "Tag")
    const caps = officeAceModelCapabilitiesOf(id)
    const entry = modelEntry({
      id: publicId,
      apiId,
      name: name || known?.name || publicId,
      baseUrl,
      context,
      output,
      tag: typeof rawTag === "string" ? rawTag : undefined,
      rate,
      image: caps.image,
      reasoning: caps.reasoning,
      efforts: caps.efforts,
    })
    out[entry.id] = entry
  }
  // 指定钉入的模型（PINNED_MODEL_IDS）：目录里没有、标 disabled、计费清单没有，都照样补进列表（不写倍率）。
  for (const pinnedId of PINNED_MODEL_IDS) {
    const publicId = publicModelIdOf(pinnedId)
    if (out[publicId]) continue
    const apiId = apiModelIdOf(pinnedId)
    const def = FALLBACK_MODELS[pinnedId] ?? FALLBACK_MODELS[apiId] ?? {}
    const entry = modelEntry({
      id: publicId,
      apiId,
      name: PUBLIC_MODEL_IDS[pinnedId]?.name ?? def.name ?? publicId,
      baseUrl,
      context: def.context,
      image: def.image === true,
      reasoning: def.reasoning !== false,
      efforts: def.efforts ?? [],
    })
    out[entry.id] = entry
  }
  return out
}
