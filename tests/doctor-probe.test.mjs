// scripts/doctor.mjs 与 scripts/probe-live.mjs 的离线测试（不触网、不输出凭据）。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { runDoctor } from "../scripts/doctor.mjs"
import {
  DEFAULT_BASE,
  filterProviderModels,
  isDirectGatewayBase,
  planText,
  probeLive,
} from "../scripts/probe-live.mjs"

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")

test("doctor：插件目录离线自检全部通过", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-home-"))
  try {
    const { checks, failures } = await runDoctor({
      root: ROOT,
      home,
      env: { XDG_CONFIG_HOME: path.join(home, "cfg") },
    })
    assert.deepEqual(failures, [], failures.join("\n"))
    assert.ok(checks.length >= 30)
    assert.ok(checks.every((c) => c.ok))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("doctor：账号库只读计数，不输出凭据内容", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-store-"))
  const cfg = path.join(home, ".config", "magpie")
  fs.mkdirSync(cfg, { recursive: true })
  fs.writeFileSync(path.join(cfg, "plugin-auth.json"), JSON.stringify({
    officeace: { expires: Date.now() + 3600_000, access: "{\"secret\":\"SHOULD-NOT-APPEAR\"}" },
    "codearts#a": { expires: Date.now() - 1000, access: "SHOULD-NOT-APPEAR" },
    other: { expires: Date.now() },
  }))
  try {
    const { checks, failures } = await runDoctor({ root: ROOT, home, env: { XDG_CONFIG_HOME: path.join(home, "cfg") } })
    assert.deepEqual(failures, [])
    const storeCheck = checks.find((c) => c.label.includes("账号库只读检查"))
    assert.ok(storeCheck)
    assert.match(storeCheck.label, /officeace 1 个、codearts 1 个/)
    assert.match(storeCheck.label, /过期 1/)
    assert.ok(!JSON.stringify(checks).includes("SHOULD-NOT-APPEAR"))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("probe-live：默认只打印计划不联网；强制走 3426 且拒绝 3425", async () => {
  assert.equal(DEFAULT_BASE, "http://127.0.0.1:3426")
  const plan = planText()
  assert.match(plan, /3426/)
  assert.match(plan, /never call 3425 directly/)
  assert.match(plan, /no chat\/completions/)
  assert.equal(isDirectGatewayBase("http://127.0.0.1:3425"), true)
  assert.equal(isDirectGatewayBase("http://127.0.0.1:3426"), false)

  let calls = 0
  const fakeFetch = async () => {
    calls += 1
    return new Response("{}", { status: 200 })
  }
  const dry = await probeLive({ run: false, fetchImpl: fakeFetch })
  assert.equal(dry.ran, false)
  assert.equal(dry.ok, true)
  assert.equal(calls, 0)

  const refused = await probeLive({ base: "http://127.0.0.1:3425", run: true, fetchImpl: fakeFetch })
  assert.equal(refused.ran, false)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /3426/)
  assert.equal(calls, 0, "拒绝直连 3425 且不发请求")
})

test("probe-live：--run 只发 GET /v1/models 并按 provider 前缀分组", async () => {
  const seen = []
  const fakeFetch = async (url, init) => {
    seen.push({ url, method: init?.method })
    return new Response(JSON.stringify({
      data: [
        { id: "codearts/GLM-5.2" },
        { id: "officeace/glm-5.3" },
        { id: "other/x" },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const result = await probeLive({ run: true, fetchImpl: fakeFetch })
  assert.equal(result.ran, true)
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.equal(result.url, "http://127.0.0.1:3426/v1/models")
  assert.deepEqual(result.codearts, ["codearts/GLM-5.2"])
  assert.deepEqual(result.officeace, ["officeace/glm-5.3"])
  assert.equal(result.otherCount, 1)
  assert.deepEqual(seen, [{ url: "http://127.0.0.1:3426/v1/models", method: "GET" }])
})

test("probe-live：没有目标 provider 模型或非 2xx 时 ok=false", async () => {
  const none = await probeLive({
    run: true,
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "other/x" }] }), { status: 200 }),
  })
  assert.equal(none.ok, false)
  const bad = await probeLive({
    run: true,
    fetchImpl: async () => new Response("nope", { status: 503 }),
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.status, 503)
  assert.deepEqual(filterProviderModels({ models: ["codearts/a", "x"] }).codearts, ["codearts/a"])
})
