// 对话转发：Basic 鉴权、模型 id 还原与成功响应回显归一
//
// ═══════════════════════════════════════════════════════════════════
// 这个模块负责对话链路的三件事
// ═══════════════════════════════════════════════════════════════════
//
// OfficeAce 的 /v2 端点要 `Authorization: Basic base64(appKey:appSecret)`，
// 而 magpie 底下的 AI SDK 只会发 `Bearer` ——
// 这个模块把 Bearer 改写成 Basic，把 `officeace/<id>` 还原成厂商 id；
// 成功响应里的 `model` 统一回显为请求公开 id（JSON / SSE，缺 content-type
// 时按内容嗅探），纯文本原样透传、不追加 [DONE]。其余内容与协议不变。
//
// ═══════════════════════════════════════════════════════════════════
// 非 2xx 时「续期一次再重发」有没有意义
// ═══════════════════════════════════════════════════════════════════
//
// 闸门必须是**超集**：
//   - 401 照旧一律尝试续期（形状未知的网关 401 也可能是凭据陈旧）
//   - **另外**把「4xx + 报文点名这对 Basic 凭据」也算进来
//     （APIG.1009 文档 400 / 真机 401，只认 401 会漏掉文档那一侧）
//
// 重发与否**只认指纹**（key+secret+host），不认对象身份 ——
// 指纹没变 ⇒ 重发注定得到同一个拒绝，不如把这句话原样告诉用户。
//
// ═══════════════════════════════════════════════════════════════════

import { CHAT_PATH, REQUEST_TIMEOUT_MS, UA, maasBase } from "./constants.mjs"
import {
  basicAuthFingerprint,
  expiryMs,
  isBasicCredentialRejection,
} from "./credential.mjs"
import { basicAuthorization } from "./crypto.mjs"
import { apiModelIdOf, officeAceModelCapabilitiesOf, publicModelIdOf } from "./models.mjs"
import { redactSummary, redactText } from "./redact.mjs"
import { createHash } from "node:crypto"

/** provider id 前缀 */
const PREFIX = "officeace/"

/** 回显目标：请求公开 id；旧别名与 raw id 都归一到公开 id，并保留请求的前缀形态。 */
export function echoModelTargetOf(requestedModel) {
  if (typeof requestedModel !== "string" || requestedModel.length === 0) return ""
  const raw = requestedModel.startsWith(PREFIX) ? requestedModel.slice(PREFIX.length) : requestedModel
  const publicId = publicModelIdOf(raw)
  if (!publicId) return ""
  return requestedModel.startsWith(PREFIX) ? `${PREFIX}${publicId}` : publicId
}

// ---- 429 Retry-After、冷却与中文 hint --------------------------------------

const COOLDOWN_MAX_MS = 30 * 60 * 1000
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000
const COOLDOWN_STRIKE_WINDOW_MS = 10 * 60 * 1000
const chatCooldowns = new Map() // sha256(appKey+base) → { until, strikes, lastAt }

/** 测试用：清空 OfficeAce 对话冷却表。 */
export function clearChatCooldowns() {
  chatCooldowns.clear()
}

const HINT_402 = "上游返回 402（额度/余额不足）：请检查账号积分或套餐余量；插件不代扣费。"
const HINT_403 = "上游权限或风控拒绝（403）：请稍后重试或确认账号已开通该模型；不是登录失效。"
const HINT_404 = "上游返回 404：模型名不对，或该模型不在这个账号的套餐里。"
const HINT_429 = "OfficeAce 当前限流（429）：已暂停该账号的请求，稍后会自动恢复，也可以先切换到其他模型。"
const HINT_5XX = "上游服务错误（5xx）：稍后重试，magpie 会按策略切换账号或模型。"
const HINT_CAPTCHA = "上游要求人机验证（验证码/滑块）：插件如实上报，不代为识别或绕过；请在官方页面手动完成后重试。"
const CAPTCHA_PATTERN = /captcha|验证码|人机验证|滑块|slider|verify.{0,8}human/i
const HINT_CONTENT = "上游内容过滤拦截（403）：请调整提示词或输入内容后重试。"
const HINT_MODEL_UNAVAILABLE = "模型不可用：这个模型 id 上游不存在或当前账号无权访问；请换一个模型，重新登录解决不了。"

/**
 * 模型级错误码：`ModelArts.81003`（模型不存在或账号无权，HTTP 401）与
 * `ModelArts.81009`（模型名不存在，HTTP 404）。它们不是凭据/登录问题：
 * 不续期、不标记登录失效，文案里带出是哪个模型 id（2026-12-24 实发：0731 回 81003，glm-5.1 回 81009）。
 */
