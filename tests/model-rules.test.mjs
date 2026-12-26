// 模型 limit/tag、账号权限过滤、倍率隔离与回显归一（OfficeAce + 共享规则）
import test from "node:test"
import assert from "node:assert/strict"

import { combineTags, ensureNameIncludesId, idKey, mergeContextTag, modelLimits, stripContextTag } from "../src/model-limits.mjs"
import { apiModelIdOf, liveModels, modelEntry, staticModels, UNAVAILABLE_IDS } from "../src/models.mjs"
import { clearTokenRatesCache, fetchCatalog, fetchTokenRates, fetchUsage, readSubscription } from "../src/api.mjs"
import { chatFetch, modelOfBody, stripPrefix } from "../src/chat.mjs"
import { OfficeAceAuthPlugin } from "../index.mjs"

const BASE = "https://officeace-test.example.test"

const authOf = (cred) => ({
  type: "oauth",
  access: JSON.stringify(cred),
  refresh: cred.refreshToken ?? "RT",
  expires: 2_000_000_000_000,
  ...(cred.accountId ? { accountId: cred.accountId } : {}),
})

const credOf = (overrides = {}) => ({
  modelAppKey: "app-key",
  modelAppSecret: "app-secret",
  maasBaseUrl: BASE,
  access: "AK",
  secret: "SK",
  securityToken: "ST",
  accountId: "account-a",
  ...overrides,
})

async function withFetch(handler, fn) {
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => handler(String(url), init)
  try {
    return await fn()
  } finally {
    globalThis.fetch = real
  }
}

// ---- 共享 limit / tag / 名称规则 -------------------------------------------

test("modelLimits：>=1M 归一为 1,000,000 且无上下文 tag；<1M 保留真实值并生成 K tag", () => {
  assert.deepEqual(modelLimits({ context: 1_048_576, output: 32_000 }), {
    limit: { context: 1_000_000, output: 32_000 },
  })
  assert.deepEqual(modelLimits({ context: 1_000_000 }), { limit: { context: 1_000_000 } })
  assert.deepEqual(modelLimits({ context: 202_752 }), {
    limit: { context: 202_752 },
    tag: "203K",
  })
  assert.deepEqual(modelLimits({ context: 259_000 }), {
    limit: { context: 259_000 },
    tag: "259K",
  })
  assert.deepEqual(modelLimits({ context: 116_000 }), {
    limit: { context: 116_000 },
    tag: "116K",
  })
  assert.deepEqual(modelLimits({ context: 40_000 }), {
    limit: { context: 40_000 },
    tag: "40K",
  })
  assert.deepEqual(modelLimits({}), {})
})

test("modelLimits：合并已有 tag，总长 <=16；>=1M 移除旧上下文 tag 但保留其它信息", () => {
  assert.equal(mergeContextTag(202_752, "免费"), "203K · 免费")
  assert.equal(mergeContextTag(202_752, "203K · 旧tag"), "203K · 旧tag")
  assert.equal(mergeContextTag(1_048_576, "203K · 旧tag"), "旧tag")
  assert.equal(mergeContextTag(1_048_576, "1M"), undefined)
  const long = mergeContextTag(202_752, "一个非常非常非常长的旧标签内容")
  assert.ok([...long].length <= 16, `tag 超过 16 字：${long}`)
  assert.ok(long.startsWith("203K"), long)
  assert.ok(long.endsWith("…"), "放不下时截断并保留可辨认的尾部")
  assert.equal(mergeContextTag(undefined, "旧tag"), "旧tag")
  assert.equal(mergeContextTag(undefined, "203K"), undefined)
  // 旧上下文标记可在 tag 任意位置，重复项也要剥离
  assert.equal(stripContextTag("旧tag · 203K"), "旧tag")
  assert.equal(stripContextTag("203K · 旧tag"), "旧tag")
  assert.equal(stripContextTag("203K · 旧tag · 203K"), "旧tag")
  assert.equal(stripContextTag("旧tag · 旧tag · 203K"), "旧tag")
  assert.equal(stripContextTag("旧tag · 免费 · 旧tag"), "旧tag · 免费")
  assert.equal(mergeContextTag(1_048_576, "旧tag · 203K"), "旧tag", ">=1M 也要剥离末尾的旧上下文标记")
  assert.equal(mergeContextTag(1_048_576, "旧tag · 203K · 旧tag"), "旧tag", ">=1M 同时去重")
  assert.equal(mergeContextTag(202_752, "旧tag · 203K"), "203K · 旧tag", "<1M 重算并去重，不重复拼接")
})

test("ensureNameIncludesId：显示名必须包含公开 id 字母数字", () => {
  assert.equal(ensureNameIncludesId("DeepSeek V4 Flash", "deepseek-v4-flash-0731"), "DeepSeek V4 Flash-0731")
  assert.equal(ensureNameIncludesId("DeepSeek-V4.1-Flash", "deepseek-v4.1-flash-0930"), "DeepSeek-V4.1-Flash-0930")
  assert.ok(idKey(ensureNameIncludesId("Pangu 2.0 Pro", "pangu-2.0-pro")).includes(idKey("pangu-2.0-pro")))
  assert.equal(ensureNameIncludesId("GLM-5.2", "GLM-5.2"), "GLM-5.2")
})

test("combineTags：合并多份已有 tag，去掉上下文 K/M 标记并去重", () => {
  assert.equal(combineTags("203K", "旧tag"), "旧tag")
  assert.equal(combineTags("203K · 旧tag", "203K"), "旧tag")
  assert.equal(combineTags("1M · 免费", "免费 · 2M"), "免费")
  assert.equal(combineTags(undefined, "原tag"), "原tag")
  assert.equal(combineTags("203K", undefined), "")
})

// ---- OfficeAce 模型表 ------------------------------------------------------

