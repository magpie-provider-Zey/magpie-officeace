import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { CodeArtsAuthPlugin, _internal as x } from "../src/codearts/index.mjs"
import { chatFetch } from "../src/chat.mjs"

// CodeArts / OfficeAce 对话流中的内容拒绝（InferHub.ModelArts.81011.403）：
// 推理开始后上游回该错误事件时，流以明确的 content_filter 错误帧 + stop 帧 + [DONE] 结束，
// 不透传原始错误事件，也不把后续内容或空回复折成正常回答；正常流逐字节不受影响。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-stream-"))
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

const REFUSAL = { error_code: "InferHub.ModelArts.81011.403", error_msg: "Content filter blocked after reasoning" }
const refusalLine = JSON.stringify(REFUSAL)

// 推理开始后上游才发 81011：先有 reasoning / content，再有拒绝事件，之后再夹带事件（不得输出）。
const midStream =
  sse({ id: "c1", model: "GLM-5.2", choices: [{ index: 0, delta: { role: "assistant" } }] }) +
  sse({ id: "c1", choices: [{ index: 0, delta: { reasoning_content: "先想" } }] }) +
  sse({ id: "c1", choices: [{ index: 0, delta: { content: "前面" } }] }) +
  `data: ${refusalLine}\n\n` +
  sse({ id: "c1", choices: [{ index: 0, delta: { content: "AFTER" } }] }) +
  "data: [DONE]\n\n"

const okStream =
  sse({ id: "c1", model: "GLM-5.2", choices: [{ index: 0, delta: { role: "assistant" } }] }) +
  sse({ id: "c1", choices: [{ index: 0, delta: { content: "你好" } }] }) +
  sse({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
  "data: [DONE]\n\n"

test("CodeArts 流式：推理开始后的 81011 以 content_filter 错误帧 + stop 帧 + [DONE] 收尾", async () => {
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(midStream) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [{ role: "user", content: "你好" }], stream: true }))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "text/event-stream")
  const text = await readText(res)

  assert.ok(text.includes('"先想"'), "拒绝前的 reasoning 保留")
  assert.ok(text.includes("前面"), "拒绝前的正文保留")
  assert.ok(!text.includes("AFTER"), "拒绝之后的事件不得输出")
  assert.ok(!text.includes(JSON.stringify(REFUSAL)), "原始 error_code 事件不得透传")
  assert.ok(!text.includes('"error_code":"InferHub.ModelArts.81011.403"'), "不得出现原始错误事件")

  const events = x.parseSseEvents(text)
  const err = events.find((ev) => ev.error)
  assert.ok(err, "要有明确的错误帧")
  assert.equal(err.error.type, "content_filter")
  assert.equal(err.error.code, "InferHub.ModelArts.81011.403")
  assert.equal(err.error.status, 400)
  assert.equal(err.error.category, "content_filtered")
  assert.match(err.error.message, /内容过滤|Content filter/)
  assert.equal(err.error.message.includes(JSON.stringify(REFUSAL)), false)

  const last = events[events.length - 1]
  assert.equal(last.choices[0].finish_reason, "content_filter", "stop 帧带 finish_reason content_filter")
  assert.equal(last.model, "GLM-5.2", "stop 帧回显请求模型")
  assert.ok(text.endsWith("data: [DONE]\n\n"), "流以 [DONE] 结束")
})

test("CodeArts 流式：81011 事件跨 chunk 切开仍能识别并收尾", async () => {
  const enc = new TextEncoder()
  const raw =
    sse({ id: "c1", choices: [{ index: 0, delta: { content: "前" } }] }) +
    `data: ${refusalLine}\n\n` +
    sse({ id: "c1", choices: [{ index: 0, delta: { content: "AFTER" } }] }) +
    "data: [DONE]\n\n"
  const bytes = enc.encode(raw)
  const cuts = [7, 23, 47, 71, 99, bytes.length]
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
  const text = await readText(res)
  assert.ok(!text.includes("AFTER"))
  const events = x.parseSseEvents(text)
  assert.equal(events.find((ev) => ev.error)?.error.type, "content_filter")
  assert.equal(events[events.length - 1].choices[0].finish_reason, "content_filter")
  assert.ok(text.endsWith("data: [DONE]\n\n"))
})

