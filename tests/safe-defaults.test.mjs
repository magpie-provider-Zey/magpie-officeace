// 安全默认：自动更新 / 自动领取 trial / CodeArts 邀请默认关闭，需显式 options 开启；
// captcha 如实上报不代解；账号与凭据处理写入文档。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { OfficeAceAuthPlugin } from "../index.mjs"
import { CodeArtsAuthPlugin } from "../src/codearts/index.mjs"
import {
  initAutoMaintenance,
  isAutoMaintenanceScheduled,
  resetAutoMaintenanceForTest,
} from "../src/auto-maintenance.mjs"

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/")

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

test("auto-maintenance：默认 disabled 且不排期；显式 enabled 才排期", () => {
  const savedOn = process.env.MAGPIE_OFFICEACE_AUTO_UPDATE
  const savedOff = process.env.MAGPIE_OFFICEACE_NO_AUTO_UPDATE
  delete process.env.MAGPIE_OFFICEACE_AUTO_UPDATE
  delete process.env.MAGPIE_OFFICEACE_NO_AUTO_UPDATE
  try {
    resetAutoMaintenanceForTest()
    assert.equal(isAutoMaintenanceScheduled(), false)
    const off = initAutoMaintenance({ id: "officeace" })
    assert.equal(off.skipped, "disabled")
    assert.equal(isAutoMaintenanceScheduled(), false)

    const on = initAutoMaintenance({ id: "officeace" }, { enabled: true, delayMs: 600_000 })
    assert.equal(on.scheduled, true)
    assert.equal(isAutoMaintenanceScheduled(), true)
    resetAutoMaintenanceForTest()
  } finally {
    if (savedOn === undefined) delete process.env.MAGPIE_OFFICEACE_AUTO_UPDATE
    else process.env.MAGPIE_OFFICEACE_AUTO_UPDATE = savedOn
    if (savedOff === undefined) delete process.env.MAGPIE_OFFICEACE_NO_AUTO_UPDATE
    else process.env.MAGPIE_OFFICEACE_NO_AUTO_UPDATE = savedOff
  }
})

