// 目录 / 额度 / 签到
//
// ═══════════════════════════════════════════════════════════════════
// 三个端点，两个域
// ═══════════════════════════════════════════════════════════════════
//
//   模型目录  GET  {maas}/v2/models                    Basic 认证
//   额度      GET  {SUB}/v1/subscription               V11 签名
//   签到      POST {SUB}/v1/subscription/bonus/claim   V11 签名
//   倍率      GET  {SUB}/v1/model-token-rates          V11 签名
//
// ⚠ 额度与签到在**订阅面**（SUBSCRIPTION_BASE），不是推理域。
//   真机教训：打 CLAW 域回 404 APIGW.0101（签名错才是 401）。
//
// ═══════════════════════════════════════════════════════════════════

import {
  BONUS_CLAIM_PATH,
  CLAW_BASE,
  MODELS_PATH,
  REQUEST_TIMEOUT_MS,
  SUBSCRIPTION_BASE,
  SUBSCRIPTION_PATH,
  TOKEN_RATES_PATH,
  TOKEN_RATES_TTL_MS,
  UA,
  maasBase,
} from "./constants.mjs"

import { basicAuthorization, signHuaweiRequest, signV11Request } from "./crypto.mjs"
import { redactSummary } from "./redact.mjs"
import { officeAceDisplayName, publicModelIdOf } from "./models.mjs"
import { PUBLIC_MODEL_IDS } from "./constants.mjs"
import { fieldValueOf, isExplicitlyDisabledModel } from "./model-limits.mjs"

// ── 倍率 ──────────────────────────────────────────────────────────

/**
 * 倍率缓存按账号分区（20 分钟），与目录同源以保证「显示的倍率 = 实际计费」。
 *
 * ⚠ 旧实现是模块级单份 Map：A 账号拿到的计费清单会在 20 分钟内被 B 账号复用，
 *   keepStale 也会把 A 的旧表给 B。现在 key 由账号身份（accountId / refreshToken /
 *   modelAppKey / 推理域）组成；失败只回该账号自己的旧表，没有旧表就回空表。
 */
const ratesCaches = new Map()

function ratesCacheKey(cred) {
  const identity =
    cred?.accountId ||
    cred?.refreshToken ||
    cred?.refresh_token ||
    cred?.modelAppKey ||
    cred?.model_app_key ||
    cred?.access ||
    cred?.access_key_id ||
    ""
  return `${identity}\n${cred?.maasBaseUrl ?? cred?.maas_base_url ?? ""}`
}

/** 测试用：清空倍率缓存（不导出到插件入口）。 */
export function clearTokenRatesCache() {
  ratesCaches.clear()
}

/**
 * 拉模型消耗倍率：`GET /v1/model-token-rates`。
 *
 * 响应是 snake_case（`model_name` / `cost_coefficient`），兼容 camelCase。
 *
 * ⚠ **失败时返回该账号上一份成功缓存，而不是空表**（真实缺陷，2026-10-26）：
 *   空表在下游会被当成「没有任何模型有倍率」⇒ `liveModels` 的 rates 白名单失效
 *   ⇒ 注册表 26 条（含 1017 / bnt / v4-pro 三个必 404 的占位 id）全部吐给用户。
 *   实测复现：`liveModels(rows, base, new Map())` → 26 条，其中 4 条调不通。
 *
 *   ⇒ 语义约定：返回**非空**表 = 拿到了权威清单；返回**空**表 = 从来没拿到过。
 *     调用方据此决定是「按白名单过滤」还是「退到原目录」。
 *   失败也不清空该账号的缓存，且重置计时（20 分钟内不重复打失败的上游）。
 */