test("CodeArts 流式：短码 81011 与嵌套 error 对象也按内容拒绝收尾", async () => {
  const nested = JSON.stringify({ error: { message: "blocked by content filter (ModelArts.81011.403)", code: "ModelArts.81011.403" } })
  const short = JSON.stringify({ error_code: "81011", error_msg: "敏感内容" })
  for (const line of [nested, short]) {
    const raw = sse({ id: "c1", choices: [{ index: 0, delta: { content: "x" } }] }) + `data: ${line}\n\n` + "data: [DONE]\n\n"
    const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(raw) })
    const loaded = await plugin.auth.loader(async () => makeAuth())
    const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
    const events = x.parseSseEvents(await readText(res))
    assert.equal(events.find((ev) => ev.error)?.error.type, "content_filter", line)
  }
})

test("CodeArts 非流式折叠：81011 不折成空回复，返回 400 content_filter 错误", async () => {
  const raw = sse({ id: "c1", choices: [{ index: 0, delta: { content: "前面" } }] }) + `data: ${refusalLine}\n\n` + "data: [DONE]\n\n"
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(raw) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [{ role: "user", content: "你好" }] }))
  assert.equal(res.status, 400)
  assert.equal(res.headers.get("x-magpie-error-category"), "content_filtered")
  const body = await res.json()
  assert.equal(body.error.type, "content_filter")
  assert.equal(body.error.code, "InferHub.ModelArts.81011.403")
  assert.match(body.error.message, /内容过滤|Content filter/)
})

test("CodeArts 首包 81011（回答尚未开始）：HTTP 400 content_filter，不再变成空回复", async () => {
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(`data: ${refusalLine}\n\n`) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  for (const stream of [true, false]) {
    const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream }))
    assert.equal(res.status, 400, `stream ${stream}`)
    assert.equal(res.headers.get("x-magpie-error-category"), "content_filtered")
    const body = await res.json()
    assert.equal(body.error.type, "content_filter")
    assert.equal(body.error.code, "InferHub.ModelArts.81011.403")
  }
})

test("CodeArts 正常流不受影响：事件序列与内容不变，没有错误帧或 content_filter stop 帧", async () => {
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(okStream) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  const text = await readText(res)
  assert.ok(!text.includes("content_filter"))
  assert.ok(text.endsWith("data: [DONE]\n\n"))
  const events = x.parseSseEvents(text)
  assert.equal(events.length, 3)
  assert.equal(events.some((ev) => ev.error), false)
  assert.deepEqual(events.map((ev) => ev.choices[0].delta.content ?? ""), ["", "你好", ""])
  assert.equal(events[2].choices[0].finish_reason, "stop")
  assert.ok(events.every((ev) => ev.model === "GLM-5.2"))
})

test("CodeArts 回答里提到 81011 的文字不是错误：不触发收尾", async () => {
  const raw =
    sse({ id: "c1", choices: [{ index: 0, delta: { content: "日志说 (InferHub.ModelArts.81011.403) 是内容过滤" } }] }) +
    sse({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n"
  const plugin = await CodeArtsAuthPlugin({ client: {} }, { fetch: async () => sseResponse(raw) })
  const loaded = await plugin.auth.loader(async () => makeAuth())
  const res = await loaded.fetch(CHAT_URL, chatInit({ model: "GLM-5.2", messages: [], stream: true }))
  const events = x.parseSseEvents(await readText(res))
  assert.equal(events.some((ev) => ev.error), false)
  assert.equal(events[events.length - 1].choices[0].finish_reason, "stop")
})

// ---- OfficeAce（src/chat.mjs）同一形状 -------------------------------------

const OA_BASE = "https://officeace-refusal.example.test"
const oaCred = { modelAppKey: "app-key", modelAppSecret: "app-secret", maasBaseUrl: OA_BASE }

async function withFetch(handler, fn) {
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => handler(String(url), init)
  try {
    return await fn()
  } finally {
    globalThis.fetch = real
  }
}

const oaRun = (handler, model = "officeace/glm-5.3") =>
  withFetch(handler, () =>
    chatFetch({
      input: `${OA_BASE}/v2/chat/completions`,
      init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [], stream: true }) },
      credential: oaCred,
    }),
  )

test("OfficeAce 流式：81011 以 content_filter 错误帧 + stop 帧 + [DONE] 收尾，回显请求模型", async () => {
  const raw =
    'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"前面"}}]}\n\n' +
    `data: ${refusalLine}\n\n` +
    'data: {"choices":[{"index":0,"delta":{"content":"AFTER"}}]}\n\n' +
    "data: [DONE]\n\n"
  const res = await oaRun(async () => new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } }))
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.ok(text.includes("前面"))
  assert.ok(!text.includes("AFTER"))
  assert.ok(!text.includes(JSON.stringify(REFUSAL)), "原始错误事件不得透传")
  const events = x.parseSseEvents(text)
  const err = events.find((ev) => ev.error)
  assert.equal(err?.error.type, "content_filter")
  assert.equal(err?.error.code, "InferHub.ModelArts.81011.403")
  assert.equal(err?.error.status, 400)
  assert.match(err?.error.message, /内容过滤|Content filter/)
  const last = events[events.length - 1]
  assert.equal(last.choices[0].finish_reason, "content_filter")
  assert.equal(last.model, "officeace/glm-5.3")
  assert.ok(text.endsWith("data: [DONE]\n\n"))
})