test("OfficeAce 静态表：2026-12-27 实发可用的 8 个，上下文归一且不猜输出", () => {
  const models = staticModels(BASE)
  assert.equal(Object.keys(models).length, 8)
  assert.deepEqual(Object.keys(models).sort(), [
    "deepseek-v4.1-flash-1017",
    "glm-5.2",
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.4",
    "kimi-k3",
    "kimi-k3.1-pro",
    "openpangu-2.1-pro",
  ])
  for (const [id, entry] of Object.entries(models)) {
    assert.equal(entry.id, id)
    assert.ok(idKey(entry.name).includes(idKey(id)), `${id} 的显示名缺公开 id：${entry.name}`)
    assert.ok(entry.api?.id, `${id} 缺 api.id`)
    assert.equal(entry.api.id, apiModelIdOf(id), `${id} 的 api.id 应为上游 raw id`)
    assert.ok(entry.limit?.context > 0, `${id} 应有上下文`)
    assert.equal(entry.limit?.output, undefined, `${id} 不应猜输出上限`)
  }
  assert.equal(models["glm-5.3-flash"].limit.context, 1_000_000)
  assert.equal(models["deepseek-v4.1-flash-1017"].limit.context, 1_000_000, "1,048,576 归一为 1,000,000")
  assert.equal(models["deepseek-v4.1-flash-1017"].name, "DeepSeek V4.1 Flash 1017", "显示名带日期版本 1017")
  assert.equal(models["deepseek-v4.1-flash-1017"].api.id, "deepseek-v4.1-flash-1017", "api.id 直接是上游真 id 1017（旧裸 id 上游 429）")
  assert.equal(models["deepseek-v4.1-flash"], undefined, "旧 id 只作请求别名，不再作为公开条目")
  assert.equal(models["kimi-k3"].limit.context, 1_000_000, "1,048,576 归一为 1,000,000")
  assert.equal(models["glm-5.3-flash"].tag, undefined, ">=1M 不写上下文 tag")
  // 2026-12-27：模型实验室 1.1.5 现场指纹判 kimi-k3.1-pro（52.2%，scored）→ 公开 id kimi-k3.1-pro、
  // 显示名 Kimi K3.1 Pro，api.id 保留上游 raw id kimi-k3.1-pro-highspeed；
  // openpangu-2.1-pro 显示名规整成 OpenPangu-2.1-Pro；glm-5.4 实发 200 进静态表
  assert.equal(models["kimi-k3.1-pro"].limit.context, 1_000_000, "1,048,576 归一为 1,000,000（前端 1M 不出现 1.0M）")
  assert.equal(models["kimi-k3.1-pro"].name, "Kimi K3.1 Pro")
  assert.equal(models["kimi-k3.1-pro"].api.id, "kimi-k3.1-pro-highspeed", "api.id 保留上游 raw id")
  assert.deepEqual(models["kimi-k3.1-pro"].capabilities.efforts, [], "没有来源的思考档不编")
  assert.equal(models["kimi-k3.1-pro"].variants, undefined)
  assert.equal(models["kimi-k3.1-pro-highspeed"], undefined, "旧 id 不再作为公开条目，只作请求别名")
  assert.equal(models["openpangu-2.1-pro"].name, "OpenPangu-2.1-Pro")
  assert.equal(models["openpangu-2.1-pro"].limit.context, 524_288)
  assert.equal(models["openpangu-2.1-pro"].tag, "524K")
  assert.equal(models["glm-5.4"].name, "GLM-5.4")
  assert.equal(models["glm-5.4"].limit.context, 1_000_000)
  assert.equal(models["glm-5.4"].attachment, true, "华为云 MaaS 模型列表（2026-12-23）写明 glm-5.4 支持图像理解")
  assert.deepEqual(models["glm-5.4"].modalities.input, ["text", "image"])
  assert.equal(models["deepseek-v4.1-flash-1214"], undefined, "1214 只在账号目录启用时列出，不进未登录静态表")
  assert.equal(models["kimi-k3.2-flash"], undefined, "上游注册表没有的模型不编进静态表（2026-12-27 实发 404 ModelArts.81009）")
  // 2026-12-24 实发：glm-5.1 回 404 ModelArts.81009、deepseek-v4-flash-0731 回 401 ModelArts.81003，从静态表剔除
  assert.equal(models["glm-5.1"], undefined, "过时模型 glm-5.1 不再进静态表")
  assert.equal(models["deepseek-v4-flash-0731"], undefined, "过时模型 deepseek-v4-flash-0731 不再进静态表")
  assert.ok(UNAVAILABLE_IDS.has("glm-5.1") && UNAVAILABLE_IDS.has("deepseek-v4-flash-0731"), "两个过时 id 进 UNAVAILABLE_IDS")
  assert.equal(UNAVAILABLE_IDS.has("deepseek-v4.1-flash-1017"), false, "上游真 id 1017 不在不可用名单")
})

test("OfficeAce liveModels：2026-12-27——glm-5.4 无倍率也列出（GLM-5.4 行不重复），kimi-k3.1-pro/openpangu 名字与上下文合规", () => {
  const rates = new Map([
    ["kimi-k3.1-pro-highspeed", 3.25],
    ["openpangu-2.1-pro", 0.07],
    ["glm-5.2", 0.7],
  ])
  const models = liveModels(
    [
      { id: "glm-5.4", context_length: 1_000_000, max_output_tokens: 131_072 },
      { id: "GLM-5.4" },
      { id: "kimi-k3.1-pro-highspeed" },
      { id: "openpangu-2.1-pro", context_length: 524_288 },
      { id: "glm-5.2" },
      { id: "unknown-model" },
    ],
    BASE,
    rates,
  )
  assert.deepEqual(Object.keys(models).sort(), ["glm-5.2", "glm-5.4", "kimi-k3.1-pro", "openpangu-2.1-pro"])
  assert.equal(models["glm-5.4"].rate, undefined, "计费清单没有 glm-5.4：不写倍率、不猜")
  assert.equal(models["glm-5.4"].name, "GLM-5.4")
  assert.equal(models["glm-5.4"].api.id, "glm-5.4")
  assert.equal(models["glm-5.4"].limit.context, 1_000_000)
  assert.equal(models["glm-5.4"].limit.output, 131_072)
  assert.equal(models["GLM-5.4"], undefined, "目录里 GLM-5.4 一行归到同一个公开 id，不重复列出")
  assert.equal(models["kimi-k3.1-pro"].name, "Kimi K3.1 Pro")
  assert.equal(models["kimi-k3.1-pro"].api.id, "kimi-k3.1-pro-highspeed", "公开 id 按现场指纹，api.id 保留上游 raw id")
  assert.equal(models["kimi-k3.1-pro"].limit.context, 1_000_000, "目录缺上下文时用公开规格并归一，前端不出现 1.0M")
  assert.equal(models["kimi-k3.1-pro"].tag, undefined)
  assert.equal(models["kimi-k3.1-pro"].rate, 3.25)
  assert.equal(models["kimi-k3.1-pro-highspeed"], undefined, "raw id 只作请求别名，不单独成条")
  assert.equal(models["openpangu-2.1-pro"].name, "OpenPangu-2.1-Pro")
  assert.equal(models["openpangu-2.1-pro"].limit.context, 524_288)
  assert.equal(models["openpangu-2.1-pro"].tag, "524K")
})