test("OfficeAce 插件：默认不排自动更新；options.autoUpdate=true 才排", async () => {
  const dir = tempDir("oa-safe-auto-")
  const savedOn = process.env.MAGPIE_OFFICEACE_AUTO_UPDATE
  delete process.env.MAGPIE_OFFICEACE_AUTO_UPDATE
  try {
    resetAutoMaintenanceForTest()
    await OfficeAceAuthPlugin({ client: {} }, {
      authFile: path.join(dir, "auth.json"),
      fetch: async () => new Response("{}"),
    })
    assert.equal(isAutoMaintenanceScheduled(), false, "默认不能自己更新")

    await OfficeAceAuthPlugin({ client: {} }, {
      authFile: path.join(dir, "auth.json"),
      fetch: async () => new Response("{}"),
      autoUpdate: true,
    })
    assert.equal(isAutoMaintenanceScheduled(), true)
    resetAutoMaintenanceForTest()
  } finally {
    resetAutoMaintenanceForTest()
    if (savedOn === undefined) delete process.env.MAGPIE_OFFICEACE_AUTO_UPDATE
    else process.env.MAGPIE_OFFICEACE_AUTO_UPDATE = savedOn
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("OfficeAce 自动领取 trial：默认关闭，options.autoTrialClaim=true 才尝试", async () => {
  const dir = tempDir("oa-safe-trial-")
  const saved = process.env.MAGPIE_OFFICEACE_NO_TRIAL_CLAIM
  const savedOn = process.env.MAGPIE_OFFICEACE_TRIAL_CLAIM
  delete process.env.MAGPIE_OFFICEACE_NO_TRIAL_CLAIM
  delete process.env.MAGPIE_OFFICEACE_TRIAL_CLAIM
  const cred = {
    access: "AK-TEST-0001",
    secret: "SK-TEST-0001",
    securityToken: "ST-TEST-0001",
    expiresAt: "2031-01-01T00:00:00Z",
    refreshToken: "RT-TEST-0001",
    accountId: "0123456789abcdef0123456789abcdef",
    user_phone: "138****8000",
  }
  const makePlugin = async (extra) => {
    let reads = 0
    let claims = 0
    const plugin = await OfficeAceAuthPlugin({ client: {} }, {
      authFile: path.join(dir, "auth.json"),
      fetch: async () => new Response("{}"),
      beginLogin: async () => ({
        url: "https://auth.huaweicloud.com/authui/login.html?service=trial",
        result: Promise.resolve(cred),
        close: async () => {},
      }),
      isolatedLogin: async () => ({ ok: true, close: async () => {} }),
      readSubscription: async () => {
        reads += 1
        return { skus: [] }
      },
      claimTrialPackage: async () => {
        claims += 1
        return { ok: false, status: 400, detail: "not eligible" }
      },
      ...extra,
    })
    return { plugin, counts: () => ({ reads, claims }) }
  }
  try {
    const a = await makePlugin({})
    const authA = await a.plugin.auth.methods[1].authorize()
    const resultA = await authA.callback()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(resultA.type, "success")
    assert.equal(a.counts().reads, 0, "默认不自动读订阅/下单")

    const b = await makePlugin({ autoTrialClaim: true })
    const authB = await b.plugin.auth.methods[1].authorize()
    const resultB = await authB.callback()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(resultB.type, "success")
    assert.ok(b.counts().reads >= 1, "显式开启后才会尝试自动领取")
    assert.ok(b.counts().claims <= 1)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_OFFICEACE_NO_TRIAL_CLAIM
    else process.env.MAGPIE_OFFICEACE_NO_TRIAL_CLAIM = saved
    if (savedOn === undefined) delete process.env.MAGPIE_OFFICEACE_TRIAL_CLAIM
    else process.env.MAGPIE_OFFICEACE_TRIAL_CLAIM = savedOn
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("CodeArts 邀请：默认关闭，登录流程不调用邀请端点", async () => {
  const cred = {
    access_key_id: "AK-LOGIN",
    secret_access_key: "SK-LOGIN",
    security_token: "ST-LOGIN",
    refresh_token: "RT-LOGIN",
    expires_at: "2031-01-01T00:00:00Z",
    model_app_key: "APP-KEY-TEST",
    model_app_secret: "APP-SECRET-TEST",
  }
  const calls = []
  const fetcher = async (url) => {
    calls.push(String(url))
    throw new Error(`unexpected fetch ${url}`)
  }
  const closed = { count: 0 }
  const plugin = await CodeArtsAuthPlugin({ client: {} }, {
    fetch: fetcher,
    loginMethod: {
      start: async () => ({
        loginUrl: "https://codearts.huaweicloud.com/portal/authorize?test=1",
        result: Promise.resolve({
          access: JSON.stringify(cred),
          refresh: cred.refresh_token,
          expires: Date.parse(cred.expires_at),
        }),
        close: async () => { closed.count += 1 },
      }),
    },
  })
  const method = plugin.auth.methods[0]
  await method.ask({ invite: "" })
  assert.equal(calls.length, 0, "ask 阶段默认不联网取邀请码")
  const authorization = await method.authorize({ invite: "RESERVED42" })
  const result = await authorization.callback()
  assert.equal(result.type, "success")
  assert.equal(calls.length, 0, "默认不确认邀请、不写邀请缓存")
  assert.equal(closed.count, 1)
})

test("文档：README 记录 codearts 模型表/文件对照/选项/已知限制/凭据与验证码边界", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8")
  for (const needle of [
    "codearts",
    "GLM-5.2",
    "deepseek-v4.1-flash",
    "src/codearts/index.mjs",
    "src/redact.mjs",
    "scripts/doctor.mjs",
    "scripts/probe-live.mjs",
    "invite",
    "autoUpdate",
    "autoTrialClaim",
    "autoRenew",
    "auto_renew",
    "验证码",
    "不代",
    "凭据",
    "导出",
    "node --test",
  ]) {
    assert.ok(readme.includes(needle), `README 缺少：${needle}`)
  }
  const internals = fs.readFileSync(path.join(ROOT, "docs", "internals.md"), "utf8")
  for (const needle of ["并发", "首包", "空闲超时", "Retry-After", "脱敏", "last-good"]) {
    assert.ok(internals.includes(needle), `docs/internals.md 缺少：${needle}`)
  }
})