const MODEL_UNAVAILABLE_CODE = /ModelArts\.(?:81003|81009)(?:\.|"|$|\b)/i

function isModelUnavailableCode(text) {
  return MODEL_UNAVAILABLE_CODE.test(String(text ?? ""))
}

/**
 * 上游在推理开始后的内容拒绝：`InferHub.ModelArts.81011.403`（或短码 `81011`）。
 * 这是这次请求被内容审核拦下，不是账号问题：不重试、不换号。
 */
const CONTENT_FILTER_CODE = /(?:^|\.)81011(?:\.|$)|ModelArts\.81011\./i

export function isContentFilterCode(value) {
  return CONTENT_FILTER_CODE.test(String(value ?? ""))
}

/** 报文里的内容拒绝码（字段或括号里的 code），没有返回 ""。 */
function contentRefusalCodeOfText(text) {
  const body = String(text ?? "")
  const m = /"(?:error_code|code)"\s*:\s*"([^"]+)"/.exec(body)
  if (m && isContentFilterCode(m[1])) return m[1]
  if (/InferHub\.ModelArts\.81011\.403|\(81011\)/.test(body)) return "InferHub.ModelArts.81011.403"
  return ""
}

/** SSE 事件里的内容拒绝码（不是回答事件），没有返回 ""。 */
function contentRefusalCodeOfEvent(ev) {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ""
  if (Array.isArray(ev.choices) && ev.choices.length > 0) return ""
  if (typeof ev.error_code === "string" && isContentFilterCode(ev.error_code)) return ev.error_code
  if (typeof ev.code === "string" && isContentFilterCode(ev.code)) return ev.code
  if (typeof ev.error?.code === "string" && isContentFilterCode(ev.error.code)) return ev.error.code
  for (const said of [ev.error_msg, ev.message, ev.error, ev.error?.message]) {
    if (typeof said === "string" && isContentFilterCode(said)) return "InferHub.ModelArts.81011.403"
  }
  return ""
}

