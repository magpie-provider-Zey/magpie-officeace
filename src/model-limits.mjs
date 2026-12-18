// 模型 limit / tag / 显示名归一（OfficeAce 与 CodeArts 共用）
//
// 规则（与 magpie 前端 app.js 对齐）：
//   - 前端 ctxShort(n)：n >= 1e6 时 n % 1e6 ? (n/1e6).toFixed(1) : n/1e6 + "M"；
//     1,048,576 会显示成 1.0M，所以 >= 1,000,000 的真实上下文统一写成 1,000,000。
//   - 前端 contextTag 只给 >= 1e6 画徽章；< 1e6 不画，插件用模型 tag 显示 K 值。
//   - tag 最长 16 字（前端 modelTag 约定）；已有别的 tag 时合并为 "203K · 原tag"，
//     放不下才截断原 tag，并保留上下文 K 值。
//   - 上下文没有真实值时就不写 limit.context，也不猜 K 值。
//   - 显示名必须包含公开 id 的字母数字（前端 rawId 规则），否则宿主会把 raw id
//     贴在名字旁。

const MAX_TAG_CHARS = 16
const CONTEXT_TAG_TOKEN_RE = /^(?:上下文\s*[·:：-]?\s*)?\d+(?:\.\d+)?[KM]$/i
const LEADING_CONTEXT_TAG_RE = /^(?:上下文\s*[·:：-]?\s*)?\d+(?:\.\d+)?[KM](?:\s*[·•]\s*|\s+)?/i

/** 与前端 idKey 相同：小写后只留 Unicode 字母与数字。 */
export function idKey(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
}

/** 让显示名包含公开 id 的字母数字（不覆盖已有信息）。 */
export function ensureNameIncludesId(name, id) {
  const rawName = typeof name === "string" ? name.trim() : ""
  const rawId = typeof id === "string" ? id.trim() : ""
  if (!rawId) return rawName
  if (!rawName) return rawId
  const nk = idKey(rawName)
  const ik = idKey(rawId)
  if (!ik || nk.includes(ik)) return rawName
  if (nk && ik.startsWith(nk)) {
    const missing = ik.slice(nk.length)
    for (let i = 1; i < rawId.length; i += 1) {
      const suffix = rawId.slice(i)
      if (idKey(suffix) === missing) return `${rawName}${suffix}`
    }
    return `${rawName} ${rawId}`
  }
  return `${rawName} ${rawId}`
}

/** 真实上下文 >= 1,000,000 统一为 1,000,000（前端显示 1M）。 */
export function normalizeContext(context) {
  const n = Number(context)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n >= 1_000_000 ? 1_000_000 : n
}

/** < 1M 的上下文对应的 K tag；>= 1M 不需要上下文 tag。 */
export function contextTagOf(context) {
  const n = Number(context)
  if (!Number.isFinite(n) || n <= 0 || n >= 1_000_000) return undefined
  return `${Math.round(n / 1000)}K`
}

/**
 * 去掉 tag 任意位置的旧上下文标记及重复项（重算时避免 "203K · 旧tag · 203K"
 * 或 "旧tag · 旧tag"）。旧标记可能在前、在后，或夹在中间。
 */
export function stripContextTag(tag) {
  if (typeof tag !== "string") return ""
  let rest = tag.trim()
  while (rest) {
    const match = LEADING_CONTEXT_TAG_RE.exec(rest)
    if (!match || match[0].length === 0) break
    rest = rest.slice(match[0].length).trim()
  }
  const parts = []
  for (const piece of rest.split(/\s*[·•]\s*/)) {
    const part = piece.trim()
    if (!part) continue
    if (CONTEXT_TAG_TOKEN_RE.test(part)) continue
    if (!parts.some((existing) => existing.toLowerCase() === part.toLowerCase())) parts.push(part)
  }
  return parts.join(" · ")
}

/**
 * 合并多份已有 tag：去掉其中的上下文 K/M 标记与重复项，保留其它信息。
 * 用于 live / base 两边都有 tag 时，避免 `live.tag ?? base.tag` 丢掉 base.tag。
 */
export function combineTags(...tags) {
  const parts = []
  for (const tag of tags) {
    if (typeof tag !== "string") continue
    for (const piece of tag.split(/\s*[·•]\s*/)) {
      const part = piece.trim()
      if (!part) continue
      if (/^\d+(?:\.\d+)?[KM]$/i.test(part)) continue
      if (!parts.includes(part)) parts.push(part)
    }
  }
  return parts.join(" · ")
}

const charLength = (value) => [...String(value)].length
const takeChars = (value, n) => [...String(value)].slice(0, n).join("")

function truncateTag(tag) {
  const text = String(tag ?? "").trim()
  if (charLength(text) <= MAX_TAG_CHARS) return text
  return `${takeChars(text, MAX_TAG_CHARS - 1)}…`
}

/** 按真实上下文重算上下文 tag，并保留原有非上下文 tag。 */
export function mergeContextTag(context, existingTag) {
  const clean = stripContextTag(existingTag)
  const n = Number(context)
  if (!Number.isFinite(n) || n <= 0) return clean ? truncateTag(clean) : undefined
  if (n >= 1_000_000) return clean ? truncateTag(clean) : undefined
  const k = contextTagOf(n)
  if (!k) return clean ? truncateTag(clean) : undefined
  if (!clean) return k
  const spaced = `${k} · ${clean}`
  if (charLength(spaced) <= MAX_TAG_CHARS) return spaced
  const compact = `${k}·${clean}`
  if (charLength(compact) <= MAX_TAG_CHARS) return compact
  const prefix = `${k} · `
  const available = MAX_TAG_CHARS - charLength(prefix)
  if (available >= 2) return `${prefix}${takeChars(clean, available - 1)}…`
  if (available === 1) return `${prefix}${takeChars(clean, 1)}`
  return k
}

