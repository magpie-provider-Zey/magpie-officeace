// 第三轮加固测试：回显/SSE、reasoning 双写、超时、错误分类与冷却、脱敏、目录缓存。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { CodeArtsAuthPlugin, _internal as x } from "../src/codearts/index.mjs"
import { chatFetch, rateLimitWindowMsOf } from "../src/chat.mjs"

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-r3-"))
process.env.MAGPIE_CODEARTS_RECORDS = path.join(scratch, "records.json")
process.env.MAGPIE_CODEARTS_LEDGER = path.join(scratch, "ledger.json")
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }))

const CHAT_URL = "https://snap-access.cn-north-4.myhuaweicloud.com/api/v1/chat/completions"
const sse = (...events) => events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("")
const sseResponse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
const chatInit = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
const readText = async (res) => {
  const dec = new TextDecoder()
  let out = ""
  for await (const chunk of res.body) out += dec.decode(chunk, { stream: true })
  return out
}
const makeCred = (overrides = {}) => ({
  access_key_id: "AK",
  secret_access_key: "SK",
  security_token: "ST",
  refresh_token: "R",
  expires_at: "2030-01-01T00:00:00Z",
  ...overrides,
})
const makeAuth = (cred = makeCred()) => ({
  type: "oauth",
  access: JSON.stringify(cred),
  refresh: cred.refresh_token,
  expires: x.expiresFromCredential(cred),
})
const okStream = sse(
  { id: "c1", model: "GLM-5.2", choices: [{ index: 0, delta: { role: "assistant" } }] },
  { id: "c1", choices: [{ index: 0, delta: { content: "你好" } }] },
  { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  "[DONE]",
)

// ---- 1. 回显规则 ------------------------------------------------------------

test("echoedModelOf：成功响应统一回显请求公开 id（含未知/大小写/日期别名）", () => {
  assert.equal(x.echoedModelOf("GLM-5.2", "codearts/GLM-5.2"), "codearts/GLM-5.2")
  assert.equal(x.echoedModelOf("GLM-5.2", "GLM-5.2"), "GLM-5.2")
  assert.equal(x.echoedModelOf("DeepSeek V4.1 Flash", "deepseek-v4.1-flash"), "deepseek-v4.1-flash")
  assert.equal(x.echoedModelOf("mystery-model", "GLM-5.2"), "GLM-5.2")
  assert.equal(x.echoedModelOf("deepseek-v4-flash", "deepseek-v4-flash-0731"), "deepseek-v4-flash-0731", "日期别名 raw id 不能透传")
  assert.equal(x.echoedModelOf("Kimi-K3", "kimi-k3"), "kimi-k3")
  assert.equal(x.echoedModelOf("GLM-5.3", "glm-5.3"), "glm-5.3")
  assert.equal(x.echoedModelOf("", "GLM-5.2"), null)
  assert.equal(x.echoedModelOf(null, "GLM-5.2"), null)
})

test("流式 model：所有上游 model（含未知/大小写/日期别名）统一改写为请求 id", async () => {
  const stream = sse(
    { id: "c1", model: "GLM-5.2", choices: [{ index: 0, delta: { content: "a" } }] },
    { id: "c1", model: "mystery-model", choices: [{ index: 0, delta: { content: "b" } }] },
    { id: "c1", model: "Kimi-K3", choices: [{ index: 0, delta: { content: "c" } }] },
    { id: "c1", choices: [{ index: 0, delta: { content: "d" } }] },
    { id: "c1", model: "deepseek-v4-flash", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } },
    "[DONE]",
  )
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(stream) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "codearts/deepseek-v4-flash-0731", messages: [], stream: true }))
  const events = x.parseSseEvents(await readText(res))
  assert.equal(events.length, 5)
  for (const ev of events) assert.equal(ev.model, "codearts/deepseek-v4-flash-0731")
  assert.deepEqual(events.map((ev) => ev.choices[0].delta.content ?? ""), ["a", "b", "c", "d", ""])
  assert.deepEqual(events[4].usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 })
})

test("折叠 JSON model：统一改写为请求 id，缺失 model 时也补齐", async () => {
  const run = async (upstreamModel) => {
    const first = { id: "c1", choices: [{ index: 0, delta: { content: "答" } }] }
    if (upstreamModel !== undefined) first.model = upstreamModel
    const stream = sse(
      first,
      { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      "[DONE]",
    )
    const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(stream) })
    const loaded = await plugin.auth.loader(async () => makeAuth())
    const res = await loaded.fetch(CHAT_URL, chatInit({ model: "codearts/GLM-5.2", messages: [] }))
    return (await res.json()).model
  }
  assert.equal(await run("GLM-5.2"), "codearts/GLM-5.2")
  assert.equal(await run("other-real-model"), "codearts/GLM-5.2")
  assert.equal(await run("deepseek-v4-flash"), "codearts/GLM-5.2")
  assert.equal(await run(undefined), "codearts/GLM-5.2")
})