/** 内容拒绝的收尾帧：明确 content_filter 错误帧 + finish_reason content_filter + [DONE]。 */
function contentRefusalFrames(code, payload, requestedModel, fallbackId = "") {
  let said = ""
  let id = ""
  try {
    const ev = JSON.parse(payload)
    said = String(ev?.error_msg ?? ev?.message ?? ev?.error?.message ?? "")
    id = typeof ev?.id === "string" ? ev.id : ""
  } catch {}
  id = id || fallbackId
  if (!said) said = HINT_CONTENT
  else if (!said.includes(HINT_CONTENT)) said = `${said}（${HINT_CONTENT}）`
  const chunk = {
    id: id || `chatcmpl-${createHash("sha256").update(String(code) + payload).digest("hex").slice(0, 12)}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
  }
  if (requestedModel) chunk.model = requestedModel
  return `data: ${JSON.stringify({ error: { message: redactText(said), type: "content_filter", code, status: 400, category: "content_filtered", hint: HINT_CONTENT } })}\n\n`
    + `data: ${JSON.stringify(chunk)}\n\n`
    + "data: [DONE]\n\n"
}

/**
 * 上游限流报文里的窗口：`1 per minute` / `N per second` 等 → 毫秒；没有返回 undefined。
 * ModelArts.81101 的报文是「The rate limit 1 per minute has been exceeded」，
 * 上游不带 Retry-After 时用它决定冷却时长（兜底，根因是模型 id 映射）。
 */
export function rateLimitWindowMsOf(text) {
  const m = /(\d+)\s*(?:requests?\s*)?per\s+(second|minute|hour|day)/i.exec(String(text ?? ""))
  if (!m) return undefined
  const n = Number(m[1])
  const unit = { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 }[m[2].toLowerCase()]
  if (!Number.isFinite(n) || n <= 0 || !unit) return undefined
  return Math.min(Math.max(unit / n, 1_000), COOLDOWN_MAX_MS)
}

function rateLimitHintOf(seconds) {
  const secs = Math.max(1, Math.ceil(Number(seconds) || 0))
  return `已限流并暂停该账号约 ${secs} 秒，冷却期内请求不再发往上游；稍后会自动恢复，也可以先切换到其他模型。`
}

/**
 * 上游报文的单行摘要：优先 JSON 里的 `code: message`；按词边界截断，避免中文提示
 * 前面塞一整段重复的英文原文（截断点落在单词中间）。
 */
function errorExcerptOf(text, maxLength = 200) {
  let said = ""
  try {
    const parsed = JSON.parse(String(text ?? ""))
    const err = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed
    const code = String(err?.code ?? parsed?.error_code ?? "").trim()
    const msg = String(err?.message ?? parsed?.error_msg ?? parsed?.message ?? "").trim()
    if (code && msg) said = `${code}: ${msg}`
    else if (msg) said = msg
    else if (code) said = code
  } catch {}
  const flat = redactText(said || text).replace(/\s+/g, " ").trim()
  if (flat.length <= maxLength) return flat
  const cut = flat.slice(0, maxLength)
  const space = cut.lastIndexOf(" ")
  return `${space > maxLength * 0.6 ? cut.slice(0, space) : cut}…`
}

/** 连续 429 在 10 分钟内翻倍冷却，最长 30 分钟；返回本次等待毫秒。 */
function nextRateLimitCooldownMs(key, retryAfter, nowMs, upstreamText = "") {
  const headerMs = retryAfterMsOf(retryAfter, nowMs)
  const windowMs = rateLimitWindowMsOf(upstreamText)
  const base = Math.min(Math.max(headerMs ?? windowMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS, 1_000), COOLDOWN_MAX_MS)
  const prev = chatCooldowns.get(key)
  const strikes =
    prev && nowMs - prev.lastAt <= COOLDOWN_STRIKE_WINDOW_MS
      ? Math.min(prev.strikes + 1, 6)
      : 1
  const waitMs = Math.min(base * (2 ** (strikes - 1)), COOLDOWN_MAX_MS)
  chatCooldowns.set(key, { until: nowMs + waitMs, strikes, lastAt: nowMs })
  return waitMs
}

/** 成功响应不能清掉刚写入的冷却；安静超过 10 分钟才忘掉连续计数。 */
function noteCooldownSuccess(key, nowMs) {
  const current = chatCooldowns.get(key)
  if (!current) return
  if (current.until <= nowMs && nowMs - current.lastAt > COOLDOWN_STRIKE_WINDOW_MS) {
    chatCooldowns.delete(key)
  }
}

/** Retry-After 秒数或 HTTP 日期 → 毫秒；不可读返回 undefined。 */
export function retryAfterMsOf(value, now = Date.now()) {
  if (value === null || value === undefined) return undefined
  const raw = String(value).trim()
  if (!raw) return undefined
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw)
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : undefined
  }
  const at = Date.parse(raw)
  if (Number.isNaN(at)) return undefined
  return Math.max(0, at - now)
}

function cooldownKeyOf(cred) {
  return createHash("sha256").update(`${cred?.modelAppKey ?? ""}\n${cred?.maasBaseUrl ?? ""}`).digest("hex").slice(0, 16)
}

/** 中文 hint + 分类（只用 ASCII header 传中文时 percent-encode）。 */
function officeAceHintOf(status, text = "") {
  const body = String(text ?? "")
  if (CAPTCHA_PATTERN.test(body)) return { category: "captcha_required", hint: HINT_CAPTCHA }
  if (isContentFilterCode(contentRefusalCodeOfText(body))) return { category: "content_filtered", hint: HINT_CONTENT }
  if (isModelUnavailableCode(body)) return { category: "model_unavailable", hint: HINT_MODEL_UNAVAILABLE }
  if (status === 402) return { category: "quota_exhausted", hint: HINT_402 }
  if (status === 403) {
    if (/风控|risk[\s_-]?control|blacklist|黑名单/i.test(body)) return { category: "risk_control", hint: "上游风控拦截（403）：请稍后重试或更换网络出口；不是登录失效。" }
    if (/内容|content[\s_-]?filter|审核|敏感|违规|policy|safety|moderation/i.test(body)) return { category: "content_filtered", hint: "上游内容过滤拦截（403）：请调整提示词或输入内容后重试。" }
    return { category: "permission_denied", hint: HINT_403 }
  }
  if (status === 404) return { category: "model_unavailable", hint: HINT_404 }
  if (status === 429) return { category: "rate_limited", hint: HINT_429 }
  if (status >= 500) return { category: "upstream_error", hint: HINT_5XX }
  return null
}

/**
 * 把 magpie 的 `officeace/<id>` 还原成厂商自己的 id，并把公开 id / 旧别名
 * 映射回上游 raw id（见 src/constants.mjs 的 PUBLIC_MODEL_IDS / API_MODEL_IDS）。
 *
 * 思考强度：有档位的模型把 `reasoningEffort` / `reasoning.effort` / 宿主
 * `X-Magpie-Effort` 统一成上游字段 `reasoning_effort`；官方未声明档位的已知模型
 * 清掉这些字段，避免把宿主默认档位发给不支持的上游。
 */
export function stripPrefix(body, { effort } = {}) {
  if (typeof body !== "string" || body.length === 0) return body
  try {
    const parsed = JSON.parse(body)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body
    let changed = false
    if (typeof parsed.model === "string" && parsed.model.length > 0) {
      const raw = parsed.model.startsWith(PREFIX) ? parsed.model.slice(PREFIX.length) : parsed.model
      const upstream = apiModelIdOf(raw)
      if (upstream && upstream !== parsed.model) {
        parsed.model = upstream
        changed = true
      }
      const caps = officeAceModelCapabilitiesOf(raw)
      let requested = ""
      if (typeof parsed.reasoning_effort === "string" && parsed.reasoning_effort.trim()) {
        requested = parsed.reasoning_effort.trim()
      } else if (typeof parsed.reasoningEffort === "string" && parsed.reasoningEffort.trim()) {
        requested = parsed.reasoningEffort.trim()
      } else if (parsed.reasoning && typeof parsed.reasoning === "object" && typeof parsed.reasoning.effort === "string" && parsed.reasoning.effort.trim()) {
        requested = parsed.reasoning.effort.trim()
        delete parsed.reasoning
        changed = true
      } else if (typeof effort === "string" && effort.trim()) {
        requested = effort.trim()
      }
      if ("reasoningEffort" in parsed) {
        delete parsed.reasoningEffort
        changed = true
      }
      if (caps.known) {
        if (caps.efforts.length > 0) {
          if (requested) {
            const value = requested.toLowerCase()
            if (parsed.reasoning_effort !== value) {
              parsed.reasoning_effort = value
              changed = true
            }
          }
        } else {
          if ("reasoning_effort" in parsed) {
            delete parsed.reasoning_effort
            changed = true
          }
          if (parsed.reasoning && typeof parsed.reasoning === "object" && "effort" in parsed.reasoning) {
            const rest = { ...parsed.reasoning }
            delete rest.effort
            if (Object.keys(rest).length === 0) delete parsed.reasoning
            else parsed.reasoning = rest
            changed = true
          }
        }
      }
    }
    return changed ? JSON.stringify(parsed) : body
  } catch {
    // 不是 JSON 就原样透传
  }
  return body
}

/** 请求体里的公开模型 id（回显改写用，必须在 stripPrefix 之前读）。 */
export function modelOfBody(body) {
  if (typeof body !== "string" || body.length === 0) return null
  try {
    const parsed = JSON.parse(body)
    return typeof parsed?.model === "string" && parsed.model.length > 0 ? parsed.model : null
  } catch {
    return null
  }
}

function rewriteJsonModel(text, requestedModel) {
  if (!requestedModel) return { text, changed: false }
  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    return { text, changed: false }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { text, changed: false }
  const hasModel = Object.prototype.hasOwnProperty.call(obj, "model")
  if (!hasModel && !Array.isArray(obj.choices)) return { text, changed: false }
  if (hasModel && obj.model === requestedModel) return { text, changed: false }
  obj.model = requestedModel
  return { text: JSON.stringify(obj), changed: true }
}

/**
 * SSE 逐事件改写 model：带 `model` 或带 `choices` 的 JSON 事件统一回显请求公开 id；
 * 其他事件与注释逐字节保留。跨 chunk 切行、多行 data、CRLF 与 [DONE] 都按 SSE 规范处理。
 */
function rewriteSseModel(stream, requestedModel) {
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  const reader = stream.getReader()
  let pending = ""
  let eventLines = []
  let finished = false
  let refused = false
  let lastId = ""
  const emitRaw = (controller, lines) => {
    for (const raw of lines) controller.enqueue(enc.encode(raw + "\n"))
  }
  const flushEvent = (controller) => {
    if (eventLines.length === 0) return
    const lines = eventLines
    eventLines = []
    const dataLines = []
    for (const raw of lines) {
      const content = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      if (!content.startsWith("data:")) continue
      const value = content.slice(5)
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value)
    }
    if (dataLines.length === 0) {
      emitRaw(controller, lines)
      return
    }
    const joined = dataLines.join("\n").trim()
    if (!joined || joined === "[DONE]") {
      emitRaw(controller, lines)
      return
    }
    let ev
    try {
      ev = JSON.parse(joined)
    } catch {
      emitRaw(controller, lines)
      return
    }
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      emitRaw(controller, lines)
      return
    }
    if (typeof ev.id === "string" && ev.id) lastId = ev.id
    const refusal = contentRefusalCodeOfEvent(ev)
    if (refusal) {
      refused = true
      const frames = contentRefusalFrames(refusal, joined, requestedModel, lastId)
      const nl = lines.some((line) => line.endsWith("\r")) ? "\r\n" : "\n"
      controller.enqueue(enc.encode(frames.replace(/\n/g, nl)))
      return
    }
    if (!requestedModel) {
      emitRaw(controller, lines)
      return
    }
    const hasModel = typeof ev.model === "string"
    if (!hasModel && !Array.isArray(ev.choices)) {
      emitRaw(controller, lines)
      return
    }
    if (hasModel && ev.model === requestedModel) {
      emitRaw(controller, lines)
      return
    }
    ev.model = requestedModel
    const cr = lines.some((line) => line.endsWith("\r")) ? "\r" : ""
    let inserted = false
    for (const raw of lines) {
      const content = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      if (content.startsWith("data:")) {
        if (!inserted) {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}${cr}\n`))
          inserted = true
        }
      } else {
        controller.enqueue(enc.encode(raw + "\n"))
      }
    }
  }
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (finished) {
          controller.close()
          return
        }
        let idx
        let advanced = false
        let produced = false
        while ((idx = pending.indexOf("\n")) >= 0) {
          const raw = pending.slice(0, idx)
          pending = pending.slice(idx + 1)
          if (raw === "" || raw === "\r") {
            flushEvent(controller)
            if (refused) {
              finished = true
              void reader.cancel().catch(() => {})
              controller.close()
              return
            }
            controller.enqueue(enc.encode(raw + "\n"))
            produced = true
          } else {
            eventLines.push(raw)
          }
          advanced = true
        }
        // Yield only after an event boundary produced output. A partial event
        // block (data lines without a blank line yet) must keep reading so EOF
        // flushes it and closes the stream instead of hanging the reader.
        if (advanced && produced) return
        const { done, value } = await reader.read()
        if (done) {
          finished = true
          pending += dec.decode()
          if (pending) {
            eventLines.push(pending)
            pending = ""
          }
          flushEvent(controller)
          controller.close()
          return
        }
        pending += dec.decode(value, { stream: true })
      }
    },
    cancel(reason) {
      if (finished) return
      finished = true
      return reader.cancel(reason)
    },
  })
}