test("OfficeAce liveModels：deepseek-v4.1-flash-1214 按账号目录列出（disabled 不进；免倍率白名单；规格按官方）", () => {
  const rates = new Map([
    ["deepseek-v4.1-flash-1214", 0.2],
    ["glm-5.3", 0.79],
  ])
  const models = liveModels(
    [
      { id: "deepseek-v4.1-flash-1214", status: "enabled" },
      { id: "glm-5.3" },
    ],
    BASE,
    rates,
  )
  assert.deepEqual(Object.keys(models).sort(), ["deepseek-v4.1-flash-1214", "glm-5.3"])
  const m = models["deepseek-v4.1-flash-1214"]
  assert.equal(m.name, "DeepSeek V4.1 Flash 1214", "显示名含公开 id 的字母数字串")
  assert.equal(m.api.id, "deepseek-v4.1-flash-1214")
  assert.equal(m.limit.context, 1_000_000, "1,048,576 归一为 1,000,000")
  assert.deepEqual(m.capabilities.efforts, ["none", "low", "high", "max"])
  assert.deepEqual(m.modalities.input, ["text", "image"], "官方写 1214 支持图像理解")
  assert.equal(m.rate, 0.2)
  const disabled = liveModels([{ id: "deepseek-v4.1-flash-1214", status: "disabled" }], BASE, rates)
  assert.equal(disabled["deepseek-v4.1-flash-1214"], undefined, "注册表标 disabled 的账号看不到（按账号目录，不按单个账号一刀切）")
  const noRate = liveModels([{ id: "deepseek-v4.1-flash-1214" }], BASE, new Map([["glm-5.3", 0.79]]))
  assert.equal(noRate["deepseek-v4.1-flash-1214"].limit.context, 1_000_000, "别账号目录启用、计费清单没它也要列（不因本账号没权限而缺）")
  assert.equal(noRate["deepseek-v4.1-flash-1214"].rate, undefined, "计费清单没有就不写倍率")
  const noRow = liveModels([{ id: "glm-5.3" }], BASE, new Map([["glm-5.3", 0.79]]))
  assert.equal(noRow["deepseek-v4.1-flash-1214"], undefined, "账号目录没有 1214 时不列（不是钉入模型）")
})

test("OfficeAce liveModels：上游注册表没有的模型不钉入（kimi-k3.2-flash 404 ModelArts.81009 → 不列）", () => {
  const models = liveModels([{ id: "glm-5.3" }], BASE, new Map([["glm-5.3", 0.79]]))
  assert.deepEqual(Object.keys(models).sort(), ["glm-5.3"])
  const withCatalogRow = liveModels([{ id: "glm-5.3" }, { id: "kimi-k3.2-flash", status: "enabled" }], BASE, new Map([["glm-5.3", 0.79]]))
  assert.equal(withCatalogRow["kimi-k3.2-flash"], undefined, "计费清单没有它就不列（不再有钉入例外）")
})

test("fetchUsage/readSubscription：网络失败（status 0）写成人话，不把 HTTP 0 顶到卡片上", async () => {
  await withFetch(async () => {
    throw new Error("getaddrinfo ENOTFOUND officeace.cn-southwest-2.huaweicloud-agentarts.com")
  }, async () => {
    await assert.rejects(() => fetchUsage(credOf()), /订阅查询失败：网络连不上（没收到响应）：getaddrinfo ENOTFOUND/)
    await assert.rejects(() => readSubscription(credOf()), /订阅查询失败：网络连不上（没收到响应）/)
  })
  await withFetch(async () => new Response("upstream busy", { status: 503 }), async () => {
    await assert.rejects(() => fetchUsage(credOf()), /订阅查询失败：HTTP 503：upstream busy/)
  })
})

test("OfficeAce liveModels：倍率写进 model.rate，名称不拼倍率；真实 context 归一/加 tag", () => {
  const rates = new Map([
    ["glm-5.3", 0.18],
    ["kimi-k3", 1],
    ["pangu-2.0-pro", 0.7],
    ["big-context", 0.3],
    ["unavailable-model", 0.2],
  ])
  const models = liveModels(
    [
      { id: "glm-5.3", name: "GLM-5.3" },
      { id: "kimi-k3", name: "Kimi-K3" },
      { id: "pangu-2.0-pro", name: "盘古 2.0 Pro", context_length: 202_752 },
      { id: "big-context", name: "Big Context", max_input_tokens: 1_048_576, max_tokens: 64_000 },
      { id: "deepseek-v4.1-flash-1017", name: "DeepSeek-V4.1-Flash-1017" },
      { id: "unavailable-model", name: "Unavailable Model", available: false },
    ],
    BASE,
    rates,
  )
  assert.deepEqual(Object.keys(models).sort(), ["big-context", "glm-5.3", "kimi-k3", "pangu-2.0-pro"])
  assert.equal(models["glm-5.3"].rate, 0.18)
  assert.equal(models["glm-5.3"].name, "GLM-5.3")
  assert.equal(models["glm-5.3"].limit.context, 1_000_000, "已知模型缺目录上下文时用公开规格并归一")
  assert.equal(models["glm-5.3"].limit.output, undefined)
  assert.equal(models["glm-5.3"].tag, undefined)
  assert.equal(models["kimi-k3"].rate, 1)
  assert.equal(models["kimi-k3"].limit.context, 1_000_000, "1,048,576 归一为 1,000,000，前端不出现 1.0M")
  assert.equal(models["kimi-k3"].tag, undefined)
  assert.equal(models["pangu-2.0-pro"].name, "Pangu 2.0 Pro")
  assert.equal(models["pangu-2.0-pro"].limit.context, 202_752)
  assert.equal(models["pangu-2.0-pro"].tag, "203K")
  assert.equal(models["big-context"].limit.context, 1_000_000)
  assert.equal(models["big-context"].limit.output, 64_000)
  assert.equal(models["big-context"].tag, undefined)
  // 未知模型没有上下文来源：不写 limit，也不写 tag
  const unknown = liveModels([{ id: "unknown-model", name: "Unknown" }], BASE, null)
  assert.equal(unknown["unknown-model"].limit, undefined)
  assert.equal(unknown["unknown-model"].tag, undefined)
  // 已知模型目录带真实上下文时以目录为准，再归一
  const withCatalogContext = liveModels(
    [{ id: "glm-5.3", name: "GLM-5.3", context_length: 131_072 }],
    BASE,
    null,
  )
  assert.equal(withCatalogContext["glm-5.3"].limit.context, 131_072)
  assert.equal(withCatalogContext["glm-5.3"].tag, "131K")
})