// ---- 2. reasoning 双写 ------------------------------------------------------

test("流式 reasoning：reasoning_content 与 reasoning 双向双写，内容不变", async () => {
  const stream = sse(
    { id: "c1", choices: [{ index: 0, delta: { reasoning_content: "想" } }] },
    { id: "c1", choices: [{ index: 0, delta: { reasoning: "一" } }] },
    { id: "c1", choices: [{ index: 0, delta: { content: "答" } }] },
    { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  )
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(stream) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  const events = x.parseSseEvents(await readText(res))
  assert.equal(events[0].choices[0].delta.reasoning_content, "想")
  assert.equal(events[0].choices[0].delta.reasoning, "想")
  assert.equal(events[1].choices[0].delta.reasoning_content, "一")
  assert.equal(events[1].choices[0].delta.reasoning, "一")
  assert.equal(events[2].choices[0].delta.content, "答")
  assert.equal(events[2].choices[0].delta.reasoning, undefined)
})

test("折叠 reasoning：只给 reasoning 也能折叠并从两个字段读出同样的值", async () => {
  const stream = sse(
    { id: "c1", choices: [{ index: 0, delta: { reasoning_content: "想" } }] },
    { id: "c1", choices: [{ index: 0, delta: { reasoning: "一" } }] },
    { id: "c1", choices: [{ index: 0, delta: { content: "答" }, finish_reason: "stop" }] },
    "[DONE]",
  )
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(stream) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const msg = (await (await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))).json()).choices[0].message
  assert.equal(msg.reasoning_content, "想一")
  assert.equal(msg.reasoning, "想一")
  assert.equal(msg.content, "答")
})

// ---- 3. SSE 多行 data / CRLF / 空行 / [DONE] --------------------------------

test("SSE：多行 data 拼接、CRLF 与空行保留、[DONE] 后停读且丢弃后续事件", async () => {
  const raw =
    'data: {"id":"c1","model":"GLM-5.2",\r\n' +
    'data: "choices":[{"index":0,"delta":{"content":"你"}}]}\r\n' +
    "\r\n" +
    ": keepalive\r\n" +
    "\r\n" +
    "data: [DONE]\r\n" +
    "\r\n" +
    'data: {"choices":[{"delta":{"content":"AFTER"}}]}\r\n\r\n'
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(raw) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  const text = await readText(res)
  assert.match(text, /\r\n/)
  assert.ok(text.includes(": keepalive\r\n"), "注释行与 CRLF 保留")
  assert.ok(!text.includes("AFTER"), "[DONE] 之后的内容不输出")
  assert.ok(text.endsWith("data: [DONE]\r\n\r\n"))
  const events = x.parseSseEvents(text)
  assert.equal(events[0].choices[0].delta.content, "你")
})

test("SSE：未改动的事件逐字节保留 LF / CRLF / 空行", async () => {
  const raw =
    'data: {"id":"c1","model":"GLM-5.2","choices":[{"index":0,"delta":{"content":"a"}}]}\r\n' +
    "\r\n" +
    'data: {"id":"c1","model":"GLM-5.2","choices":[{"index":0,"delta":{"content":"b"}}]}\r\n' +
    "\r\n" +
    "data: [DONE]\r\n\r\n"
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(raw) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  assert.equal(await readText(res), raw)
})

test("SSE：跨 chunk 切行（含切在 CRLF/JSON 中间）仍逐行处理", async () => {
  const raw = sse(
    { id: "c1", model: "GLM-5.2", choices: [{ index: 0, delta: { content: "跨块" } }] },
    { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  )
  const bytes = new TextEncoder().encode(raw)
  const cuts = [7, 19, 41, 73, bytes.length]
  const parts = []
  let from = 0
  for (const cut of cuts) {
    parts.push(bytes.slice(from, Math.min(cut, bytes.length)))
    from = Math.min(cut, bytes.length)
  }
  const body = new ReadableStream({
    start(controller) {
      for (const part of parts) if (part.length) controller.enqueue(part)
      controller.close()
    },
  })
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => new Response(body, { status: 200 }) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  const events = x.parseSseEvents(await readText(res))
  assert.equal(events[0].choices[0].delta.content, "跨块")
})

test("SSE：上游未发 [DONE] 时补齐；parseSseEvents 支持多行 data", async () => {
  assert.deepEqual(x.parseSseEvents('data: {"a":\ndata: 1}\n\n'), [{ a: 1 }])
  const raw =
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"尾"}}]}\n\n' +
    'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(raw) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  const text = await readText(res)
  assert.ok(text.endsWith("data: [DONE]\n\n"))
  assert.equal(x.parseSseEvents(text)[0].choices[0].delta.content, "尾")
})

