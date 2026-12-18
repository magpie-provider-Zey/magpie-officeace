// 自动续费保活：华为云 BSS 官方接口的参数、筛选、幂等与安全默认（全部离线 mock）。

import test from "node:test"
import assert from "node:assert/strict"

import {
  autoRenewEnabled,
  ensureOfficeAceAutoRenew,
  enableOfficeAceAutoRenew,
  isAutoRenewOn,
  listOfficeAceBillingResources,
  pickOfficeAceBillingResource,
} from "../src/auto-renew.mjs"
import { OfficeAceAuthPlugin } from "../index.mjs"

const cred = {
  access: "AK-TEST-RENEW-0001",
  secret: "SK-TEST-RENEW-0001",
  securityToken: "ST-TEST-RENEW-0001",
  projectId: "p-test",
}

const activeResource = {
  resource_id: "res-officeace-1",
  resource_spec_code: "officeace.personal.package.comfort",
  service_type_code: "hws.service.type.agentarts",
  resource_type_code: "hws.resource.type.agentarts.platform",
  status: 2,
  expire_policy: 0,
  expire_time: "2027-02-16T15:59:59Z",
  is_main_resource: 1,
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
}

test("autoRenewEnabled：自动续费默认关闭；界面开关/options/env 显式开启；kill switch 优先", () => {
  assert.equal(autoRenewEnabled({}, {}), false)
  assert.equal(autoRenewEnabled({}, {}, true), true)
  assert.equal(autoRenewEnabled({ autoRenew: false }, { MAGPIE_OFFICEACE_AUTO_RENEW: "1" }), true)
  assert.equal(autoRenewEnabled({ autoRenew: true }, {}), true)
  assert.equal(autoRenewEnabled({ autoRenew: true }, { MAGPIE_OFFICEACE_NO_AUTO_RENEW: "1" }), false)
  assert.equal(autoRenewEnabled({}, { MAGPIE_OFFICEACE_NO_AUTO_RENEW: "1" }, true), false)
  assert.equal(autoRenewEnabled({ autoRenew: true }, { MAGPIE_OFFICEACE_AUTO_RENEW: "1", MAGPIE_OFFICEACE_NO_AUTO_RENEW: "1" }), false)
})

test("pickOfficeAceBillingResource：只挑 AgentArts/OfficeAce 主资源，优先使用中", () => {
  const rows = [
    {
      resource_id: "res-codearts",
      resource_spec_code: "codearts.agent.individual.trial",
      service_type_code: "hws.service.type.devcloud",
      status: 2,
      expire_policy: 3,
    },
    { ...activeResource, resource_id: "res-old", status: 5, expire_time: "2026-12-16T00:00:00Z" },
    activeResource,
  ]
  const picked = pickOfficeAceBillingResource(rows)
  assert.equal(picked.resource_id, "res-officeace-1")
  assert.equal(pickOfficeAceBillingResource([rows[0]]), null)
  assert.equal(pickOfficeAceBillingResource([]), null)
})

test("isAutoRenewOn：expire_policy=3 才算自动续费", () => {
  assert.equal(isAutoRenewOn({ expire_policy: 3 }), true)
  assert.equal(isAutoRenewOn({ expire_policy: 0 }), false)
  assert.equal(isAutoRenewOn(null), false)
})

test("listOfficeAceBillingResources：POST 官方列表接口，带签名与安全令牌", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonResponse({ data: [activeResource], total_count: 1 })
  }
  const out = await listOfficeAceBillingResources(cred, { fetcher })
  assert.equal(out.ok, true)
  assert.equal(out.resources.length, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://bss.myhuaweicloud.com/v2/orders/suscriptions/resources/query")
  assert.equal(calls[0].init.method, "POST")
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.only_main_resource, 1)
  assert.equal(body.service_type_code, "hws.service.type.agentarts")
  assert.ok(calls[0].init.headers.Authorization.startsWith("SDK-HMAC-SHA256 "))
  assert.equal(calls[0].init.headers["X-Security-Token"], cred.securityToken)
  assert.ok(!calls[0].init.body.includes(cred.secret))
})