export async function fetchTokenRates(cred) {
  const cacheKey = ratesCacheKey(cred)
  const cached = ratesCaches.get(cacheKey)
  if (cached && Date.now() - cached.at < TOKEN_RATES_TTL_MS && cached.map.size > 0) {
    return cached.map
  }

  /** 失败路径：只保留该账号自己的旧缓存，重置计时，绝不借用别的账号。 */
  const keepStale = () => {
    if (!cached) return new Map()
    cached.at = Date.now()
    return cached.map
  }

  let r
  try {
    r = await signV11Request(`${SUBSCRIPTION_BASE}${TOKEN_RATES_PATH}`, cred, "GET")
  } catch {
    return keepStale()
  }
  if (!r.ok) return keepStale()

  let j
  try {
    j = JSON.parse(r.text)
  } catch {
    return keepStale()
  }

  // 实测形状：{"models":[{"model_name":"…","cost_coefficient":0.18}]}
  const rows = Array.isArray(j)
    ? j
    : Array.isArray(j?.models)
      ? j.models
      : Array.isArray(j?.data)
        ? j.data
        : Array.isArray(j?.rates)
          ? j.rates
          : []

  const map = new Map()
  for (const row of rows) {
    const raw = row?.model_name ?? row?.modelName ?? row?.model ?? row?.name
    // ⚠ 实测上游的 model_name 带尾部换行（"kimi-k3\n"），必须 trim
    const name = typeof raw === "string" ? raw.trim() : ""
    const rate = Number(row?.cost_coefficient ?? row?.costCoefficient ?? row?.rate)
    if (name.length > 0 && Number.isFinite(rate)) {
      map.set(name, rate)
    }
  }

  // 解析出来一条都没有 = 上游换了形状（不是「确实没有模型」）⇒ 同样保留旧缓存
  if (map.size === 0) return keepStale()

  ratesCaches.set(cacheKey, { at: Date.now(), map })
  return map
}

// ── 模型目录 ──────────────────────────────────────────────────────