test("SSE：改写 model 与折叠多行 data 时保留同块的 event:/id:/retry:/注释行", async () => {
  const raw =
    "event: message\r\n" +
    "id: 41\r\n" +
    "retry: 1500\r\n" +
    ": keep me\r\n" +
    'data: {"id":"c1","model":"GLM-5.2",\r\n' +
    'data: "choices":[{"index":0,"delta":{"reasoning":"想"}}]}\r\n' +
    "\r\n" +
    "event: message\n" +
    "id: 42\n" +
    'data: {"id":"c1","model":"GLM-5.2","choices":[{"index":0,"delta":{"content":"答"}}]}\n' +
    "\n" +
    "data: [DONE]\n\n"
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw))
      controller.close()
    },
  })
  const out = await readText(new Response(x.normalizeSseStream(body, "codearts/GLM-5.2")))
  assert.ok(out.includes("event: message\r\nid: 41\r\nretry: 1500\r\n: keep me\r\n"), "非 data 行按原顺序与 CRLF 保留")
  assert.ok(out.includes("event: message\nid: 42\n"))
  assert.equal(out.includes('\ndata: "choices"'), false, "多行 data 折叠为单行")
  const blocks = out.split(/\r?\n\r?\n/).filter((b) => b.trim())
  assert.equal(blocks.length, 3)
  const firstLines = blocks[0].split(/\r?\n/)
  assert.deepEqual(firstLines.slice(0, 4), ["event: message", "id: 41", "retry: 1500", ": keep me"])
  assert.ok(firstLines[4].startsWith("data: "), "data 行留在原位置")
  const first = JSON.parse(firstLines[4].slice(5).trim())
  assert.equal(first.model, "codearts/GLM-5.2")
  assert.equal(first.choices[0].delta.reasoning_content, "想")
  assert.equal(first.choices[0].delta.reasoning, "想")
  const secondLines = blocks[1].split(/\r?\n/)
  assert.deepEqual(secondLines.slice(0, 2), ["event: message", "id: 42"])
  const second = JSON.parse(secondLines[2].slice(5).trim())
  assert.equal(second.model, "codearts/GLM-5.2")
  assert.equal(second.choices[0].delta.content, "答")
  assert.ok(blocks[2].startsWith("data: [DONE]"))
})

test("SSE：流结束（EOF）时末尾无空行的事件块仍输出并关闭，不永久挂起", { timeout: 5000 }, async () => {
  const enc = new TextEncoder()
  const firstLine = 'data: {"id":"c1","model":"raw-id","choices":[{"index":0,"delta":{"content":"一"}}]}\n'
  for (const [label, tail] of [
    ["data 行后只有单个换行、无末尾空行", 'data: {"id":"c1","model":"raw-id","choices":[{"index":0,"delta":{"content":"末"}}]}\n'],
    ["末尾完全没有换行", 'data: {"id":"c1","model":"raw-id","choices":[{"index":0,"delta":{"content":"末"}}]}'],
    ["CRLF 单换行结尾", 'data: {"id":"c1","model":"raw-id","choices":[{"index":0,"delta":{"content":"末"}}]}\r\n'],
  ]) {
    // async pull 源，且首块只有 data 行、没有空行：旧实现 `if (advanced) return`
    // 在没产出任何事件边界时返回，pull 不会被再次调用，会挂起直到超时。
    const chunks = [firstLine, `\n${tail}`]
    let index = 0
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 1))
        if (index >= chunks.length) {
          controller.close()
          return
        }
        controller.enqueue(enc.encode(chunks[index++]))
      },
    })
    const out = await readText(new Response(x.normalizeSseStream(body, "codearts/GLM-5.2")))
    const events = x.parseSseEvents(out)
    assert.deepEqual(events.map((ev) => ev.choices[0].delta.content), ["一", "末"], label)
    assert.ok(events.every((ev) => ev.model === "codearts/GLM-5.2"), `${label}：model 归一为请求公开 id`)
    assert.ok(/data: \[DONE\]\r?\n\r?\n$/.test(out), `${label}：补齐 [DONE] 并正常结束`)
  }
})