function concatChunks(chunks) {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function replayStream(reader, chunks) {
  let index = 0
  return new ReadableStream({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
        return
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        if (value) controller.enqueue(value)
      } catch (e) {
        controller.error(e)
      }
    },
    cancel(reason) {
      try {
        return reader.cancel(reason)
      } catch {
        return undefined
      }
    },
  })
}

const SSE_FIELD_LINE_RE = /^(data|event|id|retry)(?::|$)/

function isAbortOrTimeoutError(error) {
  const name = String(error?.name ?? "")
  return name === "AbortError" || name === "TimeoutError" || /abort/i.test(name)
}

/** 读取上游正文失败时的明确错误响应（不返回已被消费的 200 Response）。 */
function readFailureResponse(error) {
  const detail = redactSummary(error?.message ?? error, 200)
  return Response.json(
    { error: { type: "upstream_error", message: `读取上游响应失败${detail ? `：${detail}` : ""}` } },
    { status: 502, headers: { "x-magpie-error-category": "upstream_error" } },
  )
}

/**
 * 缺 content-type（或 text/plain）时按内容嗅探：JSON / SSE / 纯文本。
 * SSE 必须真的出现带 model 或 choices 的 JSON 事件才算，避免误伤
 * 以 `data:` 或 `:` 开头的普通文本。
 */