test("listOfficeAceBillingResources：缺少凭据不发请求，失败返回脱敏错误", async () => {
  let called = 0
  const out = await listOfficeAceBillingResources({}, { fetcher: async () => { called += 1; return jsonResponse({}) } })
  assert.equal(out.ok, false)
  assert.equal(out.errorCode, "NoCredential")
  assert.equal(called, 0)

  const failed = await listOfficeAceBillingResources(cred, {
    fetcher: async () => jsonResponse({ error_code: "CBC.0151", error_msg: "access denied token=SECRET-VALUE" }, 403),
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 403)
  assert.equal(failed.errorCode, "CBC.0151")
  assert.ok(!failed.errorMsg.includes("SECRET-VALUE"))
})

test("enableOfficeAceAutoRenew：POST autorenew/{id}，默认不传 period_type", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(null, { status: 204 })
  }
  const out = await enableOfficeAceAutoRenew(cred, "res-officeace-1", { fetcher })
  assert.equal(out.ok, true)
  assert.equal(out.status, 204)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://bss.myhuaweicloud.com/v2/orders/subscriptions/resources/autorenew/res-officeace-1")
  assert.equal(calls[0].init.method, "POST")
  assert.deepEqual(JSON.parse(calls[0].init.body), { auto_renew_times: 0 })
  assert.equal(calls[0].init.headers["X-Security-Token"], cred.securityToken)

  const withPeriod = []
  await enableOfficeAceAutoRenew(cred, "res-officeace-1", {
    fetcher: async (url, init) => {
      withPeriod.push(JSON.parse(init.body))
      return new Response(null, { status: 204 })
    },
    autoRenewTimes: 3,
    periodType: "year",
  })
  assert.deepEqual(withPeriod[0], { auto_renew_times: 3, period_type: "YEAR" })

  let badCalled = 0
  const bad = await enableOfficeAceAutoRenew(cred, "res-officeace-1", {
    fetcher: async () => { badCalled += 1; return new Response(null, { status: 204 }) },
    periodType: "WEEK",
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.errorCode, "InvalidPeriodType")
  assert.equal(badCalled, 0)
})

test("enableOfficeAceAutoRenew：云端错误保留状态码与脱敏摘要", async () => {
  const out = await enableOfficeAceAutoRenew(cred, "res-officeace-1", {
    fetcher: async () => jsonResponse({ error_code: "CBC.99003602", error_msg: "资源已过期或被冻结，不允许自动续费" }, 400),
  })
  assert.equal(out.ok, false)
  assert.equal(out.status, 400)
  assert.equal(out.errorCode, "CBC.99003602")
  assert.match(out.errorMsg, /不允许自动续费/)
})

test("ensureOfficeAceAutoRenew：已开启直接返回，不发写请求", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push(String(url))
    return jsonResponse({ data: [{ ...activeResource, expire_policy: 3 }], total_count: 1 })
  }
  const out = await ensureOfficeAceAutoRenew(
    { ...cred, accountId: "acct-already-on" },
    { fetcher, cache: false, env: {} },
  )
  assert.equal(out.status, "already-on")
  assert.equal(out.resource.expirePolicy, 3)
  assert.equal(calls.length, 1)
  assert.ok(!calls.some((u) => u.includes("/autorenew/")))
})

test("ensureOfficeAceAutoRenew：使用中资源自动打开开关并回查确认", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes("/autorenew/")) return new Response(null, { status: 204 })
    const rows = calls.filter((c) => c.url.includes("/query")).length >= 2
      ? [{ ...activeResource, expire_policy: 3 }]
      : [activeResource]
    return jsonResponse({ data: rows, total_count: rows.length })
  }
  const out = await ensureOfficeAceAutoRenew(
    { ...cred, accountId: "acct-enable" },
    { fetcher, cache: false, env: {} },
  )
  assert.equal(out.status, "enabled")
  assert.equal(out.verified, true)
  assert.equal(out.resource.resourceId, "res-officeace-1")
  assert.equal(calls.length, 3)
  assert.equal(calls[1].url, "https://bss.myhuaweicloud.com/v2/orders/subscriptions/resources/autorenew/res-officeace-1")
})

test("ensureOfficeAceAutoRenew：过期/冻结资源不动；没有 OfficeAce 资源不动", async () => {
  let writeCalled = 0
  const expiredFetcher = async (url) => {
    if (String(url).includes("/autorenew/")) writeCalled += 1
    return jsonResponse({ data: [{ ...activeResource, status: 5 }], total_count: 1 })
  }
  const expired = await ensureOfficeAceAutoRenew(
    { ...cred, accountId: "acct-expired" },
    { fetcher: expiredFetcher, cache: false, env: {} },
  )
  assert.equal(expired.status, "not-active")
  assert.equal(writeCalled, 0)

  const none = await ensureOfficeAceAutoRenew(
    { ...cred, accountId: "acct-none" },
    { fetcher: async () => jsonResponse({ data: [], total_count: 0 }), cache: false, env: {} },
  )
  assert.equal(none.status, "no-resource")
})

test("ensureOfficeAceAutoRenew：写失败如实返回，不抛异常", async () => {
  const fetcher = async (url) => {
    if (String(url).includes("/autorenew/")) {
      return jsonResponse({ error_code: "CBC.99003602", error_msg: "资源已过期或被冻结，不允许自动续费" }, 400)
    }
    return jsonResponse({ data: [activeResource], total_count: 1 })
  }
  const out = await ensureOfficeAceAutoRenew(
    { ...cred, accountId: "acct-write-fail" },
    { fetcher, cache: false, env: {} },
  )
  assert.equal(out.status, "failed")
  assert.equal(out.stage, "enable")
  assert.equal(out.statusCode, 400)
  assert.equal(out.errorCode, "CBC.99003602")
})

test("ensureOfficeAceAutoRenew：kill switch 关闭时不发任何请求", async () => {
  let called = 0
  const fetcher = async () => { called += 1; return jsonResponse({ data: [] }) }
  const out = await ensureOfficeAceAutoRenew(
    { ...cred, accountId: "acct-killed" },
    { fetcher, cache: false, env: { MAGPIE_OFFICEACE_NO_AUTO_RENEW: "1" } },
  )
  assert.equal(out.status, "disabled")
  assert.equal(called, 0)
})