// ---- 4. 首包 / 空闲超时与重试边界 ------------------------------------------

test("首包超时：上游在限定时间不返回响应 -> 504 中文 hint，且不发第二次", async () => {
  let calls = 0
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    firstByteTimeoutMs: 30,
    idleTimeoutMs: 500,
    fetch: async () => {
      calls += 1
      return new Promise(() => {})
    },
  })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-error-category"), "timeout")
  const hint = decodeURIComponent(res.headers.get("x-magpie-error-hint") ?? "")
  assert.match(hint, /超时/)
  const body = await res.json()
  assert.match(body.error.message, /首包超时/)
  assert.equal(calls, 1)
})

test("空闲超时（输出前）：流一直不吐答案 -> 折叠与流式都在输出前转 504", async () => {
  const stalled = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } })
  for (const stream of [false, true]) {
    let calls = 0
    const plugin = await CodeArtsAuthPlugin({ client: {} }, {
      firstByteTimeoutMs: 500,
      idleTimeoutMs: 30,
      fetch: async () => {
        calls += 1
        return stalled()
      },
    })
    const loaded = await plugin.auth.loader(async () => makeAuth())
    const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream }))
    assert.equal(res.status, 504, `stream=${stream}`)
    assert.equal(res.headers.get("x-magpie-error-category"), "timeout")
    assert.match((await res.json()).error.message, /空闲超时/)
    assert.equal(calls, 1)
  }
})

test("输出后空闲超时：已开始流式输出就不再重试，超时以 TimeoutError 结束流", async () => {
  let calls = 0
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse({ id: "c1", choices: [{ index: 0, delta: { content: "已输出" } }] })))
    },
  })
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    firstByteTimeoutMs: 500,
    idleTimeoutMs: 40,
    fetch: async () => {
      calls += 1
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  assert.equal(res.status, 200)
  await assert.rejects(readText(res), (e) => e?.name === "TimeoutError" && /空闲超时/.test(String(e?.message)))
  assert.equal(calls, 1, "已经交给调用方的流绝不自动重试")
})

test("AbortError：调用方中止保持 AbortError 且带中文 hint", async () => {
  const ctl = new AbortController()
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    firstByteTimeoutMs: 5_000,
    fetch: async (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
    }),
  })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  setTimeout(() => ctl.abort(), 15)
  await assert.rejects(
    loaded.fetch(CHAT_URL, { ...chatInit({ model: "GLM-5.2", messages: [] }), signal: ctl.signal }),
    (e) => e?.name === "AbortError" && e?.hint === x.HINT_ABORT,
  )
})

// ---- 5. 错误分类、Retry-After 冷却与脱敏 -----------------------------------

test("Retry-After 工具：秒数与 HTTP 日期都能解析，非法值返回 undefined", () => {
  const now = Date.parse("2026-12-17T12:00:00Z")
  assert.equal(x.retryAfterMsOf("7", now), 7000)
  assert.equal(x.retryAfterMsOf("0", now), 0)
  assert.equal(x.retryAfterMsOf(new Date(now + 120_000).toUTCString(), now), 120_000)
  assert.equal(x.retryAfterMsOf("not-a-date", now), undefined)
  assert.equal(x.retryAfterMsOf("", now), undefined)
  assert.equal(x.retryAfterMsOf(undefined, now), undefined)
})

test("429：透传 Retry-After（秒）、账号冷却期内不发上游、冷却过后恢复", async () => {
  let clock = 1_800_000_000_000
  let calls = 0
  const fetcher = async () => {
    calls += 1
    if (calls === 1) return new Response('{"error_code":"81111.429"}', { status: 429, headers: { "retry-after": "7" } })
    return sseResponse(okStream)
  }
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: fetcher, now: () => clock })
  const loaded = await plugin.auth.loader(async () => makeAuth())

  const a = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(a.status, 429)
  assert.equal(a.headers.get("retry-after"), "7")
  assert.equal(a.headers.get("x-magpie-error-category"), "rate_limited")
  assert.match(decodeURIComponent(a.headers.get("x-magpie-error-hint")), /限流/)
  assert.equal(await a.text(), '{"error_code":"81111.429"}', "非队列 429 正文仍然原样透传")

  const b = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(b.status, 429)
  assert.equal((await b.json()).error.code, "account_cooldown")
  assert.match(b.headers.get("retry-after"), /^\d+$/)
  assert.equal(calls, 1, "冷却期内不发上游")

  clock += 8_000
  const c = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(c.status, 200)
  assert.equal(calls, 2)
})