/**
 * 生成 limit 与 tag：只写有真实值的字段。
 * @returns {{ limit?: {context?: number, output?: number}, tag?: string }}
 */
export function modelLimits({ context, output, tag } = {}) {
  const n = Number(context)
  const hasContext = Number.isFinite(n) && n > 0
  const o = Number(output)
  const hasOutput = Number.isFinite(o) && o > 0
  const limit = {}
  if (hasContext) limit.context = normalizeContext(n)
  if (hasOutput) limit.output = o
  const finalTag = mergeContextTag(hasContext ? n : undefined, tag)
  return {
    ...(Object.keys(limit).length ? { limit } : {}),
    ...(finalTag ? { tag: finalTag } : {}),
  }
}

/** 在已有模型条目上重算 limit/tag，清掉过期的上下文 tag 与旧 limit。 */
export function withModelLimits(entry, { context, output, tag } = {}) {
  const next = { ...(entry ?? {}) }
  const { limit, tag: finalTag } = modelLimits({ context, output, tag: tag ?? entry?.tag })
  if (limit) next.limit = limit
  else delete next.limit
  if (finalTag) next.tag = finalTag
  else delete next.tag
  return next
}

const TRUE_STRINGS = new Set(["true", "1", "yes", "on"])
const FALSE_STRINGS = new Set(["false", "0", "no", "off"])
const UNAVAILABLE_STATUS = new Set([
  "disabled",
  "unavailable",
  "offline",
  "hidden",
  "inactive",
  "blocked",
  "forbidden",
])

/** 宽松解析布尔值：支持 boolean / 0/1 / 字符串（忽略大小写与首尾空白）。 */
export function booleanValue(value) {
  if (typeof value === "boolean") return value
  if (typeof value === "number") {
    if (value === 1) return true
    if (value === 0) return false
    return undefined
  }
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  if (TRUE_STRINGS.has(normalized)) return true
  if (FALSE_STRINGS.has(normalized)) return false
  return undefined
}

const normalizeFieldKey = (key) => String(key ?? "").toLowerCase().replace(/[\s_-]+/g, "")

/** 按字段名读取值：大小写、下划线、连字符与 camelCase 都视为同一字段。 */
export function fieldValueOf(obj, ...names) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined
  const wanted = new Set(names.map(normalizeFieldKey))
  for (const [key, value] of Object.entries(obj)) {
    if (wanted.has(normalizeFieldKey(key))) return value
  }
  return undefined
}

/** 按字段名读取布尔值；字段不存在或无法解析时返回 undefined。 */
export function booleanFieldOf(obj, ...names) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined
  const wanted = new Set(names.map(normalizeFieldKey))
  for (const [key, value] of Object.entries(obj)) {
    if (!wanted.has(normalizeFieldKey(key))) continue
    const parsed = booleanValue(value)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/**
 * 模型是否被上游显式禁用/隐藏/不可用。
 * `display_enabled: "false"`、`Display_Enabled: false`、`available: "false"`、
 * `enabled: 0`、`hidden: "true"`、`status: "DISABLED"` 等都算；字段缺失不算。
 */
export function isExplicitlyDisabledModel(...objects) {
  for (const obj of objects) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue
    if (booleanFieldOf(obj, "display_enabled") === false) return true
    if (booleanFieldOf(obj, "available", "is_available") === false) return true
    if (booleanFieldOf(obj, "enabled", "enable", "is_enabled") === false) return true
    if (booleanFieldOf(obj, "visible", "is_visible") === false) return true
    if (booleanFieldOf(obj, "hidden", "is_hidden", "display_hidden") === true) return true
    if (booleanFieldOf(obj, "disabled", "is_disabled", "unavailable", "is_unavailable") === true) return true
    const status = fieldValueOf(obj, "status", "state")
    if (typeof status === "string" && UNAVAILABLE_STATUS.has(status.trim().toLowerCase())) return true
  }
  return false
}

/** 用户/租户自建模型（own）：不是 CodeArts / OfficeAce 自己的模型。 */
export function isCustomOrTenantModel(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const modelType = fieldValueOf(obj, "model_type")
  if (typeof modelType === "string") {
    const normalized = modelType.trim().toLowerCase()
    if (normalized === "third" || normalized === "custom") return true
  }
  return booleanFieldOf(obj, "is_custom_model") === true
}

export { MAX_TAG_CHARS }

// Host (magpie 0.1.4737) only forwards these reasoning-effort names; any other
// variant key shows in the UI but is silently dropped before the request.
export const HOST_REASONING_LEVELS = Object.freeze([
  "none", "min", "minimal", "low", "medium", "high", "xhigh", "max", "fast", "priority",
])
const HOST_REASONING_SET = new Set(HOST_REASONING_LEVELS)

/** Keep only host-recognised reasoning levels, lower-cased, in order, deduplicated. */
export function reasoningLevelsOf(values) {
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    const level = String(value ?? "").trim().toLowerCase()
    if (!level || !HOST_REASONING_SET.has(level) || out.includes(level)) continue
    out.push(level)
  }
  return out
}

/** Reasoning levels → OpenCode `variants` shape; undefined when there are none. */
export function variantsOfEfforts(efforts) {
  const levels = reasoningLevelsOf(efforts)
  if (levels.length === 0) return undefined
  return Object.fromEntries(levels.map((level) => [level, { reasoningEffort: level }]))
}