function classifyAmbiguousBody(rawText, eof) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "")
  const trimmed = text.trimStart()
  if (!trimmed) return eof ? "text" : "wait"
  if (trimmed[0] === "{" || trimmed[0] === "[") return "json"

  const lines = text.split("\n")
  let partial = ""
  if (!eof && !text.endsWith("\n")) partial = lines.pop() ?? ""
  const eventData = []
  const checkEvent = () => {
    if (eventData.length === 0) return null
    const joined = eventData.join("\n").trim()
    eventData.length = 0
    if (!joined || joined === "[DONE]") return null
    if (!joined.startsWith("{") && !joined.startsWith("[")) return "text"
    try {
      const ev = JSON.parse(joined)
      if (!ev || typeof ev !== "object" || Array.isArray(ev)) return "text"
      if (typeof ev.model === "string" || Array.isArray(ev.choices)) return "sse"
      return null
    } catch {
      return null
    }
  }
  const inspectCurrentEvent = () => {
    const payload = eventData.join("\n").trim()
    if (!payload) return null
    if (!payload.startsWith("{") && !payload.startsWith("[")) {
      if (payload === "[DONE]" || "[DONE]".startsWith(payload)) return null
      return "text"
    }
    try {
      const ev = JSON.parse(payload)
      if (ev && typeof ev === "object" && !Array.isArray(ev) && (typeof ev.model === "string" || Array.isArray(ev.choices))) {
        return "sse"
      }
    } catch {}
    return null
  }

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") {
      const result = checkEvent()
      if (result) return result
      continue
    }
    if (line.startsWith(":")) continue
    if (line.startsWith("data:")) {
      let value = line.slice(5)
      if (value.startsWith(" ")) value = value.slice(1)
      eventData.push(value)
      const early = inspectCurrentEvent()
      if (early) return early
      continue
    }
    if (SSE_FIELD_LINE_RE.test(line)) continue
    return "text"
  }

  if (!eof) {
    if (partial) {
      const p = partial.replace(/\r$/, "")
      if (p.startsWith(":")) return "wait"
      const isFieldPrefix = ["data", "event", "id", "retry"].some(
        (field) => field.startsWith(p) || p === field || p.startsWith(`${field}:`),
      )
      if (!isFieldPrefix) return "text"
      if (p.startsWith("data:")) {
        let value = p.slice(5)
        if (value.startsWith(" ")) value = value.slice(1)
        eventData.push(value)
        const early = inspectCurrentEvent()
        eventData.pop()
        if (early) return early
      }
      return "wait"
    }
    return "wait"
  }

  if (partial) {
    const line = partial.replace(/\r$/, "")
    if (line.startsWith("data:")) {
      let value = line.slice(5)
      if (value.startsWith(" ")) value = value.slice(1)
      eventData.push(value)
    } else if (line !== "" && !line.startsWith(":") && !SSE_FIELD_LINE_RE.test(line)) {
      return "text"
    }
  }
  const result = checkEvent()
  return result === "sse" ? "sse" : "text"
}