test("429：Retry-After 为 HTTP 日期时换算成秒透传并记录冷却", async () => {
  let clock = 1_800_000_000_000
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return new Response("busy", {
      status: 429,
      headers: { "retry-after": new Date(clock + 120_000).toUTCString() },
    })
  }
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: fetcher, now: () => clock })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "120")
  const second = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(second.status, 429)
  assert.equal(calls, 1)
})

test("402 / 404 / 5xx 中文 hint 与分类", async () => {
  const cases = [
    [402, { error_code: "402", error_msg: "insufficient balance" }, "quota_exhausted", /余额|额度/],
    [404, { error_code: "InferHub.002002009.404", error_msg: "model is not registered" }, "model_unavailable", /404/],
    [500, { error_code: "InferHub.500.500", error_msg: "internal error" }, "upstream_error", /5xx|服务错误/],
  ]
  for (const [status, body, category, hintPattern] of cases) {
    const plugin = await CodeArtsAuthPlugin({ client: {} }, {
      fetch: async () => new Response(JSON.stringify(body), { status }),
    })
    const loaded = await plugin.auth.loader(async () => makeAuth())
    const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
    assert.equal(res.status, status)
    assert.equal(res.headers.get("x-magpie-error-category"), category)
    const hint = decodeURIComponent(res.headers.get("x-magpie-error-hint") ?? "")
    assert.match(hint, hintPattern)
    if (status === 402) {
      assert.match((await res.json()).error.message, /402/)
    } else {
      assert.equal(await res.text(), JSON.stringify(body), "404/5xx 正文保持透传")
    }
  }
})

test("403：风控 / 内容过滤 / 权限三分类，正文不改，带登录失效头与中文 hint", async () => {
  const cases = [
    [JSON.stringify({ error_code: "TM.00000001", error_msg: "risk control blocked" }), "risk_control"],
    [JSON.stringify({ error_code: "APIG.0305", error_msg: "content policy violation" }), "content_filtered"],
    [JSON.stringify({ error_code: "APIG.0305", error_msg: "access denied" }), "permission_denied"],
  ]
  for (const [body, category] of cases) {
    const plugin = await CodeArtsAuthPlugin({ client: {} }, {
      fetch: async () => new Response(body, { status: 403 }),
    })
    const loaded = await plugin.auth.loader(async () => makeAuth())
    const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
    assert.equal(res.status, 403)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    assert.equal(res.headers.get("x-magpie-error-category"), category)
    assert.ok(decodeURIComponent(res.headers.get("x-magpie-error-hint")).length > 0)
    assert.equal(await res.text(), body)
  }
})

test("错误正文脱敏：上游 400 回显 Bearer / secret_access_key 时被抹掉", async () => {
  const body = JSON.stringify({
    error_code: "X",
    error_msg: "Authorization: Bearer abcdef1234567890 secret_access_key=SK-LEAK1234567890",
  })
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    fetch: async () => new Response(body, { status: 400 }),
  })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(res.status, 400)
  const text = await res.text()
  assert.ok(!text.includes("abcdef1234567890"))
  assert.ok(!text.includes("SK-LEAK1234567890"))
  assert.match(text, /\[REDACTED\]/)
})

test("captcha：上游要求人机验证时如实上报 hint，写明不代解", async () => {
  const body = JSON.stringify({ error_code: "APIG.0305", error_msg: "captcha required, iframe" })
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    fetch: async () => new Response(body, { status: 403 }),
  })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [] }))
  assert.equal(res.headers.get("x-magpie-error-category"), "captcha_required")
  const hint = decodeURIComponent(res.headers.get("x-magpie-error-hint"))
  assert.match(hint, /不代/)
  assert.match(hint, /验证码|人机验证/)
})

// ---- 6. 目录缓存：TTL + single-flight + last-good（失败不缓存） -------------