function positiveNumber(...values) {
  for (const value of values) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

/**
 * 拉模型目录：`GET {maas}/v2/models`。
 *
 * ⚠ 返回的是**平台目录**，不保证该账号已订阅；上游通常只有 id/name。
 *   若目录条目带了真实 context_length / max_input_tokens / max_tokens，
 *   原样带给下游；没有就不写，不再用猜测的 1M/128K 兜底。
 */
export async function fetchCatalogDetailed(cred) {
  const r = await fetch(`${maasBase(cred)}${MODELS_PATH}`, {
    headers: { Accept: "application/json", Authorization: basicAuthorization(cred), "User-Agent": UA },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!r.ok) {
    // ⚠ 保留响应正文里的条目代码：401 不等于登录失效。`APIG.1009` 是模型网关说
    //   「AppKey or AppSecret is invalid」，登录（STS）本身可能是好的，见 issue #59。
    const detail = await r.text().catch(() => "")
    throw Object.assign(new Error(`OfficeAce 目录读取失败：HTTP ${r.status}${detail.trim() === "" ? "" : `：${redactSummary(detail.trim(), 200)}`}`), {
      status: r.status,
      body: detail,
      kind: /APIG\.1009/.test(detail) ? "bad-app-key" : "",
    })
  }

  const body = await r.json()
  const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : []

  // 倍率表失败不阻断目录
  const rates = await fetchTokenRates(cred).catch(() => new Map())

  // 先收集显式禁用/不可用的 id：即使目录过滤为空，回退静态表也要剔除它们。
  const disabled = new Set()
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const rawId = fieldValueOf(row, "id") ?? row?.id
    const id = (typeof rawId === "string" ? rawId : "").trim()
    if (id.length === 0) continue
    if (isExplicitlyDisabledModel(row)) disabled.add(id)
  }

  const out = []
  for (const row of rows) {
    const rawId = typeof row === "string" ? row : (fieldValueOf(row, "id") ?? row?.id)
    const id = (typeof rawId === "string" ? rawId : "").trim()
    if (id.length === 0) continue
    if (disabled.has(id)) continue
    if (row && typeof row === "object" && isExplicitlyDisabledModel(row)) continue
    const rawNameValue = fieldValueOf(row, "name")
    const rawName = typeof rawNameValue === "string" ? rawNameValue.trim() : ""
    const publicId = publicModelIdOf(id)
    const baseName = PUBLIC_MODEL_IDS[id]?.name ?? officeAceDisplayName(publicId, rawName)
    const rate =
      rates.get(id) ??
      positiveNumber(
        fieldValueOf(row, "cost_coefficient", "costCoefficient"),
        fieldValueOf(row, "rate"),
        row?.cost_coefficient,
        row?.costCoefficient,
        row?.rate,
      )
    const nestedLimit = fieldValueOf(row, "limit")
    const context = positiveNumber(
      fieldValueOf(row, "context_length"),
      fieldValueOf(row, "max_input_tokens"),
      fieldValueOf(row, "max_context_length"),
      fieldValueOf(row, "context"),
      fieldValueOf(nestedLimit, "context"),
    )
    const output = positiveNumber(
      fieldValueOf(row, "max_tokens"),
      fieldValueOf(row, "max_output_tokens"),
      fieldValueOf(row, "output"),
      fieldValueOf(nestedLimit, "output"),
    )
    const rawTag = fieldValueOf(row, "tag")
    out.push({
      id,
      ...(publicId !== id ? { publicId } : {}),
      name: baseName,
      ...(rate !== undefined ? { rate } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(typeof rawTag === "string" && rawTag.trim() ? { tag: rawTag.trim() } : {}),
    })
  }
  return { rows: out, disabled }
}

export async function fetchCatalog(cred) {
  return (await fetchCatalogDetailed(cred)).rows
}

// ── 额度 ──────────────────────────────────────────────────────────

/**
 * 拉订阅 → magpie 的 usage.windows。
 *
 * 响应含两类桶：
 *   skus[].quotas[]    套餐桶，`sku_attr_code === 'officeace_points'`
 *   bonus_skus[]       活动桶
 *
 * ⚠ `.trial` 后缀的 sku **不带到期时间**（试用不过期语义）—— 不猜。
 * ⚠ 查询失败**不吞**：带原因抛出，由调用方显示。
 */
/**
 * 订阅面查询失败的文案。
 * status 0 不是 HTTP 状态码 —— 是 fetch 直接抛错（DNS 解析失败 / 连接断开 / 超时），
 * 对用户写成人话，别把 `HTTP 0：getaddrinfo ENOTFOUND …` 这种原文顶到卡片上。
 */
function subscriptionErrorText(r) {
  const detail = redactSummary(String(r.text ?? "").trim(), 200)
  const tail = detail === "" ? "" : `：${detail}`
  if (r.status === 0) return `订阅查询失败：网络连不上（没收到响应）${tail}`
  return `订阅查询失败：HTTP ${r.status}${tail}`
}

export async function fetchUsage(cred) {
  const r = await signV11Request(`${SUBSCRIPTION_BASE}${SUBSCRIPTION_PATH}`, cred, "GET")
  if (!r.ok) {
    throw new Error(subscriptionErrorText(r))
  }

  let j
  try {
    j = JSON.parse(r.text)
  } catch {
    throw new Error("订阅查询失败：响应不是 JSON")
  }

  const windows = []
  const nowMs = Date.now()
  let planName = ""

  // ① 套餐桶
  for (const sku of Array.isArray(j?.skus) ? j.skus : []) {
    for (const q of Array.isArray(sku?.quotas) ? sku.quotas : []) {
      if (q?.sku_attr_code !== "officeace_points") continue
      const total = Number(q.sku_value)
      const used = Number(q.current_value)
      if (!Number.isFinite(total) || total <= 0) continue

      const isTrial = String(sku.sku_code ?? "").endsWith(".trial")
      const expiresAt =
        typeof q.expired_time === "string" && q.expired_time.length > 0 ? q.expired_time : null
      const remaining = Math.max(0, total - used)
      const round = (n) => Math.round(n * 100) / 100

      if (!planName && typeof sku.sku_name === "string") planName = sku.sku_name

      windows.push({
        name: `${sku.sku_name ?? "套餐"} · 剩 ${round(remaining)}`,
        used: Math.min(100, Math.max(0, Math.round((used / total) * 100))),
        // 试用桶不带到期
        ...(isTrial ? {} : expiresAt !== null ? { resetsAt: new Date(expiresAt).toISOString() } : {}),
        display: `${round(remaining)} / ${round(total)}`,
        amount: used,
        limit: total,
        unit: "积分",
        span: 0,
        // 已过期的桶收进折叠区（主环位留给活着的桶）
        ...(expiresAt !== null && !isTrial && new Date(expiresAt).getTime() <= nowMs
          ? { aside: true }
          : {}),
      })
    }
  }

  // ② 活动桶
  const bonusWindows = []
  for (const bonus of Array.isArray(j?.bonus_skus) ? j.bonus_skus : []) {
    const points = Number(bonus?.points)
    if (!Number.isFinite(points) || points <= 0) continue

    const used = Number(bonus.current_value)
    const remaining = Math.max(0, points - (Number.isFinite(used) ? used : 0))
    const round = (n) => Math.round(n * 100) / 100
    const expiresAt = typeof bonus.expired_time === "string" ? bonus.expired_time : null

    const w = {
      name: `${bonus.activity_name ?? "活动奖励"} · 剩 ${round(remaining)}`,
      used: Math.min(100, Math.round(((points - remaining) / points) * 100)),
      ...(expiresAt !== null ? { resetsAt: new Date(expiresAt).toISOString() } : {}),
      display: `${round(remaining)} / ${round(points)}`,
      amount: points - remaining,
      limit: points,
      unit: "积分",
      span: 0,
      ...(expiresAt !== null && new Date(expiresAt).getTime() <= nowMs ? { aside: true } : {}),
    }
    windows.push(w)
    bonusWindows.push(w)
  }

  // ③ 让最长命的窗口带上「最快作废的那一桶」
  //
  // magpie 的 Use before expiry 按每个窗口的 pace 取最紧的一个。OfficeAce
  // 把套餐桶和签到桶都做成独立窗口：50 分今天作废、300 分 30 天后才作废，
  // 30 天窗口的 0.139 会把 50 分窗口的 25 压掉。把最快作废的剩余量挂到
  // 最长命窗口的 runsOutAt/runsOut 上，magpie 会把它折进这个窗口的 pace，
  // 50 分就能先被烧掉；窗口本身的 resetsAt 不变，卡片仍显示各自的到期。
  // 活桶 = 没标 aside、还有剩余、且没到期。`.trial` 桶没有 `resetsAt`（不过期语义），
  // 它同样是活桶 —— 只是「没有到期时刻」，不能拿去当最晚窗口挂 runsOutAt。
  const left = (w) => (w.limit ?? 0) - (w.amount ?? 0)
  const live = []
  for (const w of windows) {
    if (w.aside || left(w) <= 0) continue
    const at = Date.parse(w.resetsAt ?? "")
    if (Number.isFinite(at) && at <= nowMs) continue
    live.push({ w, at: Number.isFinite(at) ? at : Infinity })
  }

  if (live.length > 0) {
    // 已经用完的桶不该把账号的 pace 归零：有活着的桶时收进折叠区
    for (const w of windows) {
      if (!w.aside && (w.limit ?? 0) > 0 && left(w) <= 0) w.aside = true
    }

    // 挂到「有到期时刻里最晚的那个」窗口上；全部不过期时没有可挂的地方。
    const dated = live.filter((one) => Number.isFinite(one.at))
    let main = dated[0]
    let soon = dated[0]
    for (const one of dated) {
      if (one.at > main.at) main = one
      if (one.at < soon.at) soon = one
    }
    if (main && soon && soon.at < main.at) {
      main.w.runsOutAt = new Date(soon.at).toISOString()
      // 失效量是「最快作废那桶的剩余」，但不可能超过这个窗口自己还剩的量
      // （与 codearts 的 `Math.min(lapse.credit, left)` 同构）
      main.w.runsOut = Math.min(left(soon.w), left(main.w))
    }

    // 每个活动桶都带**自己那一批**的失效时刻与剩余，不只最早那批：签到桶和
    // 周末加码桶各有各的到期，主窗口一次只能承载一个。magpie 的 usedWindow
    // 落在套餐桶上时看不到别的活动桶 —— 各自带上自己的 runsOutAt/runsOut，
    // 第二批也不会被主窗口的 pace 压住。主窗口已经写过的不覆盖（它挂的是更早的那批）。
    for (const w of bonusWindows) {
      if (w.aside || w.runsOutAt !== undefined) continue
      const at = Date.parse(w.resetsAt ?? "")
      if (!Number.isFinite(at) || at <= nowMs) continue
      const own = left(w)
      if (own <= 0) continue
      w.runsOutAt = new Date(at).toISOString()
      w.runsOut = own
    }
  }

  return { plan: planName, windows }
}

// ── 个人体验版（trial 套餐） ──────────────────────────────────────

/** 读原始订阅响应（`GET /v1/subscription`），给 trial 判定用。 */
export async function readSubscription(cred) {
  const r = await signV11Request(`${SUBSCRIPTION_BASE}${SUBSCRIPTION_PATH}`, cred, "GET")
  if (!r.ok) throw new Error(subscriptionErrorText(r))
  try {
    return JSON.parse(r.text)
  } catch {
    throw new Error("订阅查询失败：响应不是 JSON")
  }
}

/**
 * trial SKU 的状态：
 *   { present:false }                       — 没有
 *   { present:true, expired:true, sku }     — 有但已过期（按「没有」处理，允许再领）
 *   { present:true, expired:false, sku }    — 有效
 */
export function trialSkuState(raw, now = Date.now()) {
  const sku = (Array.isArray(raw?.skus) ? raw.skus : []).find((s) => s?.sku_code === TRIAL_SKU_CODE)
  if (!sku) return { present: false }
  const end = Date.parse(sku.expired_time ?? "")
  const expired = Number.isFinite(end) ? end <= now : false
  return { present: true, expired, sku }
}

/** trial 套餐的 SKU code（与客户端 `officeace.personal.package.trial` 一致）。 */
export const TRIAL_SKU_CODE = "officeace.personal.package.trial"

/**
 * 「免费开通」下单体：与 OfficeAce 客户端订阅页的 trial 按钮同构
 * （客户端 `Xu()`：`POST /api/subscription/create-order {productId, billingOption, autoPay:1}`
 *  → 服务端 `createOrder` → `POST {cloud}/v1/subscription/period`）。
 *
 * 客户端源码里 `subscribe_atomic_product_id` 缺省是空串、周期缺省 MONTH×1，
 * 所以免费套餐不需要先查价也能构造出请求。
 */
export function trialOrderBody(cloudMeta = {}) {
  return {
    service_type: "hws.service.type.agentarts",
    subscribe_period_type: cloudMeta.periodType ?? 2,
    subscribe_period_value: cloudMeta.periodValue ?? 1,
    auto_renewal: 0,
    auto_pay: 1,
    subscribe_sku_info: {
      subscribe_quantity: 1,
      subscribe_sku_code: TRIAL_SKU_CODE,
      subscribe_sub_product_code: cloudMeta.subProductCode ?? "hws.resource.type.agentarts.platform",
      subscribe_atomic_product_id: cloudMeta.atomicProductId ?? "",
    },
    agreement_list: [
      { agree_declaration: 1, version: "1.0", privacy_statement: "/declaration/agentarts.html" },
    ],
  }
}

/**
 * ⚠ **写操作**：给账号「免费开通」个人体验版（trial 套餐）。
 *
 * 这是套餐系统（订阅面 `/v1/subscription/period`），与
 * `subscribeClientModelInfo()` 的模型网关（`/v1/claw/client-subscription`）**是两套**：
 * 前者给 500 积分 + 200 次联网搜索（30 天），后者只给 model_app_key。
 *
 * 2026-10-31 只读到的事实：138****8000 的该 SKU 生效时间 `2026-10-31T03:47:41Z`、
 * 有效期 30 天 —— 说明它是在客户端订阅页点「免费开通」那一刻才创建的，不是注册自动发。
 *
 * 本函数**没有接进任何自动流程**：需要显式调用（是否要自动领取由上层决定）。
 */
/** IAM 项目列表里按 region 取 project_id（下单要 `X-Project-ID`）。 */
export async function resolveProjectId(cred, fetcher = fetch, region = "cn-southwest-2") {
  if (cred?.projectId) return cred.projectId
  const url = "https://iam.myhuaweicloud.com/v3/auth/projects"
  const headers = { "content-type": "application/json", "x-security-token": cred.securityToken }
  const signed = signHuaweiRequest("GET", url, headers, "", cred.access, cred.secret)
  const r = await fetcher(url, { headers: signed, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  if (!r.ok) throw new Error(`项目列表查询失败：HTTP ${r.status}`)
  const j = await r.json()
  const hit = (j.projects ?? []).find((p) => p.name === region && p.id)
  return hit?.id ?? cred.projectId ?? ""
}

/** trial SKU 的 `product_sales_cycles[0].id`（下单要 `subscribe_atomic_product_id`）。 */
export async function resolveTrialAtomicProductId(cred, fetcher = fetch) {
  const url = `${CLAW_BASE}/v1/skus/${TRIAL_SKU_CODE}?is_query_sales_cycle=true&is_query_resource_rating=false`
  const headers = { "content-type": "application/json", "x-security-token": cred.securityToken }
  const signed = signHuaweiRequest("GET", url, headers, "", cred.access, cred.secret)
  const r = await fetcher(url, { headers: signed, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  if (!r.ok) throw new Error(`trial SKU 查询失败：HTTP ${r.status}`)
  const j = await r.json()
  return j?.product_sales_cycles?.[0]?.id ?? ""
}

/**
 * ⚠ **写操作**：给账号「免费开通」个人体验版（trial 套餐）。
 *
 * 这是套餐系统（订阅面 `/v1/subscription/period`），与
 * `subscribeClientModelInfo()` 的模型网关（`/v1/claw/client-subscription`）**是两套**：
 * 前者给 500 积分 + 200 次联网搜索（30 天），后者只给 model_app_key。
 *
 * 真机实测（2026-10-31，138****8000）：真实调用返回 200
 * `{order_id:"0000000000000000000", status:"PAYING", cbc_order_id:"CS0000000000000000"}`，
 * 约 5 秒后 `GET /v1/subscription` 出现
 * `skus=[{sku_code:"officeace.personal.package.trial", quotas:[officeace_points:500, online_search_count:200]}]`
 * —— 免费单自动支付，无需再调支付接口。
 *
 * 本函数**没有接进任何自动流程**：需要显式调用（是否自动领取由上层决定）。
 */
export async function claimTrialPackage(cred, opts = {}) {
  const fetcher = opts.fetcher ?? fetch
  const projectId = opts.projectId ?? (await resolveProjectId(cred, fetcher))
  const atomicProductId = opts.atomicProductId ?? (await resolveTrialAtomicProductId(cred, fetcher))
  if (!projectId) return { ok: false, status: 0, detail: "没有拿到 project_id" }
  if (!atomicProductId) return { ok: false, status: 0, detail: "没有拿到 trial SKU 的 atomicProductId" }

  const url = `${CLAW_BASE}/v1/subscription/period`
  const body = JSON.stringify(trialOrderBody({ atomicProductId, periodType: 2, periodValue: 1 }))
  const headers = {
    "content-type": "application/json;charset=utf8",
    "x-security-token": cred.securityToken,
    "x-project-id": projectId,
  }
  let r
  try {
    const signed = signHuaweiRequest("POST", url, headers, body, cred.access, cred.secret)
    r = await fetcher(url, { method: "POST", headers: signed, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (e) {
    return { ok: false, status: 0, detail: redactSummary(e?.message ?? e, 200) }
  }
  const text = await r.text().catch(() => "")
  if (!r.ok) return { ok: false, status: r.status, detail: redactSummary(text.trim(), 300) }
  let j = null
  try {
    j = JSON.parse(text)
  } catch {}
  return {
    ok: true,
    status: r.status,
    orderId: j?.order_id ?? null,
    cbcOrderId: j?.cbc_order_id ?? null,
    orderStatus: j?.status ?? null,
    raw: j,
  }
}

// ── 签到 ──────────────────────────────────────────────────────────

/**
 * 每日签到：`POST {SUB}/v1/subscription/bonus/claim`。
 *
 * 返回 magpie 的六种 outcome 之一。
 *
 * ⚠ 重复领取是幂等的 —— 服务端 2xx 但 `bonus_skus` 为空时，**今天的领取已成立**，
 *   必须报 `claimed`（不是 `failed`，也不是 `done`）。判据是「今天的领取是否已成立」，
 *   不是「这一次是不是新按了一下」：宿主只把当天时间戳盖在 `claimed` 上，
 *   报 `done` 会让那笔积分丢掉「今天的」归属（magpie-plugin-scaffold 0.3.13 · HOOKS 二之二）。
 */
export async function checkin(cred) {
  if (!cred?.access || !cred?.securityToken) {
    return { outcome: "failed", message: "凭据缺失（access 或 securityToken），未发起签到" }
  }

  const r = await signV11Request(`${SUBSCRIPTION_BASE}${BONUS_CLAIM_PATH}`, cred, "POST")

  if (!r.ok || r.status < 200 || r.status >= 300) {
    const detail = redactSummary(r.text.trim(), 200)
    return {
      outcome: "failed",
      message: `HTTP ${r.status === 0 ? "（未发出/无响应）" : r.status}${detail === "" ? "" : `：${detail}`}`,
    }
  }

  // 空响应也是成功
  if (r.text.length === 0) return { outcome: "claimed", message: "已领取（响应为空）" }

  let j
  try {
    j = JSON.parse(r.text)
  } catch {
    // 2xx 但解析失败：领取本身可能已成功（重复领取幂等，明天再来）
    return { outcome: "done", message: "已领取（响应无法解析）" }
  }

  const skus = (Array.isArray(j?.bonus_skus) ? j.bonus_skus : []).map((s) => ({
    name: typeof s?.activity_name === "string" ? s.activity_name : "活动奖励",
    points: Number(s?.points) || 0,
  }))
  const credit = skus.reduce((sum, s) => sum + s.points, 0)

  // 2xx 且没有新增可领 = 重复领取（幂等），**今天的领取已成立** ⇒ claimed。
  // credit:0 表示本次没有新领取；streak 没有真实数字就不给（scaffold 0.3.13）。
  if (skus.length === 0) return { outcome: "claimed", credit: 0, message: "今日已签到" }

  return {
    outcome: "claimed",
    ...(credit > 0 ? { credit } : {}),
    message: skus.map((s) => `${s.name} +${s.points}`).join("；"),
  }
}