test("ensureOfficeAceAutoRenew：TTL 缓存生效，重复检查不再打 BSS", async () => {
  let calls = 0
  const fetcher = async (url) => {
    calls += 1
    if (String(url).includes("/autorenew/")) return new Response(null, { status: 204 })
    return jsonResponse({ data: [{ ...activeResource, expire_policy: calls >= 3 ? 3 : 0 }], total_count: 1 })
  }
  const who = { ...cred, accountId: "acct-cache" }
  const first = await ensureOfficeAceAutoRenew(who, { fetcher, env: {}, now: 1000, cacheTtlMs: 60_000 })
  const second = await ensureOfficeAceAutoRenew(who, { fetcher, env: {}, now: 2000, cacheTtlMs: 60_000 })
  assert.equal(first.status, "enabled")
  assert.equal(second.status, "enabled")
  assert.equal(second.cached, true)
  assert.equal(calls, 3, "缓存期内只做第一轮 3 次调用")
})

test("界面开关：auth.options 声明 auto_renew，默认关闭、带扣款确认、置顶", async () => {
  const plugin = await OfficeAceAuthPlugin({ client: {} }, {
    fetch: async () => { throw new Error("不应联网") },
  })
  assert.equal(plugin.auth.options.length, 1)
  const option = plugin.auth.options[0]
  assert.equal(option.key, "auto_renew")
  assert.match(option.key, /^[a-z0-9_-]{1,40}$/)
  assert.equal(option.default, false)
  assert.equal(option.placement, "top")
  assert.equal("top" in option, false)
  assert.ok(option.label.length > 0 && option.label.length <= 60)
  assert.ok(option.description.length > 0 && option.description.length <= 300)
  assert.ok(typeof option.confirm === "string" && option.confirm.length > 0 && option.confirm.length <= 300)
  for (const value of Object.values(option.labels)) assert.ok(value.length <= 60)
  for (const value of Object.values(option.descriptions)) assert.ok(value.length <= 300)
  for (const value of Object.values(option.confirms)) assert.ok(value.length <= 300)
})

test("界面开关：usage 运行时读取 magpie.option(auto_renew)，关闭不发请求，打开触发 BSS", async () => {
  const prevNo = process.env.MAGPIE_OFFICEACE_NO_AUTO_RENEW
  const prevAuto = process.env.MAGPIE_OFFICEACE_AUTO_RENEW
  delete process.env.MAGPIE_OFFICEACE_NO_AUTO_RENEW
  delete process.env.MAGPIE_OFFICEACE_AUTO_RENEW
  const originalFetch = globalThis.fetch
  const uiCred = {
    access: "AK-UI-0001",
    secret: "SK-UI-0001",
    securityToken: "ST-UI-0001",
    accountId: "acct-ui-option",
    modelAppKey: "APP-UI-0001",
    modelAppSecret: "SECRET-UI-0001",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }
  const record = {
    type: "oauth",
    access: JSON.stringify(uiCred),
    refresh: "RT-UI-0001",
    expires: Date.now() + 3600_000,
    accountId: "acct-ui-option",
  }
  const calls = []
  const bssFetcher = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, method: init.method })
    if (u.includes("/autorenew/")) return new Response(null, { status: 204 })
    const rows = calls.filter((c) => c.url.includes("/query")).length >= 2
      ? [{ ...activeResource, expire_policy: 3 }]
      : [activeResource]
    return jsonResponse({ data: rows, total_count: rows.length })
  }
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/v1/subscription")) {
      return new Response(JSON.stringify({ skus: [], bonus_skus: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    let switchOn = false
    const seen = []
    const plugin = await OfficeAceAuthPlugin(
      {
        client: {},
        magpie: {
          option: (provider, key) => {
            seen.push(`${provider}:${key}`)
            return switchOn && provider === "officeace" && key === "auto_renew"
          },
        },
      },
      { fetch: bssFetcher, autoTrialClaim: false, autoRenewCheckTtlMs: 60_000 },
    )
    await plugin.auth.usage(async () => record, {})
    assert.equal(calls.length, 0, "开关关闭时不应请求 BSS")
    assert.ok(seen.includes("officeace:auto_renew"), "每次检查都应读取界面开关")

    switchOn = true
    const out = await plugin.auth.usage(async () => record, {})
    assert.equal("error" in out, false)
    assert.equal(calls.filter((c) => c.url.includes("/query")).length, 2)
    assert.equal(calls.filter((c) => c.url.includes("/autorenew/res-officeace-1")).length, 1)
  } finally {
    globalThis.fetch = originalFetch
    if (prevNo === undefined) delete process.env.MAGPIE_OFFICEACE_NO_AUTO_RENEW
    else process.env.MAGPIE_OFFICEACE_NO_AUTO_RENEW = prevNo
    if (prevAuto === undefined) delete process.env.MAGPIE_OFFICEACE_AUTO_RENEW
    else process.env.MAGPIE_OFFICEACE_AUTO_RENEW = prevAuto
  }
})