function catalogFetcher(state) {
  state.hits ??= 0
  return async (url, init) => {
    const u = String(url)
    if (u === x.SNAP_MODEL_BUILTIN_URL) {
      state.hits += 1
      if (state.mode === "fail") return new Response("upstream down", { status: 500 })
      if (state.block) await state.block
      return new Response(JSON.stringify({ builtinModels: [{ model_id: "GLM-5.2" }] }), { status: 200 })
    }
    if (state.mode === "fail") return new Response("upstream down", { status: 500 })
    if (u === x.BENEFIT_CLAIM_URL) return new Response('{"error_code":"0000"}', { status: 200 })
    if (u.includes("opengw")) return new Response(JSON.stringify({ result: { models: [{ model_id: "glm-5.3-flash" }] } }), { status: 200 })
    if (u === x.AGENT_LIST_URL) return new Response(JSON.stringify({ total: 0, agents: [] }), { status: 200 })
    if (u.startsWith(x.AGENT_DETAIL_URL(""))) return new Response(JSON.stringify({ gpts: { models: [] } }), { status: 200 })
    return new Response("{}", { status: 200 })
  }
}

test("目录缓存 TTL：TTL 内复用，过期后重新拉取", async () => {
  let t = 1_000_000
  const state = {}
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    fetch: catalogFetcher(state),
    now: () => t,
    modelsCacheTtlMs: 60_000,
  })
  const provider = { models: {} }
  const a = await plugin.provider.models(provider, { auth: makeAuth() })
  const b = await plugin.provider.models(provider, { auth: makeAuth() })
  assert.ok(a["GLM-5.2"])
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort())
  assert.equal(state.hits, 1, "TTL 内不重复打上游")
  t += 61_000
  await plugin.provider.models(provider, { auth: makeAuth() })
  assert.equal(state.hits, 2)
})

test("目录缓存 single-flight：并发 models() 共享一次上游读取", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const state = { block: gate }
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    fetch: catalogFetcher(state),
    modelsCacheTtlMs: 60_000,
  })
  const provider = { models: {} }
  const p1 = plugin.provider.models(provider, { auth: makeAuth() })
  const p2 = plugin.provider.models(provider, { auth: makeAuth() })
  while (state.hits < 1) await new Promise((r) => setTimeout(r, 5))
  await new Promise((r) => setTimeout(r, 20))
  release()
  const [a, b] = await Promise.all([p1, p2])
  assert.equal(state.hits, 1)
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort())
})

test("目录缓存 last-good：TTL 过期后上游失败返回旧目录；失败不缓存，下次仍重试", async () => {
  let t = 2_000_000
  const state = {}
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    fetch: catalogFetcher(state),
    now: () => t,
    modelsCacheTtlMs: 60_000,
  })
  const provider = { models: { FALLBACK: {} } }
  const live = await plugin.provider.models(provider, { auth: makeAuth() })
  assert.ok(live["GLM-5.2"])
  assert.equal(state.hits, 1)

  t += 61_000
  state.mode = "fail"
  const stale = await plugin.provider.models(provider, { auth: makeAuth() })
  assert.ok(stale["GLM-5.2"], "失败时用 last-good 兜底，而不是退回静态表")
  assert.equal(state.hits, 2)

  const again = await plugin.provider.models(provider, { auth: makeAuth() })
  assert.ok(again["GLM-5.2"])
  assert.equal(state.hits, 3, "失败不缓存，过期后每次调用都重试上游")

  state.mode = "ok"
  const fresh = await plugin.provider.models(provider, { auth: makeAuth() })
  assert.ok(fresh["GLM-5.2"])
  assert.equal(state.hits, 4)
})

test("目录缓存：首次失败不写缓存，恢复后立刻拿到实时目录", async () => {
  const state = { mode: "fail" }
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    fetch: catalogFetcher(state),
    modelsCacheTtlMs: 60_000,
  })
  const provider = { models: { FALLBACK: { name: "兜底" } } }
  const first = await plugin.provider.models(provider, { auth: makeAuth() })
  assert.equal(first.FALLBACK.name, "兜底")
  assert.equal(state.hits, 1)
  state.mode = "ok"
  const second = await plugin.provider.models(provider, { auth: makeAuth() })
  assert.ok(second["GLM-5.2"], "失败没进缓存，下一次就恢复实时目录")
  assert.equal(state.hits, 2)
})

// ---- 7. OfficeAce chat：Retry-After 冷却与脱敏 ------------------------------