test("modelEntry：没有真实上下文时不写 limit.context，也不写默认 1M/128K", () => {
  const entry = modelEntry({ id: "demo", name: "Demo" })
  assert.equal(entry.limit, undefined)
  assert.equal(entry.tag, undefined)
  assert.equal(entry.rate, undefined)
  const measured = modelEntry({ id: "demo", name: "Demo", context: 40_000, output: 8_000, tag: "原tag", rate: 0.5 })
  assert.deepEqual(measured.limit, { context: 40_000, output: 8_000 })
  assert.equal(measured.tag, "40K · 原tag")
  assert.equal(measured.rate, 0.5)
})

test("OfficeAce liveModels/fetchCatalog：布尔字符串与字段名大小写稳健过滤显式禁用/不可用模型", async () => {
  const rows = [
    { id: "ok", name: "OK", Display_Enabled: "true", available: "TRUE", hidden: "false" },
    { id: "off-1", name: "Off 1", display_enabled: "false" },
    { id: "off-2", name: "Off 2", Display_Enabled: false },
    { id: "off-3", name: "Off 3", available: "false" },
    { id: "off-4", name: "Off 4", Available: "FALSE" },
    { id: "off-5", name: "Off 5", enabled: "0" },
    { id: "off-6", name: "Off 6", Enabled: false },
    { id: "off-7", name: "Off 7", hidden: "true" },
    { id: "off-8", name: "Off 8", Status: " DISABLED " },
    { id: "off-9", name: "Off 9", disabled: "TRUE" },
  ]
  const live = liveModels(rows, BASE, null)
  assert.deepEqual(Object.keys(live), ["ok"], "显式禁用/不可用的过滤掉")
  assert.equal(live.ok.name, "OK")
  const liveWithRates = liveModels(rows, BASE, new Map([["ok", 0.5], ["off-3", 0.5]]))
  assert.deepEqual(Object.keys(liveWithRates), ["ok"])

  clearTokenRatesCache()
  const handler = async (url) => {
    if (String(url).includes("/v2/models")) return new Response(JSON.stringify({ data: rows }), { status: 200 })
    if (String(url).includes("/v1/model-token-rates")) return new Response(JSON.stringify({ models: [] }), { status: 200 })
    return new Response("{}", { status: 200 })
  }
  await withFetch(handler, async () => {
    const catalog = await fetchCatalog(credOf({ accountId: "filter-flags", access: "AK-FLAGS" }))
    assert.deepEqual(catalog.map((m) => m.id), ["ok"])
  })
})

test("OfficeAce 静态表能力：看图/模态/思考档按模型声明，不伪造档位", () => {
  const models = staticModels(BASE)
  const expected = {
    "glm-5.3-flash": { image: true, efforts: ["low", "high", "max"] },
    "deepseek-v4.1-flash-1017": { image: true, efforts: ["none", "low", "high", "max"] },
    "glm-5.2": { image: false, efforts: ["none", "high", "max"] },
    "glm-5.3": { image: false, efforts: ["low", "high", "max"] },
    "kimi-k3": { image: true, efforts: ["low", "high", "max"] },
  }
  for (const [id, want] of Object.entries(expected)) {
    const m = models[id]
    assert.ok(m, `${id} 缺失`)
    assert.equal(m.attachment, want.image, `${id} attachment`)
    assert.equal(m.reasoning, true, `${id} reasoning`)
    assert.equal(m.tool_call, true, `${id} tool_call`)
    assert.deepEqual(m.modalities, { input: want.image ? ["text", "image"] : ["text"], output: ["text"] }, `${id} modalities`)
    assert.equal(m.capabilities.reasoning, true, `${id} capabilities.reasoning`)
    assert.equal(m.capabilities.attachment, want.image, `${id} capabilities.attachment`)
    assert.deepEqual(m.capabilities.input, { text: true, image: want.image, audio: false, video: false, pdf: false }, `${id} input`)
    assert.deepEqual(m.capabilities.efforts, want.efforts, `${id} efforts`)
    if (want.efforts.length > 0) {
      assert.deepEqual(Object.keys(m.variants).sort(), [...want.efforts].sort(), `${id} variants`)
      for (const level of want.efforts) assert.equal(m.variants[level].reasoningEffort, level, `${id}.${level}`)
    } else {
      assert.equal(m.variants, undefined, `${id} 不应伪造思考档`)
    }
  }
  assert.equal("none" in models["glm-5.3"].variants, false, "GLM-5.3 不能关闭思考")
})