async function rewriteAmbiguousResponse(response, requestedModel) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let probe = ""
  let kind = "wait"
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        probe += decoder.decode()
        kind = classifyAmbiguousBody(probe, true)
        break
      }
      if (value && value.length) {
        chunks.push(value)
        probe += decoder.decode(value, { stream: true })
      }
      kind = classifyAmbiguousBody(probe, false)
      if (kind !== "wait") break
    }
  } catch (e) {
    try {
      await reader.cancel(e)
    } catch {}
    throw e
  }

  if (kind === "json") {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        probe += decoder.decode()
        break
      }
      if (value && value.length) {
        chunks.push(value)
        probe += decoder.decode(value, { stream: true })
      }
    }
    const text = probe.replace(/^\uFEFF/, "")
    const rewritten = rewriteJsonModel(text, requestedModel)
    const headers = new Headers(response.headers)
    if (!rewritten.changed) {
      return new Response(concatChunks(chunks), {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    }
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(rewritten.text, { status: response.status, statusText: response.statusText, headers })
  }

  if (kind === "sse") {
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(rewriteSseModel(replayStream(reader, chunks), requestedModel || null), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  // Plain text (including text starting with `data:` or `:`): byte-for-byte
  // pass-through, original headers intact, no appended [DONE].
  return new Response(replayStream(reader, chunks), {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  })
}

/**
 * 成功响应回显：把 JSON / SSE 里的 model 统一改写为请求的公开模型 id，
 * 避免上游 raw id 泄漏与宿主误判换模型。错误响应保持原样。
 * SSE 同时监听流中的内容拒绝（`InferHub.ModelArts.81011.403`），按 content_filter 收尾。
 */
export async function rewriteEchoResponse(response, requestedModel) {
  const targetModel = echoModelTargetOf(requestedModel)
  if (!response || !response.ok || response.status === 204 || response.status === 205) return response
  const rawType = response.headers.get("content-type") || ""
  const type = rawType.trim().toLowerCase()
  const headers = new Headers(response.headers)
  if (type.includes("text/event-stream") && response.body) {
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(rewriteSseModel(response.body, targetModel || null), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
  if (!targetModel) return response
  if (type.includes("application/json") || type.includes("+json")) {
    let text
    try {
      text = await response.text()
    } catch (error) {
      if (isAbortOrTimeoutError(error)) throw error
      return readFailureResponse(error)
    }
    const rewritten = rewriteJsonModel(text, targetModel)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(rewritten.text, { status: response.status, statusText: response.statusText, headers })
  }
  // Missing content-type (or text/plain): sniff the actual body so an SSE/JSON
  // answer still has its model normalised while plain text stays untouched.
  if ((!type || type.startsWith("text/plain")) && response.body) {
    return rewriteAmbiguousResponse(response, targetModel)
  }
  return response
}

/**
 * 发一次对话请求。
 *
 * @param {object} opts
 * @param {string|Request|URL} opts.input
 * @param {RequestInit} [opts.init]
 * @param {object} opts.credential 当前凭据
 * @param {() => Promise<object|undefined>} [opts.renew] 硬续期（失败抛）
 * @returns {Promise<Response>}
 */
export async function chatFetch({ input, init, credential, renew, now = Date.now }) {
  const req = input instanceof Request ? input : null
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : (req?.url ?? "")

  let body = init?.body
  if (body === undefined && req) body = await req.text()
  const requestedModel = modelOfBody(body)
  const requestHeaders = new Headers(init?.headers ?? req?.headers ?? undefined)
  const headerEffort = requestHeaders.get("x-magpie-effort") ?? requestHeaders.get("x-magpie-reasoning-effort") ?? ""
  body = stripPrefix(body, { effort: headerEffort })
  // 实际发往上游的模型 id（用于报错文案定位是哪个 id 出错）。
  const upstreamModel = modelOfBody(body) || requestedModel || ""

  const target = `${maasBase(credential)}${CHAT_PATH}`
  const signal = init?.signal ?? req?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const cKey = cooldownKeyOf(credential)
  const nowMs = now()
  const cooldown = chatCooldowns.get(cKey)
  if (cooldown && cooldown.until > nowMs) {
    const secs = Math.max(1, Math.ceil((cooldown.until - nowMs) / 1000))
    return Response.json(
      {
        error: {
          type: "rate_limit_exceeded",
          message: `OfficeAce（华为 MaaS）限流冷却中，请 ${secs} 秒后再试（冷却期内请求未发往上游；也可以先切换到其他模型）`,
          provider_status: 429,
        },
      },
      {
        status: 429,
        headers: {
          "retry-after": String(secs),
          "x-magpie-error-category": "rate_limited",
          "x-magpie-error-hint": encodeURIComponent(rateLimitHintOf(secs)),
        },
      },
    )
  }

  const call = (cred) =>
    fetch(target, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // ⚠ MaaS 用 Basic，不是 Bearer
        authorization: basicAuthorization(cred),
        // 出站 UA 的唯一来源（src/constants.mjs）。不写就透传宿主的 magpie/<version>，
        // 网关按 <产品名>/<版本> 判成第三方客户端 ⇒ 403 TM.00000001。
        "User-Agent": UA,
      },
      body,
      signal,
    })

  let response
  try {
    response = await call(credential)
  } catch (e) {
    // 网络层失败：原样抛，magpie 会做故障转移
    throw e
  }

  if (response.ok) {
    noteCooldownSuccess(cKey, now())
    return rewriteEchoResponse(response, requestedModel)
  }

  // ── 失败：判断要不要续期后重发 ──
  const text = await response.text().catch(() => "")
  let finalStatus = response.status
  let finalText = text
  let finalHeaders = response.headers
  let renewal = "not-attempted" // 四态，不是布尔

  // `APIG.1009` 是模型网关的 Basic AppKey/AppSecret 被拒，与 OAuth/STS 登录态无关：
  // 拿它去续期只会白消费一次性的 refresh_token（续期后 Basic 指纹不变，重试仍然 401）。
  // `ModelArts.81003`（模型不存在或账号无权，HTTP 401）是模型级错误，同样不是登录失效，不续期。
  const badAppKeyAtFirst = errorKindOf(finalText) === "bad-app-key"
  const modelUnavailableAtFirst = errorKindOf(finalText) === "model-unavailable"
  // 模型级错误码（81003/81009）不是凭据问题，不续期、不算「Basic 凭据被拒」。
  const credentialRejection = (status, text) =>
    !isModelUnavailableCode(text) && isBasicCredentialRejection(status, text)
  const shouldRenew =
    renew &&
    !badAppKeyAtFirst &&
    !modelUnavailableAtFirst &&
    (finalStatus === 401 || credentialRejection(finalStatus, finalText))

  if (shouldRenew) {
    const before = basicAuthFingerprint(credential)
    let renewed
    try {
      // 硬续期：失败会抛，才能与「续期成功但没变化」区分开
      renewed = await renew()
    } catch {
      renewed = undefined
    }

    if (!renewed) {
      renewal = "unreadable"
    } else if (basicAuthFingerprint(renewed) !== before) {
      renewal = "changed"
      const retry = await call(renewed)
      if (retry.ok) {
        noteCooldownSuccess(cKey, now())
        return rewriteEchoResponse(retry, requestedModel)
      }
      finalStatus = retry.status
      finalText = await retry.text().catch(() => "")
      finalHeaders = retry.headers
    } else {
      // 续期跑了，但决定鉴权的三个字段逐字节没变 ⇒ 重发没有意义
      renewal = "unchanged"
    }
  }

  let info = officeAceHintOf(finalStatus, finalText)
  const headers = {}
  const finalKind = errorKindOf(finalText)
  const refusedCode = contentRefusalCodeOfText(finalText)
  if (upstreamModel) headers["x-magpie-error-model"] = upstreamModel
  if (finalKind === "bad-app-key") {
    // 宿主对裸 401 会把账号标成需要重新登录；这里明确告诉它登录仍然有效。
    headers["x-magpie-sign-in"] = "kept"
  }
  if (finalKind === "model-unavailable" && (finalStatus === 401 || finalStatus === 403)) {
    // 模型名/权限问题不是登录失效：别让宿主把账号标成需要重新登录，也别触发续期。
    headers["x-magpie-sign-in"] = "kept"
  }
  if (finalStatus === 429) {
    const waitMs = nextRateLimitCooldownMs(cKey, finalHeaders?.get?.("retry-after"), now(), finalText)
    const secs = Math.max(1, Math.ceil(waitMs / 1000))
    info = { category: "rate_limited", hint: rateLimitHintOf(secs) }
    headers["retry-after"] = String(secs)
  }
  if (info) {
    headers["x-magpie-error-category"] = info.category
    headers["x-magpie-error-hint"] = encodeURIComponent(info.hint)
  }

  if (refusedCode) {
    return Response.json(
      {
        error: {
          type: "content_filter",
          code: refusedCode,
          status: 400,
          message:
            `OfficeAce（华为 MaaS）内容过滤拦截（HTTP ${finalStatus}）：` +
            `${redactSummary(finalText, 200)}` +
            `${info?.hint ? `（${redactText(info.hint)}）` : ""}`,
          provider_status: finalStatus,
          renewal_outcome: renewal,
        },
      },
      { status: 400, headers },
    )
  }

  // 一条中文提示就够：有分类 hint 时用 hint，不再把 diagnose 重复拼一遍。
  // 文案带出模型 id（哪个 id 出的错一眼可见）。
  const modelTag = upstreamModel ? `（模型 ${upstreamModel}）` : ""
  const diagnosis = info?.hint ? redactText(info.hint) : diagnose(finalStatus, renewal, finalKind)
  return Response.json(
    {
      error: {
        type: "provider_error",
        message: `OfficeAce（华为 MaaS）返回 HTTP ${finalStatus}${modelTag}：${errorExcerptOf(finalText, 200)}（${diagnosis}）`,
        provider_status: finalStatus,
        credential_rejected: finalKind === "model-unavailable" ? false : credentialRejection(finalStatus, finalText),
        renewal_outcome: renewal,
        model: upstreamModel || undefined,
      },
    },
    { status: finalStatus >= 400 ? finalStatus : 502, headers },
  )
}

/** 把失败变成用户能读懂的一句话 */
/**
 * 上游错误里的 problem 类别。目前只有一种：`APIG.1009` —— 模型网关说
 * 「AppKey or AppSecret is invalid」，而这条路走的是 Basic 模型密钥，与 OAuth/STS
 * 登录态无关。issue #59 实测：登录刚成功、额度也读得出来，`/v2/models` 照样回它。
 */
export function errorKindOf(text) {
  const body = String(text ?? "")
  if (/APIG\.1009/.test(body)) return "bad-app-key"
  if (isModelUnavailableCode(body)) return "model-unavailable"
  return ""
}

function diagnose(status, renewal, kind = "") {
  // ⚠ 模型密钥（AppKey/AppSecret）被拒不是登录失效：重新登录解决不了，只会把
  //   还在有效期内的登录态踢掉。issue #59（`APIG.1009`），这里与 models() 同一判据。
  if (kind === "bad-app-key") {
    return "模型密钥（AppKey）被拒，不是登录失效 —— 先确认账户积分/套餐是否还有效，仍有此错再重新登录一次以让云端重新下发密钥"
  }
  if (kind === "model-unavailable") return HINT_MODEL_UNAVAILABLE
  if (status === 401 || status === 403) {
    if (renewal === "changed") return "续期后仍然是 401，请重新登录"
    if (renewal === "unchanged") return "凭据没变，重试无意义，请重新登录"
    if (renewal === "unreadable") return "续期失败，请重新登录"
    return "凭据被拒，请重新登录"
  }
  if (status === 404) return "模型名不对，或该模型不在这个账号的套餐里"
  if (status === 429) return "被限流，稍后重试或换账号"
  if (status >= 500) return "上游服务错误"
  return "请求被拒"
}