test("OfficeAce chat：429 解析 Retry-After、冷却期内不再请求、错误文案脱敏", async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response(
      JSON.stringify({ error_code: "LIMIT", error_msg: "Bearer abcdef1234567890 rate limited" }),
      { status: 429, headers: { "retry-after": "5", "content-type": "application/json" } },
    )
  }
  try {
    const cred = { appKey: "unique-r3-key", appSecret: "unique-r3-secret", maasBaseUrl: "https://officeace-r3.example.test" }
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }) }
    const res = await chatFetch({ input: "https://officeace-r3.example.test/v2/chat/completions", init, credential: cred })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "5")
    assert.equal(res.headers.get("x-magpie-error-category"), "rate_limited")
    const body = await res.json()
    assert.match(body.error.message, /限流/)
    assert.ok(!JSON.stringify(body).includes("abcdef1234567890"))
    assert.equal(calls, 1)

    const blocked = await chatFetch({ input: "https://officeace-r3.example.test/v2/chat/completions", init, credential: cred })
    assert.equal(blocked.status, 429)
    assert.match((await blocked.json()).error.message, /冷却/)
    assert.equal(calls, 1, "OfficeAce 冷却期内也不发上游")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("OfficeAce chat：并发的成功响应不会清掉 429 写入的冷却", async () => {
  const realFetch = globalThis.fetch
  const cred = { appKey: "keep-cool-key", appSecret: "keep-cool-secret", maasBaseUrl: "https://keep-cool.example.test" }
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }) }
  let calls = 0
  let releaseSecond
  const secondGate = new Promise((resolve) => { releaseSecond = resolve })
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) return new Response("busy", { status: 429, headers: { "retry-after": "60" } })
    await secondGate
    return new Response(
      JSON.stringify({ id: "ok", model: "glm-5.3", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const now = () => 1_800_000_000_000
    const first = chatFetch({ input: "https://keep-cool.example.test/v2/chat/completions", init, credential: cred, now })
    const second = chatFetch({ input: "https://keep-cool.example.test/v2/chat/completions", init, credential: cred, now })
    const a = await first
    assert.equal(a.status, 429)
    releaseSecond()
    const b = await second
    assert.equal(b.status, 200)
    const c = await chatFetch({ input: "https://keep-cool.example.test/v2/chat/completions", init, credential: cred, now })
    assert.equal(c.status, 429)
    assert.match((await c.json()).error.message, /冷却/)
    assert.equal(calls, 2, "成功响应后冷却仍有效，第三次请求不再发上游")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("OfficeAce chat：缺 Retry-After 默认冷却 60 秒，连续 429 翻倍并提示可切换模型", async () => {
  const realFetch = globalThis.fetch
  const cred = { appKey: "grow-cool-key", appSecret: "grow-cool-secret", maasBaseUrl: "https://grow-cool.example.test" }
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }) }
  let clock = 1_800_000_000_000
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response("busy", { status: 429 })
  }
  const run = () => chatFetch({ input: "https://grow-cool.example.test/v2/chat/completions", init, credential: cred, now: () => clock })
  try {
    const a = await run()
    assert.equal(a.headers.get("retry-after"), "60")
    const hint = decodeURIComponent(a.headers.get("x-magpie-error-hint") ?? "")
    assert.match(hint, /60 秒/)
    assert.match(hint, /切换到其他模型/)
    const blocked = await run()
    assert.equal(blocked.status, 429)
    assert.match((await blocked.json()).error.message, /切换到其他模型/)
    assert.equal(calls, 1)

    clock += 61_000
    const b = await run()
    assert.equal(b.headers.get("retry-after"), "120")
    clock += 121_000
    const c = await run()
    assert.equal(c.headers.get("retry-after"), "240")
    assert.equal(calls, 3)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("OfficeAce chat：ModelArts.81101 无 Retry-After 按报文窗口冷却 60 秒，文案简短不重复", async () => {
  const realFetch = globalThis.fetch
  const cred = { appKey: "ml81101-key", appSecret: "ml81101-secret", maasBaseUrl: "https://ml81101.example.test" }
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/deepseek-v4.1-flash-1017", messages: [] }) }
  const upstream = {
    error: {
      code: "ModelArts.81101",
      message: "The rate limit 1 per minute has been exceeded, or requests have been sent too frequently within a short period.",
      param: null,
      type: "TooManyRequests",
    },
    error_code: "ModelArts.81101",
    error_msg: "The rate limit 1 per minute has been exceeded",
  }
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response(JSON.stringify(upstream), { status: 429, headers: { "content-type": "application/json" } })
  }
  const clock = 1_800_000_000_000
  try {
    assert.equal(rateLimitWindowMsOf(upstream.error.message), 60_000)
    assert.equal(rateLimitWindowMsOf("rate limit 2 per second"), 1_000)
    assert.equal(rateLimitWindowMsOf("no window here"), undefined)
    const res = await chatFetch({ input: "https://ml81101.example.test/v2/chat/completions", init, credential: cred, now: () => clock })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "60", "报文窗口 1 per minute → 冷却 60 秒")
    assert.equal(res.headers.get("x-magpie-error-category"), "rate_limited")
    const body = await res.json()
    const msg = body.error.message
    assert.match(msg, /ModelArts\.81101/)
    assert.match(msg, /限流/)
    assert.equal((msg.match(/限流/g) ?? []).length, 1, "中文提示只出现一次，不与 diagnose 重复")
    assert.ok(msg.length < 420, `文案应简短，实际 ${msg.length} 字`)
    assert.ok(!/被限流，稍后重试或换账号/.test(msg), "不再拼旧 diagnose 长句")
    const hint = decodeURIComponent(res.headers.get("x-magpie-error-hint") ?? "")
    assert.match(hint, /60 秒/)
    assert.equal(calls, 1)
    const blocked = await chatFetch({ input: "https://ml81101.example.test/v2/chat/completions", init, credential: cred, now: () => clock })
    assert.equal(blocked.status, 429)
    assert.equal(blocked.headers.get("retry-after"), "60")
    assert.match((await blocked.json()).error.message, /冷却/)
    assert.equal(calls, 1, "冷却期内不再请求上游")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("OfficeAce chat：ModelArts.81003（401）与 81009（404）是模型不可用，不续期、不标登录失效、文案带出模型 id", async () => {
  const realFetch = globalThis.fetch
  try {
    // 81003：模型不存在或账号无权，上游回 401 —— 走 chatFetch 的续期分支之前就应识别，不消费 refresh token
    let renewCalls = 0
    let seenModel = ""
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls += 1
      seenModel = JSON.parse(String(init.body)).model
      return new Response(
        JSON.stringify({ error: { code: "ModelArts.81003", message: "The model does not exist or you do not have access to it.", type: "invalid_request_error" }, error_code: "ModelArts.81003" }),
        { status: 401, headers: { "content-type": "application/json" } },
      )
    }
    const cred = { appKey: "ml81003-key", appSecret: "ml81003-secret", maasBaseUrl: "https://ml81003.example.test" }
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/deepseek-v4-flash-0731", messages: [] }) }
    const res = await chatFetch({ input: "https://ml81003.example.test/v2/chat/completions", init, credential: cred, renew: async () => { renewCalls += 1; return cred } })
    assert.equal(res.status, 401)
    assert.equal(calls, 1, "不重发")
    assert.equal(renewCalls, 0, "模型级 401 不续期、不消费 refresh token")
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "不标登录失效")
    assert.equal(res.headers.get("x-magpie-error-category"), "model_unavailable")
    assert.equal(res.headers.get("x-magpie-error-model"), "deepseek-v4-flash-0731")
    const body = await res.json()
    assert.match(body.error.message, /模型 deepseek-v4-flash-0731/)
    assert.match(body.error.message, /ModelArts\.81003/)
    assert.match(body.error.message, /模型不可用/)
    assert.equal(body.error.credential_rejected, false)
    assert.equal(body.error.model, "deepseek-v4-flash-0731")
    assert.equal(seenModel, "deepseek-v4-flash-0731")

    // 81009：模型名不存在，上游回 404；旧裸 id 别名请求应显示实际发往上游的 1017
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: { code: "ModelArts.81009", message: "The model specified by the model parameter in the request does not exist.", type: "NotFound" }, error_code: "ModelArts.81009" }),
      { status: 404, headers: { "content-type": "application/json" } },
    )
    const cred2 = { appKey: "ml81009-key", appSecret: "ml81009-secret", maasBaseUrl: "https://ml81009.example.test" }
    const init2 = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/deepseek-v4.1-flash", messages: [] }) }
    const res2 = await chatFetch({ input: "https://ml81009.example.test/v2/chat/completions", init: init2, credential: cred2 })
    assert.equal(res2.status, 404)
    assert.equal(res2.headers.get("x-magpie-error-category"), "model_unavailable")
    assert.equal(res2.headers.get("x-magpie-error-model"), "deepseek-v4.1-flash-1017", "报错带出的是实际发往上游的 id")
    const body2 = await res2.json()
    assert.match(body2.error.message, /模型 deepseek-v4\.1-flash-1017/)
    assert.match(body2.error.message, /ModelArts\.81009/)
    assert.equal(body2.error.model, "deepseek-v4.1-flash-1017")
  } finally {
    globalThis.fetch = realFetch
  }
})