test("OfficeAce liveModels：按 raw id 补能力，未知模型保持纯文本且不伪造档位", () => {
  const models = liveModels(
    [
      { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
      { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
      { id: "unknown-model", name: "Unknown" },
    ],
    BASE,
    null,
  )
  assert.equal(models["deepseek-v4.1-flash-1017"].capabilities.input.image, true)
  assert.deepEqual(models["deepseek-v4.1-flash-1017"].capabilities.efforts, ["none", "low", "high", "max"])
  assert.equal(models["glm-5.3-flash"].capabilities.input.image, true)
  assert.deepEqual(models["glm-5.3-flash"].capabilities.efforts, ["low", "high", "max"])
  assert.equal(models["unknown-model"].capabilities.input.image, false)
  assert.equal(models["unknown-model"].variants, undefined)
})

test("OfficeAce liveModels：目录里出现过时/404 的 id 即使无倍率表也不列出", () => {
  const rows = [
    { id: "glm-5.1", name: "GLM-5.1" },
    { id: "deepseek-v4-flash-0731", name: "DeepSeek-V4-Flash-0731" },
    { id: "glm-5.2-router", name: "glm-5.2-router" },
    { id: "deepseek-v4.1-flash-qianfan", name: "qianfan" },
    { id: "deepseek-v4.1-flash-1017-host", name: "1017-host" },
    { id: "kimi-k3-test-1009", name: "kimi-k3-test-1009" },
    { id: "deepseek-v4-flash", name: "deepseek-v4-flash" },
    { id: "glm-5.4", name: "GLM-5.4", context_length: 1_000_000 },
    { id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash" },
    { id: "deepseek-v4.1-flash-1017", name: "DeepSeek-V4.1-Flash-1017" },
  ]
  const models = liveModels(rows, BASE, null)
  assert.deepEqual(Object.keys(models).sort(), ["deepseek-v4.1-flash-1017", "glm-5.4"])
  assert.equal(models["deepseek-v4.1-flash-1017"].api.id, "deepseek-v4.1-flash-1017")
  assert.equal(models["glm-5.4"].limit.context, 1_000_000)
})

test("OfficeAce stripPrefix：思考档字段归一为 reasoning_effort，无档位模型清掉", () => {
  const camel = JSON.parse(stripPrefix(JSON.stringify({
    model: "officeace/deepseek-v4.1-flash-1017",
    reasoningEffort: "High",
    messages: [],
  })))
  assert.equal(camel.model, "deepseek-v4.1-flash-1017")
  assert.equal(camel.reasoning_effort, "high")
  assert.equal("reasoningEffort" in camel, false)
  const header = JSON.parse(stripPrefix(JSON.stringify({ model: "officeace/glm-5.2", messages: [] }), { effort: "MAX" }))
  assert.equal(header.reasoning_effort, "max")
  // 已从表里删除的过时模型按未知模型处理：原样透传，不再清字段
  const stale = JSON.parse(stripPrefix(JSON.stringify({ model: "officeace/glm-5.1", reasoning_effort: "high", messages: [] })))
  assert.equal(stale.reasoning_effort, "high")
  const unknown = JSON.parse(stripPrefix(JSON.stringify({ model: "officeace/unknown-model", reasoning_effort: "high", messages: [] })))
  assert.equal(unknown.reasoning_effort, "high", "未知模型保持原样")
  assert.equal(JSON.parse(stripPrefix(JSON.stringify({ model: "officeace/deepseek-v4.1-flash", messages: [] }))).model, "deepseek-v4.1-flash-1017", "旧裸 id 别名照旧映射到 1017")
})

test("OfficeAce chatFetch：X-Magpie-Effort 头写入有档位模型的 reasoning_effort", async () => {
  let sent
  await withFetch(async (url, init) => {
    sent = JSON.parse(init.body)
    return new Response(JSON.stringify({ model: "glm-5.2", choices: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }, async () => {
    await chatFetch({
      input: `${BASE}/v2/chat/completions`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", "x-magpie-effort": "max" },
        body: JSON.stringify({ model: "officeace/glm-5.2", messages: [] }),
      },
      credential: credOf({ accountId: "reasoning-header" }),
    })
  })
  assert.equal(sent.model, "glm-5.2")
  assert.equal(sent.reasoning_effort, "max")
})

// ---- OfficeAce 账号过滤、回退与跨账号缓存 ---------------------------------

test("fetchTokenRates：缓存按账号隔离，A 的清单与旧表不会给 B/C", async () => {
  clearTokenRatesCache()
  let calls = 0
  const callsByAccount = new Map()
  const credA = credOf({ accountId: "account-a", access: "AK-A", modelAppKey: "key-a" })
  const credB = credOf({ accountId: "account-b", access: "AK-B", modelAppKey: "key-b" })
  const credC = credOf({ accountId: "account-c", access: "AK-C", modelAppKey: "key-c" })
  const handler = async (url, init) => {
    calls += 1
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    const who = auth.includes("Credential=AK-A/") ? "A" : auth.includes("Credential=AK-B/") ? "B" : "C"
    callsByAccount.set(who, (callsByAccount.get(who) ?? 0) + 1)
    if (who === "A") {
      return new Response(JSON.stringify({ models: [{ model_name: "glm-a\n", cost_coefficient: 0.5 }] }), { status: 200 })
    }
    if (who === "B") {
      return new Response(JSON.stringify({ models: [{ model_name: "glm-b", cost_coefficient: 1.5 }] }), { status: 200 })
    }
    return new Response("nope", { status: 500 })
  }
  await withFetch(handler, async () => {
    const a = await fetchTokenRates(credA)
    assert.deepEqual([...a.keys()], ["glm-a"])
    const b = await fetchTokenRates(credB)
    assert.deepEqual([...b.keys()], ["glm-b"], "B 不能用 A 的倍率清单")
    const aAgain = await fetchTokenRates(credA)
    assert.deepEqual([...aAgain.keys()], ["glm-a"])
    assert.equal(callsByAccount.get("A"), 1, "A 命中自己的缓存")
    assert.equal(callsByAccount.get("B"), 1)
    // C 上游失败：绝不能借用 A 或 B 的旧表
    const c = await fetchTokenRates(credC)
    assert.equal(c.size, 0)
    assert.equal(calls, 3)
  })
})

test("OfficeAce provider.models：有倍率时只留账号交集，倍率写 rate；无倍率回退原目录剔除已知不可用", async () => {
  clearTokenRatesCache()
  const cred = credOf({ accountId: "filter-account", access: "AK-F" })
  const catalog = {
    data: [
      { id: "glm-5.3", name: "GLM-5.3" },
      { id: "kimi-k3", name: "Kimi-K3" },
      { id: "deepseek-v4.1-flash-0930", name: "DeepSeek-V4.1-Flash" },
      { id: "deepseek-v4.1-flash-1017", name: "DeepSeek-V4.1-Flash-1017" },
      { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
    ],
  }
  const rates = {
    models: [
      { model_name: "glm-5.3\n", cost_coefficient: 0.18 },
      { model_name: "kimi-k3", cost_coefficient: 1 },
      { model_name: "deepseek-v4.1-flash-1017", cost_coefficient: 0.1 },
      { model_name: "glm-5.3-extra", cost_coefficient: 0.9 },
    ],
  }
  const plugin = await OfficeAceAuthPlugin({}, { fetch: async () => new Response("{}", { status: 200 }) })
  const handler = async (url) => {
    if (url.includes("/v2/models")) return new Response(JSON.stringify(catalog), { status: 200 })
    if (url.includes("/v1/model-token-rates")) return new Response(JSON.stringify(rates), { status: 200 })
    return new Response("{}", { status: 200 })
  }
  await withFetch(handler, async () => {
    const models = await plugin.provider.models({}, { auth: authOf(cred) })
    assert.deepEqual(Object.keys(models).sort(), ["deepseek-v4.1-flash-1017", "glm-5.3", "kimi-k3"])
    assert.equal(models["glm-5.3"].rate, 0.18)
    assert.equal(models["glm-5.3"].name, "GLM-5.3")
    assert.equal(models["kimi-k3"].rate, 1)
    assert.equal(models["deepseek-v4.1-flash-1017"].rate, 0.1, "上游真 id 1017 在计费清单里，正常列出")
    assert.equal(models["deepseek-v4.1-flash-1017"].api.id, "deepseek-v4.1-flash-1017")
  })

  // 倍率接口失败：回退当前账号原目录（仍剔除已知必 404），不退回静态表
  clearTokenRatesCache()
  const handlerNoRates = async (url) => {
    if (url.includes("/v2/models")) return new Response(JSON.stringify(catalog), { status: 200 })
    if (url.includes("/v1/model-token-rates")) return new Response("nope", { status: 500 })
    return new Response("{}", { status: 200 })
  }
  await withFetch(handlerNoRates, async () => {
    const models = await plugin.provider.models({}, { auth: authOf(cred) })
    assert.ok(models["glm-5.3"])
    assert.ok(models["kimi-k3"])
    assert.ok(models["deepseek-v4.1-flash-0930"], "要回退账号原目录，不是静态表")
    assert.ok(models["deepseek-v4.1-flash-1017"], "上游真 id 1017 不再被剔除")
    assert.equal(models["deepseek-v4-pro"], undefined)
    assert.equal(models["glm-5.1"], undefined, "过时模型不在原目录里，也不能回退静态表带出")
  })

  // 零交集：同样回退原目录，保证非空
  clearTokenRatesCache()
  const handlerZero = async (url) => {
    if (url.includes("/v2/models")) return new Response(JSON.stringify(catalog), { status: 200 })
    if (url.includes("/v1/model-token-rates")) {
      return new Response(JSON.stringify({ models: [{ model_name: "glm-5", cost_coefficient: 0.5 }] }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }
  await withFetch(handlerZero, async () => {
    const models = await plugin.provider.models({}, { auth: authOf(cred) })
    assert.deepEqual(Object.keys(models).sort(), [
      "deepseek-v4.1-flash-0930",
      "deepseek-v4.1-flash-1017",
      "glm-5.3",
      "kimi-k3",
    ])
  })

  // 目录全部被布尔过滤为空：回退静态表也要剔除显式禁用集合，不重新列出 glm-5.3 / kimi-k3
  clearTokenRatesCache()
  let chatHits = 0
  const disabledCatalog = {
    data: [
      { id: "glm-5.3", name: "GLM-5.3", display_enabled: "false" },
      { id: "kimi-k3", name: "Kimi-K3", Available: "FALSE" },
    ],
  }
  const handlerDisabled = async (url) => {
    if (url.includes("/v2/models")) return new Response(JSON.stringify(disabledCatalog), { status: 200 })
    if (url.includes("/v1/model-token-rates")) {
      return new Response(JSON.stringify({ models: [{ model_name: "glm-5.3", cost_coefficient: 0.18 }] }), { status: 200 })
    }
    if (url.includes("/v2/chat/completions")) {
      chatHits += 1
      return new Response(JSON.stringify({ choices: [] }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }
  await withFetch(handlerDisabled, async () => {
    const models = await plugin.provider.models({}, { auth: authOf(cred) })
    assert.equal(models["glm-5.3"], undefined, "显式禁用模型不能因回退静态表重新列出")
    assert.equal(models["kimi-k3"], undefined, "布尔字符串与大小写稳健过滤")
    assert.ok(models["glm-5.2"], "未禁用的静态兜底模型可以保留")
    assert.equal(models["glm-5.1"], undefined, "过时模型不再作为静态兜底列出")
    const loaded = await plugin.auth.loader(async () => authOf(cred))
    const blocked = await loaded.fetch(`${BASE}/v2/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }),
    })
    assert.equal(blocked.status, 400, "loader 本地拦截显式禁用模型")
    assert.equal((await blocked.json()).error.code, "model_not_found")
    assert.equal(chatHits, 0, "禁用模型未发往上游")
  })
})

// ---- OfficeAce 回显 --------------------------------------------------------

test("OfficeAce chatFetch：非流式 JSON 的 model 改写为请求公开 id，raw id 不泄漏", async () => {
  let upstreamBody = null
  const handler = async (url, init) => {
    upstreamBody = JSON.parse(String(init.body))
    return new Response(
      JSON.stringify({ id: "chatcmpl-1", model: "glm-5.3", choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json; charset=utf-8", "content-length": "200", "x-trace": "keep" } },
    )
  }
  const cred = credOf({ accountId: "echo-json", maasBaseUrl: BASE })
  const run = (model) =>
    withFetch(handler, () =>
      chatFetch({
        input: `${BASE}/v2/chat/completions`,
        init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [] }) },
        credential: cred,
      }),
    )
  const res = await run("officeace/glm-5.3")
  assert.equal(res.status, 200)
  assert.equal(upstreamBody.model, "glm-5.3", "发往上游的仍是厂商 id")
  const body = await res.json()
  assert.equal(body.model, "officeace/glm-5.3")
  assert.equal(body.choices[0].message.content, "你好")
  assert.equal(res.headers.get("x-trace"), "keep")
  assert.equal(res.headers.get("content-length"), null, "改写后不能留旧 Content-Length")

  const bare = await run("glm-5.3")
  assert.equal((await bare.json()).model, "glm-5.3")

  // 上游省略 model：非流式补成请求公开 id
  const handlerMissing = async () =>
    new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "x" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  await withFetch(handlerMissing, async () => {
    const res2 = await chatFetch({
      input: `${BASE}/v2/chat/completions`,
      init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }) },
      credential: cred,
    })
    assert.equal((await res2.json()).model, "officeace/glm-5.3")
  })

  // 读取 JSON 响应体被中止/超时：AbortError/TimeoutError 透传，不能返回已被消费的 200 Response
  const erroredJson = (error) => async () =>
    new Response(new ReadableStream({ start(controller) { controller.error(error) } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  for (const error of [
    new DOMException("The operation was aborted.", "AbortError"),
    new DOMException("The operation timed out.", "TimeoutError"),
  ]) {
    await withFetch(erroredJson(error), async () => {
      await assert.rejects(
        chatFetch({
          input: `${BASE}/v2/chat/completions`,
          init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }) },
          credential: cred,
        }),
        (e) => e?.name === error.name,
        `JSON 回显读取 ${error.name} 应透传，而不是返回已被消费的 Response`,
      )
    })
  }
  await withFetch(erroredJson(new Error("boom read failed")), async () => {
    const res3 = await chatFetch({
      input: `${BASE}/v2/chat/completions`,
      init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }) },
      credential: cred,
    })
    assert.equal(res3.status, 502, "其它读取错误转明确 502 错误响应")
    assert.equal((await res3.json()).error.type, "upstream_error")
  })
})

test("OfficeAce chatFetch：SSE 逐事件把 model 改写为请求公开 id，保留内容与 [DONE]", async () => {
  const upstream =
    ': keepalive\n\n' +
    'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"你"}}]}\n\n' +
    'data: {"id":"c1","model":"GLM-5.3","choices":[{"index":0,"delta":{"content":"好"}}]}\n\n' +
    'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\n' +
    'data: [DONE]\n\n'
  const bytes = new TextEncoder().encode(upstream)
  const handler = async () => {
    const body = new ReadableStream({
      start(controller) {
        // 故意切在 JSON 与事件中间，验证跨 chunk 处理
        const cuts = [11, 37, 91, 150, bytes.length]
        let from = 0
        for (const cut of cuts) {
          controller.enqueue(bytes.slice(from, Math.min(cut, bytes.length)))
          from = Math.min(cut, bytes.length)
        }
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "content-length": String(bytes.length) } })
  }
  const cred = credOf({ accountId: "echo-sse", maasBaseUrl: BASE })
  const res = await withFetch(handler, () =>
    chatFetch({
      input: `${BASE}/v2/chat/completions`,
      init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [], stream: true }) },
      credential: cred,
    }),
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-length"), null)
  const text = await res.text()
  assert.ok(text.includes(": keepalive"))
  assert.ok(text.endsWith("data: [DONE]\n\n"))
  const events = text
    .split("\n\n")
    .map((block) => block.split("\n").find((line) => line.startsWith("data:")))
    .filter((line) => line && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(5).trim()))
  assert.equal(events.length, 3)
  assert.equal(events[0].model, "officeace/glm-5.3")
  assert.equal(events[1].model, "officeace/glm-5.3")
  assert.equal(events[0].choices[0].delta.content, "你")
  assert.equal(events[1].choices[0].delta.content, "好")
  assert.equal(events[2].model, "officeace/glm-5.3", "choices 事件缺失 model 时也补请求公开 id")
  assert.deepEqual(events[2].usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
})

test("officeace 公开 id / api.id / 别名 / 回显映射", () => {
  const models = liveModels(
    [
      { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
      { id: "deepseek-v4.1-flash-1017", name: "DeepSeek-V4.1-Flash-1017" },
    ],
    BASE,
    new Map([["deepseek-v4.1-flash", 0.18]]),
  )
  assert.deepEqual(Object.keys(models), ["deepseek-v4.1-flash-1017"], "raw 1017 直接列出；旧 raw deepseek-v4.1-flash 映射到同一公开条目")
  assert.equal(models["deepseek-v4.1-flash-1017"].api.id, "deepseek-v4.1-flash-1017")
  assert.equal(models["deepseek-v4.1-flash-1017"].name, "DeepSeek V4.1 Flash 1017")
  assert.equal(models["deepseek-v4.1-flash-1017"].rate, 0.18)
  assert.equal(models["deepseek-v4.1-flash"], undefined, "旧 id 不再作为条目")
})

test("OfficeAce chatFetch：公开 id 与旧别名都发上游真 id 1017，回显归一公开 id", async () => {
  for (const [requested, expected] of [
    ["officeace/deepseek-v4.1-flash-1017", "officeace/deepseek-v4.1-flash-1017"],
    ["officeace/deepseek-v4.1-flash", "officeace/deepseek-v4.1-flash-1017"],
    ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017"],
  ]) {
    let sent = null
    const handler = async (url, init) => {
      sent = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({ id: "chatcmpl-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json; charset=utf-8", "content-length": "200" } },
      )
    }
    const cred = credOf({ accountId: "echo-1017", maasBaseUrl: BASE })
    const res = await withFetch(handler, () =>
      chatFetch({
        input: `${BASE}/v2/chat/completions`,
        init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: requested, messages: [] }) },
        credential: cred,
      }),
    )
    assert.equal(sent.model, "deepseek-v4.1-flash-1017", `${requested} 转发前映射回上游真 id 1017（旧裸 id 上游 429）`)
    const body = await res.json()
    assert.equal(body.model, expected, `${requested} 回显为公开 id`)
  }
})

test("OfficeAce chatFetch：kimi-k3.1-pro（公开 id）与旧 id kimi-k3.1-pro-highspeed 都发上游 raw id，回显归一公开 id", async () => {
  for (const [requested, expected] of [
    ["officeace/kimi-k3.1-pro", "officeace/kimi-k3.1-pro"],
    ["officeace/kimi-k3.1-pro-highspeed", "officeace/kimi-k3.1-pro"],
    ["kimi-k3.1-pro-highspeed", "kimi-k3.1-pro"],
  ]) {
    let sent = null
    const handler = async (url, init) => {
      sent = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({ id: "chatcmpl-2", model: "kimi-k3.1-pro-highspeed", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json; charset=utf-8", "content-length": "200" } },
      )
    }
    const cred = credOf({ accountId: "echo-kimi", maasBaseUrl: BASE })
    const res = await withFetch(handler, () =>
      chatFetch({
        input: `${BASE}/v2/chat/completions`,
        init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: requested, messages: [] }) },
        credential: cred,
      }),
    )
    assert.equal(sent.model, "kimi-k3.1-pro-highspeed", `${requested} 转发前映射回上游 raw id`)
    const body = await res.json()
    assert.equal(body.model, expected, `${requested} 回显为公开 id`)
  }
})

test("OfficeAce 请求体公开 id：stripPrefix 前捕获，模型回显使用原请求值", () => {
  assert.equal(modelOfBody(JSON.stringify({ model: "officeace/glm-5.3", messages: [] })), "officeace/glm-5.3")
  assert.equal(modelOfBody("not json"), null)
})

test("OfficeAce chatFetch：async pull 分块多行 data 与无空行 EoF 都能收尾关闭", { timeout: 5000 }, async () => {
  const enc = new TextEncoder()
  const firstLine = 'data: {"id":"c1","model":"glm-5.3",\n'
  const secondLine = 'data: "choices":[{"index":0,"delta":{"content":"多"}}]}\n'
  const tails = [
    [
      "单换行无空行",
      'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"末"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n',
    ],
    [
      "末尾完全无换行",
      'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"末"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}',
    ],
    [
      "CRLF 单换行",
      'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"末"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\r\n',
    ],
  ]
  for (const [label, tail] of tails) {
    const chunks = [firstLine, `${secondLine}\n${tail}`]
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
    const handler = async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    const res = await withFetch(handler, () =>
      chatFetch({
        input: `${BASE}/v2/chat/completions`,
        init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "officeace/glm-5.3", messages: [], stream: true }) },
        credential: credOf({ accountId: "echo-sse-async", maasBaseUrl: BASE }),
      }),
    )
    const text = await res.text()
    assert.ok(!text.includes('"glm-5.3"'), `${label}：raw id 不泄漏`)
    const dataLines = text
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.startsWith("data:"))
    assert.equal(dataLines.length, 2, `${label}：多行 data 折叠为单行`)
    const events = dataLines.map((line) => JSON.parse(line.slice(5).trim()))
    assert.deepEqual(events.map((event) => event.model), ["officeace/glm-5.3", "officeace/glm-5.3"], label)
    assert.equal(events[0].choices[0].delta.content, "多", label)
    assert.equal(events[1].choices[0].delta.content, "末", label)
    assert.deepEqual(events[1].usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }, label)
  }
})

test("OfficeAce chatFetch：缺 content-type 时嗅探 SSE/JSON 归一 model；纯文本原样透传且不追加 [DONE]", async () => {
  const enc = new TextEncoder()
  const cred = credOf({ accountId: "echo-no-ct", maasBaseUrl: BASE })
  const run = (handler, model = "officeace/glm-5.3") =>
    withFetch(handler, () =>
      chatFetch({
        input: `${BASE}/v2/chat/completions`,
        init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [], stream: true }) },
        credential: cred,
      }),
    )

  const sseText =
    'data: {"id":"c1","model":"glm-5.3","choices":[{"index":0,"delta":{"content":"嗅"}}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\n' +
    "data: [DONE]\n\n"
  const sseChunks = [sseText.slice(0, 23), sseText.slice(23, 70), sseText.slice(70)]
  let index = 0
  const sseBody = new ReadableStream({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (index >= sseChunks.length) {
        controller.close()
        return
      }
      controller.enqueue(enc.encode(sseChunks[index++]))
    },
  })
  const sseRes = await run(async () => new Response(sseBody, { status: 200, headers: {} }))
  const sseOut = await sseRes.text()
  assert.ok(!sseOut.includes('"glm-5.3"'), "缺 content-type 的 SSE 也不能泄漏 raw id")
  const frames = sseOut.split("\n\n").filter((block) => block.startsWith("data: {"))
  assert.equal(frames.length, 1)
  const ev = JSON.parse(frames[0].slice(6))
  assert.equal(ev.model, "officeace/glm-5.3")
  assert.deepEqual(ev.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
  assert.ok(sseOut.endsWith("data: [DONE]\n\n"))
  assert.equal((sseOut.match(/data: \[DONE\]/g) ?? []).length, 1)

  const jsonText = JSON.stringify({
    id: "c2",
    model: "glm-5.3",
    choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  })
  const jsonRes = await run(async () => new Response(jsonText, { status: 200, headers: {} }))
  const json = await jsonRes.json()
  assert.equal(json.model, "officeace/glm-5.3")
  assert.deepEqual(json.usage, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 })

  const plainCases = [
    "data: plain text glm-5.3",
    "data: plain text glm-5.3\n",
    ": plain comment glm-5.3",
    ": line1\nline2 plain glm-5.3",
    "plain text glm-5.3",
    "line1\nline2\n",
  ]
  for (const headers of [{}, { "content-type": "text/plain" }]) {
    for (const plain of plainCases) {
      const res = await run(async () => new Response(plain, { status: 200, headers }))
      const out = await res.text()
      assert.equal(out, plain, `纯文本被改动：${JSON.stringify(plain)}`)
      assert.ok(!out.includes("[DONE]"), `纯文本不能追加 [DONE]：${JSON.stringify(plain)}`)
    }
  }
})

test("OfficeAce chatFetch：APIG.1009 是模型密钥被拒，不续期且标明登录仍有效", async () => {
  let renewCalls = 0
  const handler = async () =>
    new Response(JSON.stringify({ error_code: "APIG.1009", error_msg: "AppKey or AppSecret is invalid" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })
  const cred = credOf({ accountId: "bad-app-key" })
  const res = await withFetch(handler, () =>
    chatFetch({
      input: `${BASE}/v2/chat/completions`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }),
      },
      credential: cred,
      renew: async () => {
        renewCalls += 1
        return cred
      },
    }),
  )
  assert.equal(res.status, 401)
  assert.equal(renewCalls, 0, "APIG.1009 不该消费一次性 refresh token")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await res.json()
  assert.match(body.error.message, /不是登录失效/)
})

test("OfficeAce chatFetch：非 APIG.1009 的 401 仍续期一次并重试", async () => {
  let calls = 0
  let renewCalls = 0
  const handler = async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ error_code: "401", error_msg: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(
      JSON.stringify({
        id: "chatcmpl-retry",
        model: "glm-5.3",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  const cred = credOf({ accountId: "ordinary-401" })
  const renewed = { ...cred, modelAppKey: "app-key-new" }
  const res = await withFetch(handler, () =>
    chatFetch({
      input: `${BASE}/v2/chat/completions`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "officeace/glm-5.3", messages: [] }),
      },
      credential: cred,
      renew: async () => {
        renewCalls += 1
        return renewed
      },
    }),
  )
  assert.equal(res.status, 200)
  assert.equal(renewCalls, 1)
  assert.equal(calls, 2)
})