test("OfficeAce 流式：81011 之后不再读取上游后续事件", async () => {
  let pulledAfterRefusal = false
  const enc = new TextEncoder()
  const first = enc.encode(
    'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"前"}}]}\n\n' +
    `data: ${refusalLine}\n\n`,
  )
  const body = new ReadableStream({
    pull(controller) {
      if (!pulledAfterRefusal) {
        pulledAfterRefusal = true
        controller.enqueue(first)
        return
      }
      controller.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"AFTER"}}]}\n\n'))
      controller.close()
    },
  })
  const res = await oaRun(async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const text = await res.text()
  assert.ok(!text.includes("AFTER"))
  assert.ok(text.endsWith("data: [DONE]\n\n"))
})

test("OfficeAce 正常流不受影响：逐字节一致（除 model 回显外无额外帧）", async () => {
  const raw =
    'data: {"id":"c1","model":"officeace/glm-5.3","choices":[{"index":0,"delta":{"content":"你好"}}]}\n\n' +
    'data: {"id":"c1","model":"officeace/glm-5.3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n"
  const res = await oaRun(async () => new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const text = await res.text()
  assert.equal(text, raw)
  assert.ok(!text.includes("content_filter"))
})

test("OfficeAce 非 2xx 的 81011 失败：按内容拒绝返回 400 content_filter 并带分类头", async () => {
  const res = await oaRun(async () =>
    new Response(JSON.stringify(REFUSAL), { status: 403, headers: { "content-type": "application/json" } }),
  )
  assert.equal(res.status, 400)
  assert.equal(res.headers.get("x-magpie-error-category"), "content_filtered")
  assert.match(decodeURIComponent(res.headers.get("x-magpie-error-hint") ?? ""), /内容过滤/)
  const body = await res.json()
  assert.equal(body.error.type, "content_filter")
  assert.equal(body.error.code, "InferHub.ModelArts.81011.403")
  assert.equal(body.error.status, 400)
  assert.match(body.error.message, /内容过滤|Content filter/)
})

test("OfficeAce 流式：拒绝事件带的 id 用于 stop 帧；CRLF 流保持 CRLF", async () => {
  const raw =
    'data: {"id":"c9","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"前"}}]}\r\n\r\n' +
    `data: ${refusalLine}\r\n\r\n` +
    'data: [DONE]\r\n\r\n'
  const res = await oaRun(async () => new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const text = await res.text()
  assert.ok(text.includes("\r\n\r\n"))
  const blocks = text.split("\r\n\r\n").filter((b) => b.trim())
  const err = JSON.parse(blocks[1].slice(6))
  assert.equal(err.error.type, "content_filter")
  const stop = JSON.parse(blocks[2].slice(6))
  assert.equal(stop.id, "c9")
  assert.equal(stop.choices[0].finish_reason, "content_filter")
  assert.equal(blocks[3], "data: [DONE]")
})

test("OfficeAce 流式：没有回显目标（未知模型）时也不写 model:null，且仍拦截 81011", async () => {
  const raw =
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"前"}}]}\n\n' +
    `data: ${refusalLine}\n\n` +
    "data: [DONE]\n\n"
  const res = await oaRun(async () => new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } }), "mystery-unknown")
  const text = await res.text()
  assert.ok(!text.includes('"model":null'), "没有回显目标时不能把 model 写成 null")
  assert.equal(x.parseSseEvents(text).find((ev) => ev.error)?.error.type, "content_filter")
})

test("内容拒绝码判定：81011 / ModelArts.81011.403 命中，其他 81xxx 不命中", () => {
  assert.equal(x.isContentFilterCode("InferHub.ModelArts.81011.403"), true)
  assert.equal(x.isContentFilterCode("ModelArts.81011.403"), true)
  assert.equal(x.isContentFilterCode("81011"), true)
  assert.equal(x.isContentFilterCode("InferHub.ModelArts.81111.429"), false)
  assert.equal(x.isContentFilterCode("ModelArts.81009.404"), false)
  assert.equal(x.isContentFilterCode(""), false)
})
